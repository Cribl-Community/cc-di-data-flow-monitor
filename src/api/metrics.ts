import { api } from './client';
import { normalizeInputDimension } from './collectors';
import type { VolumeUnit } from '../lib/types';

// POST /system/metrics/query and /system/metrics/enum are Leader-level and unprefixed — group
// scoping happens via the `__worker_group` dimension in a `where` clause, not the URL. See
// CLAUDE.md for the full metric catalog confirmed live against the test org.

export interface MetricsQueryRequest {
  where?: string;
  earliest: string | number;
  latest: string | number;
  aggs: {
    aggregations: string[];
    splitBys?: string[];
    cumulative?: boolean;
    timeWindowSeconds?: number;
  };
  namespace?: string;
  alwaysBounds?: boolean;
}

export interface MetricsQueryResult {
  // Cumulative queries return one row with `_time`. Bucketed (non-cumulative) queries — confirmed
  // live — have **no `_time` field at all**; each bucket instead carries `starttime`/`endtime`
  // (both in seconds). Using `_time` for a bucketed result silently produces NaN timestamps.
  results: Array<Record<string, unknown> & { _time?: number; starttime?: number; endtime?: number }>;
}

export async function queryMetrics(req: MetricsQueryRequest): Promise<MetricsQueryResult> {
  return api.post<MetricsQueryResult>('/system/metrics/query', req);
}

/**
 * Escapes a raw value for safe interpolation into a single-quoted string literal within a Cribl
 * metrics-query filter expression (a `where`/`dimFilter` clause, Cribl's own small expression
 * language — not this app's own syntax to define). Every `'...'`-quoted literal built anywhere in
 * this app embeds a real identifier — a Worker Group id, a hostname, a Source/Destination/Route
 * id — that Cribl itself doesn't guarantee is free of quote characters; without this, a value
 * containing a stray `'` could break out of the intended literal and change what the filter
 * actually matches (a query-injection risk, the same class of bug as unescaped SQL string
 * interpolation, just against Cribl's own filter DSL instead of SQL). Backslash-escaped first —
 * otherwise an attacker-controlled literal backslash could neutralize the quote-escaping that
 * follows — then the delimiter itself, the standard order for this kind of escaping.
 */
export function escapeFilterLiteral(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

/** Exported for `api/workerMetrics.ts` — the same `__worker_group` scoping every query in this
 *  file already uses, reused rather than duplicated now that the Overview page's worker-resource
 *  queries need it too. */
export function groupWhere(groupId: string, extra?: string): string {
  const base = `__worker_group == '${escapeFilterLiteral(groupId)}'`;
  return extra ? `${base} && (${extra})` : base;
}

/** `total.*` (Source-level in, Destination-level out/dropped) or `route.*` / `pipe.*` name stem. */
function volumeMetricName(stem: 'total' | 'route' | 'pipe', direction: 'in' | 'out', unit: VolumeUnit): string {
  // Pipeline volume has no byte-unit counters — see CLAUDE.md. Callers must not request
  // stem 'pipe' with unit 'bytes'; fetchPipelineVolume always uses events.
  return `${stem}.${direction}_${unit}`;
}

export interface NodeVolumeTotals {
  in: number;
  out: number;
  dropped: number;
  /** Pipeline-only (see `fetchPipelineVolumeTotals`) — `undefined` for every other caller of this
   *  shared shape, which never queries `pipe.err_events` at all. */
  err?: number;
}

/**
 * Cumulative in/out/dropped totals for the given time window, keyed by the split dimension's
 * value (a Source id for `splitBy: 'input'`, a Destination id for `splitBy: 'output'`).
 */
export async function fetchEndpointVolumeTotals(opts: {
  groupId: string;
  splitBy: 'input' | 'output';
  unit: VolumeUnit;
  earliest: string | number;
  latest: string | number;
}): Promise<Record<string, NodeVolumeTotals>> {
  const { groupId, splitBy, unit, earliest, latest } = opts;
  const inMetric = volumeMetricName('total', 'in', unit);
  const outMetric = volumeMetricName('total', 'out', unit);
  const aggregations = [`sum("${inMetric}").as("in")`, `sum("${outMetric}").as("out")`];
  if (splitBy === 'output') aggregations.push('sum("total.dropped_events").as("dropped")');

  const res = await queryMetrics({
    where: groupWhere(groupId),
    earliest,
    latest,
    aggs: { aggregations, splitBys: [splitBy], cumulative: true },
  });

  const out: Record<string, NodeVolumeTotals> = {};
  for (const row of res.results) {
    const rawKey = row[splitBy];
    if (typeof rawKey !== 'string') continue;
    // Accumulated, never assigned: `normalizeInputDimension` deliberately folds a Collector's
    // ad-hoc run rows onto its scheduled-run key (see its own doc comment), so two or more result
    // rows can legitimately collapse onto one key here. Overwriting would silently keep only
    // whichever row Cribl happened to return last.
    const key = splitBy === 'input' ? normalizeInputDimension(rawKey) : rawKey;
    const acc = (out[key] ??= { in: 0, out: 0, dropped: 0 });
    acc.in += Number(row.in ?? 0);
    acc.out += Number(row.out ?? 0);
    acc.dropped += Number(row.dropped ?? 0);
  }
  return out;
}

/** Cumulative in/out/dropped totals per Route rule id. */
export async function fetchRouteVolumeTotals(opts: {
  groupId: string;
  unit: VolumeUnit;
  earliest: string | number;
  latest: string | number;
}): Promise<Record<string, NodeVolumeTotals>> {
  const { groupId, unit, earliest, latest } = opts;
  const res = await queryMetrics({
    where: groupWhere(groupId),
    earliest,
    latest,
    aggs: {
      aggregations: [
        `sum("${volumeMetricName('route', 'in', unit)}").as("in")`,
        `sum("${volumeMetricName('route', 'out', unit)}").as("out")`,
        `sum("route.dropped_events").as("dropped")`,
      ],
      splitBys: ['route'],
      cumulative: true,
    },
  });
  const out: Record<string, NodeVolumeTotals> = {};
  for (const row of res.results) {
    const key = row.route;
    if (typeof key !== 'string') continue;
    out[key] = { in: Number(row.in ?? 0), out: Number(row.out ?? 0), dropped: Number(row.dropped ?? 0) };
  }
  return out;
}

/**
 * Cumulative in/out/dropped/err event totals per Pipeline id. Events only — no byte-unit counters
 * exist for pipelines in the confirmed metric catalog.
 *
 * `pipe.err_events` (Function/processing errors a Pipeline has thrown) is real — confirmed live by
 * replaying the exact request the real Cribl Leader UI's own Pipelines page sends — but it's
 * absent from this app's own `/system/metrics/enum` catalog scan entirely, unlike `in`/`out`/
 * `dropped`. Cribl's query engine doesn't error on an aggregation with no matching data, it just
 * silently omits that field from the row — confirmed live across 1/7/30/90-day windows that this
 * test org has literally never recorded one (plausible for an all-`datagen` demo environment, not
 * evidence the metric itself doesn't exist), so `err` is read the same defensive way as the
 * others: `Number(row.err ?? 0)`, not left `undefined` just because the field happened to be
 * missing from a given response.
 */
export async function fetchPipelineVolumeTotals(opts: {
  groupId: string;
  earliest: string | number;
  latest: string | number;
}): Promise<Record<string, NodeVolumeTotals>> {
  const { groupId, earliest, latest } = opts;
  const res = await queryMetrics({
    where: groupWhere(groupId),
    earliest,
    latest,
    aggs: {
      aggregations: [
        `sum("pipe.in_events").as("in")`,
        `sum("pipe.out_events").as("out")`,
        `sum("pipe.dropped_events").as("dropped")`,
        `sum("pipe.err_events").as("err")`,
      ],
      splitBys: ['id'],
      cumulative: true,
    },
  });
  const out: Record<string, NodeVolumeTotals> = {};
  for (const row of res.results) {
    const key = row.id;
    if (typeof key !== 'string') continue;
    out[key] = { in: Number(row.in ?? 0), out: Number(row.out ?? 0), dropped: Number(row.dropped ?? 0), err: Number(row.err ?? 0) };
  }
  return out;
}

/**
 * The live-traffic source-attribution query: for each Route, which Sources actually fed it
 * during the window, and how much. This is what makes the Signal Path draw real fan-in lines
 * instead of assuming every Source reaches every Route.
 */
export async function fetchRouteSourceBreakdown(opts: {
  groupId: string;
  unit: VolumeUnit;
  earliest: string | number;
  latest: string | number;
}): Promise<Record<string, Record<string, number>>> {
  const { groupId, unit, earliest, latest } = opts;
  const res = await queryMetrics({
    where: groupWhere(groupId),
    earliest,
    latest,
    aggs: {
      aggregations: [`sum("${volumeMetricName('route', 'in', unit)}").as("v")`],
      splitBys: ['route', 'input'],
      cumulative: true,
    },
  });
  const out: Record<string, Record<string, number>> = {};
  for (const row of res.results) {
    const routeId = row.route;
    const sourceId = row.input;
    if (typeof routeId !== 'string' || typeof sourceId !== 'string') continue;
    const v = Number(row.v ?? 0);
    if (v <= 0) continue;
    // Normalized and accumulated for the same reason as `fetchEndpointVolumeTotals` above, though
    // defensively rather than from an observed case: every Collector row seen live at *this*
    // (Route) level carried the bare job id, and only the `total.*` boundary counters were
    // observed splitting a Collector across a run-id key. Applying it here anyway costs nothing
    // (a no-op on every key that isn't a run id) and means route attribution can't silently drop a
    // Collector's traffic if Cribl tags it the same way here in another version or trigger mode.
    const key = normalizeInputDimension(sourceId);
    const bucket = (out[routeId] ??= {});
    bucket[key] = (bucket[key] ?? 0) + v;
  }
  return out;
}

/** The attribution horizon: ask for far more history than any store is likely to hold and take
 *  whatever comes back, exactly as `fetchArrivalHistory` does. Retention is a deployment property,
 *  and an org that keeps more should get better attribution without a code change. */
const ATTRIBUTION_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * *Which* Sources feed *which* Route rules — attribution, asked over the widest window the metrics
 * store holds, and deliberately separated from how much they carried.
 *
 * `route.in_events` split by route+input is the only per-Source-per-Destination attribution Cribl
 * exposes, so both graph builders read it for two different questions at once: the key set answers
 * "does this Source feed this rule", and the values answer "how much". Those questions have
 * different natural horizons, and tying them together meant the *structure* of the graph changed
 * with the top bar's time range: a Source that sent nothing in the last 15 minutes vanished from
 * the breakdown entirely, so its rule attribution, its edges and its Flow Explorer row disappeared
 * with it — the app reading silence as "not connected", which is the one inference it refuses to
 * make everywhere else.
 *
 * Volume still comes from the selected window and always will. Only the key set comes from here, so
 * a quiet pair keeps its place in the topology and honestly reports zero for the window in view.
 *
 * The horizon is a ceiling, not a promise: this org retains roughly 1.7 days of per-Source data
 * (see `fetchArrivalHistory`), so a pair idle longer than retention still falls out. That residual
 * is what a KV-store accumulator would close, and is tracked as its own later phase.
 */
export async function fetchRouteSourceAttribution(opts: { groupId: string; now?: number }): Promise<Record<string, Record<string, number>>> {
  const now = opts.now ?? Date.now();
  // Events only. Presence is presence — a second query in bytes would name exactly the same pairs.
  return fetchRouteSourceBreakdown({ groupId: opts.groupId, unit: 'events', earliest: now - ATTRIBUTION_WINDOW_MS, latest: now });
}

/**
 * Per-Source arrival history: which time buckets each Source actually delivered events in, over
 * as much history as the metrics store retains. One query for the whole Worker Group, not one per
 * Source.
 *
 * This is the evidence base for idle/overdue detection (`lib/sourceCadence.ts`), and it's
 * deliberately independent of the top bar's selected time range. That separation is the whole
 * point: "is this Source flowing right now" (the top bar's question, correctly answered over
 * minutes or hours) and "has this Source missed its rhythm" are different questions over different
 * horizons, and answering the second one by widening the first would wreck it — a continuously-
 * receiving Source that died six days ago would still show volume across a 7-day window and read
 * healthy.
 *
 * **Retention is the hard limit here, and it is short.** Confirmed live against the test org:
 * per-Source metrics retain roughly 1.7 days, and that is not a query artifact — 7d, 30d, 90d and
 * 365d requests all return the same ~40 hours, for both `total.in_events` and `total.in_bytes`,
 * and no metrics namespace retains longer (`full-fidelity` and `billing` returned nothing for this
 * split; `data_insights` isn't a valid namespace). So a cadence slower than about a day cannot be
 * verified from metrics at all, however precisely it's declared. Callers must treat that as
 * "can't verify" rather than "overdue" — see `assessCadence`.
 *
 * Always events, never the selected unit: a Source with real events but a genuine gap in its own
 * bytes series is a confirmed real case in this org (see `hasRealSourceBytes` in `lib/topology.ts`)
 * and must not read as "never arrived" just because Bytes happens to be selected.
 */
export interface ArrivalHistory {
  /** Bucket start times (epoch ms) with non-zero volume, ascending, keyed by normalized `input`. */
  arrivalsByKey: Record<string, number[]>;
  /** Oldest bucket start actually returned (epoch ms), across every Source — i.e. how far back the
   *  store really goes, which is what bounds whether any given cadence is verifiable. */
  historyStart: number;
  /** Bucket width actually used, so a caller knows the resolution of the gaps it's measuring. */
  bucketMs: number;
}

/** 15 minutes. Fine enough to resolve any cadence worth calling intermittent — a Source arriving
 *  more often than every half hour is continuous for this app's purposes — and coarse enough to
 *  keep one group-wide query to a few hundred rows per Source rather than thousands. */
const ARRIVAL_BUCKET_SECONDS = 15 * 60;

export async function fetchArrivalHistory(opts: { groupId: string; now?: number }): Promise<ArrivalHistory> {
  const now = opts.now ?? Date.now();
  // Ask for far more than the store holds and take whatever comes back, rather than hardcoding the
  // observed ~1.7 days: retention is a deployment property, and an org that retains longer should
  // transparently get better detection without a code change.
  const earliest = now - 7 * 24 * 60 * 60 * 1000;
  const res = await queryMetrics({
    where: groupWhere(opts.groupId),
    earliest,
    latest: now,
    aggs: {
      aggregations: ['sum("total.in_events").as("v")'],
      splitBys: ['input'],
      cumulative: false,
      timeWindowSeconds: ARRIVAL_BUCKET_SECONDS,
    },
  });

  const arrivalsByKey: Record<string, number[]> = {};
  let historyStart = now;
  for (const row of res.results) {
    if (typeof row.input !== 'string') continue;
    const t = bucketTimeMs(row);
    if (!Number.isFinite(t)) continue;
    // Track the window from every returned bucket, including empty ones — the store's real depth
    // doesn't depend on whether one particular Source happened to deliver in the oldest bucket.
    if (t < historyStart) historyStart = t;
    if (Number(row.v ?? 0) <= 0) continue;
    const key = normalizeInputDimension(row.input);
    (arrivalsByKey[key] ??= []).push(t);
  }
  for (const list of Object.values(arrivalsByKey)) list.sort((a, b) => a - b);

  return { arrivalsByKey, historyStart, bucketMs: ARRIVAL_BUCKET_SECONDS * 1000 };
}

export interface TrendPoint {
  t: number;
  v: number;
}

/** Bucketed rows carry `starttime` (seconds), not `_time` — see `MetricsQueryResult`. */
function bucketTimeMs(row: MetricsQueryResult['results'][number]): number {
  const seconds = row.starttime ?? row._time;
  return seconds === undefined ? NaN : seconds * 1000;
}

/**
 * The first and last bucket of any bucketed (non-cumulative) query are frequently partial — the
 * first because `earliest` can fall mid-bucket, the last because "now" is always mid-bucket for
 * the most recent one — and partial buckets under-report, which reads as the series artificially
 * dropping to (near) zero at both ends. Drop them rather than plot them as if they were real
 * measurements, as long as enough interior points remain to still show a trend.
 */
function trimPartialEdgeBuckets(points: TrendPoint[]): TrendPoint[] {
  return points.length > 4 ? points.slice(1, -1) : points;
}

/** A bucketed (non-cumulative) trend series for a single metric/dimension-value, for sparklines. */
export async function fetchTrend(opts: {
  metric: string;
  groupId: string;
  dimFilter?: string;
  earliest: number;
  latest: number;
  buckets?: number;
}): Promise<TrendPoint[]> {
  const { metric, groupId, dimFilter, earliest, latest, buckets = 30 } = opts;
  const timeWindowSeconds = Math.max(1, Math.floor((latest - earliest) / 1000 / buckets));
  const res = await queryMetrics({
    where: groupWhere(groupId, dimFilter),
    earliest,
    latest,
    aggs: {
      aggregations: [`sum("${metric}").as("v")`],
      cumulative: false,
      timeWindowSeconds,
    },
  });
  const points = res.results
    .map((row) => ({ t: bucketTimeMs(row), v: Number(row.v ?? 0) }))
    .filter((p) => Number.isFinite(p.t))
    .sort((a, b) => a.t - b.t);
  return trimPartialEdgeBuckets(points);
}

/**
 * Real per-Source "when did this Source last actually ingest something." No API field gives this
 * directly — `/system/status/inputs` only exposes a shared status-snapshot timestamp, not a
 * per-source last-received time — so this derives it from a bucketed (non-cumulative)
 * `total.in_events` query split by `input`, taking each source's own latest non-zero bucket.
 * Resolution is bucket-sized, not to-the-second, same tradeoff `fetchTrend` already makes.
 *
 * Always `total.in_events`, never whichever unit is currently selected — matching this app's own
 * "health/timing signals stay unit-independent" principle (`deriveHealth`, `flowHealthFromVolume`):
 * a Source with real events but a genuine gap in its own bytes series (a confirmed, real case —
 * see `hasRealSourceBytes` in `lib/topology.ts`) shouldn't read as "never ingested" just because
 * Bytes happens to be the selected unit.
 */
export async function fetchLastIngestTimes(opts: {
  groupId: string;
  earliest: number;
  latest: number;
  buckets?: number;
}): Promise<Record<string, number>> {
  const { groupId, earliest, latest, buckets = 48 } = opts;
  const timeWindowSeconds = Math.max(1, Math.floor((latest - earliest) / 1000 / buckets));
  const res = await queryMetrics({
    where: groupWhere(groupId),
    earliest,
    latest,
    aggs: { aggregations: ['sum("total.in_events").as("v")'], splitBys: ['input'], cumulative: false, timeWindowSeconds },
  });
  const latestByInput: Record<string, number> = {};
  for (const row of res.results) {
    if (typeof row.input !== 'string') continue;
    if (Number(row.v ?? 0) <= 0) continue;
    const t = bucketTimeMs(row);
    if (!Number.isFinite(t)) continue;
    // Normalized like every other `splitBy: 'input'` read — and it matters most here: a Collector
    // whose newest activity was a manual run would otherwise report its last *scheduled* run as
    // "last ingest," understating how recently it actually collected anything.
    const key = normalizeInputDimension(row.input);
    if (!(key in latestByInput) || t > latestByInput[key]) latestByInput[key] = t;
  }
  return latestByInput;
}

