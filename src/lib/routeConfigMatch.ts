/**
 * What the Route config alone says about where one Source's data goes.
 *
 * Every view answers "which rule carries this Source?" from live attribution — Cribl's
 * `route.in_events` split by route and input. That is exact while data is flowing and says nothing
 * at all in a window where the Source was quiet, which is precisely when a reader most wants the
 * wiring. Before this module, two views filled that silence by concluding the traffic must be
 * unrouted and drawing it to endRoute: a Source wired through a named rule appeared to fall through
 * to the default output, contradicting the same app's own canvas one lane over.
 *
 * This is the fallback: attribution first, config second, and never an inference from silence.
 *
 * It does **not** evaluate Cribl's filter expressions, which this app has never done and doesn't
 * start doing here. It recognises one idiom — a filter comparing `__inputId` against string
 * literals, which is what Cribl itself writes when a rule is bound to specific Sources — and treats
 * everything else as "can't tell". Two separate questions follow from that, and conflating them is
 * how a fallback like this goes wrong:
 *
 *   - **possible**: could this rule match this Source at all? Anything unrecognised is possible,
 *     because a filter we can't read might match anything. Only a filter that names other Sources
 *     and not this one is a definite no.
 *   - **definite**: does this rule certainly claim *every* event from this Source? Only an
 *     unconditional filter, or a filter that is exactly the `__inputId` comparison and nothing else.
 *     `__inputId=='x' && sourcetype=='y'` is possible but never definite — it claims some of that
 *     Source's events, so events can still reach rules below it.
 *
 * Only a *definite* match on a `final` rule stops the walk, which is what keeps the endRoute answer
 * honest: the fallthrough is ruled out when config proves something above it claims everything, and
 * left open when the config can't prove it.
 */

import { isUnconditionalMatchFilter } from './componentStatus';

/** The fields this module needs from a Route rule — a structural subset of Cribl's own rule shape,
 *  so both graph builders and the canvases can pass their own rule objects unchanged. */
export interface ConfigRule {
  id: string;
  filter?: string;
  final?: boolean;
  disabled?: boolean;
  /** The Pipeline this rule dispatches to. Only the config trace reads it, to tell which trace a
   *  `chain` edge belongs to — a chain is owned by the rule whose own Pipeline chains. */
  pipeline?: string;
}

export interface RuleMatch {
  /** Could match: `false` only when config proves it cannot. */
  possible: boolean;
  /** Certainly claims every event from this Source. */
  definite: boolean;
  /**
   * The filter could not be read at all, so `possible` is a shrug rather than a finding.
   *
   * A content-based filter (`sourcetype=='x'`, a field test, anything with no `__inputId` or
   * `__collectible.collectorId` in it) tells config nothing about *which Source* feeds the rule —
   * only the events themselves could say, and config parsing never sees events. That used to come
   * back as `possible: true` for every Source, which is indistinguishable from a real finding and
   * produced the worst artefact available: a fan of confident-looking edges from every Source to
   * one rule, each of them probably false.
   *
   * Callers must not draw a Source -> rule relationship on this. "I cannot tell which Source feeds
   * this rule" is a more useful thing to show than twenty-one lines that are each likely wrong.
   */
  unresolved: boolean;
}

/** Every single- or double-quoted string literal in a filter expression. */
function stringLiterals(filter: string): string[] {
  const literals: string[] = [];
  const re = /'([^']*)'|"([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(filter)) !== null) literals.push(m[1] ?? m[2] ?? '');
  return literals;
}

/**
 * Cribl's own field for "which Collector produced this event". A Collector's canonical Source key
 * is `collection:<collectorId>` (see `collectors.ts`), so a rule bound to a Collector is written
 * against the bare id — `__collectible.collectorId=='rest_input2'` — not against `__inputId`.
 *
 * This matters beyond reading one more idiom: such a filter can only ever match Collector traffic,
 * so for a push Source it is a definite *no*. Before this, it contained no `__inputId` and was
 * therefore treated as unreadable — which made one Collector-bound rule a possible carrier of every
 * Source in the deployment (22 of them in the test org), fanning out edges that config proves
 * cannot exist.
 */
const COLLECTOR_FIELD = '__collectible.collectorId';

/** The Collector id a `collection:` Source key refers to — `undefined` for any other Source. */
function collectorIdOf(inputKey: string): string | undefined {
  return inputKey.startsWith('collection:') ? inputKey.slice('collection:'.length) : undefined;
}

/** Whether the whole filter is exactly one equality between `__collectible.collectorId` and this
 *  Collector's id — the Collector twin of `isWholeFilterInputIdEquality` below, and the only shape
 *  that can claim a Collector outright. */
function isWholeFilterCollectorEquality(filter: string, collectorId: string): boolean {
  const m = /^\s*__collectible\.collectorId\s*===?\s*(?:'([^']*)'|"([^"]*)")\s*$/.exec(filter);
  if (!m) return false;
  return (m[1] ?? m[2]) === collectorId;
}

/**
 * Whether the whole filter is exactly one equality between `__inputId` and a string literal —
 * `__inputId=='datagen:apache_error'`, in either quote style, with or without spaces and with `==`
 * or `===`. That exact shape is the only one that can claim a Source outright, because there is no
 * other condition left to narrow it.
 */
function isWholeFilterInputIdEquality(filter: string, inputKey: string): boolean {
  const m = /^\s*__inputId\s*===?\s*(?:'([^']*)'|"([^"]*)")\s*$/.exec(filter);
  if (!m) return false;
  return (m[1] ?? m[2]) === inputKey;
}

/**
 * What config alone can say about this rule and this Source. `inputKey` is Cribl's own metrics/
 * filter shape for a Source, `${type}:${id}` — e.g. `datagen:apache_error`.
 */
export function classifyRuleForSource(filter: string | undefined, inputKey: string): RuleMatch {
  if (isUnconditionalMatchFilter(filter)) return { possible: true, definite: true, unresolved: false };
  const text = filter!;
  // A Collector-bound filter is read before the unreadable fallback below: it is a real idiom that
  // config can resolve exactly, and treating it as unreadable is what made it match everything.
  if (!text.includes('__inputId') && text.includes(COLLECTOR_FIELD)) {
    const collectorId = collectorIdOf(inputKey);
    const literals = stringLiterals(text);
    // Negation inverts the meaning the same way it does for `__inputId`, and is detected the same
    // textually-cautious way: anything ambiguous stays possible rather than claiming to know.
    const negated = /__collectible\.collectorId\s*!==?/.test(text) || /!\s*\(/.test(text);
    if (negated) return { possible: collectorId === undefined || !literals.includes(collectorId), definite: false, unresolved: false };
    // A push Source has no `__collectible` fields at all, so an equality against one cannot match it.
    if (collectorId === undefined) return { possible: false, definite: false, unresolved: false };
    if (!literals.includes(collectorId)) return { possible: false, definite: false, unresolved: false };
    return { possible: true, definite: isWholeFilterCollectorEquality(text, collectorId), unresolved: false };
  }
  // Content-based: nothing in this filter names a Source, so config cannot attribute it. See
  // `RuleMatch.unresolved` — `possible` stays true so nothing is wrongly ruled *out*, but callers
  // read `unresolved` and decline to draw an edge on it.
  if (!text.includes('__inputId')) return { possible: true, definite: false, unresolved: true };

  const literals = stringLiterals(text);
  // Names `__inputId` but compares it against something this parser cannot evaluate (a variable, a
  // computed expression). Same shrug as above, for the same reason.
  if (literals.length === 0) return { possible: true, definite: false, unresolved: true };

  const namesThisSource = literals.includes(inputKey);
  // A negated comparison inverts what naming a Source means: `__inputId!='x'` matches everything
  // except x. Detected textually rather than parsed, so anything ambiguous stays "possible".
  const negated = /__inputId\s*!==?/.test(text) || /!\s*\(/.test(text);

  if (negated) return { possible: !namesThisSource, definite: false, unresolved: false };
  if (!namesThisSource) return { possible: false, definite: false, unresolved: false }; // names other Sources, not this one.
  return { possible: true, definite: isWholeFilterInputIdEquality(text, inputKey), unresolved: false };
}

/** A key no configured Source can ever have. `unresolved` is decided from the filter text
 *  before any key is compared, so this is only here to satisfy the signature. */
const NO_SUCH_SOURCE_KEY = '__no_such_source__';

/**
 * True when config cannot tell which Sources feed this rule — a content-based filter.
 *
 * Source-independent by construction: `unresolved` is decided from the filter text alone, before
 * any Source key is compared, so the key passed here is a placeholder that cannot match anything.
 */
export function isSourceUnresolvedFilter(filter: string | undefined): boolean {
  return classifyRuleForSource(filter, NO_SUCH_SOURCE_KEY).unresolved;
}

export interface ConfigRoutePaths {
  /** Rules that could carry this Source, in evaluation order. Never includes a rule whose filter
   *  could not be read — see `unresolvedRuleIds`. */
  ruleIds: string[];
  /** Rules that might carry this Source but whose filter names no Source at all, so config cannot
   *  say. Reported separately precisely so callers draw nothing for them. See `RuleMatch.unresolved`. */
  unresolvedRuleIds: string[];
  /** Whether events could still reach the end of the table and fall through to the default output —
   *  false once a `final` rule definitely claims this Source. */
  reachesEndRoute: boolean;
}

/**
 * Walks one route table the way Cribl does — top down, a definite `final` match consuming the
 * Source — and reports which rules could carry it and whether anything is left for endRoute.
 *
 * Disabled rules are skipped entirely: they never participate in dispatch, so they neither carry
 * events nor claim them away from the rules below.
 */
export function configRoutePathsForSource(rules: readonly ConfigRule[], inputKey: string): ConfigRoutePaths {
  const ruleIds: string[] = [];
  const unresolvedRuleIds: string[] = [];
  for (const rule of rules) {
    if (rule.disabled) continue;
    const match = classifyRuleForSource(rule.filter, inputKey);
    if (!match.possible) continue;
    // An unreadable filter is recorded, never walked into. It cannot be `definite`, so it never
    // ends the walk either — the path below it stays open, which is this app's stance everywhere
    // else when evidence runs out.
    if (match.unresolved) {
      unresolvedRuleIds.push(rule.id);
      continue;
    }
    ruleIds.push(rule.id);
    // Only a certain match on a `final` rule ends the walk. A merely possible one leaves both
    // branches open: this rule might carry it, and so might everything below.
    if (rule.final && match.definite) return { ruleIds, unresolvedRuleIds, reachesEndRoute: false };
  }
  return { ruleIds, unresolvedRuleIds, reachesEndRoute: true };
}
