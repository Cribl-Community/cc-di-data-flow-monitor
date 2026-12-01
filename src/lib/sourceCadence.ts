/**
 * Decides whether a Source with no volume in the selected window is **idle on schedule** or
 * **overdue** — the distinction this app previously couldn't make at all.
 *
 * Before this, "no events in the last hour" produced `nodata` for every Source alike, and the
 * default `'active'` status filter then hid it. For a continuously-receiving Source that's right.
 * For anything that runs on a rhythm it's wrong twice over: a Collector that ran forty minutes ago
 * and isn't due again until midnight was hidden as if it were dead, and a Collector that has been
 * broken for a week looked *identical to it*. The second half is the more valuable fix — silent
 * breakage in a scheduled pull is exactly the failure this app exists to surface.
 *
 * Cadence comes from whichever of two sources is available, in order of confidence:
 *
 *  1. **Declared** — the Source's own `cronSchedule` (a Collector's enabled schedule, or a
 *     cron-carrying input like `exec`/`okta`/`servicenow_table`/`splunk_search`). Exact, free, and
 *     needs no history. See `lib/cronInterval.ts`.
 *  2. **Learned** — for a Source with no declared schedule whose arrivals nonetheless show a
 *     regular rhythm. This is the directory-monitor case: Cribl calls it streaming and polls every
 *     few seconds, but files actually land on a cadence nobody declared, so the only way to know
 *     the rhythm is to measure it.
 *
 * Everything else is left alone. A Source with no declared schedule and no discernible rhythm gets
 * no cadence and is never flagged — that's what protects genuinely event-driven Sources (a webhook
 * that fires twice a week when something breaks) from a permanent false alarm.
 *
 * ## The rules that keep this from crying wolf
 *
 * A false "overdue" is worse than the silence it replaces, because people stop trusting the
 * indicator entirely. Four guards, all deliberate:
 *
 *  - **Never flag without enough evidence.** A learned cadence needs `MIN_LEARNED_ARRIVALS`
 *    separate arrivals; fewer means "not enough data", never "overdue".
 *  - **Never flag what can't be verified.** Metrics retain ~1.7 days (see `fetchArrivalHistory`).
 *    If a cadence's overdue threshold doesn't fit inside the retained history, the honest answer is
 *    "can't verify from metrics", not a guess. A weekly schedule is simply unknowable here, and
 *    says so rather than reading as broken every single day.
 *  - **Never flag an irregular Source.** Gap regularity is measured, and a scattered arrival
 *    pattern yields no cadence at all.
 *  - **Leave generous headroom.** See `OVERDUE_FACTOR`.
 */

import { cronIntervalMs } from './cronInterval';
import type { CadenceVerdict } from './types';
import type { RawInput } from '../api/topology';
import type { ArrivalHistory } from '../api/metrics';

export type { CadenceVerdict };

/**
 * How many times its own interval a Source may go quiet before it reads as overdue.
 *
 * Three, not two, because `cronIntervalMs` returns an *average* and real schedules cluster. The
 * case that set this: `0 0 * * mon-fri` averages one run per 1.4 days, but its true worst gap is
 * the 3 days from Friday to Monday — so a 2x threshold would have declared every weekday-only
 * Source overdue every single weekend. 3x clears that, and the cost is only that a genuinely
 * broken Source takes one extra cycle to be called out.
 */
const OVERDUE_FACTOR = 3;

/** Below this many observed arrivals, a rhythm isn't a rhythm — it's a coincidence. */
const MIN_LEARNED_ARRIVALS = 4;

/** Ratio of a Source's non-empty buckets above which it's simply flowing continuously, and the
 *  ordinary volume-in-window health rule is already the right answer. */
const CONTINUOUS_OCCUPANCY = 0.5;

/** Max coefficient of variation (stddev/mean) across gaps for a rhythm to count as regular.
 *  0.5 tolerates real-world jitter — a nightly job that slips half an hour — while rejecting the
 *  scattered pattern of a genuinely event-driven Source. */
const MAX_GAP_VARIATION = 0.5;

const NO_CADENCE: CadenceVerdict = { kind: 'none', verifiable: false, overdue: false, idle: false };

/** Median of a non-empty numeric list. */
function median(sorted: number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/** Coefficient of variation — stddev over mean. Scale-free, so one threshold works for a
 *  five-minute rhythm and a daily one alike. */
function variation(values: number[]): number {
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean <= 0) return Infinity;
  const varianceSum = values.reduce((acc, v) => acc + (v - mean) ** 2, 0);
  return Math.sqrt(varianceSum / values.length) / mean;
}

/**
 * Works out one Source's cadence situation. `arrivals` are its own bucket timestamps from
 * `fetchArrivalHistory` (ascending); `history` describes the window those came from.
 */
export function assessCadence(
  input: Pick<RawInput, 'cronSchedule'>,
  arrivals: number[] | undefined,
  history: Pick<ArrivalHistory, 'historyStart' | 'bucketMs'>,
  now: number = Date.now(),
): CadenceVerdict {
  const seen = arrivals ?? [];
  const historySpan = now - history.historyStart;
  if (historySpan <= 0) return NO_CADENCE;

  const lastArrivalAt = seen.length > 0 ? seen[seen.length - 1] : undefined;
  const totalBuckets = Math.max(1, Math.round(historySpan / history.bucketMs));

  // A *declared* schedule is always honoured, however dense the Source's history looks.
  //
  // This deliberately runs before the continuous-occupancy shortcut below, and an earlier version
  // had it the other way round — which produced the worst bug in this feature. A Collector running
  // every five minutes fills essentially every bucket, so it was classified `continuous`, which
  // meant no cadence, which meant health fell back to volume-in-window: zero, i.e. `nodata`, i.e.
  // hidden by the default `'active'` filter. A busy Collector that died therefore vanished from the
  // canvas instead of being flagged, and stayed vanished for the ~20 hours it took its own history
  // to decay past the occupancy threshold. That is the single most common real failure for a
  // scheduled Source and the exact case this whole mechanism exists to catch.
  //
  // Being dense is not a reason to ignore a schedule — it's just what a healthy frequent schedule
  // looks like. The occupancy shortcut only makes sense for the *learned* path, where a
  // wall-to-wall arrival pattern genuinely means there's no rhythm worth inferring.
  const declared = cronIntervalMs(input.cronSchedule);
  if (declared !== undefined) {
    const threshold = declared * OVERDUE_FACTOR;
    // The retention ceiling. If we couldn't tell a healthy Source from a broken one — because even
    // a correct Source's quiet period is longer than the history we hold — say so instead of
    // guessing. Reported as idle-but-unverifiable: visible, explained, never accused.
    if (threshold > historySpan) {
      return { kind: 'declared', intervalMs: declared, lastArrivalAt, verifiable: false, overdue: false, idle: true };
    }
    const quietFor = lastArrivalAt === undefined ? historySpan : now - lastArrivalAt;
    const overdue = quietFor > threshold;
    return { kind: 'declared', intervalMs: declared, lastArrivalAt, verifiable: true, overdue, idle: !overdue };
  }

  // No declared schedule. A Source delivering in most buckets is simply flowing continuously —
  // there's no rhythm to infer and the ordinary volume-in-window rule is already the right answer.
  // Safe to conclude here, unlike above, precisely because nothing declared a schedule we'd be
  // overriding.
  if (seen.length / totalBuckets > CONTINUOUS_OCCUPANCY) {
    return { kind: 'continuous', lastArrivalAt, verifiable: true, overdue: false, idle: false };
  }

  // Otherwise: learn the rhythm, if there is one.
  if (seen.length < MIN_LEARNED_ARRIVALS) return NO_CADENCE;
  const gaps: number[] = [];
  for (let i = 1; i < seen.length; i++) gaps.push(seen[i] - seen[i - 1]);
  if (variation(gaps) > MAX_GAP_VARIATION) return NO_CADENCE;

  const interval = median([...gaps].sort((a, b) => a - b));
  if (interval <= 0) return NO_CADENCE;
  const threshold = interval * OVERDUE_FACTOR;
  if (threshold > historySpan) {
    return { kind: 'learned', intervalMs: interval, lastArrivalAt, verifiable: false, overdue: false, idle: true };
  }
  const quietFor = lastArrivalAt === undefined ? historySpan : now - lastArrivalAt;
  const overdue = quietFor > threshold;
  return { kind: 'learned', intervalMs: interval, lastArrivalAt, verifiable: true, overdue, idle: !overdue };
}
