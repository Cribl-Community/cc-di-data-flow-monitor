import { Text } from '@capra/core';
import type { FlowSummary, GraphNode, GroupProductFilter, HealthStatus } from '../../lib/types';
import { HEALTH_APPEARANCE, HEALTH_LABEL } from '../../lib/health';
import { formatMetric } from '../../lib/format';
import { workerAlertSeverity } from '../../hooks/useDestinationWorkerAlerts';
import type { WorkerStatusRow } from '../../api/workers';
import { resolveFlowSteps, resolveIndividualFlowSteps, type FlowStep } from './resolveFlowSteps';
// "Worst step", and how to word what it means, live in one place — the row's own Status and Details
// columns state the same thing this component's caption does. See `flowExplanation.ts`.
import { applyWorkerAlert, captionFor, worstStepHealth } from './flowExplanation';

interface ExpandedPathProps {
  summary: FlowSummary;
  nodesById: Map<string, GraphNode>;
  routesNode: GraphNode | undefined;
  unit: 'events' | 'bytes';
  /** Real per-worker status for this flow's (shared) Destination — see `FlowExplorerTable.tsx`. */
  destWorkerRows: WorkerStatusRow[] | undefined;
  /** Same real per-worker signal, Source side — see `FlowExplorerTable.tsx`. */
  srcWorkerRows: WorkerStatusRow[] | undefined;
  /** This row's own real product ('stream'/'edge'), resolved by `FlowExplorerTable.tsx` from
   *  `summary.workerGroupId` — picks "Worker"/"Node" wherever a worker-alert badge or an
   *  `explainHealth` caption describes a real per-process signal. Defaults to `'stream'` when
   *  omitted, this component's own prior always-"Worker" behavior. */
  product?: GroupProductFilter;
}

/**
 * The stages every contributing rule passes through, and the stretch where they diverge.
 *
 * Two rules carrying one Source -> Destination pair almost always share most of their path: the
 * same Source, the same Pre-Processing, the same Post-Processing and the same Destination, differing
 * only at the Route rule and the Pipeline it dispatches to. Drawing each rule's chain in full
 * repeated those shared stages once per rule, and with each chip showing its component's own
 * throughput that repetition actively misled — `main 27.7K` printed inside rule 1's chain reads as
 * "rule 1 moved 27.7K", when it is what that Pipeline carried for every rule using it.
 *
 * Drawing each shared stage once removes the ambiguity rather than explaining it away: a figure
 * that appears on the spine plainly belongs to the component, and the only per-rule figures are the
 * ones on the branches, which really are that rule's own.
 *
 * Matched on kind, id *and* label — the Routes step carries the literal id `routes` for every rule
 * and distinguishes them by label alone, so comparing ids would fold two different rules into one
 * shared stage.
 */
function splitSharedChain(chains: FlowStep[][]): { prefix: FlowStep[]; branches: FlowStep[][]; suffix: FlowStep[] } {
  const key = (s: FlowStep) => `${s.kind}|${s.id}|${s.label}`;
  const shortest = Math.min(...chains.map((c) => c.length));
  let head = 0;
  while (head < shortest && chains.every((c) => key(c[head]) === key(chains[0][head]))) head += 1;
  let tail = 0;
  while (tail < shortest - head && chains.every((c) => key(c[c.length - 1 - tail]) === key(chains[0][chains[0].length - 1 - tail]))) tail += 1;
  return {
    prefix: chains[0].slice(0, head),
    branches: chains.map((c) => c.slice(head, c.length - tail)),
    suffix: tail > 0 ? chains[0].slice(chains[0].length - tail) : [],
  };
}

/**
 * One stage of the chain: the component's name, with a status rail down the left edge — the same 3px
 * treatment and the same `color.foreground.*` tokens Signal Path uses on its own chips and rule
 * rows, so a component reads the same on either page.
 *
 * One line, the name alone. The figures have not been thrown away: a stage's own throughput is in
 * the chip's tooltip, where it informs without turning a six-stage chain into a wall of digits. The
 * row above already carries the flow's In/Out/Reduction, which is the figure being read most.
 */
function StepChip({
  step,
  figures,
  unit,
  extraTitle,
}: {
  step: FlowStep;
  figures: { inValue: number; outValue: number | undefined } | undefined;
  unit: 'events' | 'bytes';
  /** Appended to the tooltip. Carries a branch's own per-rule figures, which the chips on that
   *  branch cannot state for themselves — see `FlowChain`'s own note on branch figures. */
  extraTitle?: string;
}) {
  const base = figures
    ? `${step.label} (${HEALTH_LABEL[step.health]})\nThis component's own throughput, across every flow it carries: in ${formatMetric(figures.inValue, unit)}${
        figures.outValue === undefined ? '. Cribl reports no separate output figure for a Source.' : `, out ${formatMetric(figures.outValue, unit)}.`
      }`
    : `${step.label} (${HEALTH_LABEL[step.health]})`;
  return (
    <div className={`flow-explorer-path-box flow-explorer-path-box--${HEALTH_APPEARANCE[step.health]}`} title={extraTitle ? `${base}\n${extraTitle}` : base}>
      <span className="flow-explorer-path-box-rail" aria-hidden="true" />
      {/* Normal weight, not semibold. Every chip on the chain was bold, so nothing on it stood out
          and the run of names read heavier than the row above it. */}
      <Text as="span" variant="body-sm-normal" FORCE__className="flow-explorer-path-box-label">
        {step.label}
      </Text>
    </div>
  );
}

export interface ChainBranch {
  key: string;
  /** The Route rule (or QuickConnect connection) this branch belongs to. */
  label: string;
  steps: FlowStep[];
  inValue: number;
  outValue: number;
  health: HealthStatus;
}

/** One chip's place in the chain. */
interface Cell {
  key: string;
  step: FlowStep;
  column: number;
  /** `undefined` for a shared stage, which spans every branch row and sits centred against them. */
  row: number | undefined;
  extraTitle?: string;
}

/** One connector, and the grid slot it is drawn in. `lines` are normalised y positions (0-100) in
 *  the slot's own box — see `Connector`. */
interface Link {
  key: string;
  columnStart: number;
  columnEnd: number;
  row: number | undefined;
  lines: { key: string; appearance: string; y1: number; y2: number }[];
}

/* The chain's geometry, owned here rather than by CSS so that the connectors can be placed from the
   same numbers the grid is built with. Every chip is one row tall and every row is the same height,
   which is what lets a fan-out know where each branch's centre is without measuring anything. */
const ROW_H = 30;
const ROW_GAP = 8;
const LINK_W = 34;

/** Where a branch row's centre falls in its slot, as a percentage of the slot's height. A shared
 *  stage's own connector spans every row, so its centre is always 50. */
function rowCentre(row: number, rows: number): number {
  const total = rows * ROW_H + (rows - 1) * ROW_GAP;
  return ((row * (ROW_H + ROW_GAP) + ROW_H / 2) / total) * 100;
}

/**
 * One connector slot: a line, or a fan of them, drawn in the gap between two chip columns.
 *
 * `viewBox="0 0 100 100"` with `preserveAspectRatio="none"` maps that square onto whatever the slot
 * really is, so the path can be written in normalised coordinates and land on the right pixels
 * without anything being measured. The horizontal stretch that comes with it is wanted: it turns the
 * curve into the long, flat-ended S a flow diagram is drawn with. `vector-effect` is what keeps the
 * stroke an even 1.5px through that stretch instead of being squashed with the shape.
 */
function Connector({ lines }: { lines: Link['lines'] }) {
  return (
    <svg className="flow-explorer-path-link" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      {lines.map((l) => (
        <path
          key={l.key}
          className={`flow-explorer-path-wire flow-explorer-path-wire--${l.appearance}`}
          vectorEffect="non-scaling-stroke"
          fill="none"
          d={l.y1 === l.y2 ? `M 0 ${l.y1} L 100 ${l.y2}` : `M 0 ${l.y1} C 55 ${l.y1} 45 ${l.y2} 100 ${l.y2}`}
        />
      ))}
    </svg>
  );
}

/**
 * The chain, drawn as components joined by real connector lines.
 *
 * The chips sit on a grid — one column per stage, one row per contributing rule — with a fixed-width
 * slot between every pair of columns for the line that joins them. So where two rules carry the same
 * pair, the line out of pre-processing genuinely splits towards each rule and the two genuinely
 * rejoin at the stage they share again.
 *
 * This replaced a fixed 20px bar between each pair of chips, plus a vertical accent rule boxing the
 * diverging stretch, plus an ordinal on each branch tying it to a numbered caption below. Three
 * devices standing in for one thing a line can say by itself. The captions name their rule now
 * rather than carrying a number.
 *
 * The first attempt drew all of it in one overlay positioned from measured chip rectangles, which
 * worked here and came out blank in a real environment — and a diagram that needs a successful
 * measurement to exist at all has a failure mode where it simply is not there. The grid does the
 * geometry now: the browser has already decided where every chip is, and a connector is a cell
 * between two of them rather than a drawing on top of them. Nothing to measure, nothing to observe,
 * nothing to re-measure when a font or a refresh changes a width.
 *
 * No blocked-worker badge sits on the chain either. The row above carries a Status column and a
 * Details column, and Details states the fault in Cribl's own words — so the badge was a third place
 * saying what two columns already said. The per-worker signal is not lost: it still escalates the
 * step health the chips are coloured by, via `applyWorkerAlert`.
 */
function FlowChain({ prefix, branches, suffix, nodesById, routesNode, unit }: {
  prefix: FlowStep[];
  branches: ChainBranch[];
  suffix: FlowStep[];
  nodesById: Map<string, GraphNode>;
  routesNode: GraphNode | undefined;
  unit: 'events' | 'bytes';
}) {
  /**
   * Each stage's own measured throughput.
   *
   * A `FlowStep`'s id is the graph node's id, so the figures come straight off that component and
   * are never derived here. The Routes step is the exception: its id is the literal string `routes`,
   * and the table node arrives as its own prop.
   *
   * These are the component's figures, not one rule's share of them — which is exactly why the
   * shared stages are drawn once instead of once per rule. Deriving a per-stage share would mean
   * inventing numbers Cribl never reported.
   */
  const figuresFor = (step: FlowStep) => {
    const node = step.kind === 'routes' ? routesNode : nodesById.get(step.id);
    if (!node) return undefined;
    const inValue = unit === 'events' ? node.metrics.inEvents : node.metrics.inBytes;
    const outValue = unit === 'events' ? node.metrics.outEvents : node.metrics.outBytes;
    if (inValue === undefined && outValue === undefined) return undefined;
    // A Source's OUT is not something Cribl reports — the graph mirrors its IN so downstream stages
    // have something to read, and for bytes that can land at a bare zero. Rendering that as
    // `1.38MB -> 0B, down 100%` put a fake total failure on the first chip of a healthy chain.
    if (step.kind === 'source') return { inValue: inValue ?? 0, outValue: undefined };
    return { inValue: inValue ?? 0, outValue: outValue ?? 0 };
  };

  /**
   * Where every chip goes, and the slots between them.
   *
   * Chips take the odd grid columns and connectors the even ones, so "the gap after chip k" is
   * always column 2k+2 and nothing has to be counted twice. A shared stage spans every row and sits
   * centred against them; a branch occupies its own row for as many stages as it has, which is why
   * two rules of different lengths still merge correctly — the shorter one gets a plain run of line
   * across the columns it does not reach.
   */
  const branchSpan = branches.length > 0 ? Math.max(...branches.map((b) => b.steps.length)) : 0;
  const chipColumns = prefix.length + branchSpan + suffix.length;
  const rows = Math.max(1, branches.length);
  const app = (s: FlowStep) => HEALTH_APPEARANCE[s.health];
  const cells: Cell[] = [];
  const links: Link[] = [];
  const shared = (lines: Link['lines'], key: string, columnStart: number, columnEnd: number): Link => ({
    key,
    columnStart,
    columnEnd,
    row: undefined,
    lines,
  });

  prefix.forEach((step, i) => cells.push({ key: `p${i}`, step, column: 2 * i + 1, row: undefined }));
  branches.forEach((branch, bi) => {
    // The figures that really are this rule's own. The chips cannot carry them — a branch's Pipeline
    // is drawn once per rule, but what it measured is what it carried for every rule using it — so
    // they ride the tooltip of the rule's own chips instead, where "this rule" is unambiguous.
    const extraTitle = `Carried by "${branch.label}": in ${formatMetric(branch.inValue, unit)}, out ${formatMetric(branch.outValue, unit)}.`;
    branch.steps.forEach((step, si) =>
      cells.push({ key: `b${bi}s${si}`, step, column: 2 * (prefix.length + si) + 1, row: bi + 1, extraTitle }),
    );
  });
  suffix.forEach((step, j) =>
    cells.push({ key: `s${j}`, step, column: 2 * (prefix.length + branchSpan + j) + 1, row: undefined }),
  );

  // An edge takes its colour from the component it arrives at, which is the one it is about to say
  // something about — except a merge, which takes it from the branch it leaves, so a failing rule's
  // line stays failed all the way into the stage where the rules rejoin.
  for (let i = 0; i + 1 < prefix.length; i += 1) {
    const col = 2 * i + 2;
    links.push(shared([{ key: 'l', appearance: app(prefix[i + 1]), y1: 50, y2: 50 }], `p${i}`, col, col + 1));
  }
  if (prefix.length > 0 && branches.length > 0) {
    const col = 2 * prefix.length;
    links.push(
      shared(
        branches
          .filter((b) => b.steps.length > 0)
          .map((b, bi) => ({ key: `f${bi}`, appearance: app(b.steps[0]), y1: 50, y2: rowCentre(bi, rows) })),
        'fan',
        col,
        col + 1,
      ),
    );
  }
  branches.forEach((branch, bi) => {
    for (let si = 0; si + 1 < branch.steps.length; si += 1) {
      const col = 2 * (prefix.length + si) + 2;
      links.push({
        key: `b${bi}s${si}`,
        columnStart: col,
        columnEnd: col + 1,
        row: bi + 1,
        lines: [{ key: 'l', appearance: app(branch.steps[si + 1]), y1: 50, y2: 50 }],
      });
    }
    // A branch shorter than the longest one runs a plain line across the columns it does not reach,
    // so it arrives at the merge with every other branch rather than stopping in mid-air.
    if (branch.steps.length > 0 && branch.steps.length < branchSpan) {
      const from = 2 * (prefix.length + branch.steps.length);
      const to = 2 * (prefix.length + branchSpan);
      links.push({
        key: `tail${bi}`,
        columnStart: from,
        columnEnd: to,
        row: bi + 1,
        lines: [{ key: 'l', appearance: app(branch.steps[branch.steps.length - 1]), y1: 50, y2: 50 }],
      });
    }
  });
  if (suffix.length > 0 && branches.length > 0) {
    const col = 2 * (prefix.length + branchSpan);
    links.push(
      shared(
        branches
          .filter((b) => b.steps.length > 0)
          .map((b, bi) => ({
            key: `m${bi}`,
            appearance: app(b.steps[b.steps.length - 1]),
            y1: rowCentre(bi, rows),
            y2: 50,
          })),
        'merge',
        col,
        col + 1,
      ),
    );
  }
  for (let j = 0; j + 1 < suffix.length; j += 1) {
    const col = 2 * (prefix.length + branchSpan + j) + 2;
    links.push(shared([{ key: 'l', appearance: app(suffix[j + 1]), y1: 50, y2: 50 }], `s${j}`, col, col + 1));
  }

  // Chip columns size to their own chip; the slots between them are fixed, because a connector's
  // length is a drawing decision rather than something its content asks for.
  const template = Array.from({ length: chipColumns }, () => 'max-content').join(` ${LINK_W}px `);

  return (
    <div className="flow-explorer-path-scroll">
      <div
        className="flow-explorer-path-grid"
        style={{ gridTemplateColumns: template, gridTemplateRows: `repeat(${rows}, ${ROW_H}px)`, rowGap: `${ROW_GAP}px` }}
      >
        {links.map((link) => (
          <div
            key={`link-${link.key}`}
            className="flow-explorer-path-link-cell"
            style={{ gridColumn: `${link.columnStart} / ${link.columnEnd}`, gridRow: link.row === undefined ? '1 / -1' : link.row }}
          >
            <Connector lines={link.lines} />
          </div>
        ))}
        {cells.map((cell) => (
          <div
            key={cell.key}
            className="flow-explorer-path-cell"
            style={{ gridColumn: cell.column, gridRow: cell.row === undefined ? '1 / -1' : cell.row }}
          >
            <StepChip step={cell.step} figures={cell.row === undefined ? figuresFor(cell.step) : undefined} unit={unit} extraTitle={cell.extraTitle} />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * The real stage-by-stage chain under an expanded row, with a caption pointing at whichever stage is
 * responsible for the flow's current status. No heading naming the flow: the collapsed row's own
 * Flow column shows Source -> Destination directly above this.
 *
 * When several Route rules carry one Source -> Destination pair, the chain forks where those rules
 * actually differ and rejoins where they meet again — see `splitSharedChain` and `FlowChain`. The
 * aggregate is never a real path, so it is not drawn; the combined total stays visible in the
 * collapsed row above.
 */
export function ExpandedPath({ summary, nodesById, routesNode, unit, destWorkerRows, srcWorkerRows, product = 'stream' }: ExpandedPathProps) {
  const destSeverity = workerAlertSeverity(destWorkerRows);
  const srcSeverity = workerAlertSeverity(srcWorkerRows);
  const withAlerts = (steps: FlowStep[]) => applyWorkerAlert(applyWorkerAlert(steps, 'destination', destSeverity), 'source', srcSeverity);

  if (summary.flows.length > 1) {
    const chains = summary.flows.map((flow) => ({ flow, steps: withAlerts(resolveIndividualFlowSteps(summary, flow, nodesById, routesNode)) }));
    const split = splitSharedChain(chains.map((c) => c.steps));
    const branches: ChainBranch[] = chains.map((c, i) => ({
      key: c.flow.id,
      label: c.flow.label,
      steps: split.branches[i],
      inValue: unit === 'events' ? c.flow.inEvents : c.flow.inBytes,
      outValue: unit === 'events' ? c.flow.outEvents : c.flow.outBytes,
      // The same worker-alert-escalated health the chips and caption use, never the raw
      // `flow.health` — a partially-blocked flow must not show a healthy dot beside a caption
      // saying it is degraded.
      health: worstStepHealth(c.steps, c.flow.health),
    }));
    return (
      <div className="flow-explorer-expand">
        <FlowChain
          prefix={split.prefix}
          branches={branches}
          suffix={split.suffix}
          nodesById={nodesById}
          routesNode={routesNode}
          unit={unit}
        />
        <div className="flow-explorer-individual-flows">
          {/* Named, not numbered. An ordinal only ever pointed back at a marker on the chain; the
              rule's own name is on the chip the branch starts from, so the caption ties itself to
              its branch without anything having to be counted. */}
          {chains.map((c) => (
            <Text as="p" variant="body-sm-normal" color="subtle" key={c.flow.id}>
              <span className="flow-explorer-path-branch-name">{c.flow.label}</span> {captionFor(c.steps, nodesById, product)}
            </Text>
          ))}
        </div>
      </div>
    );
  }

  const steps = withAlerts(resolveFlowSteps(summary, nodesById, routesNode));
  return (
    <div className="flow-explorer-expand">
      <FlowChain
        prefix={steps}
        branches={[]}
        suffix={[]}
        nodesById={nodesById}
        routesNode={routesNode}
        unit={unit}
      />
      <Text as="p" variant="body-sm-normal" color="subtle">
        {captionFor(steps, nodesById, product)}
      </Text>
    </div>
  );
}
