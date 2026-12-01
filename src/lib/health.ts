import { WORKER_NOUN } from './productTerms';
import { STATUS_SEVERITY } from './componentStatus';
import type { GraphNode, GroupProductFilter, HealthStatus, StatusFilter } from './types';

// Maps the five-state model onto Capra's semantic appearance vocabulary, so every status pill,
// badge and dot in the app draws from the same design-token-backed palette rather than a
// hand-rolled one. See CLAUDE.md's "Component status model" for what each state means.
// green = good/success, orange = degraded/warning, red = failed/danger, blue = idle/info,
// grey = inert/neutral.

export const HEALTH_APPEARANCE: Record<HealthStatus, 'success' | 'warning' | 'danger' | 'default' | 'info'> = {
  good: 'success',
  degraded: 'warning',
  failed: 'danger',
  idle: 'info',
  inert: 'default',
};

/** Worst-to-best ranking, shared so every "pick the worse of two statuses" call site agrees on one
 *  ordering instead of several identical-but-separately-declared copies. Re-exported from
 *  `lib/componentStatus.ts` rather than declared twice — the Routes rollup and the flow-level
 *  rollups must not be able to drift apart on what counts as worse.
 *
 *  `inert` ranks lowest deliberately: a component that is switched off or wired to nothing is
 *  reporting a configuration fact, not a fault, and must not out-rank one that is genuinely idle. */
export const HEALTH_RANK = STATUS_SEVERITY;

/** The more severe of two statuses, by `HEALTH_RANK`. */
export function worseOf(a: HealthStatus, b: HealthStatus): HealthStatus {
  return HEALTH_RANK[b] > HEALTH_RANK[a] ? b : a;
}

// One label per status, used everywhere a status is named — on canvas cards, rule rows, the
// drawer, and the top-bar filter alike. Used to read "Receiving, not sending" here while the
// status filter said "Blocked" for the same state — two names for one thing, confusing right in
// the middle of the troubleshooting flow this app exists for. Now the same word everywhere; the
// fuller explanation lives in `explainHealth()` below instead of competing as a second label.
export const HEALTH_LABEL: Record<HealthStatus, string> = {
  good: 'Healthy',
  degraded: 'Degraded',
  failed: 'Failed',
  idle: 'Idle',
  // Covers both halves of `inert` — switched off, or switched on but connected to nothing. "Not in
  // use" says the operative thing for either without claiming which, where "Disabled" would be
  // wrong for the unwired case and "No data" (the old label) described a symptom rather than a
  // cause.
  inert: 'Not in use',
};

/**
 * `'all'` always matches. `'enabled'` is config-level and ignores `health` entirely, checking only
 * `disabled` (a caller with no real disabled-ness signal of its own — a synthetic row, say — should
 * pass `false`, which reads as "enabled").
 *
 * `'active'` means "has something to show": anything except `inert`. Both `idle` and the two fault
 * states count. Idle is the case this was originally widened for — a Source resting between
 * scheduled runs is working correctly and must not be hidden by the default filter — and the fault
 * states obviously belong in any view of what is live. Only `inert` is filtered out, which is
 * exactly right now that `inert` means "switched off, or wired to nothing" rather than the old
 * "no data, cause unknown".
 *
 * `'unhealthy'` matches `failed` and `degraded`. There is deliberately no standalone "Degraded"
 * button in the top bar — a partial failure and a total one are both things worth finding, and
 * splitting them would make the more common case easier to miss.
 *
 * The `'nodata'` *filter id* is retained as the identifier for the last button so existing Saved
 * Views and shared URLs keep working; it now matches `inert`, and `PageHeader` labels it
 * accordingly.
 */
export function matchesStatusFilter(health: HealthStatus, filter: StatusFilter, disabled?: boolean): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'enabled':
      return !disabled;
    case 'active':
      return health !== 'inert';
    case 'unhealthy':
      return health === 'failed' || health === 'degraded';
    case 'nodata':
      return health === 'inert';
  }
}

/** "2 hours", "35 minutes", "3 days" — a rounded, human duration for the cadence sentences below.
 *  Deliberately coarse: every figure it describes is itself approximate (an average cron interval,
 *  or a median measured at 15-minute resolution), so false precision would overstate what's known. */
function humanDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 90) return `${Math.max(1, minutes)} minute${minutes === 1 ? '' : 's'}`;
  const hours = Math.round(ms / 3_600_000);
  if (hours < 36) return `${hours} hour${hours === 1 ? '' : 's'}`;
  const days = Math.round(ms / 86_400_000);
  return `${days} day${days === 1 ? '' : 's'}`;
}

/**
 * Explains an `idle` or cadence-driven `degraded` Source in plain language, or `undefined` when
 * this node's status has nothing to do with a cadence.
 *
 * Says where the cadence came from, because that changes how much the reader should trust it: a
 * *declared* one is read straight from the Source's own schedule, while a *learned* one is
 * inferred from how its data has actually been arriving — which is the only thing available for a
 * Source that Cribl treats as streaming but that really receives in bursts, like a directory
 * being monitored for a nightly file drop.
 */
function explainCadence(node: GraphNode): string | undefined {
  const cadence = node.cadence;
  if (!cadence || cadence.kind === 'none' || cadence.kind === 'continuous') return undefined;

  const learned = cadence.kind === 'learned';
  const every = cadence.intervalMs === undefined ? undefined : humanDuration(cadence.intervalMs);
  const rhythm = every === undefined ? '' : learned ? ` It usually receives data about every ${every}.` : ` It runs about every ${every}.`;
  const since = cadence.lastArrivalAt === undefined ? undefined : humanDuration(Date.now() - cadence.lastArrivalAt);

  if (node.health === 'degraded' && cadence.overdue) {
    const gap = since === undefined ? 'No data has arrived within the available history' : `The last data arrived about ${since} ago`;
    return `${gap}, which is well past this source's expected schedule.${rhythm} Worth checking whether it is still running.`;
  }

  if (node.health !== 'idle') return undefined;

  // The honest "we genuinely cannot tell" case: metrics don't retain long enough to distinguish a
  // healthy long-cycle Source from a broken one, so it must not be presented as either.
  if (!cadence.verifiable) {
    return `This source runs on a schedule longer than the available metrics history, so whether it is on time can't be confirmed here.${rhythm}`;
  }

  const collected = since === undefined ? 'It has no recorded data in the selected range' : `It last received data about ${since} ago`;
  return `No data in the selected time range is expected here — this source runs on a schedule rather than receiving continuously.${rhythm} ${collected}.`;
}

/**
 * A one-sentence, honest explanation of why a node was assigned its status, for the detail
 * drawer. Only draws on signals we actually have (volume in/out, disabled state, real per-worker
 * status) — never invents a specific cause we can't back up, like a connector error message we
 * don't receive from the status API. `product` (default `'stream'`) picks "Worker"/"Node" for the
 * two sentences that name the real per-process signal — this node's own real product, not
 * necessarily the top bar's current toggle (a caller under "All Worker Groups" needs the
 * *specific* node's own product, see e.g. `FlowExplorer/ExpandedPath.tsx`'s own resolution).
 */
export function explainHealth(node: GraphNode, product: GroupProductFilter = 'stream'): string | undefined {
  if (node.health === 'good') return undefined;
  if (node.disabled) return 'This component is disabled and not currently processing events.';

  // Cadence-derived states are explained before anything else, because the generic wording below
  // would be actively wrong for them: "no events observed" reads as a fault, and for a Source
  // resting between scheduled runs it is the opposite of one.
  const cadenceNote = explainCadence(node);
  if (cadenceNote) return cadenceNote;

  const processNoun = `${WORKER_NOUN[product]} processes`;

  // The Routes card carries no status of its own — each rule does, on its own row — so there is
  // nothing about the card as a whole to explain.
  if (node.kind === 'routes') return undefined;

  const isPipelineRole = node.kind === 'pipeline' || node.kind === 'prePipeline' || node.kind === 'postPipeline';

  switch (node.health) {
    case 'inert':
      return 'No events have been observed here in the selected time range.';
    case 'failed':
      switch (node.kind) {
        case 'source':
          return 'Events are arriving from this Source but are not reaching Routes — check whether its pre-processing pipeline may be dropping them.';
        case 'destination':
        case 'outputRouter':
          return 'Events are arriving for this Destination but none are being sent — check its connectivity or configuration in Cribl.';
        default:
          return 'Events are entering this component but none are leaving it.';
      }
    case 'degraded':
      // A Pipeline's only failure signal is `pipe.err_events`; still forwarding, so orange.
      if (isPipelineRole) return 'This Pipeline is still forwarding events, but it has also thrown processing errors in the selected time range — see Processing Errors below.';
      return `Some, but not all, ${processNoun} report this Destination as blocked — see the per-worker detail below.`;
    default:
      return undefined;
  }
}
