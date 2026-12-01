/**
 * What colour a Signal Path node and Route rule show, as pure functions of what the canvas can
 * actually see.
 *
 * Its own module rather than exports on `NodeCard` because both Signal Path canvases — the detailed
 * cards and the compact chips — and the status filter all need the *same* answer, and a second copy
 * of any of this is exactly how the two styles would start disagreeing about a colour.
 */
import type { GraphNode, HealthStatus } from '../../lib/types';
import {
  deriveComponentStatus,
  deriveRouteStatus,
  flagFailureTier,
  forwardingFailureTier,
  isUnconditionalMatchFilter,
  unreachableRouteIds,
} from '../../lib/componentStatus';
import type { ComponentStats, SignalPathMetrics } from '../../lib/topologyConfigOnlyMetrics';
import { END_ROUTE_ID } from '../../lib/topology';
import { nodeSourceCategory, SOURCE_CATEGORY_LABEL } from '../../lib/sourceCategory';
import type { WorkerStatusRow } from '../../api/workers';
import { healthFromWorkerRows } from '../../hooks/useWorkerStatus';
import type { RuleLike } from './NodeCard';

// Only these three kinds have a real per-Worker connector status endpoint, so only their Worker rows
// feed a status or a worker-alert badge. Pipelines get their failure signal from `pipe.err_events`
// instead, and Routes from nothing at all.
export const OP_STATUS_KINDS = new Set(['source', 'destination', 'outputRouter']);

/** The real connector type behind an endpoint node — `datagen`, `splunk_hec`, `s3`. Only the three
 *  endpoint kinds have one; Pipelines and Routes are Cribl's own constructs, not connectors. */
function connectorTypeOf(node: GraphNode): string | undefined {
  if (node.kind !== 'source' && node.kind !== 'destination' && node.kind !== 'outputRouter') return undefined;
  return (node.raw as { type?: string } | undefined)?.type;
}

/**
 * The connector-type line a node shows, with this Source's own category appended —
 * "datagen · Internal".
 *
 * Only Sources get a category: it is derived from real config (`lib/sourceCategory.ts` documents
 * how, and why this taxonomy rather than Cribl's UI-side Push/Pull/Internal), and nothing
 * equivalent exists for a Destination — Cribl's own Destinations page is a flat list with no
 * grouping behind it, so a category there could only be a hand-kept guess. Destinations keep the
 * bare connector type they already had.
 *
 * It reads as the same words as the top bar's Source filter on purpose, so a card answers "why is
 * this one still on screen under Scheduled?" without the reader going to look it up. Here rather
 * than on `NodeCard` so the compact hovercard says the same thing about the same component.
 */
export function nodeTypeLine(node: GraphNode): string | undefined {
  const type = connectorTypeOf(node);
  if (type === undefined) return undefined;
  const category = nodeSourceCategory(node);
  return category ? `${type} · ${SOURCE_CATEGORY_LABEL[category]}` : type;
}

/** `in`/`out` on an Enabled card default to 0 rather than a blank/"n/a" — per explicit direction,
 *  the card's own compact headline always shows a number. (The drawer, opened by clicking the
 *  card, keeps its own more precise "n/a" for a genuine structural gap vs. a real, honest zero;
 *  this simpler card-level rule doesn't distinguish the two, by request.) */
export function cardValue(stats: ComponentStats | undefined, direction: 'in' | 'out', unit: 'events' | 'bytes'): number {
  const key = `${direction}${unit === 'events' ? 'Events' : 'Bytes'}` as keyof ComponentStats;
  const v = stats?.[key];
  return typeof v === 'number' ? v : 0;
}

/**
 * The component status model (CLAUDE.md), applied to one node from what the canvas can actually
 * see.
 *
 * Deliberately events-only: a status has to mean the same thing regardless of which unit the top
 * bar happens to be showing.
 *
 * Routes is not handled here: the Routes card carries no status at all, and its rules are resolved
 * by `deriveRouteRuleStatuses` below.
 */
export function deriveNodeStatus(
  node: GraphNode,
  stats: ComponentStats | undefined,
  workerRows: WorkerStatusRow[] | undefined,
): HealthStatus {
  const inValue = cardValue(stats, 'in', 'events');
  const outValue = cardValue(stats, 'out', 'events');
  const hasRealVolume = inValue > 0 || outValue > 0;
  const isPipelineRole = node.kind === 'pipeline' || node.kind === 'prePipeline' || node.kind === 'postPipeline';
  const forwards = isPipelineRole || node.kind === 'destination' || node.kind === 'outputRouter';
  // A Collector has no per-Worker connector status at all: confirmed live that with one configured,
  // running and deployed, `/w/:wid/system/status/inputs` returns only the push/internal Sources —
  // and that the per-id form returns a stub whose health is always `Unknown`. Either way there is
  // nothing for a Worker to report, so a Collector's failure evidence comes from its runs instead,
  // which reach this card as `node.failureTier`.
  const isCollector = node.kind === 'source' && node.refType === 'collection';

  const workerRowsForStatus = OP_STATUS_KINDS.has(node.kind) ? workerRows : undefined;
  const failedWorkers = workerRowsForStatus?.filter((r) => r.health === 'Red' || r.health === 'Yellow').length;
  const failures = forwards
    ? forwardingFailureTier({
        inEvents: inValue,
        outEvents: outValue,
        failedUnits: failedWorkers,
        totalUnits: workerRowsForStatus?.length,
        // Real `pipe.err_events`. Errors while still forwarding read orange; with nothing forwarded,
        // red — the same one question every other failure asks.
        errorEvents: isPipelineRole ? stats?.errEvents : undefined,
      })
    : // Sources: deliberately *not* cadence — a Collector that stopped being run attempted nothing
      // and therefore failed nothing, which is idle rather than failed.
      isCollector
        ? (node.failureTier ?? 'unknown')
        : flagFailureTier(
            workerRowsForStatus?.length
              ? healthFromWorkerRows(workerRows) === 'failed'
                ? 'Red'
                : healthFromWorkerRows(workerRows) === 'degraded'
                  ? 'Yellow'
                  : 'Green'
              : undefined,
          );

  const hasData = forwards ? outValue > 0 : hasRealVolume;
  return deriveComponentStatus({
    enabled: !node.disabled,
    // `wired` is set by the graph builders from the edges they produced; absent means the node
    // predates that pass, in which case assume wired rather than greying it out wrongly.
    wired: node.wired !== false,
    failures,
    anySuccess: hasData,
    hasData,
  });
}

/**
 * The enabled `final` catch-all rule, if this table has one — the rule that makes every rule below it,
 * and endRoute, unreachable. Returned with its position so a tooltip can name it: "nothing reaches
 * this" is only useful if it also says what is claiming everything.
 */
export function routeBlockingRule(routesNode: GraphNode): { name: string; index: number } | undefined {
  const rules = (routesNode.raw as { routes: RuleLike[] } | undefined)?.routes ?? [];
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (!rule.disabled && rule.final && isUnconditionalMatchFilter(rule.filter)) return { name: rule.name, index: i + 1 };
  }
  return undefined;
}

/**
 * Every Route rule's own status in one Routes node, plus endRoute's under `END_ROUTE_ID`.
 *
 * A rule's status is its own and nothing else's — see `deriveRouteStatus` for why it no longer
 * inherits from what it dispatches to. "Carried" is the sum of the rule's cascade-corrected
 * per-source rows rather than its raw `route.in_events`: Cribl reports raw matches for a rule even
 * when an earlier `final` rule claimed those events, and for a disabled rule too, so the raw figure
 * would paint a rule green that never saw a single event.
 *
 * `nodeExists` lets endRoute read grey when the default output it falls through to doesn't resolve
 * to a real Destination on the canvas — there is nothing at the far end of that path.
 */
export function deriveRouteRuleStatuses(
  routesNode: GraphNode,
  metrics: SignalPathMetrics | undefined,
  nodeExists: (id: string) => boolean,
): Map<string, HealthStatus> {
  const statuses = new Map<string, HealthStatus>();
  const rules = (routesNode.raw as { routes: RuleLike[] } | undefined)?.routes ?? [];
  const reach = unreachableRouteIds(rules);
  for (const rule of rules) {
    const carriedEvents = (metrics?.byRuleId.get(rule.id)?.sources ?? []).reduce((sum, s) => sum + s.inEvents, 0);
    statuses.set(
      rule.id,
      deriveRouteStatus({ disabled: Boolean(rule.disabled), unreachable: reach.ruleIds.has(rule.id), carriedEvents }),
    );
  }
  if (routesNode.endRoute) {
    statuses.set(
      END_ROUTE_ID,
      deriveRouteStatus({
        disabled: false,
        unreachable: reach.endRouteUnreachable || !nodeExists(routesNode.endRoute.destinationId),
        carriedEvents: metrics?.fallthroughEventsByRoutesId?.get(routesNode.id) ?? 0,
      }),
    );
  }
  return statuses;
}
