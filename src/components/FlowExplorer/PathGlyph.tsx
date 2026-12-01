import type { FlowSummary, GraphNode } from '../../lib/types';
import { HEALTH_APPEARANCE, HEALTH_LABEL } from '../../lib/health';
import { workerAlertSeverity } from '../../hooks/useDestinationWorkerAlerts';
import type { WorkerStatusRow } from '../../api/workers';
import { FLOW_STEP_KIND_ORDER, resolveFlowSteps } from './resolveFlowSteps';
import { applyWorkerAlert } from './flowExplanation';
import type { FlowStepKind } from './resolveFlowSteps';

interface PathGlyphProps {
  summary: FlowSummary;
  nodesById: Map<string, GraphNode>;
  routesNode: GraphNode | undefined;
  /** Real per-worker status for this flow's Destination — used to mark just that one dot with a
   *  real per-worker blocked signal the rest of this glyph's uniform coloring can't show (see the
   *  doc comment below). */
  destWorkerRows: WorkerStatusRow[] | undefined;
  /** Same real per-worker signal, Source side (`useSourceWorkerAlerts`) — marks the first dot the
   *  same way `destWorkerRows` marks the last one. */
  srcWorkerRows: WorkerStatusRow[] | undefined;
}

// Wide enough that the six stage slots read as separate positions rather than a cluster — the
// dots are a legend for *where* a flow goes, and at 96px the middle four sat close enough together
// to be hard to tell apart at a glance. The column width follows this (`--fe-col-path`).
const WIDTH = 150;
const HEIGHT = 20;
const DOT_RADIUS = 4;
const DOT_STROKE_WIDTH = 2;
// The dot's rendered edge extends `strokeWidth / 2` past its own radius — using bare `DOT_RADIUS`
// as the position margin let the outermost dots' strokes bleed 1px past the svg's own viewport at
// each end, clipped by the browser exactly like the "cut off slightly at the start and end" it
// looked like. Margin has to account for the stroke too, not just the fill radius.
const EDGE_MARGIN = DOT_RADIUS + DOT_STROKE_WIDTH / 2;
// One fixed x per possible stage (`FLOW_STEP_KIND_ORDER`: Source/Pre/Routes/Pipeline/Post/
// Destination), spread evenly across the full width — computed once from the *maximum* possible
// stage count, not the current row's own step count. This is what makes a given kind (e.g. Routes)
// land at the same x on every row regardless of which *other* stages that particular flow happens
// to have, rather than each row independently justifying its own dots edge-to-edge (the previous
// behavior, which put Routes at a different x on a 2-dot QuickConnect row than on a 4-dot
// Route-based row — confusing to compare at a glance, per direct feedback). `resolveSteps` only
// ever emits at most one step per kind for a single flow (both the aggregate call, which per
// `ExpandedPath`'s own doc comment only actually renders for a single-flow summary, and the
// per-individual-flow call, which by construction has at most one route/pipeline id), so
// `indexOf` is a safe, unambiguous lookup — never two steps racing for the same slot.
const SLOT_COUNT = FLOW_STEP_KIND_ORDER.length;
const SLOT_X = FLOW_STEP_KIND_ORDER.map((_, i) => EDGE_MARGIN + (i / (SLOT_COUNT - 1)) * (WIDTH - EDGE_MARGIN * 2));

/** Short enough to sit under a 25px slot, and the same vocabulary the expanded chain's stage tags
 *  use (`FLOW_STEP_KIND_LABEL`), abbreviated only where it has to be: ROUTES becomes RT. */
const HEADER_LABEL: Record<FlowStepKind, string> = {
  source: 'SRC',
  pre: 'PRE',
  routes: 'RT',
  pipeline: 'PIPE',
  post: 'POST',
  destination: 'DEST',
};

/**
 * The Path column's own heading: each stage's initials at exactly the x its dot would occupy.
 *
 * This replaces the word "Path", which named the column without explaining it. The dots were already
 * positioned per stage rather than spread evenly (see `SLOT_X`), and that only pays off if a reader
 * can tell which stage is which — including reading a *missing* dot as "this flow has no
 * pre-processing" rather than as an unexplained gap.
 */
export function PathGlyphHeader() {
  return (
    <svg
      width={WIDTH}
      height={11}
      className="flow-explorer-path-glyph-header"
      role="img"
      aria-label="Path stages, in order: Source, Pre-processing, Routes, Pipeline, Post-processing, Destination"
    >
      <title>Source · Pre-processing · Routes · Pipeline · Post-processing · Destination</title>
      {FLOW_STEP_KIND_ORDER.map((kind, i) => {
        // The first and last labels are wider than the margin their own dot sits in, so centring
        // them on the slot pushed half of "DEST" past the svg's edge, where the browser clipped it.
        // Anchoring the two ends inward keeps every label whole; the middle four stay centred on
        // their dots, which is what makes the row read as a legend.
        const isFirst = i === 0;
        const isLast = i === FLOW_STEP_KIND_ORDER.length - 1;
        return (
          <text
            key={kind}
            x={isFirst ? 0 : isLast ? WIDTH : SLOT_X[i]}
            y={8}
            textAnchor={isFirst ? 'start' : isLast ? 'end' : 'middle'}
            className="flow-explorer-path-glyph-header-label"
          >
            {HEADER_LABEL[kind]}
          </text>
        );
      })}
    </svg>
  );
}

/**
 * The compact per-row abstraction of `resolveFlowSteps` — a hollow dot per real stage (Source,
 * Routes if this flow touches it, each Pipeline, Destination), all one color, matching the
 * reference mockup's own treatment exactly (a single status color per row, not a color per dot —
 * an earlier version of this component colored each dot by its own step health, which read as a
 * genuine style mismatch against the mockup once compared side by side). Dot *count* reflects this
 * flow's actual stage count rather than a fixed illustrative 5 — a QuickConnect row (no
 * `routeIds`, it never touches Routes) shows 2 dots, a Route-based row shows 4 — but each dot's
 * *position* is fixed per stage kind (see `SLOT_X` above), not spread evenly across whatever dots
 * happen to be present this row. A missing stage (e.g. no Pre-Processing) isn't skipped by
 * compressing its neighbors together — the segment simply runs from the last present dot's slot to
 * the next present one, so it naturally extends across a missing stage's gap, per direct feedback
 * ("extend the line till the next dot").
 *
 * The Source and Destination dots are the deliberate exceptions to "all one color": a real
 * per-worker blocked signal (see `useDestinationWorkerAlerts`/`useSourceWorkerAlerts`) is a genuine
 * fault this row's own volume-based `summary.health` can't represent, and coloring the *whole*
 * row's dots to reflect it would misrepresent every other stage as blocked too — only the
 * Source/Destination dots (the ones a real per-worker connector status actually exists for; Routes
 * and Pipelines have no equivalent endpoint) are marked, everything else keeps the uniform row
 * color.
 */
export function PathGlyph({ summary, nodesById, routesNode, destWorkerRows, srcWorkerRows }: PathGlyphProps) {
  // Worker alerts applied the same way the drilldown applies them, so a dot and the chip below it
  // are derived from exactly the same health value.
  const destSeverity = workerAlertSeverity(destWorkerRows);
  const srcSeverity = workerAlertSeverity(srcWorkerRows);
  const steps = applyWorkerAlert(applyWorkerAlert(resolveFlowSteps(summary, nodesById, routesNode), 'destination', destSeverity), 'source', srcSeverity);
  if (steps.length === 0) return null;

  const positions = steps.map((step) => SLOT_X[FLOW_STEP_KIND_ORDER.indexOf(step.kind)]);
  const title = steps.map((s) => s.label).join(' → ');
  const rowHealth = summary.health;
  return (
    <svg width={WIDTH} height={HEIGHT} className="flow-explorer-path-glyph" role="img" aria-label={`${title} (${HEALTH_LABEL[rowHealth]})`}>
      <title>{title}</title>
      {/* One line per hop, not one line across the row.
          A single span had no one status to be — every dot carries its own component's colour, so
          painting the whole line the row's turned a healthy stretch red whenever the flow as a whole
          was failing. It was drawn neutral instead, which was honest but said nothing.
          Per segment, each line has exactly one status to be: the component it arrives at, the same
          rule the drilldown's own connectors follow, drawn in the same colour as them (one grouped
          CSS rule covers both, so the row and its own drilldown cannot disagree). */}
      {positions.slice(0, -1).map((x, i) => (
        <line
          key={`hop-${steps[i].id}`}
          x1={x}
          y1={HEIGHT / 2}
          x2={positions[i + 1]}
          y2={HEIGHT / 2}
          className={`flow-explorer-path-glyph-line flow-explorer-path-glyph-line--${HEALTH_APPEARANCE[steps[i + 1].health]}`}
        />
      ))}
      {steps.map((step, i) => (
        <circle
          key={step.id}
          cx={positions[i]}
          cy={HEIGHT / 2}
          r={DOT_RADIUS}
          className={`flow-explorer-path-glyph-dot flow-explorer-path-glyph-dot--${HEALTH_APPEARANCE[step.health]}`}
        >
          <title>{`${step.label} (${HEALTH_LABEL[step.health]})`}</title>
        </circle>
      ))}
    </svg>
  );
}
