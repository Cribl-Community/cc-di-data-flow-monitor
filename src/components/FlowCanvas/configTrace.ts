/**
 * The path through a component according to config alone, for a window where live attribution has
 * nothing to say.
 *
 * Signal Path's wiring is drawn from per-source attribution, which is exact while data is flowing
 * and empty when it isn't. The compact canvas draws one path at a time, so in a quiet window it had
 * nothing to anchor to and fell back on the wrong conclusion — no rule matched, therefore the
 * traffic is unrouted, therefore draw it to endRoute. A Source wired through a named rule appeared
 * to fall through to the default output, while the detailed canvas one switch away kept drawing the
 * real configured path, because that canvas draws every configured edge regardless.
 *
 * This walks the config graph instead: out from the traced component in both directions, following
 * only the rules that could carry it (`configRoutePathsForSource`). It is used *only* when
 * attribution is genuinely absent — never to override real observed data.
 */

import { END_ROUTE_ID } from '../../lib/topology';
import type { FlowGraph, GraphEdge, GraphNode, NodeKind } from '../../lib/types';
import { configRoutePathsForSource, type ConfigRule } from '../../lib/routeConfigMatch';
import { realRawIdOf } from '../../lib/topologyConfigOnlyMerge';
import type { SignalPathMetrics } from '../../lib/topologyConfigOnlyMetrics';
import { hasVolume, intersects, sourceIdsOfNode, sourceIdsOfRule } from './laneFiltering';

export interface ConfigTrace {
  /** Edges on the configured path through the traced component. */
  edgeIds: Set<string>;
  /** Route rules on that path, `END_ROUTE_ID` included when the fallthrough is genuinely reachable. */
  ruleIds: Set<string>;
  reachesEndRoute: boolean;
}

/** Cribl's own `${type}:${id}` shape for a Source, which is what a Route filter compares
 *  `__inputId` against. `undefined` for anything that isn't a Source. Uses `realRawIdOf` so a node
 *  from the merged "All Worker Groups" graph resolves to its real Cribl id rather than its scoped
 *  one. */
export function inputMetricsKeyOf(node: GraphNode): string | undefined {
  if (node.kind !== 'source' || !node.refType) return undefined;
  return `${node.refType}:${realRawIdOf(node.id)}`;
}

/**
 * Config-derived connectivity for the per-lane search: one entry per lane that currently has a text
 * query, holding every component and rule the matched components reach in config.
 *
 * The search narrows the *other* lanes by attributed Sources, which exist only where traffic was
 * observed. In a quiet window that means a match narrowed nothing at all, and with partial traffic it
 * kept the attributed segments and dropped the rest — a searched flow with holes in it. This is the
 * config half: a candidate passes on attribution *or* on config, so the flow stays whole either way.
 */
export function computeActiveLaneConfigSets(
  lanes: readonly { lane: NodeKind; nodes: GraphNode[] }[],
  laneControls: Partial<Record<NodeKind, { search: string }>>,
  graph: FlowGraph,
): { lane: NodeKind; nodeIds: Set<string>; ruleIds: Set<string> }[] {
  const entries: { lane: NodeKind; nodeIds: Set<string>; ruleIds: Set<string> }[] = [];
  for (const { lane, nodes } of lanes) {
    // Routes contributes no restriction of its own, matching the attribution half: its rule rows are
    // narrowed *by* other lanes, never the other way round.
    if (lane === 'routes') continue;
    const query = (laneControls[lane]?.search ?? '').trim().toLowerCase();
    if (!query) continue;

    const nodeIds = new Set<string>();
    const ruleIds = new Set<string>();
    for (const node of nodes) {
      if (!node.label.toLowerCase().includes(query)) continue;
      nodeIds.add(node.id);
      const trace = computeConfigTrace(graph, node.id);
      if (!trace) continue;
      for (const edge of graph.edges) {
        if (!trace.edgeIds.has(edge.id)) continue;
        nodeIds.add(edge.fromId);
        nodeIds.add(edge.toId);
      }
      for (const ruleId of trace.ruleIds) ruleIds.add(ruleId);
    }
    if (nodeIds.size > 0) entries.push({ lane, nodeIds, ruleIds });
  }
  return entries;
}

/**
 * Which Route rules an edge *into* Routes belongs to — the one hop nothing in config names, because
 * Cribl decides the rule at dispatch time.
 *
 * Shared by both canvases so a line means the same thing in each: attribution first (the rules whose
 * attributed Sources overlap this origin's), config second (what this origin's own filters could
 * reach), and endRoute only when nothing else claims the traffic. `sourceFilter` narrows to the
 * Sources a hover is tracing; without it every Source on the edge counts, which is what the detailed
 * canvas needs, since it draws every edge at once rather than one path at a time.
 *
 * `[]` means even config can't tell, leaving the caller to anchor at the Routes card itself rather
 * than drop the line.
 */
export function incomingRuleIdsFor(opts: {
  graph: FlowGraph;
  /** The Source, or Pre-Processing Pipeline, on the upstream end of the edge. */
  origin: GraphNode;
  /** The table's rules, in evaluation order — the returned ids keep that order. */
  rules: readonly ConfigRule[];
  metrics: SignalPathMetrics | undefined;
  sourceFilter?: Set<string>;
}): string[] {
  const { graph, origin, rules, metrics, sourceFilter } = opts;

  const edgeSources = new Set<string>();
  for (const id of sourceIdsOfNode(origin, metrics)) if (!sourceFilter || sourceFilter.has(id)) edgeSources.add(id);

  const matched = rules.filter((rule) => intersects(sourceIdsOfRule(rule.id, metrics), edgeSources)).map((rule) => rule.id);
  if (matched.length > 0) return matched;

  // Nothing matched. With real volume on this origin that is itself the answer — its traffic matched
  // no rule, so it fell through — but with no volume it only means the window was quiet, and config
  // has to answer instead. Conflating the two is what used to draw idle Sources into endRoute.
  if (hasVolume(metrics?.byNodeId.get(origin.id))) return [END_ROUTE_ID];

  const configIds = configRuleIdsForOrigin(graph, origin);
  if (!configIds) return [];
  const fromConfig = rules.filter((rule) => configIds.has(rule.id)).map((rule) => rule.id);
  if (fromConfig.length > 0) return fromConfig;
  return configIds.has(END_ROUTE_ID) ? [END_ROUTE_ID] : [];
}

/**
 * The rules one *origin* of a Source→Routes hop could dispatch through — a Source itself, or a
 * Pre-Processing Pipeline answering for the Sources feeding it. `END_ROUTE_ID` is included when the
 * fallthrough is reachable, and `undefined` means "can't tell", which callers treat permissively.
 *
 * A trace's own rule set spans every rule on the path, which is right for deciding what to draw but
 * too coarse for deciding *where each wire starts*: two Sources feeding one Destination through two
 * different rules would each be wired to both rules, doubling the lines and implying dispatch that
 * config rules out.
 */
export function configRuleIdsForOrigin(graph: FlowGraph, origin: GraphNode): Set<string> | undefined {
  const routesNode = graph.nodes.find((n) => n.kind === 'routes' && n.workerGroupId === origin.workerGroupId);
  const rules = (routesNode?.raw as { routes: ConfigRule[] } | undefined)?.routes ?? [];
  const sources =
    origin.kind === 'source'
      ? [origin]
      : origin.kind === 'prePipeline'
        ? graph.edges
            .filter((e) => e.toId === origin.id)
            .map((e) => graph.nodes.find((n) => n.id === e.fromId))
            .filter((n): n is GraphNode => n?.kind === 'source')
        : [];
  if (sources.length === 0) return undefined;

  const ids = new Set<string>();
  for (const source of sources) {
    const key = inputMetricsKeyOf(source);
    if (!key) return undefined;
    const paths = configRoutePathsForSource(rules, key);
    for (const id of paths.ruleIds) ids.add(id);
    if (paths.reachesEndRoute) ids.add(END_ROUTE_ID);
  }
  return ids;
}

export function computeConfigTrace(graph: FlowGraph, tracedId: string): ConfigTrace | undefined {
  const isRule = tracedId.startsWith('rule:');
  const tracedRuleId = isRule ? tracedId.slice('rule:'.length) : undefined;
  const node = isRule ? undefined : graph.nodes.find((n) => n.id === tracedId);
  if (!isRule && !node) return undefined;

  // A rule row's own walk starts at the Routes node it belongs to; everything else starts at itself.
  const routesNode = graph.nodes.find((n) => n.kind === 'routes' && (!node || n.workerGroupId === node.workerGroupId));
  const startId = isRule ? routesNode?.id : tracedId;
  if (!startId) return undefined;

  const rules = (routesNode?.raw as { routes: ConfigRule[] } | undefined)?.routes ?? [];
  const nodeById = new Map(graph.nodes.map((n) => [n.id, n]));

  const outgoing = new Map<string, GraphEdge[]>();
  const incoming = new Map<string, GraphEdge[]>();
  for (const edge of graph.edges) {
    if (!outgoing.has(edge.fromId)) outgoing.set(edge.fromId, []);
    outgoing.get(edge.fromId)!.push(edge);
    if (!incoming.has(edge.toId)) incoming.set(edge.toId, []);
    incoming.get(edge.toId)!.push(edge);
  }

  const pathsForSource = (sourceNode: GraphNode) => {
    const key = inputMetricsKeyOf(sourceNode);
    return key ? configRoutePathsForSource(rules, key) : undefined;
  };
  /** The Sources feeding a Pre-Processing Pipeline, so its hop into Routes can be gated the same way
   *  a Source's own hop is. */
  const sourcesFeeding = (prePipelineId: string) =>
    (incoming.get(prePipelineId) ?? [])
      .map((e) => nodeById.get(e.fromId))
      .filter((n): n is GraphNode => n?.kind === 'source');

  /**
   * An edge on a QuickConnect leg: it names the Sources travelling along it, belongs to no rule, and
   * never touches Routes — a QuickConnect Source bypasses the table entirely.
   *
   * The Routes/Pre-Processing test is what keeps this from swallowing the Source→Routes hop, which
   * is also rule-less and also names its Sources but is gated separately (`qualifiesSource`).
   */
  /** The Sources whose QuickConnect leg owns this edge — empty for everything else. */
  const legOwners = (edge: GraphEdge) => edge.quickConnectSourceIds ?? [];

  // --- Phase 1: which rules is this trace about? ---
  const relevant = new Set<string>();
  /** Sources the walk reached along edges carrying no rule at all — a QuickConnect leg. They are the
   *  only Sources on such a path, and without them a rule-less path has nothing to narrow by. */
  const reachableSources = new Set<string>();
  if (tracedRuleId) {
    relevant.add(tracedRuleId);
  } else if (node?.kind === 'source') {
    // A QuickConnect Source bypasses Routes entirely, so the rules its own key happens to match say
    // nothing about where its data goes: its legs are its whole identity. Without this it adopted
    // the catch-all's rules and then failed its own leg's gate, lighting nothing at all.
    const ownsLegs = graph.edges.some((edge) => legOwners(edge).includes(node.id));
    if (ownsLegs) {
      reachableSources.add(node.id);
    } else {
      const paths = pathsForSource(node);
      for (const id of paths?.ruleIds ?? []) relevant.add(id);
      if (paths?.reachesEndRoute !== false) relevant.add(END_ROUTE_ID);
    }
  } else {
    // Rule identity is settled by the *first* rule-tagged edge in each direction: record those rules
    // and stop. Continuing past them was a real bug — a Pipeline shared by several rules hands back
    // all of their identities, so tracing a Destination fed by one of them adopted the others too and
    // lit their Sources, which config says can never reach it (confirmed: hovering the catch-all's
    // Destination lit `apache_error` and `b_json`, both claimed by earlier `final` rules).
    const seen = new Set([startId]);
    const queue = [startId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      // The walk never continues past Routes either — beyond that point every Source in the group
      // looks connected, which is the other half of the fan-out this phase exists to avoid.
      if (nodeById.get(id)?.kind === 'routes') continue;
      for (const edge of [...(incoming.get(id) ?? []), ...(outgoing.get(id) ?? [])]) {
        const edgeRules = edge.routeIds ?? [];
        const edgeLegs = legOwners(edge);
        if (edgeRules.length > 0 || edgeLegs.length > 0) {
          for (const ruleId of edgeRules) relevant.add(ruleId);
          for (const sourceId of edgeLegs) reachableSources.add(sourceId);
          continue;
        }
        const nextId = edge.fromId === id ? edge.toId : edge.fromId;
        if (nodeById.get(nextId)?.kind === 'source') reachableSources.add(nextId);
        if (seen.has(nextId)) continue;
        seen.add(nextId);
        queue.push(nextId);
      }
    }
    // A Pre-Processing Pipeline carries no rule of its own — it runs before Routes — so its rules are
    // whatever the Sources feeding it can dispatch through.
    if (node?.kind === 'prePipeline') {
      for (const sourceNode of sourcesFeeding(node.id)) {
        const paths = pathsForSource(sourceNode);
        for (const ruleId of paths?.ruleIds ?? []) relevant.add(ruleId);
        if (paths?.reachesEndRoute !== false) relevant.add(END_ROUTE_ID);
      }
    }
  }
  const reachesEndRoute = relevant.has(END_ROUTE_ID);

  // --- Phase 2: the path itself. ---
  /** The Sources a rule-less trace belongs to — a QuickConnect leg's own identity. */
  const identitySources = reachableSources;
  const ruleAllowed = (ruleId: string) => {
    if (relevant.size > 0) return relevant.has(ruleId);
    // No rules on this trace. A QuickConnect leg has none *by construction*, so no rule-tagged edge
    // can belong to it; only a trace with no identity at all (a component wired to nothing) stays
    // permissive, which is what that case has always needed.
    return identitySources.size === 0;
  };
  const qualifiesSource = (sourceNode: GraphNode) => {
    // No rules anywhere on this path (a QuickConnect leg, or a component wired to nothing): the only
    // Sources that belong are the ones the walk actually reached.
    if (relevant.size === 0) return reachableSources.size === 0 || reachableSources.has(sourceNode.id);
    const paths = pathsForSource(sourceNode);
    if (!paths) return true; // can't read this Source's key: stay permissive rather than hide wiring.
    if (paths.ruleIds.some((id) => relevant.has(id))) return true;
    return paths.reachesEndRoute && relevant.has(END_ROUTE_ID);
  };
  const passable = (edge: GraphEdge) => {
    const from = nodeById.get(edge.fromId);
    const to = nodeById.get(edge.toId);
    if (!from || !to) return true;
    // A `chain` edge is a *processing* relationship, not a delivery one. Events chained from one
    // Pipeline into another still leave through the rule that invoked them — never through whatever
    // else the chained Pipeline happens to feed — so the edge belongs only to a trace that includes
    // the rule whose own Pipeline chains. Matched on `label` rather than the node id, which is
    // scoped per Worker Group in the merged "All Worker Groups" graph.
    if (edge.kind === 'chain') {
      return rules.some((rule) => relevant.has(rule.id) && rule.pipeline !== undefined && rule.pipeline === from.label);
    }
    // One edge can carry both identities at once: edges between the same pair of components are
    // merged, so a Pipeline→Destination wire is a rule's delivery *and* a QuickConnect leg when both
    // happen to end there (`passthru → devnull` in the test org is exactly that). It belongs to this
    // trace if *either* identity does — rejecting it because only one matched is what blanked the
    // rule's own path. Each QuickConnect leg still belongs only to the Sources it names, which is
    // what separates two legs sharing one Pipeline just as it separates a leg from a rule.
    const ruleIds = edge.routeIds ?? [];
    const qcIds = legOwners(edge);
    if (ruleIds.length > 0 || qcIds.length > 0) {
      const ruleOk = ruleIds.some(ruleAllowed);
      const qcOk = qcIds.length > 0 && (identitySources.size > 0 ? qcIds.some((id) => identitySources.has(id)) : relevant.size === 0);
      if (!ruleOk && !qcOk) return false;
    }
    // The hop into Routes (or into a Pre-Processing Pipeline on the way there) is the one with no
    // rule identity of its own, so it is gated on whether the Source behind it could reach any of
    // this trace's rules at all. A QuickConnect leg bypasses Routes entirely and is never gated:
    // it is a direct, unambiguous connection in config.
    if (to.kind === 'routes' || to.kind === 'prePipeline') {
      if (from.kind === 'source') return qualifiesSource(from);
      if (from.kind === 'prePipeline') return sourcesFeeding(from.id).some(qualifiesSource);
    }
    return true;
  };

  const edgeIds = new Set<string>();
  const ruleIdsOnPath = new Set<string>();
  const walk = (direction: 'up' | 'down') => {
    const seen = new Set([startId]);
    const queue = [startId];
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const edge of (direction === 'up' ? incoming.get(id) : outgoing.get(id)) ?? []) {
        if (!passable(edge)) continue;
        edgeIds.add(edge.id);
        for (const ruleId of edge.routeIds ?? []) if (ruleAllowed(ruleId)) ruleIdsOnPath.add(ruleId);
        const nextId = direction === 'up' ? edge.fromId : edge.toId;
        if (seen.has(nextId)) continue;
        seen.add(nextId);
        queue.push(nextId);
      }
    }
  };
  walk('up');
  walk('down');

  return { edgeIds, ruleIds: ruleIdsOnPath, reachesEndRoute };
}
