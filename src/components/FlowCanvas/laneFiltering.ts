/**
 * The filter chain both Signal Path canvases share.
 *
 * Extracted rather than copied because the detailed and compact canvases must agree, exactly, on
 * which components are visible: the status filter, the Source-type switcher, per-lane search with
 * its cross-lane propagation, and "Top N Active" all have to mean the same thing in both, or
 * switching style would silently change what you are looking at. Everything here is pure — it takes
 * a graph, the already-fetched metrics, and the current control state, and returns node lists.
 *
 * Lives beside the canvases rather than in `lib/` because it depends on `SignalPathMetrics`, which
 * is Signal Path's own per-source attribution model and not a general topology concept.
 */

import type { FlowGraph, GraphEdge, GraphNode, HealthStatus, NodeKind, StatusFilter } from '../../lib/types';
import { END_ROUTE_ID } from '../../lib/topology';
import type { ComponentStats, SignalPathMetrics } from '../../lib/topologyConfigOnlyMetrics';
import type { WorkerStatusRow } from '../../api/workers';
import { workerRowsForNode } from '../../hooks/useWorkerStatus';
import { nodeMatchesSourceCategory, type SourceCategoryFilter } from '../../lib/sourceCategory';
import { matchesStatusFilter as matchesHealthStatusFilter } from '../../lib/health';
import { deriveNodeStatus, deriveRouteRuleStatuses } from './nodeStatus';

export const LANE_TITLE: Record<NodeKind, string> = {
  source: 'Sources',
  prePipeline: 'Pre-Processing',
  routes: 'Routes',
  pipeline: 'Pipelines',
  postPipeline: 'Post-Processing',
  destination: 'Destinations',
  outputRouter: 'Destinations',
};

export interface LaneControlState {
  search: string;
}

export const DEFAULT_LANE_CONTROL: LaneControlState = { search: '' };

/** Every lane's search state at once — what both canvases take as a prop. Owned by the page rather
 *  than by either canvas, so the text survives switching canvas style: the switcher changes how the
 *  deployment is drawn, never which components are on screen. */
export type LaneControls = Partial<Record<NodeKind, LaneControlState>>;

/** One lane and the nodes `computeLaneOrder` put in it, before any filtering. */
export interface Lane {
  lane: NodeKind;
  nodes: GraphNode[];
}

export function hasVolume(stats: ComponentStats | undefined): boolean {
  return (stats?.inEvents ?? 0) > 0 || (stats?.outEvents ?? 0) > 0;
}

/** Real per-card status filtering — `stats`/`workerRows` are the same data the card itself already
 *  reads for its own headline numbers and op-status color, so a card that matches here is always
 *  consistent with what it visibly shows. Routes is exempt entirely at the call site (it's a single
 *  table node with no card-level stats of its own — the same reasoning it's already exempt from the
 *  per-lane search). */
export function matchesStatusFilter(
  node: GraphNode,
  stats: ComponentStats | undefined,
  workerRows: WorkerStatusRow[] | undefined,
  filter: StatusFilter,
): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'enabled':
      return !node.disabled;
    case 'active':
    case 'nodata': {
      // One definition of "Active", shared with Flow Explorer. These two used to be *volume*-based
      // here (`hasVolume`) and *health*-based there (`lib/health.ts`), so the same top-bar button
      // selected two different populations: measured on the test org, "Active" kept 12 Sources in
      // Flow Explorer and 7 here. A component that is failing but carrying no volume is the clearest
      // case — Flow Explorer listed it, this canvas hid it, and hiding a fault behind the default
      // filter is exactly backwards.
      //
      // Cadence stays an explicit override because `deriveNodeStatus` deliberately does not read it:
      // a Source resting between scheduled runs is working correctly, and hiding it was the bug the
      // `idle` status was introduced to fix. An *overdue* Source counts as active too, for the
      // opposite reason — it has no volume and is not fine.
      if (node.cadence?.idle === true || node.cadence?.overdue === true) return filter === 'active';
      return matchesHealthStatusFilter(deriveNodeStatus(node, stats, workerRows), filter, node.disabled);
    }
    case 'unhealthy': {
      // Per-component fallback only: both canvases pass a whole-flow scope instead (see
      // `computeUnhealthyFlowScope`), so this runs only if one ever calls without it.
      // A Source past its own schedule is genuinely unhealthy and has to match here, even though
      // no Worker reports a connector fault — nothing is wrong with the *connector*, the data has
      // simply stopped arriving, which is precisely the failure this filter is for.
      if (node.cadence?.overdue === true) return true;
      // Otherwise exactly what the card paints. This used to read only the per-Worker flag, which
      // left every Pipeline out (no Workers to report) and every "receiving but not sending"
      // Destination too — so a red card could be missing from the one filter meant to find it.
      const status = deriveNodeStatus(node, stats, workerRows);
      return status === 'failed' || status === 'degraded';
    }
  }
}

/** The real Source(s) a given component is attributable to — its own id, if it's a Source itself,
 *  else the `sourceNodeId`s from its own already-computed per-source attribution
 *  (`SignalPathMetrics.byNodeId`/`byRuleId`, the same data the Sources table and the capture default
 *  filter both already read). This is what the per-lane search filters use to propagate a match
 *  across component *types* — a real cross-lane connection, not a label-text coincidence. */
export function sourceIdsOfNode(node: GraphNode, metrics: SignalPathMetrics | undefined): Set<string> {
  if (node.kind === 'source') return new Set([node.id]);
  const sources = metrics?.byNodeId.get(node.id)?.sources ?? [];
  const result = new Set<string>();
  for (const s of sources) {
    // A normal row's own `sourceNodeId` already names the one real Source it's attributed to. An
    // Output Router "Multiple Sources" row (see `SourceShare.attributedSourceIds`'s own doc
    // comment) has no single real source of its own — its placeholder `sourceNodeId` would never
    // match anything real, so this unions in every one of the router's own genuine member sources
    // instead, letting the connecting line color correctly and a hover on any of them still
    // include this row's own destination, rather than reading as permanently unattributed.
    if (s.attributedSourceIds) for (const id of s.attributedSourceIds) result.add(id);
    else result.add(s.sourceNodeId);
  }
  return result;
}

export function sourceIdsOfRule(ruleId: string, metrics: SignalPathMetrics | undefined): Set<string> {
  const sources = metrics?.byRuleId.get(ruleId)?.sources ?? [];
  return new Set(sources.map((s) => s.sourceNodeId));
}

export function intersects(a: Set<string>, b: Set<string>): boolean {
  for (const id of a) if (b.has(id)) return true;
  return false;
}

/** `true` when `nodeSourceIds` overlaps *every* one of `activeSets` — "reachable from every
 *  currently-active lane filter at once". An empty `activeSets` (nothing filtered) always passes. */
export function connectivityOk(nodeSourceIds: Set<string>, activeSets: Set<string>[]): boolean {
  return activeSets.every((set) => intersects(nodeSourceIds, set));
}

/**
 * One lane's restriction on every other lane: the Sources its own matches are attributed to, plus —
 * for a window where that attribution doesn't exist — the components and rules those matches reach in
 * config. A candidate passes on either, which is what keeps a searched flow whole when only part of
 * it has observed traffic.
 */
export interface LaneRestriction {
  ids: Set<string>;
  nodeIds?: Set<string>;
  ruleIds?: Set<string>;
}

/** `true` when the candidate satisfies *every* active lane restriction — the same
 *  AND-across-simultaneous-filters semantics `connectivityOk` applies, widened so config can answer
 *  where attribution is silent. */
export function passesRestrictions(
  candidate: { sourceIds: Set<string>; nodeId?: string; ruleId?: string },
  restrictions: readonly LaneRestriction[],
): boolean {
  return restrictions.every(
    (restriction) =>
      intersects(candidate.sourceIds, restriction.ids) ||
      (candidate.nodeId !== undefined && (restriction.nodeIds?.has(candidate.nodeId) ?? false)) ||
      (candidate.ruleId !== undefined && (restriction.ruleIds?.has(candidate.ruleId) ?? false)),
  );
}

/** One real-source-id set per lane that currently has an active text query — a node/rule anywhere
 *  in the graph stays visible only if its own attributed sources overlap *every* one of these sets
 *  (see `connectivityOk`), the same AND-across-simultaneous-filters semantics the real page uses.
 *  Routes is excluded as a *contributor* (its own lane has no card-level attribution of its own to
 *  seed from — matched rule ids are handled separately by each canvas), but its rule rows are still
 *  narrowed *by* other lanes' restrictions, same as every other component. */
export function computeActiveLaneSourceSets(
  lanes: Lane[],
  laneControls: Partial<Record<NodeKind, LaneControlState>>,
  metrics: SignalPathMetrics | undefined,
): { lane: NodeKind; ids: Set<string> }[] {
  const entries: { lane: NodeKind; ids: Set<string> }[] = [];
  for (const { lane, nodes: laneNodes } of lanes) {
    if (lane === 'routes') continue;
    const q = (laneControls[lane]?.search ?? '').trim().toLowerCase();
    if (!q) continue;
    const matched = new Set<string>();
    for (const n of laneNodes) {
      if (n.label.toLowerCase().includes(q)) {
        for (const sid of sourceIdsOfNode(n, metrics)) matched.add(sid);
      }
    }
    if (matched.size > 0) entries.push({ lane, ids: matched });
  }
  return entries;
}

/** "Top N Active" — the real ids of the top `count` *active* Source nodes by volume (the larger of
 *  each Source's own `inEvents`/`outEvents`, since a Source's own real traffic can show up on either
 *  side of `ComponentStats` depending on how it's wired). Ranked only among Sources with real,
 *  non-zero volume, so a genuinely quiet graph shows fewer than N rather than padding the list out
 *  with idle ones. `undefined` when the filter is off, meaning "no restriction" everywhere it's
 *  consulted. */
export function computeTopSourceIds(
  graph: FlowGraph,
  metrics: SignalPathMetrics | undefined,
  enabled: boolean | undefined,
  count: number | undefined,
): Set<string> | undefined {
  if (!enabled) return undefined;
  const ranked = graph.nodes
    .filter((n) => n.kind === 'source')
    .map((n) => {
      const stats = metrics?.byNodeId.get(n.id);
      return { id: n.id, volume: Math.max(stats?.inEvents ?? 0, stats?.outEvents ?? 0) };
    })
    .filter((r) => r.volume > 0)
    .sort((a, b) => b.volume - a.volume)
    .slice(0, count);
  return new Set(ranked.map((r) => r.id));
}

/** Everything on a flow that passes through a failed or degraded component. */
export interface UnhealthyFlowScope {
  nodeIds: Set<string>;
  ruleIds: Set<string>;
}

/**
 * What the "Unhealthy" filter shows: not the failing components alone, but every component and Route
 * rule on a flow running through one, so a problem can be read end to end — which Source feeds it,
 * which rule dispatched it, where it was going — instead of as isolated cards with their context
 * filtered away.
 *
 * From each failing component it walks the graph both ways. Going up answers "what feeds this",
 * going down "where does this go", and doing both from the component itself is what keeps unrelated
 * traffic out: walking back from a failing Destination through a Pipeline shared with a healthy one
 * never turns around and follows that other path forward again.
 *
 * Two narrowings keep a shared Pipeline from dragging in everything it touches. An edge is only
 * followed if a rule that genuinely carries this component's traffic is on it — a rule that is
 * disabled or unreachable carries nothing, and never opens a path. And a component is only entered
 * if its own attributed Sources overlap the failing one's. Where attribution is genuinely unknown
 * (a component with no per-source rows, endRoute, which Cribl reports no attribution for at all) the
 * path stays open rather than closing on an absence of evidence — this app's established stance
 * everywhere else, and the safe direction for a filter whose whole job is not hiding faults.
 */
export function computeUnhealthyFlowScope(
  graph: FlowGraph,
  metrics: SignalPathMetrics | undefined,
  workerStatusByNodeId: Map<string, WorkerStatusRow[]> | undefined,
): UnhealthyFlowScope {
  const nodeIds = new Set<string>();
  const ruleIds = new Set<string>();

  const statusOf = (node: GraphNode) =>
    deriveNodeStatus(
      node,
      metrics?.byNodeId.get(node.id),
      workerStatusByNodeId ? workerRowsForNode(node, workerStatusByNodeId) : undefined,
    );
  // Routes is excluded as a seed: it has no status of its own, and its rules are never a fault.
  const seeds = graph.nodes.filter((n) => n.kind !== 'routes' && (statusOf(n) === 'failed' || statusOf(n) === 'degraded'));
  if (seeds.length === 0) return { nodeIds, ruleIds };

  const routesNode = graph.nodes.find((n) => n.kind === 'routes');
  const ruleStatus: Map<string, HealthStatus> = routesNode
    ? deriveRouteRuleStatuses(routesNode, metrics, (id) => graph.nodes.some((n) => n.id === id))
    : new Map();
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));
  const outgoing = new Map<string, GraphEdge[]>();
  const incoming = new Map<string, GraphEdge[]>();
  for (const edge of graph.edges) {
    if (!outgoing.has(edge.fromId)) outgoing.set(edge.fromId, []);
    outgoing.get(edge.fromId)!.push(edge);
    if (!incoming.has(edge.toId)) incoming.set(edge.toId, []);
    incoming.get(edge.toId)!.push(edge);
  }

  for (const seed of seeds) {
    const sources = sourceIdsOfNode(seed, metrics);
    /** The rules on this edge that genuinely carry the seed's traffic. */
    const rulesCarrying = (edge: GraphEdge): string[] =>
      (edge.routeIds ?? []).filter((ruleId) => {
        if (ruleStatus.get(ruleId) === 'inert') return false; // disabled or unreachable: carries nothing.
        if (sources.size === 0 || ruleId === END_ROUTE_ID) return true; // no attribution to narrow by.
        return intersects(sourceIdsOfRule(ruleId, metrics), sources);
      });
    const passable = (edge: GraphEdge) => (edge.routeIds ?? []).length === 0 || rulesCarrying(edge).length > 0;
    /** An edge whose rules have no per-source attribution to narrow by — endRoute above all, which
     *  Cribl reports nothing for. What arrives at the far end can't be matched to this component's
     *  Sources, so the far end is taken on the rule's word rather than dropped: otherwise the
     *  endRoute row shows with the Destination it feeds filtered out from beside it. */
    const unattributed = (edge: GraphEdge) =>
      rulesCarrying(edge).some((ruleId) => ruleId === END_ROUTE_ID || sourceIdsOfRule(ruleId, metrics).size === 0);
    const reaches = (node: GraphNode) =>
      node.kind === 'routes' || sources.size === 0 || intersects(sourceIdsOfNode(node, metrics), sources);

    const walk = (direction: 'up' | 'down') => {
      const seen = new Set([seed.id]);
      const queue = [seed.id];
      while (queue.length > 0) {
        const id = queue.shift()!;
        nodeIds.add(id);
        for (const edge of (direction === 'up' ? incoming.get(id) : outgoing.get(id)) ?? []) {
          if (!passable(edge)) continue;
          for (const ruleId of rulesCarrying(edge)) ruleIds.add(ruleId);
          const nextId = direction === 'up' ? edge.fromId : edge.toId;
          const next = nodeById.get(nextId);
          if (!next || seen.has(nextId) || !(reaches(next) || unattributed(edge))) continue;
          seen.add(nextId);
          queue.push(nextId);
        }
      }
    };
    walk('up');
    walk('down');
  }

  return { nodeIds, ruleIds };
}

export interface LaneFilterContext {
  lane: NodeKind;
  laneNodes: GraphNode[];
  metrics: SignalPathMetrics | undefined;
  workerStatusByNodeId: Map<string, WorkerStatusRow[]> | undefined;
  effectiveStatusFilter: StatusFilter;
  sourceCategory: SourceCategoryFilter;
  query: string;
  activeLaneSourceSets: { lane: NodeKind; ids: Set<string> }[];
  /** The config half of the same restriction — see `computeActiveLaneConfigSets`. */
  activeLaneConfigSets?: { lane: NodeKind; nodeIds: Set<string>; ruleIds: Set<string> }[];
  topSourceIds: Set<string> | undefined;
  /** Set only while the "Unhealthy" filter is active — see `computeUnhealthyFlowScope`. */
  unhealthyScope?: UnhealthyFlowScope;
}

/**
 * The whole per-lane filter chain, in the order it has always run: status, then Source type, then
 * this lane's own text query, then cross-lane connectivity.
 *
 * Routes is exempt from the first three — it is a single table node whose own search narrows the
 * *rule rows* inside it rather than the lane's node list, and it has no card-level stats for a
 * status filter to evaluate. It is also exempt from "Top N Active", deliberately and per explicit
 * direction, the same way it is already exempt from every ordinary status filter value.
 */
export function filterLaneNodes(ctx: LaneFilterContext): GraphNode[] {
  const { lane, laneNodes, metrics, workerStatusByNodeId, effectiveStatusFilter, sourceCategory, query } = ctx;

  /**
   * A search asks "show me this flow". The status filter answers a different question — "show me
   * what is busy, or idle, or failing" — and applied together the second amputates the first: under
   * the default "Active" filter every quiet component is already gone before the search runs, so a
   * searched flow came back missing exactly the segments with no traffic. Measured on a two-flow
   * search: one flow returned instead of two, and 3 edges instead of 6.
   *
   * So while any lane search is active the status filter yields, and text plus connectivity decide
   * what is shown. Status still colours every component that appears — a quiet segment shows up blue
   * or grey rather than disappearing, which is the whole point of asking to see the flow.
   */
  const searchActive = query !== '' || ctx.activeLaneSourceSets.length > 0 || (ctx.activeLaneConfigSets?.length ?? 0) > 0;

  const statusFiltered =
    lane === 'routes' || searchActive
      ? laneNodes
      : // "Unhealthy" keeps whole flows rather than testing each card on its own, so the components
        // around a fault stay on screen with it.
        effectiveStatusFilter === 'unhealthy' && ctx.unhealthyScope
        ? laneNodes.filter((n) => ctx.unhealthyScope!.nodeIds.has(n.id))
        : laneNodes.filter((n) =>
            matchesStatusFilter(
              n,
              metrics?.byNodeId.get(n.id),
              workerStatusByNodeId ? workerRowsForNode(n, workerStatusByNodeId) : undefined,
              effectiveStatusFilter,
            ),
          );

  // Source-type switcher. Only the Sources lane has a type to filter on; every other lane is left
  // untouched so the downstream topology a filtered Source feeds still renders, rather than the
  // canvas losing its middle and right-hand side.
  const categoryFiltered =
    lane === 'source' ? statusFiltered.filter((n) => nodeMatchesSourceCategory(n, sourceCategory)) : statusFiltered;

  // The searched lane keeps its own name matches *and* whatever else in that same lane sits on their
  // flow. One flow can pass through a lane more than once — a Pipeline that chains into another, an
  // Output Router fanning out to its Destinations — and filtering the lane by name alone cut those
  // hops out, so the drawing stopped dead at the matched component: searching "sample" ended the
  // flow at `splunk_sample_2` instead of continuing through `passthru` to its Destination.
  //
  // Config connectivity decides this, not attribution: it is a topological fact about the lane's own
  // components, where a shared-Source overlap would pull in a Pipeline that merely happens to carry
  // the same traffic elsewhere.
  const ownLaneConfig = (ctx.activeLaneConfigSets ?? []).find((e) => e.lane === lane);
  const textFiltered =
    lane === 'routes' || query === ''
      ? categoryFiltered
      : categoryFiltered.filter((n) => n.label.toLowerCase().includes(query) || (ownLaneConfig?.nodeIds.has(n.id) ?? false));

  // Cross-lane connectivity — narrows to whatever's actually attributable to every *other* active
  // lane's own matches (this lane's own set is excluded so a node that already matched its own
  // lane's text query is never accidentally hidden by its own contribution). "Top N Active", unlike
  // a per-lane search, applies to every non-Routes lane including Sources itself, so it's appended
  // unconditionally rather than excluded for its own lane.
  const configByLane = new Map((ctx.activeLaneConfigSets ?? []).map((e) => [e.lane, e]));
  const otherLaneRestrictions: LaneRestriction[] = [
    ...ctx.activeLaneSourceSets
      .filter((e) => e.lane !== lane)
      .map((e) => ({ ids: e.ids, nodeIds: configByLane.get(e.lane)?.nodeIds, ruleIds: configByLane.get(e.lane)?.ruleIds })),
    // A lane whose matches have no attribution at all contributes nothing above — in a quiet window
    // that left the search narrowing its own lane and nothing else. Config answers for it instead.
    ...(ctx.activeLaneConfigSets ?? [])
      .filter((e) => e.lane !== lane && !ctx.activeLaneSourceSets.some((s) => s.lane === e.lane))
      .map((e) => ({ ids: new Set<string>(), nodeIds: e.nodeIds, ruleIds: e.ruleIds })),
    // "Top N Active" is volume-based by definition, so it gets no config fallback: a Source with no
    // traffic is exactly what it exists to exclude.
    ...(ctx.topSourceIds ? [{ ids: ctx.topSourceIds }] : []),
  ];

  return lane === 'routes'
    ? textFiltered
    : textFiltered.filter((n) => passesRestrictions({ sourceIds: sourceIdsOfNode(n, metrics), nodeId: n.id }, otherLaneRestrictions));
}
