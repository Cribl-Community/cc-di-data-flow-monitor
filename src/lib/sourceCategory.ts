/**
 * The Source-type taxonomy behind the top bar's Source filter: **All / Streaming / Scheduled /
 * Internal**.
 *
 * ## Why not Cribl's own Push/Pull/Internal
 *
 * Cribl's Sources page groups connectors as Push / Pull / Internal, but that split is **UI-side
 * only** — confirmed by scanning every `Input*` schema in this project's own `openapi.json`: there
 * is no category, group, or tag field on any of them, and no endpoint exposes one. Reproducing it
 * would mean hand-classifying ~74 connector types and re-checking the list every time Cribl ships
 * a new one.
 *
 * It would also be the wrong axis for this app. "Pull" mixes two behaviours that need opposite
 * treatment: Kafka, MSK, Kinesis, SQS, S3-via-SQS and Event Hubs are "Pull" in Cribl's UI but
 * receive *continuously*, so the ordinary volume-in-window health rule is exactly right for them.
 * The Sources that break that rule are the ones that run on a **schedule** — and those span
 * Cribl's categories, since Collectors ("Pull") and `exec` ("Push") behave identically here.
 *
 * So this taxonomy splits on the axis that actually changes behaviour, and — the reason it's worth
 * doing this way — it's **derived from real config rather than a maintained list**:
 *
 *   - `scheduled` — a Collector, or any input carrying its own `cronSchedule`. A property check
 *     against the live API response, so a connector type Cribl adds later classifies itself with
 *     no code change.
 *   - `internal` — a fixed three-entry set, documented by Cribl and stable for years.
 *   - `streaming` — everything else.
 *
 * Only `internal` is a hand-kept list, and it is three strings.
 *
 * ## Deliberately config-derived, not behaviour-derived
 *
 * A Source's category never changes because of what its data did. A directory monitor whose files
 * happen to land nightly stays `streaming` here, even though `lib/sourceCadence.ts` will treat it
 * as intermittent for health purposes. Those two are allowed to disagree: a filter whose
 * membership shifted between refreshes ("why was my file Source under Scheduled yesterday?") would
 * be worse than the problem it solved. Behavioural burstiness is surfaced as a marker on the
 * Source instead — see `CadenceVerdict.kind === 'learned'`.
 */

import type { RawInput } from '../api/topology';

export type SourceCategory = 'streaming' | 'scheduled' | 'internal';

/** The filter's own value space — `'all'` is the no-filter default and not a real category. */
export type SourceCategoryFilter = 'all' | SourceCategory;

export const SOURCE_CATEGORY_FILTER_ORDER: SourceCategoryFilter[] = ['all', 'streaming', 'scheduled', 'internal'];

/** The category on its own, for labelling one Source rather than the filter that selects many.
 *  Separate from `SOURCE_CATEGORY_FILTER_LABEL` only because that map's `'all'` entry reads
 *  "All sources", which is a filter state and never a category a Source belongs to. */
export const SOURCE_CATEGORY_LABEL: Record<SourceCategory, string> = {
  streaming: 'Streaming',
  scheduled: 'Scheduled',
  internal: 'Internal',
};

export const SOURCE_CATEGORY_FILTER_LABEL: Record<SourceCategoryFilter, string> = {
  all: 'All sources',
  streaming: 'Streaming',
  scheduled: 'Scheduled',
  internal: 'Internal',
};

/**
 * Cribl's own telemetry and synthetic-data connectors. `cribl` (CriblLogs) and `criblmetrics`
 * (CriblMetrics) are the two Cribl Internal Sources named in Cribl's own documentation;
 * `datagen` is synthetic sample data rather than internal telemetry, but it's grouped here for
 * the same reason a reader wants the category at all — none of it is real customer ingest. The
 * identical three types are license-exempt, for exactly the same underlying reason (see
 * `lib/licenseExempt.ts`, which cites Cribl's docs); the two lists are kept separate rather than
 * shared because they answer different questions and could legitimately diverge.
 */
export const INTERNAL_SOURCE_TYPES: ReadonlySet<string> = new Set(['cribl', 'criblmetrics', 'datagen']);

/**
 * Which category a Source belongs to. Order matters: `internal` is checked first so Cribl's own
 * telemetry never gets pulled into `streaming`, and `scheduled` is checked before the
 * `streaming` fallback.
 *
 * A Collector counts as `scheduled` whether or not its schedule is currently enabled — an ad-hoc
 * Collector is still a Collector, and that's where a reader will look for it. (Cadence detection
 * takes the stricter line and ignores a disabled schedule; see `RawInput.cronSchedule`.)
 */
export function categorizeSource(input: Pick<RawInput, 'type' | 'cronSchedule'>): SourceCategory {
  if (INTERNAL_SOURCE_TYPES.has(input.type)) return 'internal';
  if (input.type === 'collection' || (input.cronSchedule !== undefined && input.cronSchedule !== '')) return 'scheduled';
  return 'streaming';
}

/**
 * The same decision for a built graph node rather than a raw config object, so the canvas and the
 * table can filter without either of them reaching into `api/` shapes themselves.
 *
 * `refType` carries the connector type on every Source node, and `raw` is that Source's own
 * `RawInput` — the one place `cronSchedule` survives onto the graph. Returns `undefined` for any
 * node that isn't a Source (or one built without its raw config, e.g. a synthetic row), which
 * callers must treat as "not filterable, leave visible" rather than as a non-match.
 */
export function nodeSourceCategory(node: { kind?: string; refType?: string; raw?: unknown }): SourceCategory | undefined {
  if (node.kind !== undefined && node.kind !== 'source') return undefined;
  if (node.refType === undefined) return undefined;
  const raw = node.raw as { cronSchedule?: string } | undefined;
  return categorizeSource({ type: node.refType, cronSchedule: raw?.cronSchedule });
}

/** Whether a node passes the current filter. `'all'` always matches, and a node whose category
 *  can't be determined stays visible — filtering something out on missing information would hide
 *  real topology. */
export function nodeMatchesSourceCategory(node: { kind?: string; refType?: string; raw?: unknown }, filter: SourceCategoryFilter): boolean {
  if (filter === 'all') return true;
  const category = nodeSourceCategory(node);
  return category === undefined || category === filter;
}
