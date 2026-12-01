/**
 * Signal Path's compact canvas — "wiring on demand".
 *
 * The detailed canvas draws one card per component and every edge, always. That reads well at a
 * dozen components and becomes unusable at a few hundred: the cards stop fitting and the edges
 * become a grey haze. This one shrinks the card to a chip and lets each lane wrap, then draws no
 * edges at all until you point at something — at which point that one component's real path is
 * drawn across the lanes and everything unrelated dims away.
 *
 * Why wrapping and edges genuinely conflict, since this is the whole reason the canvas is built
 * this way: an edge needs one vertical position per component to run cleanly left to right. A
 * wrapped lane is several chips wide, so a component in the third column has no such position, and
 * an edge into it has to cross its own lane's other chips to arrive. Drawing every edge over a
 * wrapped layout is not a rendering problem to solve harder — the information simply isn't
 * separable at that density. Drawing one path at a time is, and one path is what a reader is
 * actually asking about when they want the wiring.
 *
 * The density this buys is large and worth stating precisely: measured against the test org's own
 * 40-component graph, the detailed canvas needs 3159px of height and this one needs 238px, because
 * the detailed lanes stack every Source vertically while these wrap. That is the difference between
 * a deployment you scroll through and one you can see.
 *
 * Shares `laneFiltering.ts` with the detailed canvas, so both honour the status filter, the
 * Source-type switcher, per-lane search with its cross-lane propagation, and "Top N Active"
 * identically — switching style must never change *which* components are on screen, only how they
 * are drawn. Status colour comes from the same `deriveNodeStatus` the detailed card paints itself
 * with, for the same reason.
 *
 * Edges here are measured from the real rendered chip boxes rather than from a layout model. The
 * detailed canvas has to model its geometry because it routes detours around obstacles; this one
 * never draws more than one path at a time, so there is nothing to route around and measurement is
 * both simpler and exactly correct.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Search, CloseOutlined } from '@capra/icons';
import { computeLaneOrder } from '../../lib/layout';
import { END_ROUTE_ID } from '../../lib/topology';
import { configRoutePathsForSource, type ConfigRule } from '../../lib/routeConfigMatch';
import {
  type FlowGraph,
  type GraphNode,
  type GroupProductFilter,
  type HealthStatus,
  type NodeKind,
  type StatusFilter,
  type VolumeUnit,
} from '../../lib/types';
import type { RuleLike } from './NodeCard';
import { deriveNodeStatus, deriveRouteRuleStatuses, nodeTypeLine, routeBlockingRule } from './nodeStatus';
import { computeActiveLaneConfigSets, computeConfigTrace, incomingRuleIdsFor } from './configTrace';
import { HEALTH_APPEARANCE, HEALTH_LABEL } from '../../lib/health';
import { PushpinSolid } from '@capra/icons';
import { narrowsSummary, totalsFromEndpoints, totalsFromNodes, type CanvasVolumeTotals } from '../../lib/volumeTotals';
import { formatMetric } from '../../lib/format';
import type { SignalPathMetrics } from '../../lib/topologyConfigOnlyMetrics';
import type { WorkerStatusRow } from '../../api/workers';
import { workerRowsForNode } from '../../hooks/useWorkerStatus';
import type { SourceCategoryFilter } from '../../lib/sourceCategory';
import {
  DEFAULT_LANE_CONTROL,
  LANE_TITLE,
  computeActiveLaneSourceSets,
  computeTopSourceIds,
  computeUnhealthyFlowScope,
  filterLaneNodes,
  intersects,
  passesRestrictions,
  sourceIdsOfNode,
  sourceIdsOfRule,
  type LaneControlState,
  type LaneControls,
  type LaneRestriction,
} from './laneFiltering';
import './CompactCanvas.css';

export interface CompactCanvasProps {
  graph: FlowGraph;
  statusFilter: StatusFilter;
  sourceCategory: SourceCategoryFilter;
  onSelectNode: (node: GraphNode) => void;
  onSelectRule: (rule: RuleLike) => void;
  metrics: SignalPathMetrics | undefined;
  workerStatusByNodeId?: Map<string, WorkerStatusRow[]>;
  groupProductById?: Map<string, GroupProductFilter>;
  onFilterChange?: () => void;
  topSourcesEnabled?: boolean;
  topSourcesCount?: number;
  /** Every lane's own search text, held by the page so switching canvas style keeps it. */
  laneControls: LaneControls;
  /** Components whose paths stay drawn after the pointer leaves — see the pin toggle on each card
   *  or chip. A pin is a hover that outlives the pointer, so pinned and hovered components merge
   *  into one active set rather than competing. Held by the page, not the canvas, so pins survive
   *  switching between the two canvas styles. */
  pinnedIds?: ReadonlySet<string>;
  /** Pins or unpins one component. Absent means this canvas renders no pin affordance at all. */
  onTogglePin?: (id: string) => void;
  /** Reports this canvas's own IN/OUT/Reduction figures so the page can show them above the canvas
   *  — the canvas is what knows which components survived the lane filters, and which one is
   *  focused. Fires with one focused component's own figures while something is hovered, and with
   *  the whole visible canvas otherwise. See `lib/volumeTotals.ts`. */
  onTotalsChange?: (totals: CanvasVolumeTotals | undefined) => void;
  /** Which unit the summary figures above the canvas are reported in — and nothing else.
   *  Every component here keeps showing both events and bytes where it has them, so this is not
   *  a page-wide mode: it exists so the four tiles can answer in the same unit as the other
   *  views' tiles. Defaults to events, which is what this canvas reported before the top bar
   *  offered a choice. */
  totalsUnit?: VolumeUnit;
  onLaneControlsChange: (update: (prev: LaneControls) => LaneControls) => void;
}

/** One measured edge, in the frame's own coordinate space. */
interface Wire {
  key: string;
  d: string;
  /** Capra appearance name, resolved to a real token by `CompactCanvas.css`. */
  appearance: string;
}

/** What the hover card shows. Built once per hover rather than per render. */
interface HoverInfo {
  title: string;
  kind: string;
  type?: string;
  status: HealthStatus;
  rows: { label: string; value: string }[];
  /** Full-width lines under the table — an error string, a failure summary, a cadence note. */
  notes: { tone: 'danger' | 'subtle'; text: string }[];
  rect: DOMRect;
}

function fmtEvents(n: number | undefined): string {
  return n === undefined ? 'n/a' : formatMetric(n, 'events');
}
function fmtBytes(n: number | undefined): string {
  return n === undefined ? 'n/a' : formatMetric(n, 'bytes');
}

/** Same reduction figure the detailed card and the drawer both show. */
function reductionText(inEv: number | undefined, outEv: number | undefined): string | undefined {
  if (!inEv || inEv <= 0 || outEv === undefined) return undefined;
  const pct = Math.round((1 - outEv / inEv) * 100);
  if (pct === 0) return '0%';
  return pct > 0 ? `▼ ${pct}%` : `▲ ${Math.abs(pct)}%`;
}

export function CompactCanvas({
  graph,
  statusFilter,
  sourceCategory,
  onSelectNode,
  onSelectRule,
  metrics,
  workerStatusByNodeId,
  groupProductById,
  onFilterChange,
  topSourcesEnabled,
  topSourcesCount,
  laneControls,
  onLaneControlsChange,
  onTotalsChange,
  totalsUnit = 'events',
  pinnedIds,
  onTogglePin,
}: CompactCanvasProps) {
  const lanes = useMemo(() => computeLaneOrder(graph), [graph]);
  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  /** Which Sources config says can still reach the end of the table — the same set, and the same
   *  reasoning, as the detailed canvas's own `endRouteSourceIds`. Both canvases filter one graph,
   *  so a rule hidden on one must be hidden on the other. */
  const endRouteSourceIds = useMemo(() => {
    const byRoutesNode = new Map<string, Set<string>>();
    for (const routesNode of graph.nodes) {
      if (routesNode.kind !== 'routes') continue;
      const rules = (routesNode.raw as { routes?: ConfigRule[] } | undefined)?.routes ?? [];
      const reaching = new Set<string>();
      for (const node of graph.nodes) {
        if (node.kind !== 'source' || node.workerGroupId !== routesNode.workerGroupId) continue;
        const raw = node.raw as { type?: string; id?: string; sendToRoutes?: boolean } | undefined;
        if (!raw?.type || !raw?.id || raw.sendToRoutes === false) continue;
        if (configRoutePathsForSource(rules, `${raw.type}:${raw.id}`).reachesEndRoute) reaching.add(node.id);
      }
      byRoutesNode.set(routesNode.id, reaching);
    }
    return byRoutesNode;
  }, [graph]);
  const [traced, setTraced] = useState<string | undefined>(undefined);
  const [wires, setWires] = useState<Wire[]>([]);
  const [hover, setHover] = useState<HoverInfo | undefined>(undefined);

  const frameRef = useRef<HTMLDivElement | null>(null);
  /** Every measurable box on the canvas, by the id an edge would name: node ids, plus `rule:<id>`
   *  for each Route rule row so an edge leaving Routes can anchor to the row it belongs to. */
  const boxRefs = useRef(new Map<string, HTMLElement>());

  const activeLaneSourceSets = useMemo(
    () => computeActiveLaneSourceSets(lanes, laneControls, metrics),
    [lanes, laneControls, metrics],
  );
  // Same config half the detailed canvas uses, so a search narrows both styles identically.
  const activeLaneConfigSets = useMemo(() => computeActiveLaneConfigSets(lanes, laneControls, graph), [lanes, laneControls, graph]);
  const topSourceIds = useMemo(
    () => computeTopSourceIds(graph, metrics, topSourcesEnabled, topSourcesCount),
    [graph, metrics, topSourcesEnabled, topSourcesCount],
  );
  // "Top N Active" fully replaces the ordinary status filter rather than combining with it — the
  // same mutual exclusivity the detailed canvas and the top bar already enforce.
  const effectiveStatusFilter: StatusFilter = topSourcesEnabled ? 'all' : statusFilter;

  // Same whole-flow scope the detailed canvas uses, so "Unhealthy" shows the identical set of
  // components in both styles rather than a different reading of the same filter.
  const unhealthyScope = useMemo(
    () => (effectiveStatusFilter === 'unhealthy' ? computeUnhealthyFlowScope(graph, metrics, workerStatusByNodeId) : undefined),
    [effectiveStatusFilter, graph, metrics, workerStatusByNodeId],
  );

  const visibleLanes = useMemo(
    () =>
      lanes.map(({ lane, nodes: laneNodes }) => ({
        lane,
        nodes: filterLaneNodes({
          lane,
          laneNodes,
          metrics,
          workerStatusByNodeId,
          effectiveStatusFilter,
          sourceCategory,
          query: (laneControls[lane]?.search ?? '').trim().toLowerCase(),
          activeLaneSourceSets,
          activeLaneConfigSets,
          topSourceIds,
          unhealthyScope,
        }),
      })),
    [
      lanes,
      metrics,
      workerStatusByNodeId,
      effectiveStatusFilter,
      sourceCategory,
      laneControls,
      activeLaneSourceSets,
      activeLaneConfigSets,
      topSourceIds,
      unhealthyScope,
    ],
  );

  /** Status per visible node, from the same derivation the detailed card paints itself with. */
  const statusById = useMemo(() => {
    const m = new Map<string, HealthStatus>();
    for (const { lane, nodes } of visibleLanes) {
      if (lane === 'routes') continue;
      for (const n of nodes) {
        m.set(
          n.id,
          deriveNodeStatus(n, metrics?.byNodeId.get(n.id), workerStatusByNodeId ? workerRowsForNode(n, workerStatusByNodeId) : undefined),
        );
      }
    }
    return m;
  }, [visibleLanes, metrics, workerStatusByNodeId]);

  /**
   * Each Route rule's own status, endRoute included, from the same derivation the detailed canvas
   * uses — so a rule means the same thing in both styles. A rule's colour is its own: green carrying
   * events, blue not, grey disabled or unreachable, never borrowed from what it dispatches to.
   */
  const ruleStatusById = useMemo(() => {
    const routesNode = graph.nodes.find((n) => n.kind === 'routes');
    return routesNode ? deriveRouteRuleStatuses(routesNode, metrics, (id) => nodeById.has(id)) : new Map<string, HealthStatus>();
  }, [graph, nodeById, metrics]);

  /** The enabled `final` catch-all, if any — names what is claiming every event in a grey rule's
   *  own hover text. */
  const blockingRule = useMemo(() => {
    const routesNode = graph.nodes.find((n) => n.kind === 'routes');
    return routesNode ? routeBlockingRule(routesNode) : undefined;
  }, [graph]);

  /** Everything whose path should be drawn right now: every pin, plus whatever is hovered. Same
   *  rule as the detailed canvas — a pin is a hover that outlives the pointer, so the two merge. */
  const activeIds = useMemo(() => {
    const ids = [...(pinnedIds ?? [])];
    if (traced && !ids.includes(traced)) ids.push(traced);
    return ids;
  }, [pinnedIds, traced]);

  /** The real Source(s) everything active is attributable to. */
  const tracedSourceIds = useMemo(() => {
    if (activeIds.length === 0) return undefined;
    const union = new Set<string>();
    let anyTraceable = false;
    for (const id of activeIds) {
      let ids: Set<string> | undefined;
      if (id.startsWith('rule:')) {
        ids = sourceIdsOfRule(id.slice(5), metrics);
      } else {
        // A pinned component can outlive the filters that were showing it, so the node may be gone.
        const node = nodeById.get(id);
        ids = node ? sourceIdsOfNode(node, metrics) : undefined;
      }
      if (!ids) continue;
      anyTraceable = true;
      for (const sourceId of ids) union.add(sourceId);
    }
    return anyTraceable ? union : undefined;
  }, [activeIds, nodeById, metrics]);

  /**
   * Whether live attribution can actually answer where the traced component's data went. In a window
   * where nothing flowed it cannot, and silence must never be read as "unrouted" — that is what drew
   * a Source with a named rule into endRoute. When there is no attribution the wiring comes from
   * config instead (`computeConfigTrace`), which is what the detailed canvas has always drawn.
   */
  const hasLiveAttribution = useMemo(() => {
    if (activeIds.length === 0 || !tracedSourceIds || tracedSourceIds.size === 0) return false;
    if (activeIds.every((id) => id.startsWith('rule:'))) return tracedSourceIds.size > 0;
    const rules = (graph.nodes.find((n) => n.kind === 'routes')?.raw as { routes: RuleLike[] } | undefined)?.routes ?? [];
    return rules.some((rule) => intersects(sourceIdsOfRule(rule.id, metrics), tracedSourceIds));
  }, [activeIds, tracedSourceIds, graph, metrics]);

  // Merged across everything active, for the same reason and with the same all-or-nothing rule the
  // detailed canvas documents: real attribution wins whenever any active component has it.
  const configTrace = useMemo(() => {
    if (activeIds.length === 0 || hasLiveAttribution) return undefined;
    const merged = { edgeIds: new Set<string>(), ruleIds: new Set<string>(), reachesEndRoute: false };
    for (const id of activeIds) {
      const trace = computeConfigTrace(graph, id);
      // See the detailed canvas: a component wired to nothing has no configured path to merge.
      if (!trace) continue;
      for (const edgeId of trace.edgeIds) merged.edgeIds.add(edgeId);
      for (const ruleId of trace.ruleIds) merged.ruleIds.add(ruleId);
      if (trace.reachesEndRoute) merged.reachesEndRoute = true;
    }
    return merged;
  }, [activeIds, hasLiveAttribution, graph]);

  const litNodeIds = useMemo(() => {
    if (!tracedSourceIds) return undefined;
    const lit = new Set<string>();
    // Config-traced: light exactly what the configured path touches. Without this every chip dims
    // in a quiet window, including the ones the path runs through.
    if (configTrace) {
      for (const edge of graph.edges) {
        if (!configTrace.edgeIds.has(edge.id)) continue;
        lit.add(edge.fromId);
        lit.add(edge.toId);
      }
      for (const n of graph.nodes) if (n.kind === 'routes') lit.add(n.id);
      for (const id of activeIds) if (!id.startsWith('rule:')) lit.add(id);
      return lit;
    }
    for (const { lane, nodes } of visibleLanes) {
      if (lane === 'routes') {
        // The Routes card is a table rather than a participant — it is always part of a path that
        // passes through it, so it never dims.
        for (const n of nodes) lit.add(n.id);
        continue;
      }
      for (const n of nodes) {
        if (intersects(sourceIdsOfNode(n, metrics), tracedSourceIds)) lit.add(n.id);
      }
    }
    for (const id of activeIds) if (!id.startsWith('rule:')) lit.add(id);
    return lit;
  }, [tracedSourceIds, visibleLanes, metrics, activeIds, configTrace, graph]);

  // The same figures the detailed canvas reports, from the same helpers — one component's own
  // while it is traced, everything visible otherwise, narrowing for the same kinds. See
  // `narrowsSummary` for which those are and why.
  const canvasTotals: CanvasVolumeTotals = useMemo(() => {
    const tracedNode = traced && !traced.startsWith('rule:') ? nodeById.get(traced) : undefined;
    const focusedNode = tracedNode && narrowsSummary(tracedNode.kind) ? tracedNode : undefined;
    if (focusedNode) {
      return { ...totalsFromNodes([focusedNode.id], metrics?.byNodeId, totalsUnit), scopeLabel: focusedNode.label };
    }
    return totalsFromEndpoints(
      visibleLanes.flatMap((l) => l.nodes),
      metrics?.byNodeId,
      totalsUnit,
    );
  }, [traced, nodeById, metrics, visibleLanes, totalsUnit]);

  useEffect(() => {
    onTotalsChange?.(canvasTotals);
  }, [canvasTotals, onTotalsChange]);

  const registerBox = useCallback((id: string, el: HTMLElement | null) => {
    if (el) boxRefs.current.set(id, el);
    else boxRefs.current.delete(id);
  }, []);

  /**
   * Measure the real boxes and build the traced path's edges.
   *
   * An edge touching the Routes node is anchored to the specific rule row it carries, not to the
   * lane — that is what makes a path visibly pass *through* the rule that routed it. Falling back
   * to the Routes lane's own anchor keeps the segment drawn when that rule row has been filtered
   * out from under it, rather than dropping the line silently, which is exactly the bug this
   * replaced: nothing registered a box for Routes at all, so every edge touching it vanished.
   */
  const measure = useCallback(() => {
    const frame = frameRef.current;
    if (!frame || !tracedSourceIds) {
      setWires([]);
      return;
    }
    const fb = frame.getBoundingClientRect();
    const box = (id: string) => {
      const el = boxRefs.current.get(id);
      if (!el) return undefined;
      const r = el.getBoundingClientRect();
      return { l: r.left - fb.left, r: r.right - fb.left, cy: r.top + r.height / 2 - fb.top };
    };
    /** Where an edge should attach for one of its endpoints. */
    const anchor = (node: GraphNode, routeIds: string[] | undefined) => {
      if (node.kind !== 'routes') return box(node.id);
      for (const rid of routeIds ?? []) {
        const b = box(`rule:${rid}`);
        if (b) return b;
      }
      return box(node.id);
    };

    const next: Wire[] = [];
    const seen = new Set<string>();
    const push = (a: { r: number; cy: number }, b: { l: number; cy: number }, appearance: string) => {
      const key = `${Math.round(a.r)},${Math.round(a.cy)}=>${Math.round(b.l)},${Math.round(b.cy)}`;
      if (seen.has(key)) return;
      seen.add(key);
      const mx = (a.r + b.l) / 2;
      next.push({ key, d: `M${a.r},${a.cy} C${mx},${a.cy} ${mx},${b.cy} ${b.l},${b.cy}`, appearance });
    };

    for (const edge of graph.edges) {
      const from = nodeById.get(edge.fromId);
      const to = nodeById.get(edge.toId);
      if (!from || !to) continue;
      // Only edges genuinely carrying the traced source(s). An edge touching Routes has no
      // attribution of its own on that side, so it qualifies on whichever end does.
      // An edge tagged with rule ids belongs to those specific rules, so it is on the path only if
      // one of them actually carries the traced source. Without this check every rule sharing a
      // downstream Pipeline drew its own wire, and a single source appeared to leave Routes three
      // times over.
      if (configTrace) {
        // Config-traced: the walk already decided which edges are on the path.
        if (!configTrace.edgeIds.has(edge.id)) continue;
      } else {
        const ruleIds = edge.routeIds ?? [];
        const byRule = ruleIds.length > 0 ? ruleIds.some((rid) => intersects(sourceIdsOfRule(rid, metrics), tracedSourceIds)) : undefined;
        const endsMatch =
          (from.kind === 'routes' || intersects(sourceIdsOfNode(from, metrics), tracedSourceIds)) &&
          (to.kind === 'routes' || intersects(sourceIdsOfNode(to, metrics), tracedSourceIds));
        // `byRule === false` is a real "this rule does not carry it"; `undefined` means the edge has
        // no rule attribution at all (a Source feeding Pre-Processing, say), so the endpoint test
        // stands on its own.
        if (byRule === false || !endsMatch) continue;
      }

      const a = anchor(from, edge.routeIds);
      if (!a) continue;
      // The edge takes the status of whichever end actually has one — the downstream end first,
      // since a wire going somewhere broken should read broken.
      // Falls back to `inert`, exactly as the detailed canvas does (`edgeStatus`). It used to fall
      // back to `good`, so any line whose ends had no status of their own drew green — "healthy" —
      // where the detailed canvas drew the same line neutral. Two canvases over one graph must not
      // disagree about what a line means.
      const status = statusById.get(to.id) ?? statusById.get(from.id) ?? 'inert';

      // An edge *into* Routes is built without a rule id — a Source simply feeds the table, and
      // which rule claims it is a matter of live attribution rather than config (see
      // `topologyConfigOnly.ts`, where these edges are the only ones `makeEdge` gets no `routeId`
      // for). Anchoring it to the table as a whole put every incoming line on one point at the top
      // of the lane, which is what made the wiring look disconnected from the rule it belongs to.
      // Resolve it here instead: one wire per rule that genuinely receives the traced source.
      if (to.kind === 'routes' && (edge.routeIds ?? []).length === 0) {
        const table = to.raw as { routes: RuleLike[] } | undefined;
        // Match rules against the sources travelling along *this* edge, not against the whole
        // traced set. Tracing a shared Pipeline pulls in every Source that reaches it, and matching
        // on that set drew a line from each Source to every rule feeding the Pipeline — so one
        // Source appeared to enter several rules at once, including rules a `final` predecessor had
        // already claimed it away from. `sourceIdsOfRule` is cascade-aware (see
        // `effectiveKeysByRule` in `topologyConfigOnlyMetrics.ts`), so narrowing the comparison to
        // this edge's own Sources is all that was missing.
        // The same resolver the detailed canvas uses — one implementation, so a line means the same
        // thing in both styles rather than two copies that merely agree today. It answers for this
        // origin (attribution first, config second, endRoute only when nothing else claims the
        // traffic); the traced path then narrows it further, since the trace knows which of those
        // rules actually lead to whatever is being traced.
        const resolved = incomingRuleIdsFor({
          graph,
          origin: from,
          rules: table?.routes ?? [],
          metrics,
          sourceFilter: tracedSourceIds,
        }).filter((resolvedRuleId) => !configTrace || configTrace.ruleIds.has(resolvedRuleId));
        for (const resolvedRuleId of resolved) {
          // endRoute has a chip of its own; anything else anchors on its rule row, falling back to
          // the lane when that row is filtered away.
          const rb = box(`rule:${resolvedRuleId}`) ?? (resolvedRuleId === END_ROUTE_ID ? box(to.id) : undefined);
          if (!rb) continue;
          push(a, rb, HEALTH_APPEARANCE[ruleStatusById.get(resolvedRuleId) ?? status]);
        }
        continue;
      }

      const b = anchor(to, edge.routeIds);
      if (!b) continue;
      push(a, b, HEALTH_APPEARANCE[status]);
    }
    setWires(next);
  }, [graph, nodeById, metrics, tracedSourceIds, statusById, ruleStatusById, configTrace]);

  useLayoutEffect(() => {
    measure();
  }, [measure, visibleLanes]);

  useLayoutEffect(() => {
    if (!frameRef.current) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(frameRef.current);
    window.addEventListener('resize', measure);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [measure]);

  const setControl = (lane: NodeKind, patch: Partial<LaneControlState>) => {
    onLaneControlsChange((prev) => ({ ...prev, [lane]: { ...(prev[lane] ?? DEFAULT_LANE_CONTROL), ...patch } }));
    onFilterChange?.();
  };

  /** Everything the drawer would tell you about this component, minus what needs its own fetch. */
  const nodeHover = useCallback(
    (node: GraphNode, el: HTMLElement): HoverInfo => {
      const stats = metrics?.byNodeId.get(node.id);
      const rows = workerStatusByNodeId ? workerRowsForNode(node, workerStatusByNodeId) : undefined;
      const status = statusById.get(node.id) ?? 'inert';
      const isPipelineRole = node.kind === 'pipeline' || node.kind === 'prePipeline' || node.kind === 'postPipeline';

      const out: HoverInfo['rows'] = [
        { label: 'Events in', value: fmtEvents(stats?.inEvents) },
        { label: 'Events out', value: fmtEvents(stats?.outEvents) },
      ];
      // Pipelines have no byte counter of their own anywhere in Cribl's metric catalog, so a
      // number here would be invented. The drawer says so explicitly and this does too.
      if (isPipelineRole) {
        out.push({ label: 'Bytes', value: stats?.inBytes === undefined ? 'events only' : fmtBytes(stats.inBytes) });
      } else {
        out.push({ label: 'Bytes in', value: fmtBytes(stats?.inBytes) });
        out.push({ label: 'Bytes out', value: fmtBytes(stats?.outBytes) });
      }
      const red = reductionText(stats?.inEvents, stats?.outEvents);
      if (red) out.push({ label: 'Reduction', value: red });
      if (stats?.errEvents) out.push({ label: 'Processing errors', value: fmtEvents(stats.errEvents) });
      if (stats?.sources.length) out.push({ label: 'Feeding sources', value: String(stats.sources.length) });
      if (node.pq) out.push({ label: 'Persistent queue', value: node.pq.health });
      // Where this actually goes. For a Source that is the question the chip cannot answer on its
      // own, and it is exactly what the hover is for.
      const downstream = graph.edges
        .filter((e) => e.fromId === node.id)
        .map((e) => nodeById.get(e.toId)?.label)
        .filter((l): l is string => l !== undefined);
      if (downstream.length) {
        out.push({ label: downstream.length > 1 ? 'Feeds' : 'Feeds into', value: downstream.slice(0, 2).join(', ') + (downstream.length > 2 ? ` +${downstream.length - 2}` : '') });
      }
      if (rows?.length) {
        const noun = groupProductById?.get(node.workerGroupId) === 'edge' ? 'Nodes' : 'Workers';
        const bad = rows.filter((r) => r.health === 'Red' || r.health === 'Yellow').length;
        out.push({ label: noun, value: bad ? `${bad} of ${rows.length} reporting errors` : `${rows.length} healthy` });
      }

      const notes: HoverInfo['notes'] = [];
      // Window-independent, so it stays visible once the failing runs age out of the selected time
      // range — the same reason the detailed card carries a badge for it.
      if (node.failureSummary) notes.push({ tone: 'danger', text: node.failureSummary });
      const worst = rows?.find((r) => r.health === 'Red') ?? rows?.find((r) => r.health === 'Yellow');
      if (worst?.error) {
        notes.push({
          tone: 'danger',
          text: worst.error.detail ? `${worst.error.message} — ${worst.error.detail}` : worst.error.message,
        });
      }
      if (node.cadence?.overdue) notes.push({ tone: 'danger', text: 'Past its expected schedule.' });
      else if (node.cadence?.idle) notes.push({ tone: 'subtle', text: 'Quiet, but within its expected schedule.' });
      if (node.disabled) notes.push({ tone: 'subtle', text: 'Disabled in Cribl.' });
      else if (node.wired === false) notes.push({ tone: 'subtle', text: 'Not wired into any flow.' });

      return {
        title: node.label,
        kind: LANE_TITLE[node.kind].replace(/s$/, ''),
        // Connector type plus, for a Source, its category — the same "datagen · Internal" line the
        // detailed card carries, so the two styles say the same thing about the same component.
        type: nodeTypeLine(node),
        status,
        rows: out,
        notes,
        rect: el.getBoundingClientRect(),
      };
    },
    [metrics, workerStatusByNodeId, statusById, groupProductById, graph.edges, nodeById],
  );

  const ruleHover = useCallback(
    (rule: RuleLike, el: HTMLElement): HoverInfo => {
      const stats = metrics?.byRuleId.get(rule.id);
      const status = ruleStatusById.get(rule.id) ?? 'idle';
      const rows: HoverInfo['rows'] = [
        { label: 'Events in', value: fmtEvents(stats?.inEvents) },
        { label: 'Events out', value: fmtEvents(stats?.outEvents) },
      ];
      const red = reductionText(stats?.inEvents, stats?.outEvents);
      if (red) rows.push({ label: 'Reduction', value: red });
      if (stats?.sources.length) rows.push({ label: 'Feeding sources', value: String(stats.sources.length) });
      const notes: HoverInfo['notes'] = [];
      if (rule.filter) notes.push({ tone: 'subtle', text: `Filter: ${rule.filter}` });
      if (rule.final) notes.push({ tone: 'subtle', text: 'Final — later rules never see these events.' });
      if (rule.disabled) notes.push({ tone: 'subtle', text: 'Disabled.' });
      else if (status === 'inert' && blockingRule) {
        notes.push({
          tone: 'subtle',
          text: `Never reached — rule ${blockingRule.index} "${blockingRule.name}" matches every event and is Final.`,
        });
      }
      return { title: rule.name, kind: 'Route rule', status, rows, notes, rect: el.getBoundingClientRect() };
    },
    [metrics, ruleStatusById, blockingRule],
  );

  const clearHover = () => setHover(undefined);

  return (
    <div className="compact-canvas">
      <div
        className={`compact-frame${activeIds.length > 0 ? ' is-tracing' : ''}`}
        ref={frameRef}
        onMouseLeave={() => {
          setTraced(undefined);
          clearHover();
        }}
      >
        <svg className="compact-wires" aria-hidden="true">
          {wires.map((w) => (
            <path key={w.key} className={`compact-wire compact-wire--${w.appearance}`} d={w.d} fill="none" />
          ))}
        </svg>

        <div className="compact-lanes">
          {visibleLanes.map(({ lane, nodes }) => {
            const control = laneControls[lane] ?? DEFAULT_LANE_CONTROL;
            const query = control.search.trim().toLowerCase();
            const routesNode = lane === 'routes' ? nodes[0] : undefined;
            const routeTable = routesNode?.raw as { routes: RuleLike[] } | undefined;

            // Routes' own rule rows narrow by this lane's text query and by every *other* lane's
            // connectivity restriction — but never by "Top N Active", exactly as on the detailed
            // canvas. Order is `routeTable.routes`' own, which is real evaluation order: a rule's
            // position decides whether it ever sees an event, so it must never be sorted.
            const routesRestrictions: LaneRestriction[] = [
              ...activeLaneSourceSets.map((e) => ({
                ids: e.ids,
                nodeIds: activeLaneConfigSets.find((c) => c.lane === e.lane)?.nodeIds,
                ruleIds: activeLaneConfigSets.find((c) => c.lane === e.lane)?.ruleIds,
              })),
              ...activeLaneConfigSets
                .filter((c) => !activeLaneSourceSets.some((s) => s.lane === c.lane))
                .map((c) => ({ ids: new Set<string>(), nodeIds: c.nodeIds, ruleIds: c.ruleIds })),
            ];
            const visibleRules = routeTable?.routes.filter((r) => {
              if (query !== '' && !r.name.toLowerCase().includes(query)) return false;
              // Under "Unhealthy", only the rules dispatching the affected flows.
              if (unhealthyScope && !unhealthyScope.ruleIds.has(r.id)) return false;
              return passesRestrictions({ sourceIds: sourceIdsOfRule(r.id, metrics), ruleId: r.id }, routesRestrictions);
            });
            // endRoute obeys the same three gates every other rule row does. It used to be shown
            // whenever the table was, so a component filter left it stranded among rules that had
            // all been filtered away.
            const endRouteVisible =
              (query === '' || 'endroute'.includes(query)) &&
              (!unhealthyScope || unhealthyScope.ruleIds.has(END_ROUTE_ID)) &&
              passesRestrictions(
                { sourceIds: (routesNode ? endRouteSourceIds.get(routesNode.id) : undefined) ?? new Set<string>(), ruleId: END_ROUTE_ID },
                routesRestrictions,
              );
            const totalRuleCount = routesNode?.ruleCount ?? 0;

            const shownCount = lane === 'routes' ? (visibleRules?.length ?? 0) : nodes.length;
            const totalCount = lane === 'routes' ? totalRuleCount : (lanes.find((l) => l.lane === lane)?.nodes.length ?? 0);

            return (
              <div className={`compact-lane compact-lane--${lane}`} key={lane}>
                {/* Title and search box as one block so they can stick to the top of the scrollport
                    together — see `.compact-lane-sticky`. Two sticky siblings left the lane's own
                    `gap` between them as a transparent stripe with chips scrolling through it. */}
                <div className="compact-lane-sticky">
                  <div className="compact-lane-head">
                    <span className="compact-lane-title">{LANE_TITLE[lane].toUpperCase()}</span>
                    <span className="compact-lane-count">{shownCount === totalCount ? totalCount : `${shownCount}/${totalCount}`}</span>
                  </div>

                  <div className="compact-search">
                    <Search />
                    <input
                      value={control.search}
                      onChange={(e) => setControl(lane, { search: e.target.value })}
                      placeholder={`Filter ${LANE_TITLE[lane].toLowerCase()}…`}
                      aria-label={`Filter ${LANE_TITLE[lane].toLowerCase()}`}
                    />
                    {control.search !== '' && (
                      <button
                        type="button"
                        className="compact-search-clear"
                        onClick={() => setControl(lane, { search: '' })}
                        aria-label={`Clear ${LANE_TITLE[lane].toLowerCase()} filter`}
                      >
                        <CloseOutlined />
                      </button>
                    )}
                  </div>
                </div>

                {lane === 'routes' ? (
                  <div className="compact-chips compact-chips--routes">
                    {/* The Routes node itself is registered but never drawn: it is what an edge
                        anchors to when the rule row it belongs to has been filtered away. */}
                    <span ref={(el) => registerBox(routesNode?.id ?? 'routes', el)} className="compact-routes-anchor" aria-hidden="true" />
                    {(visibleRules ?? []).map((rule) => {
                      const id = `rule:${rule.id}`;
                      // Position in the *unfiltered* table: this is real evaluation order, and it
                      // has to stay stable when a filter hides the rules above it.
                      const ordinal = (routeTable?.routes.indexOf(rule) ?? 0) + 1;
                      const status = ruleStatusById.get(rule.id) ?? 'idle';
                      const dim =
                        litNodeIds !== undefined &&
                        !(configTrace ? configTrace.ruleIds.has(rule.id) : intersects(sourceIdsOfRule(rule.id, metrics), tracedSourceIds ?? new Set()));
                      // On the traced path, not merely the one being pointed at. This used to be
                      // `traced === id`, so a rule carrying the hovered Source was spared the dim but
                      // never lit — every other component on that path lit up and the two rules that
                      // made it a path stayed flat, which is the opposite of what a reader is looking
                      // for. `dim` already knows the answer (it is the same test, negated), and the
                      // rule you are pointing at is never dim, so this covers that case too.
                      const lit = litNodeIds !== undefined && !dim;
                      return (
                        <button
                          type="button"
                          key={rule.id}
                          ref={(el) => registerBox(id, el)}
                          className={`compact-chip compact-chip--${HEALTH_APPEARANCE[status]}${dim ? ' is-dim' : ''}${lit ? ' is-lit' : ''}`}
                          onMouseEnter={(e) => {
                            setTraced(id);
                            setHover(ruleHover(rule, e.currentTarget));
                          }}
                          onFocus={(e) => {
                            setTraced(id);
                            setHover(ruleHover(rule, e.currentTarget));
                          }}
                          onMouseLeave={clearHover}
                          onBlur={clearHover}
                          onClick={() => onSelectRule(rule)}
                          aria-label={`${rule.name}, ${HEALTH_LABEL[status]}`}
                        >
                          <span className="compact-chip-rail" aria-hidden="true" />
                          <span className="compact-chip-index" aria-hidden="true">
                            {ordinal}
                          </span>
                          <span className="compact-chip-name">{rule.name}</span>
                          {rule.final && (
                            <span className="compact-chip-final" aria-hidden="true">
                              F
                            </span>
                          )}
                        </button>
                      );
                    })}
                    {routesNode?.endRoute && endRouteVisible && (
                      <div
                        className={`compact-chip compact-chip--endroute compact-chip--${HEALTH_APPEARANCE[ruleStatusById.get(END_ROUTE_ID) ?? 'idle']}${
                          // Dims like any other chip that isn't on the traced path. It only ever
                          // *is* on one under a config trace, since live attribution never names
                          // the fallthrough — Cribl reports none for it.
                          litNodeIds !== undefined && !configTrace?.ruleIds.has(END_ROUTE_ID) ? ' is-dim' : ''
                        }`}
                        title={`Unrouted events → ${routesNode.endRoute.destinationLabel} · ${HEALTH_LABEL[ruleStatusById.get(END_ROUTE_ID) ?? 'idle']}${
                          ruleStatusById.get(END_ROUTE_ID) === 'inert' && blockingRule
                            ? ` — rule ${blockingRule.index} "${blockingRule.name}" matches every event and is Final, so nothing falls through`
                            : ''
                        }`}
                        ref={(el) => registerBox(`rule:${END_ROUTE_ID}`, el)}
                      >
                        <span className="compact-chip-rail" aria-hidden="true" />
                        <span className="compact-chip-name">↳ endRoute</span>
                      </div>
                    )}
                    {(visibleRules?.length ?? 0) === 0 && <div className="compact-empty">No rules match</div>}
                  </div>
                ) : (
                  <div className="compact-chips">
                    {nodes.map((node) => {
                      const status = statusById.get(node.id) ?? 'inert';
                      const dim = litNodeIds !== undefined && !litNodeIds.has(node.id);
                      const lit = litNodeIds !== undefined && litNodeIds.has(node.id);
                      const product = groupProductById?.get(node.workerGroupId);
                      const rows = workerStatusByNodeId ? workerRowsForNode(node, workerStatusByNodeId) : undefined;
                      const alert = rows?.some((r) => r.health === 'Red' || r.health === 'Yellow');
                      const isPinned = pinnedIds?.has(node.id) ?? false;
                      return (
                        // The pin is a sibling of the chip, not a child: the chip is itself a
                        // `<button>` (it opens the drawer), and a button inside a button is invalid
                        // and breaks the outer one's accessible name — the same `nested-interactive`
                        // failure this canvas's own cards were fixed for once already.
                        <span className="compact-chip-wrap" key={node.id}>
                          <button
                            type="button"
                            ref={(el) => registerBox(node.id, el)}
                            className={`compact-chip compact-chip--${HEALTH_APPEARANCE[status]}${dim ? ' is-dim' : ''}${lit ? ' is-lit' : ''}${
                              isPinned ? ' is-pinned' : ''
                            }`}
                            onMouseEnter={(e) => {
                              setTraced(node.id);
                              setHover(nodeHover(node, e.currentTarget));
                            }}
                            onFocus={(e) => {
                              setTraced(node.id);
                              setHover(nodeHover(node, e.currentTarget));
                            }}
                            onMouseLeave={clearHover}
                            onBlur={clearHover}
                            onClick={() => onSelectNode(node)}
                            aria-label={`${node.label}, ${HEALTH_LABEL[status]}${alert ? `, ${product === 'edge' ? 'node' : 'worker'} reporting an error` : ''}`}
                          >
                            <span className="compact-chip-rail" aria-hidden="true" />
                            <span className="compact-chip-name">{node.label}</span>
                            {alert && (
                              <span className="compact-chip-alert" aria-hidden="true">
                                !
                              </span>
                            )}
                          </button>
                          {onTogglePin && (
                            <button
                              type="button"
                              className={isPinned ? 'compact-chip-pin is-pinned' : 'compact-chip-pin'}
                              data-pin-toggle={node.id}
                              aria-pressed={isPinned}
                              aria-label={isPinned ? `Unpin ${node.label}'s path` : `Pin ${node.label}'s path`}
                              title={isPinned ? 'Unpin this path' : 'Keep this path drawn'}
                              onClick={() => onTogglePin(node.id)}
                            >
                              <PushpinSolid />
                            </button>
                          )}
                        </span>
                      );
                    })}
                    {nodes.length === 0 && <div className="compact-empty">Nothing matches</div>}
                  </div>
                )}

                {lane === 'routes' && routesNode && (
                  <button type="button" className="compact-routes-open" onClick={() => onSelectNode(routesNode)}>
                    Open routes table
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>

      <p className="compact-hint">Point at any component to draw its path and read its detail. Click to open the full drawer.</p>

      {hover !== undefined && <HoverCard info={hover} />}
    </div>
  );
}

/**
 * The hover detail card.
 *
 * Portaled to `document.body` and positioned from the chip's own measured box, for the same reason
 * every other floating panel in this app is: the canvas sits inside a scrolling container with its
 * own `overflow`, and an absolutely-positioned child would be clipped by it. Clamped to the
 * viewport on both axes, since a chip in the rightmost lane or the bottom row would otherwise open
 * a card that runs off screen. Rendered hidden on the first pass so its own height can be measured
 * before it is placed — the content varies enough per component that a fixed guess would be wrong.
 *
 * It opens *below* the chip rather than above, which is the opposite of this app's other floating
 * panels and is deliberate: this canvas begins immediately under the page header, so opening upward
 * from a first-row chip covers the Worker Group picker and the status filters.
 */
function HoverCard({ info }: { info: HoverInfo }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | undefined>(undefined);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const card = el.getBoundingClientRect();
    const r = info.rect;
    const margin = 8;
    let left = r.left + r.width / 2 - card.width / 2;
    left = Math.max(margin, Math.min(left, window.innerWidth - card.width - margin));
    // Below the chip by default, flipping above only when the viewport bottom is closer than the
    // card is tall. Deliberately the opposite preference to this app's other floating panels: the
    // canvas sits directly under the page header, so opening upward from a chip in the first row
    // covers the Worker Group picker and the status filters — the controls someone is most likely
    // to reach for next.
    let top = r.bottom + 10;
    if (top + card.height > window.innerHeight - margin) {
      const above = r.top - card.height - 10;
      top = above >= margin ? above : Math.max(margin, window.innerHeight - card.height - margin);
    }
    setPos({ left, top });
  }, [info]);

  return createPortal(
    <div
      ref={ref}
      className="compact-hovercard"
      role="tooltip"
      style={pos ? { left: pos.left, top: pos.top, visibility: 'visible' } : { left: 0, top: 0, visibility: 'hidden' }}
    >
      <div className="compact-hovercard-head">
        <span className="compact-hovercard-title">{info.title}</span>
        <span className={`compact-hovercard-status compact-hovercard-status--${HEALTH_APPEARANCE[info.status]}`}>
          {HEALTH_LABEL[info.status]}
        </span>
      </div>
      <div className="compact-hovercard-kind">
        {info.kind}
        {info.type ? ` · ${info.type}` : ''}
      </div>
      <dl className="compact-hovercard-rows">
        {info.rows.map((r) => (
          <div key={r.label} className="compact-hovercard-row">
            <dt>{r.label}</dt>
            <dd>{r.value}</dd>
          </div>
        ))}
      </dl>
      {info.notes.map((n, i) => (
        <p key={i} className={`compact-hovercard-note compact-hovercard-note--${n.tone}`}>
          {n.text}
        </p>
      ))}
    </div>,
    document.body,
  );
}
