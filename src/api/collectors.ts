// Cribl Collectors — the "Pull" half of the Sources page, and the one class of Source this app
// was structurally blind to until this file existed.
//
// Confirmed live against the test org (a real `rest` Collector was created, scheduled, and
// deployed specifically to settle this): Cribl keeps Collectors entirely OUT of
// `/m/:gid/system/inputs` and `/m/:gid/system/status/inputs`. With one Collector configured and
// actively running, both endpoints still returned exactly the same 22 push/internal Sources and
// zero entries of type `collection`. `RawTopologyBundle`'s Source list therefore has to be built
// from *two* endpoints, not one — hence this module.
//
//   GET /m/:gid/lib/jobs   — the Collector configs. Despite the path, this is the Collectors
//                            endpoint: its own OpenAPI operation is titled "List all Collectors"
//                            (`operationId: getSavedJob`, tag `collectors`) in this project's
//                            bundled `openapi.json`. Also carries Executors and Scheduled
//                            Searches, so entries must be filtered to `type === 'collection'`.
//   GET /m/:gid/jobs       — the *run* history. Collectors have no `/system/status/inputs` entry
//                            at all, so this stands in as their operational-health signal, and is
//                            a richer one than the Green/Yellow/Red rollup a push Source gets:
//                            real per-run task counts and collected-event totals.
//
// The `InputCollection` schema present in `openapi.json`'s own `Input` union is a red herring —
// it describes the shape of a Collector's `input` stanza, not a row Cribl ever returns from
// `/system/inputs`.

import { api, groupScoped, type ApiListResponse } from './client';
import type { RawInput } from './topology';

/**
 * The `input` stanza of a Collector job — how its collected events enter the rest of the flow.
 * Field-for-field the same three decisions a push Source makes (`sendToRoutes`, a pre-processing
 * Pipeline, or a direct Pipeline+Destination pair bypassing Routes), which is what lets a
 * Collector be projected onto `RawInput` below instead of needing its own node kind and its own
 * copy of every wiring rule in `buildFlowGraph`.
 */
interface RawCollectorInput {
  type?: string;
  /** False = bypass Routes and send straight to `output` (optionally via `pipeline`). */
  sendToRoutes?: boolean;
  /** Confirmed live: "Pipeline to process results" — the non-Routes path's Pipeline, i.e. the
   *  QuickConnect-equivalent, NOT a pre-processing Pipeline (that's `preprocess` below). */
  pipeline?: string;
  /** "Destination to send results to", when not using Routes. */
  output?: string;
  /** Cribl's own custom-command pre-processing hook. `disabled: true` (the default a freshly
   *  created Collector is persisted with, confirmed live) means there's no pre-processing stage
   *  to model at all. Deliberately NOT mapped onto `RawInput.pipeline`: this is a shell command
   *  (`command`/`args`), not a Cribl Pipeline id, so it has no node in the graph to point at. */
  preprocess?: { disabled?: boolean; command?: string; args?: string[] };
}

/** One entry from `GET /m/:gid/lib/jobs`, trimmed to the fields this app reads. */
export interface RawCollectorJob {
  id: string;
  /** `collection` for a Collector; `executor`/`scheduledSearch` for the other saved-job kinds
   *  this same endpoint returns, which are not Sources and are filtered out. */
  type: string;
  description?: string;
  collector?: {
    /** The real connector type: `rest`, `s3`, `filesystem`, `database`, `azure_blob`,
     *  `google_cloud_storage`, `cribl_lake`, `health_check`, `script`, `splunk`. */
    type?: string;
    conf?: Record<string, unknown>;
  };
  input?: RawCollectorInput;
  /** Absent, or `enabled: false`, for an ad-hoc-only Collector that never runs on its own. */
  schedule?: { enabled?: boolean; cronSchedule?: string };
}

/**
 * One run of one Collector, from `GET /m/:gid/jobs`. Confirmed live against a real scheduled run:
 * `id` is the *run* id (`<epoch>.<seq>.<mode>.<collectorId>`, e.g.
 * `1788551400.3.scheduled.rest_jsonplaceholder`), while `args.id` carries the owning Collector's
 * own id directly — read that rather than parsing the run id, which is only a fallback here.
 */
export interface RawCollectorRun {
  id: string;
  args?: { id?: string; type?: string };
  status?: { state?: string };
  stats?: {
    tasks?: { finished?: number; failed?: number; cancelled?: number; orphaned?: number; inFlight?: number; count?: number };
    /** Phase-name -> epoch ms, e.g. `{ initializing, pending, running, finished }`. */
    state?: Record<string, number>;
    collectedEvents?: number;
    collectedBytes?: number;
    discoveredEvents?: number;
    filteredEvents?: number;
  };
}

/** Every Collector configured in one Worker Group. Non-Collector saved jobs (Executors, Scheduled
 *  Searches) share this endpoint and are filtered out — they aren't Sources and have no place in
 *  the flow graph. */
export async function listCollectors(groupId: string): Promise<RawCollectorJob[]> {
  const res = await api.get<ApiListResponse<RawCollectorJob>>(groupScoped(groupId, '/lib/jobs'));
  return res.items.filter((job) => job.type === 'collection');
}

/** Every recorded Collector run in one Worker Group, newest first as Cribl returns them. */
export async function listCollectorRuns(groupId: string): Promise<RawCollectorRun[]> {
  const res = await api.get<ApiListResponse<RawCollectorRun>>(groupScoped(groupId, '/jobs'));
  return res.items;
}

/** One line from a Collector run's own task log. */
export interface CollectorRunLogEntry {
  /** Epoch ms. */
  time: number;
  level: string;
  /** e.g. `Job`, `TaskExecutor`, `task:collect.0`, `input:<collectorId>`, `task:discover`. */
  channel: string;
  message: string;
  /** Present on per-task lines (`collect.0`, `discover`), absent on job-level ones. */
  taskId?: string;
  /** The Worker that ran this task. */
  host?: string;
  /** Only on `job execution state change` lines. */
  previousState?: string;
  currentState?: string;
  /**
   * The actual diagnosis, present on error lines and absent from the `message`, which is only ever
   * a generic label. Confirmed live against a Collector pointed at a 404 URL: `message` reads
   * "task execution failure" while `reason` reads
   * `http error, statusCode: 404, details: {"host":"...","path":"/posts1","method":"get"}`.
   * Without this the drawer highlighted the row correctly and then told the reader nothing about
   * what went wrong.
   */
  reason?: string;
}

/**
 * The task-level log for one Collector run — `GET /system/jobs/logs/:runId/:groupId`.
 *
 * This is the only place Cribl exposes *why* a collection behaved the way it did. Confirmed live
 * against a real run: 23 entries across channels `Job` (lifecycle, carrying
 * `previousState`/`currentState`), `TaskExecutor` and `task:collect.N` (per-task execution), and
 * `input:<collectorId>` (the collection stream itself). Nothing equivalent appears in the ordinary
 * internal logs — searching `cribl.log` and `audit.log` for Collector activity returns zero
 * results, so `/system/logs/search` is no substitute for this.
 *
 * **Bounded by the job's TTL, like everything else about a Collector run.** The log's own `source`
 * path sits under `failover/state/jobs/:groupId/:runId/logs/task/tasklog.log`, a per-run directory
 * the TTL deletes, and the run id itself only comes from the equally TTL-bounded `/m/:gid/jobs`.
 * So this is a *recent-diagnostics* facility, not a history one — it can say why yesterday's run
 * failed only if yesterday still falls inside the TTL.
 */
export async function fetchCollectorRunLogs(groupId: string, runId: string): Promise<CollectorRunLogEntry[]> {
  interface RawLogItem {
    events?: {
      time?: string;
      level?: string;
      channel?: string;
      message?: string;
      taskId?: string;
      host?: string;
      previousState?: string;
      currentState?: string;
      reason?: string;
    }[];
  }
  const res = await api.get<{ items?: RawLogItem[] }>(
    `/system/jobs/logs/${encodeURIComponent(runId)}/${encodeURIComponent(groupId)}`,
  );
  const entries: CollectorRunLogEntry[] = [];
  for (const e of res.items?.[0]?.events ?? []) {
    const time = e.time === undefined ? NaN : new Date(e.time).getTime();
    if (!Number.isFinite(time)) continue;
    entries.push({
      time,
      level: e.level ?? 'info',
      channel: e.channel ?? '',
      message: e.message ?? '',
      taskId: e.taskId,
      host: e.host,
      previousState: e.previousState,
      currentState: e.currentState,
      reason: e.reason,
    });
  }
  // Newest first — a reader opening this wants the outcome, not the startup chatter.
  return entries.sort((a, b) => b.time - a.time);
}

/** One run of one Collector, reduced to what the drawer shows. */
export interface CollectorRunSummary {
  runId: string;
  /** `scheduled` or `adhoc`, from the run id — how this run was triggered. */
  trigger: string;
  state: string;
  /** Epoch ms of the newest recorded phase transition. */
  at?: number;
  /** Wall-clock duration between the first and last recorded phase, ms. */
  durationMs?: number;
  tasksFinished: number;
  tasksFailed: number;
  tasksTotal: number;
  collectedEvents: number;
  collectedBytes: number;
}

/** Recent runs of one Collector, newest first, reduced for display. Capped at 5 by default:
 *  a Collector on a fast schedule accumulates runs quickly (a per-minute one fills the whole
 *  TTL window with them), and a long list buries the per-worker detail below it without
 *  adding anything — the newest few are what a reader is actually looking at. */
export function summarizeRunsForCollector(runs: RawCollectorRun[], collectorId: string, limit = 5): CollectorRunSummary[] {
  const mine = runs.filter((r) => (r.args?.id ?? collectorIdFromRunId(r.id)) === collectorId);
  const out = mine.map((run): CollectorRunSummary => {
    const times = Object.values(run.stats?.state ?? {}).filter((t): t is number => typeof t === 'number');
    const tasks = run.stats?.tasks ?? {};
    // `<epoch>.<seq>.<mode>.<collectorId>` — the mode segment is the trigger.
    const trigger = run.id.split('.')[2] ?? 'unknown';
    return {
      runId: run.id,
      trigger,
      state: run.status?.state ?? 'unknown',
      at: times.length > 0 ? Math.max(...times) : undefined,
      durationMs: times.length > 1 ? Math.max(...times) - Math.min(...times) : undefined,
      tasksFinished: tasks.finished ?? 0,
      tasksFailed: (tasks.failed ?? 0) + (tasks.orphaned ?? 0),
      tasksTotal: tasks.count ?? 0,
      collectedEvents: run.stats?.collectedEvents ?? 0,
      collectedBytes: run.stats?.collectedBytes ?? 0,
    };
  });
  return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, limit);
}

/** A Collector's own operational health, condensed from its recent run history — the stand-in for
 *  the `/system/status/inputs` entry Collectors never get. */
export interface CollectorRunHealth {
  /** `Red` when the most recent finished run had failing tasks, `Yellow` when it collected
   *  nothing at all, `Green` otherwise — deliberately the same three-value vocabulary
   *  `RawStatusEntry.status.health` uses, so `opHealthOf` consumes it unchanged. */
  health: 'Green' | 'Yellow' | 'Red' | 'Unknown';
  /** Epoch ms of the newest run's latest recorded phase transition, or `undefined` if none. */
  lastRunAt?: number;
  lastRunState?: string;
  failedTasks: number;
  collectedEvents: number;
  /** How many runs contributed — 0 means this Collector has never run, which is a real and common
   *  state (a Collector created but never scheduled or triggered) and is distinct from "ran and
   *  collected nothing." */
  runCount: number;
  /** A short, window-independent description of the most recent failed run, or `undefined` if the
   *  newest run succeeded. Shown on the card and in the drawer regardless of the selected time
   *  range — the agreed mitigation for both gaps the model leaves open: Collector run records
   *  expire with the job TTL (~4h), and narrowing the picker can drop every run out of the window,
   *  either of which would otherwise make a real failure silently disappear. */
  lastFailureSummary?: string;
  /** How many of those runs contained at least one failed or orphaned task. Counting **runs**
   *  rather than tasks is a deliberate decision recorded in CLAUDE.md: a live Collector reported 43
   *  of 43 runs failing but only 43 of 86 tasks, which is red against orange for the same data. A
   *  run that partly failed is a failed collection to whoever is looking at it. */
  runsFailed: number;
}

/** The newest phase-transition timestamp recorded for a run, or `undefined` when Cribl reported
 *  no `stats.state` map at all (a run still initializing). */
function latestPhaseTime(run: RawCollectorRun): number | undefined {
  const times = Object.values(run.stats?.state ?? {}).filter((t): t is number => typeof t === 'number');
  return times.length > 0 ? Math.max(...times) : undefined;
}

/**
 * Reduces raw run records down to one health verdict per Collector id.
 *
 * Only the single most recent run per Collector decides `health` — a Collector that failed an
 * hour ago and has succeeded on every run since is healthy now, and folding old failures in would
 * make it permanently red. `failedTasks`/`collectedEvents` likewise describe that one newest run,
 * not a running total, so the drawer can say "the last run failed 2 of 4 tasks" rather than an
 * unattributable lifetime figure.
 */
export function summarizeCollectorRuns(runs: RawCollectorRun[]): Map<string, CollectorRunHealth> {
  const newestByCollector = new Map<string, { run: RawCollectorRun; at: number; count: number; failed: number }>();

  for (const run of runs) {
    // `args.id` is the Collector's own id; the run id's trailing segment is the documented
    // fallback for a record that somehow omits it (see `RawCollectorRun`).
    const collectorId = run.args?.id ?? collectorIdFromRunId(run.id);
    if (collectorId === undefined) continue;
    const at = latestPhaseTime(run) ?? 0;
    const runFailed = ((run.stats?.tasks?.failed ?? 0) + (run.stats?.tasks?.orphaned ?? 0)) > 0 || run.status?.state === 'failed';
    const existing = newestByCollector.get(collectorId);
    if (existing === undefined) {
      newestByCollector.set(collectorId, { run, at, count: 1, failed: runFailed ? 1 : 0 });
    } else {
      existing.count += 1;
      if (runFailed) existing.failed += 1;
      if (at > existing.at) {
        existing.run = run;
        existing.at = at;
      }
    }
  }

  const out = new Map<string, CollectorRunHealth>();
  for (const [collectorId, { run, at, count, failed }] of newestByCollector) {
    const tasks = run.stats?.tasks ?? {};
    const failedTasks = (tasks.failed ?? 0) + (tasks.orphaned ?? 0);
    const collectedEvents = run.stats?.collectedEvents ?? 0;
    const state = run.status?.state;
    // A run still in flight is not evidence of anything either way — it hasn't had the chance to
    // fail or to collect yet, so it reports Unknown rather than a premature Yellow.
    const finished = state === 'finished' || state === 'failed' || state === 'cancelled';
    const health: CollectorRunHealth['health'] = !finished
      ? 'Unknown'
      : failedTasks > 0 || state === 'failed'
        ? 'Red'
        : collectedEvents > 0
          ? 'Green'
          : 'Yellow';
    out.set(collectorId, {
      health,
      lastRunAt: at > 0 ? at : undefined,
      lastRunState: state,
      failedTasks,
      collectedEvents,
      runCount: count,
      runsFailed: failed,
      lastFailureSummary:
        failedTasks > 0 || state === 'failed'
          ? `Last run failed${tasks.count ? ` — ${failedTasks} of ${tasks.count} tasks` : ''}${
              at > 0 ? `, ${new Date(at).toLocaleString()}` : ''
            }`
          : undefined,
    });
  }
  return out;
}

/**
 * A Collector run id is `<epoch>.<seq>.<mode>.<collectorId>` — confirmed live for both modes
 * Cribl produces (`1788551400.3.scheduled.rest_jsonplaceholder`,
 * `1788550402.0.adhoc.rest_jsonplaceholder`). A Collector id may itself contain dots, so this
 * strips exactly the three leading segments rather than splitting on the last one.
 */
export function collectorIdFromRunId(runId: string): string | undefined {
  const match = /^\d+(?:\.\d+)*\.(?:adhoc|scheduled)\.(.+)$/.exec(runId);
  return match?.[1];
}

/**
 * Folds a raw `input` metrics-dimension value onto the stable `metricsKey` form this app builds
 * from config (`${type}:${id}`), so a Collector's volume lands on its own Source node.
 *
 * This exists because of a real, live-confirmed split in how Cribl tags Collector traffic — the
 * same Collector reports under *two different* dimension values depending on how the run was
 * triggered. Observed directly in the test org's own `total.in_events`/`total.in_bytes`:
 *
 *   scheduled run -> `collection:rest_jsonplaceholder`                        (8 events, 110076 B)
 *   ad-hoc run    -> `collection:1788550402.0.adhoc.rest_jsonplaceholder`     (2 events,  27519 B)
 *
 * Only the first matches `metricsKey('collection', job.id)`. Without this, every manually
 * triggered collection would be orphaned volume attributed to no node at all — and a manual run
 * is exactly what someone does while troubleshooting the flow this app exists to troubleshoot.
 * (Verified end to end in a browser: the Source card reads 10 events / 134 KB — the merged
 * figure — where it would otherwise have shown only the scheduled 8 events / 107 KB.)
 *
 * The run-id form was only ever observed on the `total.*` boundary counters; every Collector row
 * seen at the Route level (`route.in_*` split by `route,input`) carried the bare job id. Callers
 * there apply this anyway, purely defensively — see `fetchRouteSourceBreakdown`.
 *
 * Everything that isn't a `collection:` run id is returned untouched, so this is safe to apply to
 * every row of every `splitBy: 'input'` query rather than only the Collector ones.
 */
export function normalizeInputDimension(value: string): string {
  if (!value.startsWith('collection:')) return value;
  const collectorId = collectorIdFromRunId(value.slice('collection:'.length));
  return collectorId === undefined ? value : `collection:${collectorId}`;
}

/**
 * Projects a Collector onto the `RawInput` shape the rest of this app already understands, so a
 * Pull Source flows through the exact same Source-lane construction, metrics lookup, Route
 * attribution, edge drawing and FlowSummary machinery as a push Source, with no parallel
 * implementation to keep in sync.
 *
 * The projection is exact, not approximate, because the two configs genuinely agree:
 *   - `type: 'collection'` — Cribl's own discriminator, and (confirmed live) exactly the type
 *     segment its metrics carry: `total.in_events` splits by `input` as
 *     `collection:<collectorId>`, which is precisely what `metricsKey('collection', id)` builds.
 *     So volume, bytes, `route.in_events` source attribution and the detail drawer's own trend
 *     filter all resolve with no special-casing anywhere downstream.
 *   - `sendToRoutes: false` + an `output` becomes a `connections` entry — structurally identical
 *     to QuickConnect (Source -> optional Pipeline -> Destination, bypassing Routes), which
 *     `buildFlowGraph` already models.
 *
 * `disabled` is derived from the schedule rather than read from a field: a Collector has no
 * `disabled` flag of its own (confirmed against `SavedJobCollection` in `openapi.json`). One with
 * no enabled schedule still runs on demand, so it is deliberately NOT reported as disabled —
 * that would hide it under the `'enabled'` status filter even though it's a perfectly live,
 * manually-triggered Source. Disabled-ness simply isn't a concept Collectors have.
 */
export function collectorAsInput(job: RawCollectorJob): RawInput {
  const input = job.input ?? {};
  const bypassesRoutes = input.sendToRoutes === false;
  return {
    id: job.id,
    type: 'collection',
    // The real connector type, kept alongside (not instead of) `type` — the config deep link needs
    // `rest`/`s3`/… while the metrics key needs `collection`. See `RawInput.collectorType`.
    collectorType: job.collector?.type,
    // Only when the schedule is actually switched on. A Collector that exists but only ever runs
    // ad-hoc has no cadence for anything to be "overdue" against, and inventing one from a
    // disabled cron would flag a perfectly healthy on-demand Collector the moment nobody ran it.
    cronSchedule: job.schedule?.enabled === true ? job.schedule.cronSchedule : undefined,
    description: job.description,
    sendToRoutes: input.sendToRoutes,
    connections: bypassesRoutes && input.output !== undefined ? [{ pipeline: input.pipeline, output: input.output }] : undefined,
  };
}
