/**
 * The one rule that decides what colour any component shows, in any view.
 *
 * See CLAUDE.md's "Component status model" for the agreed specification this implements — it was
 * settled in full before any of this was written, and this file follows it rather than the reverse.
 * The short version:
 *
 *   Grey  `inert`     cannot process data as configured — disabled, or not wired into a flow
 *   Blue  `idle`      enabled, wired, no data this window, no failures
 *   Green `good`      enabled, wired, data this window, no failures
 *   Orange`degraded`  failures present AND at least one success
 *   Red   `failed`    failures present AND zero successes
 *
 * Decision order is Grey → Red → Orange → Green → Blue, so a component that has been failing says so
 * even while it happens to be moving data.
 *
 * The orange/red split is a single question — *were there any successes?* — not two separate rules.
 * A success counts whether it's evidenced by a unit count (Workers not erroring, runs that
 * completed) or by data volume proving one must have occurred. That is what keeps "some, but not
 * all, Workers blocked" as orange: the non-blocked Workers are the successes.
 *
 * Deliberately pure and free of any Cribl shape. Each component kind computes its own
 * `StatusInputs` from whatever signal it actually has (see `lib/componentStatusInputs.ts`), which is
 * where the awkwardness lives — a Collector can count runs, a Destination can only count Workers,
 * and a push Source has no count at all, just a flag.
 */

import type { FailureTier, HealthStatus } from './types';

export type { FailureTier };

export interface StatusInputs {
  /** Turned on in Cribl's own config. */
  enabled: boolean;
  /**
   * Wired into a flow — a Source that sends somewhere, a Destination something dispatches to, a
   * Pipeline something reaches. Deliberately a *topology* fact, not a network one: an enabled
   * component connected to nothing can never process data, which makes it inert in the same way a
   * disabled one is, and grey covers both.
   */
  wired: boolean;
  failures: FailureTier;
  /**
   * Whether anything succeeded this window — by unit count or by data volume, whichever the kind
   * can evidence. This is the whole orange/red distinction.
   */
  anySuccess: boolean;
  /** Real volume observed this window: `in` for a Source, `out` for anything that forwards. Drives
   *  the green/blue split when there are no failures. */
  hasData: boolean;
}

/**
 * Applies the decision order. Total function: every combination of inputs resolves.
 *
 * Note `failures: 'unknown'` behaves as "no failures known" rather than as a fault — the model never
 * infers a problem from absence, only from positive evidence. That is what puts a Collector between
 * runs, and one whose failures have aged out of the TTL, in the same place: blue.
 */
export function deriveComponentStatus(inputs: StatusInputs): HealthStatus {
  if (!inputs.enabled || !inputs.wired) return 'inert';

  if (inputs.failures === 'partial' || inputs.failures === 'total') {
    return inputs.anySuccess ? 'degraded' : 'failed';
  }

  return inputs.hasData ? 'good' : 'idle';
}

/**
 * The failure tier for anything that forwards events onward — Pipelines, Destinations, Output
 * Routers.
 *
 * `in > 0 && out == 0` is a total failure regardless of what the per-unit count says, and that
 * override is the point of this function. A Destination receiving 100K and delivering none, with
 * only one of three Workers reporting an error, is red rather than orange: for a forwarding
 * component success is measured in delivered data, not in Workers that merely aren't complaining.
 * Without this the app would lose "receiving but not sending" — its clearest existing signal, and
 * one derived from volume rather than from any error flag.
 */
export function forwardingFailureTier(opts: {
  inEvents: number;
  outEvents: number;
  /** Units (Workers) observed failing; `undefined` when this kind has no count. */
  failedUnits?: number;
  /** Total units observed; `undefined` when this kind has no count. */
  totalUnits?: number;
  /**
   * Events this component reported as errors — a Pipeline's `pipe.err_events`. Any at all is a
   * failure; whether it reads orange or red is then the usual question of whether anything was
   * still forwarded, which the caller answers through `anySuccess`.
   */
  errorEvents?: number;
}): FailureTier {
  const { inEvents, outEvents, failedUnits, totalUnits, errorEvents } = opts;

  // The override. Events went in and none came out, so every attempt to forward them failed —
  // whatever the unit count claims.
  if (inEvents > 0 && outEvents <= 0) return 'total';

  const unitTier: FailureTier =
    failedUnits === undefined || totalUnits === undefined || totalUnits <= 0
      ? 'unknown'
      : failedUnits <= 0
        ? 'none'
        : failedUnits >= totalUnits
          ? 'total'
          : 'partial';

  // Errors raise a clean or unmeasured reading to a partial failure, and never lower a worse one.
  if ((errorEvents ?? 0) > 0 && (unitTier === 'none' || unitTier === 'unknown')) return 'partial';
  return unitTier;
}

/** The failure tier for anything counted in discrete attempts — a Collector's runs. */
export function countedFailureTier(failedUnits: number, totalUnits: number): FailureTier {
  if (totalUnits <= 0) return 'unknown';
  if (failedUnits <= 0) return 'none';
  return failedUnits >= totalUnits ? 'total' : 'partial';
}

/**
 * The failure tier for a component whose only signal is Cribl's own health flag — push and
 * streaming Sources, which have no notion of a discrete attempt to count.
 *
 * Yellow maps to `partial` and Red to `total` as severity statements, not ratios. One consequence
 * is recorded in CLAUDE.md and is deliberate rather than overlooked: a Source carrying a Yellow
 * warning with no traffic in the window has failures and no successes, so it reads red. That is
 * faithful to the agreed table, and arguably right — a Source with a listener error and zero events
 * really is broken — but it is harsher than a count-based kind would be in the same position.
 */
export function flagFailureTier(flag: 'Green' | 'Yellow' | 'Red' | 'Unknown' | undefined): FailureTier {
  switch (flag) {
    case 'Green':
      return 'none';
    case 'Yellow':
      return 'partial';
    case 'Red':
      return 'total';
    default:
      return 'unknown';
  }
}

/**
 * A Route rule's own status — and endRoute's, which is treated as one more rule.
 *
 * Deliberately never inherited from what the rule dispatches to. A rule has no failure signal of
 * its own, and painting it with its Destination's colour made one fault appear twice along a path
 * — a red rule, a green Pipeline, then the same red again at the Destination — which reads as two
 * problems rather than one. The colour belongs to the component actually experiencing the issue, so
 * a rule only ever says whether it is carrying anything: grey if it cannot (disabled, or listed
 * after an enabled `final` catch-all that no event can get past), green if it carried events this
 * window, blue if it could have but didn't.
 */
export function deriveRouteStatus(opts: {
  disabled: boolean;
  /** Proven from config alone that no event can ever reach it — see `unreachableRouteIds`. */
  unreachable: boolean;
  /** Events this rule actually carried this window, after FINAL cascading. */
  carriedEvents: number;
}): HealthStatus {
  if (opts.disabled || opts.unreachable) return 'inert';
  return opts.carriedEvents > 0 ? 'good' : 'idle';
}

/**
 * True when this filter is Cribl's own convention for "match every event" — an absent filter, or
 * the literal string `"true"`. Deliberately a plain string check, not real expression evaluation —
 * this app has never evaluated Cribl's JS-like filter syntax. An unusual-but-equivalent expression
 * (`"1==1"`) simply isn't recognised, which can only fail to prove a rule unreachable, never wrongly
 * prove it — the safe direction to miss in.
 */
export function isUnconditionalMatchFilter(filter: string | undefined): boolean {
  return !filter || filter.trim() === 'true';
}

/**
 * Which rules in one route table no event can ever reach, and whether endRoute is one of them.
 *
 * Rules are evaluated top-down; once an enabled rule is both `final` and matches unconditionally,
 * nothing survives past it, so every rule listed after it — and the fallthrough — is dead from
 * config alone. A disabled rule neither triggers this nor is affected by it.
 */
export function unreachableRouteIds(
  rules: readonly { id: string; disabled?: boolean; final?: boolean; filter?: string }[],
): { ruleIds: Set<string>; endRouteUnreachable: boolean } {
  const ruleIds = new Set<string>();
  let blocked = false;
  for (const rule of rules) {
    if (blocked) ruleIds.add(rule.id);
    if (!rule.disabled && rule.final && isUnconditionalMatchFilter(rule.filter)) blocked = true;
  }
  return { ruleIds, endRouteUnreachable: blocked };
}

/**
 * Worst-first ranking, used where several components' statuses collapse into one — a flow taking
 * the worst of its chain, an Output Router taking the worst of its targets.
 *
 * `inert` ranks lowest on purpose: something switched off is showing a configuration fact, not a
 * fault, and shouldn't outrank a component that is genuinely idle.
 */
export const STATUS_SEVERITY: Record<HealthStatus, number> = {
  failed: 4,
  degraded: 3,
  good: 2,
  idle: 1,
  inert: 0,
};

/** The worse of two statuses by `STATUS_SEVERITY`. */
export function worseStatus(a: HealthStatus, b: HealthStatus): HealthStatus {
  return STATUS_SEVERITY[b] > STATUS_SEVERITY[a] ? b : a;
}

/**
 * Marks every node that participates in at least one edge as wired, in place.
 *
 * Run as a post-pass by both graph builders once their edges exist. Reading the edges rather than
 * re-deriving wiring from config per node kind means this can never disagree with what the canvas
 * actually draws — if nothing connects to a card, that card is inert, and the diagram shows exactly
 * why.
 *
 * Routes are exempt: a Routes node is a table rather than a participant, and on a group whose every
 * rule is disabled it would otherwise mark itself inert and take the whole lane's colour with it.
 */
export function markWiredNodes(
  nodes: Iterable<{ id: string; kind: string; wired?: boolean }>,
  edges: Iterable<{ fromId: string; toId: string }>,
): void {
  const connected = new Set<string>();
  for (const e of edges) {
    connected.add(e.fromId);
    connected.add(e.toId);
  }
  for (const n of nodes) n.wired = n.kind === 'routes' || connected.has(n.id);
}
