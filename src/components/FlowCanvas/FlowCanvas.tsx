import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Search, CloseOutlined } from '@capra/icons';
import { computeLaneOrder } from '../../lib/layout';
import { END_ROUTE_ID } from '../../lib/topology';
import { configRoutePathsForSource, type ConfigRule } from '../../lib/routeConfigMatch';
import {
  LANES,
  visualLaneOf,
  type CaptureLevel,
  type FlowAnimationStyle,
  type FlowGraph,
  type GraphEdge,
  type GraphNode,
  type GroupProductFilter,
  type NodeKind,
  type StatusFilter,
  type HealthStatus,
  type VolumeUnit,
} from '../../lib/types';
import { NodeCard, type RuleLike } from './NodeCard';
import { deriveNodeStatus, deriveRouteRuleStatuses } from './nodeStatus';
import { computeActiveLaneConfigSets, computeConfigTrace, incomingRuleIdsFor, type ConfigTrace } from './configTrace';
import {
  DEFAULT_LANE_CONTROL,
  LANE_TITLE,
  computeActiveLaneSourceSets,
  computeTopSourceIds,
  computeUnhealthyFlowScope,
  filterLaneNodes,
  hasVolume,
  intersects,
  passesRestrictions,
  sourceIdsOfNode,
  sourceIdsOfRule,
  type LaneControlState,
  type LaneControls,
  type LaneRestriction,
} from './laneFiltering';
import { CaptureIcon } from './CaptureIcon';
import { narrowsSummary, totalsFromEndpoints, totalsFromNodes, type CanvasVolumeTotals } from '../../lib/volumeTotals';
import { HEALTH_APPEARANCE } from '../../lib/health';
import { buildEdgePath, buildLoopbackEdgePath, leftAnchor, rightAnchor, type Rect } from './geometry';
import { type SignalPathMetrics } from '../../lib/topologyConfigOnlyMetrics';
import type { FunctionErrorLogEntry } from '../../api/logs';
import type { WorkerStatusRow } from '../../api/workers';
import { workerRowsForNode } from '../../hooks/useWorkerStatus';
import { type SourceCategoryFilter } from '../../lib/sourceCategory';
import './FlowCanvas.css';

/**
 * Signal Path's own canvas — the "chain-propagation" metrics model (`lib/topologyConfigOnlyMetrics.ts`)
 * source-attributes traffic at every stage, rather than deriving per-segment health from each
 * edge's own two endpoints. Real per-lane search, Capture checkpoints, per-worker op-status/
 * badges, per-edge "is real traffic currently flowing here" coloring (see `edgeSourceIds`), and
 * hover/select highlighting of a component's full attributed path (`hoveredSourceIds`/
 * `nodeHighlightState`/`edgeSourceIds`, driven by this page's own real per-source attribution
 * rather than a graph walk) are all real, data-driven behavior.
 */

const CLEAR_Y = 22;
const EDGE_WIDTH = 2;
const EDGE_WIDTH_DISABLED = 1.5;
const DETOUR_BUFFER = 16;

const DOT_ANIM_DURATION_S = 2.2;
const COMET_ANIM_DURATION_S = 1.8;

/** One edge's own moving overlay — rendered only for edges that are `active` (real traffic) and
 *  only while nothing on the canvas is hovered (see the render call below); reverts to the plain
 *  highlighted/dimmed look with zero animation the instant a hover starts anywhere, per explicit
 *  direction. `magnitude` (the edge's own real distinct-source count) only matters for `'density'`,
 *  where it sets how many dots travel the path at once — a real, if coarse, volume signal, since
 *  this page has no per-edge event-count metric of its own to draw a finer one from. */
function FlowAnimationOverlay({ path, magnitude, style }: { path: string; magnitude: number; style: FlowAnimationStyle }) {
  switch (style) {
    case 'ants':
      return <path d={path} pathLength={100} className="flow-anim-ants" aria-hidden="true" />;
    case 'ribbon':
      return <path d={path} pathLength={100} className="flow-anim-ribbon" aria-hidden="true" />;
    case 'sweep':
      return <path d={path} pathLength={100} className="flow-anim-sweep" aria-hidden="true" />;
    case 'comet':
      return (
        <circle
          r={4}
          className="flow-anim-comet"
          style={{ offsetPath: `path('${path}')`, animationDuration: `${COMET_ANIM_DURATION_S}s` }}
          aria-hidden="true"
        />
      );
    case 'dots':
    case 'density': {
      const dotCount = style === 'density' ? Math.min(4, Math.max(1, magnitude)) : 3;
      return (
        <>
          {Array.from({ length: dotCount }, (_, i) => (
            <circle
              key={i}
              r={style === 'density' ? 2.5 : 3}
              className="flow-anim-dot"
              style={{
                offsetPath: `path('${path}')`,
                animationDuration: `${DOT_ANIM_DURATION_S}s`,
                animationDelay: `${-(i * (DOT_ANIM_DURATION_S / dotCount))}s`,
              }}
              aria-hidden="true"
            />
          ))}
        </>
      );
    }
    case 'none':
    default:
      return null;
  }
}

/** The real Source(s) actually flowing across this specific connection right now — not just "this
 *  wiring exists per config" (every edge's own previous, uniform treatment). Its own emptiness (no
 *  overlap at all) is what backs both the edge's own grey-vs.-highlighted-blue coloring
 *  (`active = edgeSourceIds(...).size > 0`, at the render call below) and the end-to-end hover
 *  highlight (an edge only lights up on hover when the hovered source is actually a member of this
 *  same set).
 *
 *  `buildConfigOnlyGraph` (`lib/topologyConfigOnly.ts`) never merges edges — two Route rules
 *  sharing the same downstream Pipeline/Destination each get their own distinct edge object, one
 *  per rule, even though they render converging on the same node. So whenever an edge carries a
 *  real `routeIds` (Routes -> Pipeline, Pipeline -> Post-Processing/Destination, Post-Processing ->
 *  Destination), its own attribution is exactly those specific rule(s)' own real sources
 *  (`sourceIdsOfRule`) — *not* the downstream node's own blanket aggregate, which would incorrectly
 *  credit every sibling rule sharing that same node, including one with zero real attribution of
 *  its own (e.g. a `default` catch-all rule sharing a Pipeline with a real, FINAL-claimed rule).
 *
 *  Only an edge with no rule identity of its own (Source -> Pre-Processing, Pre-Processing/Source
 *  -> Routes, Chain, Output Router -> its real targets) falls back to comparing both endpoints' own
 *  real attribution directly. Routes itself never gets a `byNodeId` entry (a pure dispatch
 *  decision, not a measured stage), so a `-> Routes` edge instead checks whether its own *origin*
 *  has real observed volume — resolved via `sourceIdsOfNode`, not the origin's raw node id, so a
 *  Pre-Processing Pipeline origin correctly resolves through to the real Source(s) actually feeding
 *  it rather than its own (non-Source-shaped) id, which could never match anything. */
function edgeSourceIds(edge: GraphEdge, fromNode: GraphNode, toNode: GraphNode, metrics: SignalPathMetrics | undefined): Set<string> {
  if (edge.routeIds && edge.routeIds.length > 0) {
    const result = new Set<string>();
    for (const ruleId of edge.routeIds) for (const id of sourceIdsOfRule(ruleId, metrics)) result.add(id);
    return result;
  }
  if (toNode.kind === 'routes') return hasVolume(metrics?.byNodeId.get(fromNode.id)) ? sourceIdsOfNode(fromNode, metrics) : new Set();
  const fromIds = sourceIdsOfNode(fromNode, metrics);
  const toIds = sourceIdsOfNode(toNode, metrics);
  const result = new Set<string>();
  for (const id of fromIds) if (toIds.has(id)) result.add(id);
  return result;
}

/** End-to-end hover highlight — `'none'` when nothing's hovered anywhere, `'highlighted'` when
 *  this node shares a real attributed Source with whatever's currently hovered, `'dimmed'`
 *  otherwise.
 *
 *  Routes has no card-level attribution of its own (same reasoning as `edgeSourceIds`), so it is
 *  judged by its own rule rows instead: the card is on the path when at least one of its rules is.
 *  It used to light for *any* active hover on the grounds that every routed flow passes through it —
 *  true, but a QuickConnect leg is not a routed flow. It bypasses the table entirely, so hovering
 *  one lit a hub its data never touches. */
function nodeHighlightState(node: GraphNode, hoveredSourceIds: Set<string> | undefined, metrics: SignalPathMetrics | undefined): 'none' | 'highlighted' | 'dimmed' {
  if (!hoveredSourceIds) return 'none';
  if (node.kind === 'routes') {
    if (hoveredSourceIds.size === 0) return 'none';
    const tableRules = (node.raw as { routes?: RuleLike[] } | undefined)?.routes ?? [];
    // The container is never *highlighted*, only ever left alone or dimmed. Routes is a lane of rule
    // rows, and each row carries its own highlight (`ruleHighlightStates`); lighting the box as well
    // painted the whole table as "on the path" when a single rule in it was.
    return tableRules.some((rule) => intersects(sourceIdsOfRule(rule.id, metrics), hoveredSourceIds)) ? 'none' : 'dimmed';
  }
  return intersects(sourceIdsOfNode(node, metrics), hoveredSourceIds) ? 'highlighted' : 'dimmed';
}

/** The same highlight, decided from the configured path instead of attribution — a node is on the
 *  path when an edge of that path touches it. Routes stays highlighted for the same reason it does
 *  above: every routed flow passes through it. */
function configTraceHighlightState(node: GraphNode, trace: ConfigTrace, graph: FlowGraph): 'none' | 'highlighted' | 'dimmed' {
  // Same rule as `nodeHighlightState`: the table is on the path only when one of its rules is. A
  // QuickConnect trace carries no rules at all, and must not light the hub it bypasses.
  // Same as `nodeHighlightState`: the container is never highlighted, only left alone or dimmed.
  if (node.kind === 'routes') return trace.ruleIds.size > 0 ? 'none' : 'dimmed';
  for (const edge of graph.edges) {
    if (!trace.edgeIds.has(edge.id)) continue;
    if (edge.fromId === node.id || edge.toId === node.id) return 'highlighted';
  }
  return 'dimmed';
}

export interface SignalPathCaptureContext {
  level: CaptureLevel;
  label: string;
  groupId: string;
  /** The real node this checkpoint sits at — lets the page look up that node's own per-source
   *  attribution (`SignalPathMetrics.byNodeId`) to pre-fill the capture filter. */
  nodeId: string;
  kind: NodeKind;
  /** Routes only: the specific rule this checkpoint sits beside, so the capture can be pre-filled
   *  from that rule's own attributed Sources (`SignalPathMetrics.byRuleId`) rather than left blank
   *  for want of a single upstream set to attribute the whole table to. */
  ruleId?: string;
}

export interface FlowCanvasProps {
  graph: FlowGraph;
  statusFilter: StatusFilter;
  /** The top bar's Source-type switcher. Narrows the Sources lane only — see the filter chain in
   *  the lane renderer for why the other lanes are deliberately left alone. */
  sourceCategory: SourceCategoryFilter;
  onSelectNode: (node: GraphNode) => void;
  onSelectRule: (rule: RuleLike) => void;
  onCapture: (context: SignalPathCaptureContext) => void;
  metrics: SignalPathMetrics | undefined;
  /** Pipeline-role node id -> real per-function error log entries — see `useFunctionErrors`. */
  functionErrorsByNodeId?: Map<string, FunctionErrorLogEntry[]>;
  /** Source/Destination node id -> real per-worker connector status — see `useWorkerStatus`.
   *  Resolved per-node (Output Router rolled up from its real targets) via `workerRowsForNode`
   *  before being handed to each `NodeCard`. */
  workerStatusByNodeId?: Map<string, WorkerStatusRow[]>;
  /** Traffic-flow animation style for active (real-data), non-highlighted edges — a purely visual
   *  overlay on top of the plain `edge-line--config` blue, never a substitute for it. A real,
   *  persisted Settings preference (`lib/types.ts`'s `FlowAnimationStyle`/`FLOW_ANIMATION_OPTIONS`).
   *  `'none'` is a real, explicit off switch, not just "nothing selected." Every other value is one
   *  of the six concepts proven out in the standalone animation mockup: `'dots'`/`'comet'`/
   *  `'density'` move a small shape along the edge's own path via CSS `offset-path` (the exact same
   *  `d` string the edge itself already renders, so they're always pixel-aligned to it);
   *  `'ants'`/`'ribbon'`/`'sweep'` animate `stroke-dashoffset` on a `pathLength={100}`-normalized
   *  copy of that same path, so the dash pattern reads consistently regardless of how visually long
   *  a given edge happens to be. */
  flowAnimationStyle: FlowAnimationStyle;
  /** Real display name for every group a cross-deployment chain hop (`node.chainsToGroupId` — see
   *  `lib/crossDeploymentChain.ts`) might resolve to, scoped to whatever the top bar's own picker
   *  can actually select. A node whose `chainsToGroupId` has no entry here renders as a plain
   *  Destination, not a broken link. */
  groupNameById?: Map<string, string>;
  /** Real `GroupProductFilter` ('stream'/'edge') per real, unscoped Worker Group id — resolved by
   *  `SignalPathPage.tsx` from `state.workerGroups`, looked up per node via its own
   *  `workerGroupId` and passed to each `NodeCard` so its own worker-alert badge/table say
   *  "Worker"/"Node" correctly regardless of which product a given node actually belongs to (this
   *  matters most under "All Worker Groups," where Stream and Edge nodes can render side by side
   *  on the same canvas at once). A group id absent from this map (shouldn't normally happen)
   *  falls back to `'stream'`, this app's own prior always-"Worker" behavior. */
  groupProductById?: Map<string, GroupProductFilter>;
  /** Pivots the top bar's Worker Group selection to the given group id — only ever called for a
   *  `chainsToGroupId` that resolved a real name in `groupNameById` above. */
  onChainClick?: (groupId: string) => void;
  /** Fired on every change to any lane's own free-text search box — the page wires this to a
   *  debounced background refresh, so a text filter always reflects fresh data shortly after
   *  typing stops rather than whatever was loaded when the page first opened. */
  onFilterChange?: () => void;
  /** The Top Sources filter's own on/off state (`state.topSourcesEnabled`, `PageHeader.tsx`) — when
   *  on, every lane (Sources included) narrows to just the top `topSourcesCount` real Sources by
   *  volume in the selected time range, plus everything those Sources actually reach, via the same
   *  real per-source attribution (`sourceIdsOfNode`/`connectivityOk`) the per-lane search filters
   *  already use — not a second, separate filtering mechanism. */
  topSourcesEnabled?: boolean;
  /** How many Sources the filter above narrows down to when on — `state.topSourcesCount`. */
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

export function FlowCanvas({
  graph,
  statusFilter,
  sourceCategory,
  onSelectNode,
  onSelectRule,
  onCapture,
  metrics,
  functionErrorsByNodeId,
  workerStatusByNodeId,
  flowAnimationStyle,
  groupNameById,
  groupProductById,
  onChainClick,
  onFilterChange,
  topSourcesEnabled = false,
  topSourcesCount = 10,
  laneControls,
  onLaneControlsChange,
  onTotalsChange,
  totalsUnit = 'events',
  pinnedIds,
  onTogglePin,
}: FlowCanvasProps) {
  const lanes = useMemo(() => computeLaneOrder(graph), [graph]);
  const nodeById = useMemo(() => new Map(graph.nodes.map((n) => [n.id, n])), [graph]);
  const laneIndexOf = useMemo(() => {
    const m = new Map<NodeKind, number>();
    LANES.forEach((lane, i) => m.set(lane, i));
    return m;
  }, []);

  // Per-lane free-text search — each lane's box narrows *that* lane's own nodes by label (or, for
  // Routes, its own rule names) exactly as before, but now also propagates cross-lane: a match in
  // one lane restricts every *other* lane to whatever's actually connected to it via real
  // per-source attribution (`activeLaneSourceSets` below) — the same "filter one type, narrow the
  // related ones too" behavior the real Signal Path page's own `computeConnectivityRestriction`
  // provides, computed here from this page's own already-real per-source attribution data
  // (`SignalPathMetrics.byNodeId`/`byRuleId`) instead of a live edge/reachability walk. The state
  // itself lives on the page (`SignalPathPage`), not here, so a search survives switching between
  // this canvas and the compact one.

  // One real-source-id set per lane that currently has an active text query — a node/rule anywhere
  // in the graph stays visible only if its own attributed sources overlap *every* one of these sets
  // (see `connectivityOk`), the same AND-across-simultaneous-filters semantics the real page uses.
  // Routes is excluded as a *contributor* here (its own lane has no card-level attribution of its
  // own to seed from — matched rule ids are handled separately, see the render loop below), but its
  // rule rows are still narrowed *by* other lanes' restrictions, same as every other component.
  const activeLaneSourceSets = useMemo(
    () => computeActiveLaneSourceSets(lanes, laneControls, metrics),
    [lanes, laneControls, metrics],
  );
  // The config half of that restriction: what the matched components reach according to config, for
  // the window where attribution can't answer. See `computeActiveLaneConfigSets`.
  const activeLaneConfigSets = useMemo(() => computeActiveLaneConfigSets(lanes, laneControls, graph), [lanes, laneControls, graph]);

  /**
   * Every component's status, and every rule's, for colouring the edges — the same derivation the
   * cards paint themselves with, so a line and the component it arrives at can never disagree.
   *
   * Routes is absent by design: the card has no status, only its rules do.
   */
  const statusById = useMemo(() => {
    const m = new Map<string, HealthStatus>();
    for (const node of graph.nodes) {
      if (node.kind === 'routes') continue;
      m.set(
        node.id,
        deriveNodeStatus(
          node,
          metrics?.byNodeId.get(node.id),
          workerStatusByNodeId ? workerRowsForNode(node, workerStatusByNodeId) : undefined,
        ),
      );
    }
    return m;
  }, [graph, metrics, workerStatusByNodeId]);

  const ruleStatusById = useMemo(() => {
    const m = new Map<string, HealthStatus>();
    for (const node of graph.nodes) {
      if (node.kind !== 'routes') continue;
      for (const [ruleId, status] of deriveRouteRuleStatuses(node, metrics, (id) => graph.nodes.some((n) => n.id === id))) {
        m.set(ruleId, status);
      }
    }
    return m;
  }, [graph, metrics]);

  // "Top N Active" filter — the real ids of the top `topSourcesCount` *active* Source nodes by
  // volume (the larger of each Source's own `inEvents`/`outEvents`, since a Source's own real
  // traffic can show up on either side of `ComponentStats` depending on how it's wired — see
  // `cardValue` in `NodeCard.tsx`). Ranked only among Sources with real, non-zero volume
  // (`hasVolume`) — a Source with no observed traffic never fills a slot just because fewer than
  // `topSourcesCount` real Sources exist, so a genuinely quiet graph can show fewer than N, never
  // padded out with idle ones. `undefined` when the filter is off, meaning "no restriction"
  // everywhere it's consulted below — same convention `activeLaneSourceSets`'s own per-lane
  // entries use. Mutually exclusive with the status filter (see `PageHeader.tsx`/`AppState.tsx`),
  // so every lane's own status-filter predicate is bypassed (`effectiveStatusFilter` below) while
  // this is on — the only restriction while it's active is this real top-N-active set itself.
  // Routes is exempt from it entirely, same as it's already exempt from every real status filter
  // value — see `routesOtherSets` in the render loop below, which deliberately never includes this.
  const topSourceIds = useMemo(
    () => computeTopSourceIds(graph, metrics, topSourcesEnabled, topSourcesCount),
    [graph, metrics, topSourcesEnabled, topSourcesCount],
  );

  // While "Top N Active" is on, it fully replaces the ordinary status filter rather than combining
  // with it (mutual exclusivity — see the doc comment above) — every lane's own per-node status
  // check below reads this instead of the raw `statusFilter` prop directly.
  const effectiveStatusFilter: StatusFilter = topSourcesEnabled ? 'all' : statusFilter;

  // End-to-end hover highlight — real per-source attribution, not a live graph walk (this page has
  // no edge-level reachability model of its own). `hoveredSourceIds` is the specific Source(s)
  // attributable to whatever's currently hovered — a node, or one specific Route rule row — and
  // every card/edge below renders 'highlighted'/'dimmed' by checking its own attribution against
  // it (see `nodeHighlightState`/`edgeSourceIds`). `undefined` means nothing's hovered anywhere.
  const [hoveredKey, setHoveredKey] = useState<{ kind: 'node' | 'rule'; id: string } | undefined>(undefined);
  /** Everything whose path should be drawn right now: every pin, plus whatever is hovered. Pins and
   *  hover merge rather than compete — hovering while pins are up adds to what is lit, so a reader
   *  can compare a pinned flow against a passing one without losing either. */
  const activeKeys = useMemo(() => {
    const keys: { kind: 'node' | 'rule'; id: string }[] = [...(pinnedIds ?? [])].map((id) => ({ kind: 'node' as const, id }));
    if (hoveredKey && !(hoveredKey.kind === 'node' && pinnedIds?.has(hoveredKey.id))) keys.push(hoveredKey);
    return keys;
  }, [pinnedIds, hoveredKey]);

  /** One active component's own attributed Sources. Routes' own card has no card-level attribution
   *  to trace *from* (only its individual rule rows do, the `'rule'` branch) — pointing at the card
   *  itself is a no-op, not "highlight everything," which would just read as broken. */
  const sourceIdsOfKey = useCallback(
    (key: { kind: 'node' | 'rule'; id: string }) => {
      if (key.kind === 'rule') return sourceIdsOfRule(key.id, metrics);
      const node = nodeById.get(key.id);
      if (!node || node.kind === 'routes') return undefined;
      return sourceIdsOfNode(node, metrics);
    },
    [nodeById, metrics],
  );

  const hoveredSourceIds = useMemo(() => {
    if (activeKeys.length === 0) return undefined;
    const union = new Set<string>();
    let anyTraceable = false;
    for (const key of activeKeys) {
      const ids = sourceIdsOfKey(key);
      if (!ids) continue;
      anyTraceable = true;
      for (const id of ids) union.add(id);
    }
    // `undefined` (nothing traceable) and an empty set are different answers: the first leaves the
    // canvas in its plain state, the second is a real "this carries nothing", which dims everything.
    return anyTraceable ? union : undefined;
  }, [activeKeys, sourceIdsOfKey]);

  /**
   * The same config fallback the compact canvas uses (`configTrace.ts`), so both styles answer a
   * hover identically. In a window where nothing flowed there is no attribution to highlight from,
   * and this canvas dimmed the entire diagram — while the compact one, a switch away, drew the full
   * configured path. Only ever consulted when attribution is genuinely empty; real observed data
   * always wins.
   */
  const hoverConfigTrace: ConfigTrace | undefined = useMemo(() => {
    if (activeKeys.length === 0) return undefined;
    const hasAttribution = (key: { kind: 'node' | 'rule'; id: string }) =>
      key.kind === 'rule'
        ? sourceIdsOfRule(key.id, metrics).size > 0
        : (() => {
            const node = nodeById.get(key.id);
            if (!node || node.kind === 'routes') return true; // nothing to fall back to.
            const rules = (graph.nodes.find((n) => n.kind === 'routes')?.raw as { routes: RuleLike[] } | undefined)?.routes ?? [];
            const ids = sourceIdsOfNode(node, metrics);
            return ids.size > 0 && rules.some((r) => intersects(sourceIdsOfRule(r.id, metrics), ids));
          })();
    // All or nothing across the active set, deliberately: the render below picks *one* highlighting
    // model for the whole canvas (config-traced or attribution-traced), so mixing them per pin would
    // need a per-component decision this model does not have. Real observed data still wins whenever
    // any active component has it; the config fallback is for the window where nothing flowed.
    if (activeKeys.some(hasAttribution)) return undefined;
    const merged: ConfigTrace = { edgeIds: new Set<string>(), ruleIds: new Set<string>(), reachesEndRoute: false };
    for (const key of activeKeys) {
      const trace = computeConfigTrace(graph, key.kind === 'rule' ? `rule:${key.id}` : key.id);
      // A key can resolve to no configured path at all (a component wired to nothing) — that is a
      // real answer, and it contributes nothing rather than blocking the other pins.
      if (!trace) continue;
      for (const id of trace.edgeIds) merged.edgeIds.add(id);
      for (const id of trace.ruleIds) merged.ruleIds.add(id);
      if (trace.reachesEndRoute) merged.reachesEndRoute = true;
    }
    return merged;
  }, [activeKeys, nodeById, metrics, graph]);

  const containerRef = useRef<HTMLDivElement>(null);
  const nodeRefs = useRef(new Map<string, HTMLDivElement>());
  const laneRefs = useRef(new Map<NodeKind, HTMLDivElement>());
  const [rects, setRects] = useState<{ nodes: Map<string, Rect>; lanes: Map<NodeKind, Rect>; ruleRows: Map<string, Rect>; laneHeaderHeight: number }>({
    nodes: new Map(),
    lanes: new Map(),
    ruleRows: new Map(),
    laneHeaderHeight: 0,
  });

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const containerRect = container.getBoundingClientRect();
    const toRect = (el: HTMLElement): Rect => {
      const r = el.getBoundingClientRect();
      return { x: r.left - containerRect.left + container.scrollLeft, y: r.top - containerRect.top + container.scrollTop, width: r.width, height: r.height };
    };
    const nodeRects = new Map<string, Rect>();
    nodeRefs.current.forEach((el, id) => nodeRects.set(id, toRect(el)));
    const laneRects = new Map<NodeKind, Rect>();
    laneRefs.current.forEach((el, lane) => laneRects.set(lane, toRect(el)));
    const ruleRowRects = new Map<string, Rect>();
    container.querySelectorAll<HTMLElement>('[data-rule-row-id]').forEach((el) => {
      const id = el.getAttribute('data-rule-row-id');
      if (id) ruleRowRects.set(id, toRect(el));
    });
    // `offsetHeight`, not a measured rect: these headers are sticky, so their client rect is
    // wherever they are currently pinned, which `toRect`'s own `+ scrollTop` would then turn into
    // the wrong content coordinate if a measure happened while scrolled. Their height never moves.
    let laneHeaderHeight = 0;
    container.querySelectorAll<HTMLElement>('.flow-lane-header').forEach((el) => {
      laneHeaderHeight = Math.max(laneHeaderHeight, el.offsetHeight);
    });
    setRects({ nodes: nodeRects, lanes: laneRects, ruleRows: ruleRowRects, laneHeaderHeight });
  }, []);

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    measure();
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    nodeRefs.current.forEach((el) => observer.observe(el));
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, lanes]);

  // Filtering (the status filter or a lane's own search) changes which nodes/rows are actually in
  // the DOM without changing `graph`/`lanes`, so the effect above never notices — re-measure
  // synchronously right after, same reasoning as the real FlowCanvas's own equivalent second effect.
  //
  // `metrics`/`workerStatusByNodeId` are also real inputs to which nodes end up in the DOM, not
  // just `statusFilter`/`laneControls` themselves: `matchesStatusFilter`'s 'active'/'nodata'
  // cases derive the node's status from `stats` (via `deriveNodeStatus`) and its 'unhealthy' case reads
  // `healthFromWorkerRows(workerRows)` (from `workerStatusByNodeId`), and the per-lane search's own
  // cross-lane attribution (`sourceIdsOfNode`) reads `metrics` too. Both resolve asynchronously,
  // independently of the graph itself and well after this component's first mount — a real,
  // confirmed bug (not just filter interactions) was every edge silently vanishing once metrics
  // loaded in with the default "Active" filter already selected: the DOM gained newly-qualifying
  // nodes, but neither this effect nor the one above ever re-ran to notice, so `rects` stayed at
  // its stale, metrics-still-loading snapshot and every edge's own `!fromRect || !toRect` check
  // dropped it. Toggling the status filter afterward "fixed" it only by accident, by finally
  // giving this effect a dependency it actually tracked to fire on.
  useLayoutEffect(() => {
    measure();
  }, [measure, effectiveStatusFilter, laneControls, metrics, workerStatusByNodeId, topSourcesEnabled, topSourcesCount]);

  // --- Edges — same detour/gap-finding geometry as the real canvas (copied verbatim, since it's
  //     pure obstacle-avoidance math with no dependency on health/hover), stripped only of the
  //     highlight/dim class computation at the very end. ---
  const edgeElements = useMemo(() => {
    const elements: {
      key: string;
      path: string;
      strokeWidth: number;
      className: string;
      fromId: string;
      toId: string;
      active: boolean;
      magnitude: number;
    }[] = [];
    let detourFanIndex = 0;

    // The band a lane-skipping detour routes through when it can find no gap among the lanes it
    // skips: below every lane header, above every card. It used to be 30px *above* the lanes, in a
    // strip of padding reserved for it at the very top of the canvas — but the headers are sticky
    // and opaque now, so a line up there is behind them at any scroll depth, and that reserved
    // strip was what made the headers slide before pinning. A lane's own `gap` leaves ~16px between
    // its header and its first card; 8px into that clears both.
    const allLaneTops = [...rects.lanes.values()].map((r) => r.y);
    const topClearY = allLaneTops.length ? Math.min(...allLaneTops) + rects.laneHeaderHeight + 8 : CLEAR_Y;

    function bottomClearYFor(lane: NodeKind): number {
      const laneNodeBottoms = graph.nodes
        .filter((n) => n.kind === lane)
        .map((n) => rects.nodes.get(n.id))
        .filter((r): r is Rect => r !== undefined)
        .map((r) => r.y + r.height);
      if (laneNodeBottoms.length > 0) return Math.max(...laneNodeBottoms) + 24;
      // Nothing in this lane to clear, so just under its own header — the same band `topClearY`
      // uses, resolved per lane rather than across all of them.
      const laneRect = rects.lanes.get(lane);
      return laneRect ? laneRect.y + rects.laneHeaderHeight + 8 : topClearY;
    }
    const prePipelineBottomClearY = bottomClearYFor('prePipeline');
    const postPipelineBottomClearY = bottomClearYFor('postPipeline');

    const GAP_MIN_HEIGHT = 24;
    const GAP_PADDING = 8;
    function gapClearYFor(laneKinds: readonly NodeKind[], targetY: number, excludeIds?: ReadonlySet<string>): number {
      const obstacles = graph.nodes
        .filter((n) => laneKinds.includes(n.kind) && !excludeIds?.has(n.id))
        .map((n) => rects.nodes.get(n.id))
        .filter((r): r is Rect => r !== undefined)
        .sort((a, b) => a.y - b.y);
      if (obstacles.length === 0) return Math.max(...laneKinds.map(bottomClearYFor));

      const bands: { top: number; bottom: number }[] = [];
      for (const r of obstacles) {
        const top = r.y;
        const bottom = r.y + r.height;
        const last = bands[bands.length - 1];
        if (last && top <= last.bottom + GAP_PADDING) last.bottom = Math.max(last.bottom, bottom);
        else bands.push({ top, bottom });
      }

      const candidates: number[] = [];
      for (let i = 0; i < bands.length - 1; i++) {
        const gapTop = bands[i].bottom;
        const gapBottom = bands[i + 1].top;
        if (gapBottom - gapTop >= GAP_MIN_HEIGHT) candidates.push((gapTop + gapBottom) / 2);
      }
      candidates.push(bands[bands.length - 1].bottom + GAP_PADDING * 1.5);
      if (candidates.length === 0) return Math.max(...laneKinds.map(bottomClearYFor));

      return candidates.reduce((best, c) => (Math.abs(c - targetY) < Math.abs(best - targetY) ? c : best));
    }

    // An edge *into* Routes carries no rule id of its own — Cribl decides the rule at dispatch — so
    // it is resolved here into one line per rule that genuinely receives this origin's traffic, using
    // the same resolver the compact canvas uses. Every one of these lines used to land on a single
    // point just below the card's top edge, which is what made Sources read as feeding the table
    // rather than the rules inside it.
    const expandedEdges: { edge: GraphEdge; ruleId?: string }[] = [];
    for (const edge of graph.edges) {
      const fromNode = nodeById.get(edge.fromId);
      const toNode = nodeById.get(edge.toId);
      if (fromNode && toNode && toNode.kind === 'routes' && (edge.routeIds ?? []).length === 0) {
        const rules = (toNode.raw as { routes: RuleLike[] } | undefined)?.routes ?? [];
        const resolved = incomingRuleIdsFor({ graph, origin: fromNode, rules, metrics });
        if (resolved.length > 0) {
          for (const ruleId of resolved) expandedEdges.push({ edge, ruleId });
          continue;
        }
      }
      expandedEdges.push({ edge });
    }

    for (const { edge, ruleId } of expandedEdges) {
      const fromNode = nodeById.get(edge.fromId);
      const toNode = nodeById.get(edge.toId);
      const fromRect = rects.nodes.get(edge.fromId);
      const toRect = rects.nodes.get(edge.toId);
      if (!fromNode || !toNode || !fromRect || !toRect) continue;

      const fromLane = laneIndexOf.get(visualLaneOf(fromNode.kind)) ?? 0;
      const toLane = laneIndexOf.get(visualLaneOf(toNode.kind)) ?? 0;

      const fromRuleRowRect = fromNode.kind === 'routes' ? rects.ruleRows.get(edge.routeIds?.[0] ?? '') : undefined;
      const from = fromRuleRowRect
        ? { x: fromRect.x + fromRect.width, y: fromRuleRowRect.y + fromRuleRowRect.height / 2 }
        : rightAnchor(fromRect);
      // The resolved rule's own row, so the line lands where that rule sits in the table. A row
      // filtered out of the card has no rect, in which case the card's top edge stands in rather than
      // the line being dropped.
      const toRuleRowRect = ruleId ? rects.ruleRows.get(ruleId) : undefined;
      const to =
        toNode.kind !== 'routes'
          ? leftAnchor(toRect)
          : toRuleRowRect
            ? { x: toRect.x, y: toRuleRowRect.y + toRuleRowRect.height / 2 }
            : { x: toRect.x, y: toRect.y + Math.min(18, toRect.height / 2) };

      let path: string;
      const isSameLaneLoopback = (edge.kind === 'chain' || edge.kind === 'routerRule') && fromLane === toLane;
      if (isSameLaneLoopback) {
        const laneKind = visualLaneOf(fromNode.kind);
        const spanTop = Math.min(from.y, to.y);
        const spanBottom = Math.max(from.y, to.y);
        const hasRealObstacle = graph.nodes.some((n) => {
          if (n.kind !== laneKind || n.id === fromNode.id || n.id === toNode.id) return false;
          const r = rects.nodes.get(n.id);
          return r !== undefined && r.y <= spanBottom && r.y + r.height >= spanTop;
        });
        const clearY = hasRealObstacle ? gapClearYFor([laneKind], (from.y + to.y) / 2, new Set([fromNode.id])) : (from.y + to.y) / 2;
        path = buildLoopbackEdgePath(from, to, clearY);
      } else {
        let detour;
        if (toLane - fromLane >= 2) {
          const spanTop = Math.min(from.y, to.y);
          const spanBottom = Math.max(from.y, to.y);
          const skippedLaneKinds = LANES.slice(fromLane + 1, toLane);
          const hasRealObstacle = graph.nodes.some((n) => {
            if (!skippedLaneKinds.includes(n.kind)) return false;
            const r = rects.nodes.get(n.id);
            return r !== undefined && r.y <= spanBottom && r.y + r.height >= spanTop;
          });
          if (hasRealObstacle) {
            const skippedStart = rects.lanes.get(LANES[fromLane + 1]);
            const skippedEnd = rects.lanes.get(LANES[toLane - 1]);
            const isSourceToRoutes = fromNode.kind === 'source' && toNode.kind === 'routes';
            const isPipelineToDestination = fromNode.kind === 'pipeline' && toLane === laneIndexOf.get('destination');
            // Every other multi-lane skip — Routes' own endRoute fallthrough, or (the real bug
            // this covers) a QuickConnect Source wired straight to a Destination with no Pipeline
            // configured, skipping all four middle lanes at once — searches for a real gap among
            // whichever lanes it actually skips, the same way endRoute's detour always has,
            // instead of falling back to `topClearY` (routing above the entire canvas). That
            // fallback only ever made sense as a last resort for the two common, single-lane-skip
            // cases above; for a wider skip with real content on either side of it, it produced
            // exactly the "lines come in from above the diagram" bug this replaces — confirmed via
            // a real Edge Fleet's own QuickConnect topology, where this shape is common.
            const usesGapSearch = !isSourceToRoutes && !isPipelineToDestination;
            const belowClearY = isSourceToRoutes
              ? prePipelineBottomClearY
              : isPipelineToDestination
                ? postPipelineBottomClearY
                : gapClearYFor(skippedLaneKinds, (from.y + to.y) / 2);
            if (skippedStart && skippedEnd) {
              const fanOffset = usesGapSearch ? 0 : (detourFanIndex % 5) * 4;
              detour = {
                obstacleLeft: skippedStart.x,
                obstacleRight: skippedEnd.x + skippedEnd.width,
                clearY: belowClearY + fanOffset,
              };
              detourFanIndex++;
            }
          }
        }
        path = buildEdgePath(from, to, detour);
      }

      const allEdgeIds = edgeSourceIds(edge, fromNode, toNode, metrics);
      // A rule-resolved line carries only the Sources that rule actually receives, so hovering one
      // Source lights the line into its own rule rather than every rule the origin can reach.
      const ruleSourceIds = ruleId ? sourceIdsOfRule(ruleId, metrics) : undefined;
      const edgeIds =
        ruleSourceIds && ruleSourceIds.size > 0 ? new Set([...allEdgeIds].filter((id) => ruleSourceIds.has(id))) : allEdgeIds;
      const active = edgeIds.size > 0;
      // Lines are coloured by component status, the same language the compact canvas uses and the
      // same one every card, chip and rule row already speaks. They used to be coloured by whether
      // traffic had been observed on them — accent blue against neutral grey — which meant the two
      // canvases said different things with the same line, and neither said what a reader is
      // actually tracing: where the trouble is. Observed traffic still drives the flow animation
      // below (`active`), which is what that signal is genuinely good for.
      //
      // A rule-resolved line into Routes takes that rule's own status; every other line takes the
      // status of the component it arrives at, falling back to where it came from for an edge whose
      // far end has none of its own.
      const edgeStatus: HealthStatus =
        (ruleId ? ruleStatusById.get(ruleId) : undefined) ?? statusById.get(toNode.id) ?? statusById.get(fromNode.id) ?? 'inert';
      // `edge-line--active`/`edge-line--dimmed` are the real, shared hover-highlight classes
      // (`FlowCanvas.css`) — reused here for the identical purpose the real Signal Path canvas
      // already uses them for, just driven by real source-attribution overlap instead of a graph
      // walk. `undefined` (nothing hovered anywhere) adds neither, leaving every edge at its own
      // plain active/inactive color with no highlight/dim on top.
      const hoverClass = hoverConfigTrace
        ? hoverConfigTrace.edgeIds.has(edge.id) && (!ruleId || hoverConfigTrace.ruleIds.has(ruleId))
          ? 'edge-line--active'
          : 'edge-line--dimmed'
        : hoveredSourceIds
          ? intersects(edgeIds, hoveredSourceIds)
            ? 'edge-line--active'
            : 'edge-line--dimmed'
          : undefined;
      elements.push({
        key: ruleId ? `${edge.id}#${ruleId}` : edge.id,
        path,
        strokeWidth: edge.disabled ? EDGE_WIDTH_DISABLED : EDGE_WIDTH,
        className: [
          'edge-line',
          `edge-line--${HEALTH_APPEARANCE[edgeStatus]}`,
          edge.disabled && 'edge-line--disabled',
          hoverClass,
        ]
          .filter(Boolean)
          .join(' '),
        fromId: edge.fromId,
        toId: edge.toId,
        active,
        magnitude: edgeIds.size,
      });
    }
    return elements;
  }, [graph, rects, nodeById, laneIndexOf, metrics, hoveredSourceIds, hoverConfigTrace, statusById, ruleStatusById]);

  // --- Capture icons — same 4 checkpoints as the real page (Before Pre-Processing / Before Routes
  //     / Before Post-Processing / Before Destination), positioned the same way. Each icon carries
  //     its own real `nodeId`/`kind` so the page can build a default filter from that node's own
  //     already-computed per-source attribution (`SignalPathMetrics.byNodeId`) — no graph walk needed,
  //     unlike the real page's own `upstreamSourceInputKeys`, since this page's metrics module already
  //     computes genuine per-source attribution for every node directly. ---
  const captureIcons = useMemo(() => {
    const icons: {
      key: string;
      x: number;
      y: number;
      level: CaptureLevel;
      label: string;
      groupId: string;
      nodeId: string;
      kind: NodeKind;
      ruleId?: string;
    }[] = [];
    const hasOutgoing = new Set(graph.edges.map((e) => e.fromId));
    const hasIncoming = new Set(graph.edges.map((e) => e.toId));
    for (const node of graph.nodes) {
      const rect = rects.nodes.get(node.id);
      if (!rect) continue;
      const groupId = node.workerGroupId;
      if (node.kind === 'source' && hasOutgoing.has(node.id)) {
        icons.push({
          key: `cap0:${node.id}`,
          x: rect.x + rect.width + DETOUR_BUFFER,
          y: rect.y + rect.height / 2,
          level: 0,
          label: node.label,
          groupId,
          nodeId: node.id,
          kind: node.kind,
        });
      }
      if (node.kind === 'routes' && hasIncoming.has(node.id)) {
        // One checkpoint per rule box, not one for the table. Each rule is its own component on the
        // canvas now, and a capture scoped to the rule you pointed at is the whole value of the
        // checkpoint sitting beside it — the table as a whole never had a single upstream set to
        // filter by, which is why this checkpoint alone used to open with no filter at all.
        const ruleNames = new Map<string, string>(
          ((node.raw as { routes: RuleLike[] } | undefined)?.routes ?? []).map((r) => [r.id, r.name]),
        );
        for (const [ruleId, rowRect] of rects.ruleRows) {
          // Rule rows are measured canvas-wide; under "All Worker Groups" that includes other
          // groups' tables, so only this node's own rules get a checkpoint.
          if (ruleId === END_ROUTE_ID ? !node.endRoute : !ruleNames.has(ruleId)) continue;
          icons.push({
            key: `cap1:${node.id}:${ruleId}`,
            x: rect.x - DETOUR_BUFFER,
            y: rowRect.y + rowRect.height / 2,
            level: 1,
            label: ruleId === END_ROUTE_ID ? 'endRoute' : (ruleNames.get(ruleId) ?? ruleId),
            groupId,
            nodeId: node.id,
            kind: node.kind,
            ruleId,
          });
        }
      }
      if (node.kind === 'pipeline' && hasOutgoing.has(node.id)) {
        icons.push({
          key: `cap2:${node.id}`,
          x: rect.x + rect.width + DETOUR_BUFFER,
          y: rect.y + rect.height / 2,
          level: 2,
          label: node.label,
          groupId,
          nodeId: node.id,
          kind: node.kind,
        });
      }
      if ((node.kind === 'destination' || node.kind === 'outputRouter') && hasIncoming.has(node.id)) {
        icons.push({
          key: `cap3:${node.id}`,
          x: rect.x - DETOUR_BUFFER,
          y: rect.y + rect.height / 2,
          level: 3,
          label: node.label,
          groupId,
          nodeId: node.id,
          kind: node.kind,
        });
      }
    }
    return icons;
  }, [graph, rects]);

  // "Unhealthy" shows whole flows: every component and rule on a path through a failing one, so a
  // fault can be read end to end instead of as a card with its context filtered away.
  /**
   * Which Sources can still reach the end of the Routes table, per config.
   *
   * endRoute has no attribution of its own on this canvas: `routeRuleSourceIds` is only ever
   * populated by Flow Explorer's builder, and `byRuleId` has no entry for it either, because Cribl
   * reports no counter for "events no rule claimed". So filtering by a component left endRoute
   * pinned to the Routes panel while every genuinely unrelated rule disappeared around it.
   *
   * Config can answer it exactly, and already does elsewhere: `configRoutePathsForSource` walks the
   * table the way Cribl does and reports whether anything is left over for the fallthrough. A Source
   * a `final` catch-all definitely claims contributes nothing here — which is why an org whose last
   * rule is `filter: true, final: true` correctly yields an empty set, and endRoute drops out of any
   * filtered view.
   */
  const endRouteSourceIds = useMemo(() => {
    const byRoutesNode = new Map<string, Set<string>>();
    for (const routesNode of graph.nodes) {
      if (routesNode.kind !== 'routes') continue;
      const rules = (routesNode.raw as { routes?: ConfigRule[] } | undefined)?.routes ?? [];
      const reaching = new Set<string>();
      for (const node of graph.nodes) {
        if (node.kind !== 'source' || node.workerGroupId !== routesNode.workerGroupId) continue;
        const raw = node.raw as { type?: string; id?: string; sendToRoutes?: boolean } | undefined;
        // A QuickConnect Source bypasses the table altogether, so it can never reach its end.
        if (!raw?.type || !raw?.id || raw.sendToRoutes === false) continue;
        if (configRoutePathsForSource(rules, `${raw.type}:${raw.id}`).reachesEndRoute) reaching.add(node.id);
      }
      byRoutesNode.set(routesNode.id, reaching);
    }
    return byRoutesNode;
  }, [graph]);

  const unhealthyScope = useMemo(
    () => (effectiveStatusFilter === 'unhealthy' ? computeUnhealthyFlowScope(graph, metrics, workerStatusByNodeId) : undefined),
    [effectiveStatusFilter, graph, metrics, workerStatusByNodeId],
  );

  // Which components actually survived the lane filters — hoisted out of the render below so the
  // totals can be computed from the same set the canvas draws, rather than from the whole graph.
  const visibleLanes = useMemo(
    () =>
      lanes.map(({ lane, nodes: laneNodes }) => ({
        lane,
        laneNodes,
        nodes: filterLaneNodes({
          lane,
          laneNodes,
          metrics,
          workerStatusByNodeId,
          effectiveStatusFilter,
          sourceCategory,
          query: (laneControls[lane] ?? DEFAULT_LANE_CONTROL).search.trim().toLowerCase(),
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

  // The figures above the canvas: one component's own while it is hovered, everything visible
  // otherwise. Only the kinds the unfocused total actually sums narrow it — see `narrowsSummary`,
  // which also covers why a rule row was never a focus.
  const canvasTotals: CanvasVolumeTotals = useMemo(() => {
    const hovered = hoveredKey?.kind === 'node' ? nodeById.get(hoveredKey.id) : undefined;
    const focusedNode = hovered && narrowsSummary(hovered.kind) ? hovered : undefined;
    if (focusedNode) {
      return { ...totalsFromNodes([focusedNode.id], metrics?.byNodeId, totalsUnit), scopeLabel: focusedNode.label };
    }
    return totalsFromEndpoints(
      visibleLanes.flatMap((l) => l.nodes),
      metrics?.byNodeId,
      totalsUnit,
    );
  }, [hoveredKey, nodeById, metrics, visibleLanes, totalsUnit]);

  useEffect(() => {
    onTotalsChange?.(canvasTotals);
  }, [canvasTotals, onTotalsChange]);

  const canvasHeight = Math.max(400, ...[...rects.nodes.values()].map((r) => r.y + r.height + 40));

  return (
    <div className="flow-canvas" ref={containerRef}>
      <svg className="flow-canvas-edges" style={{ height: canvasHeight }}>
        {edgeElements.map((e) => (
          <path key={e.key} data-edge-id={e.key} d={e.path} className={e.className} strokeWidth={e.strokeWidth} />
        ))}
        {/* Traffic-flow animation — active edges only, and only while nothing on the canvas is
            hovered (a hover already has its own, more precise highlighted/dimmed treatment; layering
            a moving overlay on top of that would fight it rather than help). */}
        {flowAnimationStyle !== 'none' &&
          hoveredSourceIds === undefined &&
          edgeElements
            .filter((e) => e.active)
            .map((e) => <FlowAnimationOverlay key={`anim:${e.key}`} path={e.path} magnitude={e.magnitude} style={flowAnimationStyle} />)}
      </svg>

      <div className="flow-canvas-lanes" style={{ minHeight: canvasHeight }}>
        {visibleLanes.map(({ lane, laneNodes, nodes }) => {
          const control = laneControls[lane] ?? DEFAULT_LANE_CONTROL;
          const query = control.search.trim().toLowerCase();
          const setControl = (patch: Partial<LaneControlState>) => {
            onLaneControlsChange((prev) => ({ ...prev, [lane]: { ...(prev[lane] ?? DEFAULT_LANE_CONTROL), ...patch } }));
            onFilterChange?.();
          };

          const routeTable = lane === 'routes' ? (nodes[0]?.raw as { routes: RuleLike[] } | undefined) : undefined;
          const totalRuleCount = nodes[0]?.ruleCount ?? 0;
          const routesNode = lane === 'routes' ? nodes[0] : undefined;
          // "Top N Active" deliberately excluded here, unlike `otherLaneSourceSets` above — Routes
          // is already exempt from the ordinary status filter entirely (`statusFiltered` above
          // never runs `matchesStatusFilter` for this lane), and per explicit direction "Top
          // N Active" should behave the same way: it narrows every other lane, but never touches
          // the Routes card or its own rule rows. Lane *search* still narrows the rule rows, same
          // as before — only this one specific filter is exempted.
          const routesRestrictions: LaneRestriction[] =
            lane === 'routes'
              ? [
                  ...activeLaneSourceSets.map((e) => ({
                    ids: e.ids,
                    nodeIds: activeLaneConfigSets.find((c) => c.lane === e.lane)?.nodeIds,
                    ruleIds: activeLaneConfigSets.find((c) => c.lane === e.lane)?.ruleIds,
                  })),
                  ...activeLaneConfigSets
                    .filter((c) => !activeLaneSourceSets.some((s) => s.lane === c.lane))
                    .map((c) => ({ ids: new Set<string>(), nodeIds: c.nodeIds, ruleIds: c.ruleIds })),
                ]
              : [];
          const textMatchedRuleIds: Set<string> | undefined =
            lane === 'routes' && query !== '' && routeTable
              ? new Set([
                  ...routeTable.routes.filter((r) => r.name.toLowerCase().includes(query)).map((r) => r.id),
                  ...(routesNode?.endRoute && 'endroute'.includes(query) ? [END_ROUTE_ID] : []),
                ])
              : undefined;
          // A rule row stays visible only if it matches this lane's own text query (when one is
          // active) *and* its own real attribution overlaps every other active lane's restriction.
          // `END_ROUTE_ID` never has a `byRuleId` entry of its own (no live attribution exists for
          // "unrouted" events) — treated permissively, same "don't hide when genuinely unknown"
          // reasoning already established for it elsewhere, rather than hidden as if it had none.
          const visibleRuleIds: Set<string> | undefined =
            lane === 'routes' &&
            (textMatchedRuleIds !== undefined || routesRestrictions.length > 0 || unhealthyScope !== undefined) &&
            routeTable
              ? new Set(
                  [...routeTable.routes.map((r) => r.id), ...(routesNode?.endRoute ? [END_ROUTE_ID] : [])].filter((id) => {
                    if (textMatchedRuleIds && !textMatchedRuleIds.has(id)) return false;
                    // Under "Unhealthy", only the rules actually dispatching the affected flows —
                    // the rest of the table is not part of what the reader is being shown.
                    if (unhealthyScope && !unhealthyScope.ruleIds.has(id)) return false;
                    // endRoute is filtered on the Sources config says can still reach it — see
                    // `endRouteSourceIds`. It used to be kept unconditionally, so it stayed on screen
                    // while every unrelated rule around it was filtered away.
                    if (id === END_ROUTE_ID) {
                      const reaching = routesNode ? (endRouteSourceIds.get(routesNode.id) ?? new Set<string>()) : new Set<string>();
                      return passesRestrictions({ sourceIds: reaching, ruleId: id }, routesRestrictions);
                    }
                    return passesRestrictions({ sourceIds: sourceIdsOfRule(id, metrics), ruleId: id }, routesRestrictions);
                  }),
                )
              : undefined;
          const visibleRuleCount = visibleRuleIds ? routeTable!.routes.filter((r) => visibleRuleIds.has(r.id)).length : totalRuleCount;

          // Route rule rows' own end-to-end hover highlight — same real-attribution overlap check
          // every card/edge already uses, just keyed per rule instead of per node (a rule row has
          // no `GraphNode` of its own to run `nodeHighlightState` against).
          const ruleHighlightStates: Map<string, 'highlighted' | 'dimmed'> | undefined =
            lane === 'routes' && hoverConfigTrace && routeTable
              ? new Map(routeTable.routes.map((r) => [r.id, hoverConfigTrace.ruleIds.has(r.id) ? 'highlighted' : 'dimmed'] as const))
              : lane === 'routes' && hoveredSourceIds && routeTable
                ? new Map(routeTable.routes.map((r) => [r.id, intersects(sourceIdsOfRule(r.id, metrics), hoveredSourceIds) ? 'highlighted' : 'dimmed'] as const))
                : undefined;

          // Each rule's own status, endRoute included — green carrying events, blue not, grey when
          // disabled or unreachable. Never the colour of what it dispatches to: that belongs on the
          // component actually having the problem. See `deriveRouteStatus`.
          const ruleHealthStates: Map<string, HealthStatus> | undefined =
            lane === 'routes' && routesNode
              ? deriveRouteRuleStatuses(routesNode, metrics, (id) => graph.nodes.some((n) => n.id === id))
              : undefined;

          return (
            <div
              key={lane}
              className={lane === 'routes' ? 'flow-lane flow-lane--routes' : 'flow-lane'}
              ref={(el) => {
                if (el) laneRefs.current.set(lane, el);
                else laneRefs.current.delete(lane);
              }}
            >
              <div className="flow-lane-header">
                <div className="flow-lane-title">
                  {LANE_TITLE[lane].toUpperCase()}
                  <span className="flow-lane-count">
                    {lane === 'routes'
                      ? `(${visibleRuleCount !== totalRuleCount ? `${visibleRuleCount}/${totalRuleCount}` : totalRuleCount})`
                      : `(${nodes.length !== laneNodes.length ? `${nodes.length}/${laneNodes.length}` : nodes.length})`}
                  </span>
                </div>
                {/* No search box for Routes — per explicit direction, this lane's own single card
                    (a routing table, not a filterable set of components) doesn't get one; its rule
                    rows still respect the *other* lanes' own cross-lane connectivity restriction
                    (see `visibleRuleIds` above), just never their own direct text query. A same-
                    height invisible spacer stands in its place instead of just omitting the box —
                    every lane's own `.flow-lane-nodes` needs to start at the identical Y position,
                    which `.flow-lane-header` (a plain flex column) can only guarantee if every
                    lane's header actually occupies the same total height. */}
                {lane !== 'routes' ? (
                  <div className="flow-lane-search">
                    <Search />
                    <input
                      type="text"
                      placeholder={`Filter ${LANE_TITLE[lane].toLowerCase()}…`}
                      value={control.search}
                      onChange={(e) => setControl({ search: e.target.value })}
                    />
                    {control.search !== '' && (
                      <button
                        type="button"
                        className="flow-lane-search-clear"
                        aria-label={`Clear ${LANE_TITLE[lane].toLowerCase()} filter`}
                        onClick={() => setControl({ search: '' })}
                      >
                        <CloseOutlined />
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="flow-lane-search-spacer" aria-hidden="true" />
                )}
              </div>
              <div
                className={
                  lane === 'pipeline' || lane === 'postPipeline' || lane === 'destination'
                    ? 'flow-lane-nodes flow-lane-nodes--detour-gap'
                    : 'flow-lane-nodes'
                }
              >
                {nodes.map((node) => (
                  <NodeCard
                    key={node.id}
                    node={node}
                    onSelect={onSelectNode}
                    onSelectRule={onSelectRule}
                    stats={metrics?.byNodeId.get(node.id)}
                    pinned={pinnedIds?.has(node.id) ?? false}
                    onTogglePin={onTogglePin && node.kind !== 'routes' ? () => onTogglePin(node.id) : undefined}
                    functionErrors={functionErrorsByNodeId?.get(node.id)}
                    visibleRuleIds={visibleRuleIds}
                    workerRows={workerStatusByNodeId ? workerRowsForNode(node, workerStatusByNodeId) : undefined}
                    product={groupProductById?.get(node.workerGroupId)}
                    highlightState={
                      hoverConfigTrace
                        ? configTraceHighlightState(node, hoverConfigTrace, graph)
                        : nodeHighlightState(node, hoveredSourceIds, metrics)
                    }
                    ruleHighlightStates={ruleHighlightStates}
                    ruleHealthStates={ruleHealthStates}
                    chainGroupName={node.chainsToGroupId ? groupNameById?.get(node.chainsToGroupId) : undefined}
                    onChainClick={node.chainsToGroupId && onChainClick ? () => onChainClick(node.chainsToGroupId!) : undefined}
                    onNodeHoverStart={(id) => setHoveredKey({ kind: 'node', id })}
                    onNodeHoverEnd={() => setHoveredKey(undefined)}
                    onRuleHoverStart={(id) => setHoveredKey({ kind: 'rule', id })}
                    onRuleHoverEnd={() => setHoveredKey(undefined)}
                    ref={(el) => {
                      if (el) nodeRefs.current.set(node.id, el);
                      else nodeRefs.current.delete(node.id);
                    }}
                  />
                ))}
                {nodes.length === 0 && <div className="flow-lane-empty">{laneNodes.length === 0 ? 'None' : 'No matches'}</div>}
              </div>
            </div>
          );
        })}
      </div>

      {captureIcons.map((icon) => (
        <CaptureIcon
          key={icon.key}
          x={icon.x}
          y={icon.y}
          level={icon.level}
          onClick={(level) =>
            onCapture({ level, label: icon.label, groupId: icon.groupId, nodeId: icon.nodeId, kind: icon.kind, ruleId: icon.ruleId })
          }
        />
      ))}
    </div>
  );
}
