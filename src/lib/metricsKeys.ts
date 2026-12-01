/**
 * Cribl does not always report a Source under one key.
 *
 * A Source's canonical key is `${type}:${id}` (`metricsKey`), and that is what `total.in_events`
 * reports — but some Source types add a transport segment at the Route level. Confirmed live: a
 * syslog Source appears as `syslog:in_syslog_tls` in `total.in_events` and as
 * `syslog:in_syslog_tls:tcp` in `route.in_events` split by route+input. Both carried the same 11
 * events over the same window, so they are the same Source seen through two counters.
 *
 * Every consumer of the route breakdown looks its keys up against a map built from config
 * (`metricsKey(type, id)`), so the longer form missed and that Source's attribution was dropped
 * outright: no rule claimed it, no flow row existed for it, and the FINAL cascade never saw it
 * either — `claimedSourceKeys` stores canonical keys, so a three-part key could not match there
 * and the Source was never marked as claimed.
 *
 * The fix is applied where the breakdown enters a graph builder rather than at each lookup, so
 * everything downstream — cascade included — keeps working in canonical keys.
 *
 * Deliberately *not* applied to `total.*` boundary counters: there Cribl reports **both** forms
 * (11 events under each, live), so folding them together would double-count that Source's volume.
 * Only the Route-level breakdown needs this, and only there is it applied.
 */

/**
 * The configured Source key this metrics key belongs to, or the key unchanged when nothing matches.
 *
 * Trailing segments are dropped one at a time and only accepted when the shorter key is a real
 * configured Source, so this can never invent an attribution — an unrecognised key stays exactly as
 * it was and is dropped downstream the same as before.
 */
export function canonicalInputKey(key: string, knownKeys: ReadonlySet<string>): string {
  if (knownKeys.has(key)) return key;
  let candidate = key;
  for (;;) {
    const cut = candidate.lastIndexOf(':');
    if (cut <= 0) return key;
    candidate = candidate.slice(0, cut);
    if (knownKeys.has(candidate)) return candidate;
  }
}

/**
 * The same route→source breakdown with every Source key canonicalised, summing any two raw keys
 * that resolve to the same Source (a Source reported under both forms contributes once, not twice).
 */
export function canonicalizeBreakdown(
  breakdown: Record<string, Record<string, number>>,
  knownKeys: ReadonlySet<string>,
): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [ruleId, bySource] of Object.entries(breakdown)) {
    const bucket: Record<string, number> = {};
    for (const [rawKey, value] of Object.entries(bySource)) {
      const key = canonicalInputKey(rawKey, knownKeys);
      bucket[key] = (bucket[key] ?? 0) + value;
    }
    out[ruleId] = bucket;
  }
  return out;
}
