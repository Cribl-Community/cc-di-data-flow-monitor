/**
 * One explanation of a flow's status, shared by everything that has to state one.
 *
 * Flow Explorer says what a flow is doing in two places — the row's own Status and Details columns,
 * and the caption under its expanded chain — and those two must not be able to disagree. So "which
 * step is the worst", "which step is to blame" and "how to word it" live here once, rather than
 * being written twice and drifting. Moved out of `ExpandedPath.tsx` unchanged when the row grew
 * those columns; that component still owns the drawing, this module owns the wording.
 */
import type { EvidenceTier, GraphNode, GroupProductFilter, HealthStatus } from '../../lib/types';
import { HEALTH_LABEL, HEALTH_RANK, explainHealth } from '../../lib/health';
import { withWorkerAlert, type WorkerAlertSeverity } from '../../hooks/useDestinationWorkerAlerts';
import type { FlowStep } from './resolveFlowSteps';
import type { WorkerStatusRow } from '../../api/workers';

/** Folds the real per-worker blocked signal into just one step's own displayed health — every
 *  other step is untouched, since this signal is specific to the one component (Source or
 *  Destination) it was fetched for, not the whole chain. Routes and Pipelines have no equivalent
 *  per-worker connector status in Cribl's API, so there's no third `kind` this ever applies to. */
export function applyWorkerAlert(steps: FlowStep[], kind: 'source' | 'destination', severity: WorkerAlertSeverity): FlowStep[] {
  if (severity === 'none') return steps;
  return steps.map((step) => (step.kind === kind ? { ...step, health: withWorkerAlert(step.health, severity) } : step));
}

/** The single worst-health step in a chain — the one `captionFor` explains and the one an
 *  individual flow's own status dot should agree with (see `worstStepHealth` below). Pulled out
 *  on its own so there's exactly one definition of "worst" for a chain, not two that can drift
 *  apart — which is exactly how the status-dot/caption mismatch this replaces happened: the dot
 *  read `flow.health` (raw, un-escalated) while this reduce, driving the caption, read the real
 *  per-worker-escalated steps. */
function worstStep(steps: FlowStep[]): FlowStep | undefined {
  if (steps.length === 0) return undefined;
  return steps.reduce((a, b) => (HEALTH_RANK[b.health] > HEALTH_RANK[a.health] ? b : a));
}

/** The health an individual flow's own status dot should show — the worst step in its (already
 *  worker-alert-escalated) chain, falling back to the flow's own raw health only when the chain
 *  resolved to no steps at all (shouldn't happen in practice, but keeps this total). */
export function worstStepHealth(steps: FlowStep[], fallback: HealthStatus): HealthStatus {
  return worstStep(steps)?.health ?? fallback;
}

/**
 * A real, one-sentence explanation of the worst step in the chain — reuses `explainHealth`
 * (already proven in the node detail drawer) for any step backed by a real `GraphNode`
 * (Source/Pipeline/Destination); the synthetic "Routes" step isn't one (it represents just the
 * specific rule(s) feeding *this* flow, not the whole Routes table `explainHealth`'s own
 * routes-shaped branch would describe), so it gets a short bespoke message instead.
 */
export function captionFor(steps: FlowStep[], nodesById: Map<string, GraphNode>, product: GroupProductFilter = 'stream'): string {
  const worst = worstStep(steps);
  if (!worst) return 'No data available for this flow.';
  if (worst.health === 'good') return 'This flow is healthy end to end.';

  // A route step only ever says whether the rule is carrying anything — it never takes a failure
  // from what it dispatches to — so it can only be the worst step when nothing else is worse.
  if (worst.id === 'routes') {
    return worst.health === 'inert'
      ? `"${worst.label}" is disabled, or listed after a final catch-all rule, so it carries nothing.`
      : `"${worst.label}" has carried no events for this flow in the selected time range.`;
  }

  const realNode = nodesById.get(worst.id);
  const explanation = realNode && explainHealth(realNode, product);
  return explanation ? `"${worst.label}" — ${explanation}` : `"${worst.label}" is ${HEALTH_LABEL[worst.health].toLowerCase()}.`;
}

/** A real connector error Cribl itself reported for one end of this flow, already attributed to the
 *  component it belongs to. `message` is Cribl's own stable summary ("connection error"); `detail` is
 *  the underlying failure text ("connect ECONNREFUSED 127.0.0.1:9997") — see `WorkerErrorInfo`. */
export interface FlowRealError {
  label: string;
  message: string;
  detail?: string;
}

/**
 * The first real error on a component's per-worker rows, preferring a worker Cribl reports as `Red`.
 *
 * One error rather than all of them: at one line per flow there is room for what went wrong, not for
 * how many workers agree it went wrong — the drawer's own per-worker table is where that belongs.
 */
export function firstWorkerError(rows: WorkerStatusRow[] | undefined): { message: string; detail?: string } | undefined {
  if (!rows) return undefined;
  return (rows.find((row) => row.health === 'Red' && row.error) ?? rows.find((row) => row.error))?.error;
}

export interface FlowStatusSummary {
  /** The Status column: one word for the state, nothing else. */
  status: string;
  /** The Details column: what is wrong, for a row that has something wrong. Empty otherwise — see
   *  `describeFlowStatus`. */
  detail: string;
  /** The full sentence, carried as the Details cell's tooltip so a clipped line is still readable
   *  and a healthy row can still be interrogated. */
  title: string;
}

/**
 * What a row's Status and Details columns say.
 *
 * The *category* comes from `displayHealth` — the exact value that row's own status dot shows —
 * rather than being re-derived here, so the column and the dot cannot contradict each other. The
 * chain is consulted only for which component to name.
 *
 * The state and the explanation are deliberately separate values, for two adjacent columns: Status
 * says only what the flow is ("Error", "Warning", "Processing", "Idle") so the column can be read
 * straight down at a glance, and Details carries the sentence naming the component at fault. A
 * healthy flow has no fault to report, so its Details is empty rather than padded with reassurance —
 * the column exists to make the few rows with something to say stand out.
 */
/**
 * What a quiet row's Details cell says, and why it is worth a column at all.
 *
 * "Idle" used to be the end of the sentence: a row with no traffic said nothing further, whether the
 * pair had been observed minutes outside the selected window or had never been seen carrying
 * anything at all. Those are very different things to an operator — the first is a quiet window, the
 * second is config we have no evidence for — and they rendered identically. See `EvidenceTier`.
 */
const EVIDENCE_DETAIL: Record<EvidenceTier, string> = {
  measured: '',
  attributed: 'No traffic in this time range',
  configured: 'No traffic observed — path derived from config',
};

const EVIDENCE_TITLE: Record<EvidenceTier, string> = {
  measured: '',
  attributed:
    'Cribl has reported this Source feeding this rule within the retained metrics window, but not in the time range selected above. The path is observed fact; this window is simply quiet.',
  configured:
    'No metrics evidence for this pair at any horizon. The path shown is read from configuration — the Route filter matched against this Source, or an explicit QuickConnect connection — not from observed traffic.',
};

export function describeFlowStatus(
  displayHealth: HealthStatus,
  steps: FlowStep[],
  nodesById: Map<string, GraphNode>,
  product: GroupProductFilter = 'stream',
  realError?: FlowRealError,
  evidence?: EvidenceTier,
): FlowStatusSummary {
  const explanation = captionFor(steps, nodesById, product);
  if (displayHealth === 'failed' || displayHealth === 'degraded') {
    const status = displayHealth === 'failed' ? 'Error' : 'Warning';
    // Cribl's own words win over ours. `explainHealth` can only describe the *shape* of a failure
    // ("events are arriving but none are being sent"); when Cribl has actually said why — "connection
    // error: connect ECONNREFUSED 127.0.0.1:9997" — that is the line an operator can act on, and the
    // derived sentence moves into the tooltip behind it rather than being dropped.
    if (realError) {
      // No component name on the visible line. The Flow column on the same row already names both
      // ends, and in a 280px cell those characters pushed the part that actually matters — the
      // address that refused the connection — past the ellipsis. The tooltip still attributes it,
      // since *which* end reported the error is the one thing a name settles.
      const line = `${realError.message}${realError.detail ? `: ${realError.detail}` : ''}`;
      // Message and detail are joined here, unlike `WorkerAlertBadge`/`NodeDetailPanel`, which
      // deliberately render them as two lines: a table row has one line to give, and the cell clips
      // rather than wrapping. The tooltip keeps them apart, and keeps the derived explanation
      // underneath.
      return {
        status,
        detail: line,
        title: `${realError.label} — ${realError.message}\n${realError.detail ?? ''}\n\n${explanation}`.replace(/\n{3,}/g, '\n\n'),
      };
    }
    return { status, detail: explanation, title: explanation };
  }
  // A failing row's Details cell belongs to the failure — the evidence tier only gets the cell when
  // there is nothing more urgent to say in it.
  const tier = evidence ?? 'measured';
  return {
    status: displayHealth === 'good' ? 'Processing' : 'Idle',
    detail: EVIDENCE_DETAIL[tier],
    title: EVIDENCE_TITLE[tier] ? `${EVIDENCE_TITLE[tier]}\n\n${explanation}` : explanation,
  };
}
