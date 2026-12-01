import { forwardRef } from 'react';
import { Text, IconButton, Tooltip } from '@capra/core';
import { ArrowUpRightFromSquare, LinkOutlined, PushpinOutlined, PushpinSolid, WarningOutlined } from '@capra/icons';
import type { GraphNode, GroupProductFilter, HealthStatus } from '../../lib/types';
import { END_ROUTE_ID } from '../../lib/topology';
import { HEALTH_APPEARANCE, HEALTH_LABEL } from '../../lib/health';
import { formatMetric } from '../../lib/format';
import { isSourceUnresolvedFilter } from '../../lib/routeConfigMatch';
import type { ComponentStats } from '../../lib/topologyConfigOnlyMetrics';
import type { FunctionErrorLogEntry } from '../../api/logs';
import type { WorkerStatusRow } from '../../api/workers';
import { FunctionErrorHover } from '../FunctionErrorHover';
import { NodeCardWorkerAlertBadge } from './NodeCardWorkerAlertBadge';
import { OP_STATUS_KINDS, cardValue, deriveNodeStatus, nodeTypeLine, routeBlockingRule } from './nodeStatus';
import './NodeCard.css';
import './FlowCanvas.css';

// Bytes are shown only on the endpoint cards, as a small secondary line under each of their events
// figures — every other kind is events-only, no bytes anywhere on its card.
//
// An Output Router counts as an endpoint here. It was left out while it had no byte figure of its
// own worth showing: its numbers were rolled up from its targets' whole counters, which is traffic
// reaching those Destinations by paths that never touched the router. Now that a router reports what
// rules actually handed it (see `topology.ts`'s router block), it has a real attributed byte figure,
// and omitting it was the only reason the card showed no bytes at all where its neighbours do.
const BYTES_KINDS = new Set(['source', 'destination', 'outputRouter']);

function reductionPct(inValue: number, outValue: number): number {
  return inValue > 0 ? ((inValue - outValue) / inValue) * 100 : 0;
}

export interface RuleLike {
  id: string;
  name: string;
  filter?: string;
  final?: boolean;
  disabled?: boolean;
}

export interface NodeCardProps {
  node: GraphNode;
  /** Whether this component's path is pinned on the canvas. Drives the pin's own filled/outlined
   *  icon and keeps it visible once set — an unpinned card only reveals its pin on hover. */
  pinned?: boolean;
  /** Pins or unpins this component. Absent means no pin is rendered at all, which is the case for
   *  the Routes card: it has no attribution of its own to trace, so there is no path to keep. */
  onTogglePin?: () => void;
  /** Opens the detail drawer for this node. Not called at all for a `routes` node — see
   *  `onSelectRule` below, which is what Routes uses instead (each rule row is its own component
   *  for this page's purposes, not the Routes card as a whole — it has no single in/out/attribution
   *  of its own to show). */
  onSelect?: (node: GraphNode) => void;
  /** Routes only: opens the detail drawer for one specific rule row. */
  onSelectRule?: (rule: RuleLike) => void;
  /** Real in/out events (and, for Source/Destination, bytes too) for this node — `undefined`
   *  while metrics haven't arrived yet, in which case every figure below reads 0 the same as a
   *  genuinely-zero component (see `cardValue`'s own doc comment). `undefined` for a `routes`
   *  node, which has no card-level stats of its own. */
  stats?: ComponentStats;
  /** Pipeline-role nodes only, and only once `stats.errEvents` is actually nonzero — see
   *  `useFunctionErrors`. */
  functionErrors?: FunctionErrorLogEntry[];
  /** Routes only — restricts which rule rows render, when the Routes lane's own search box has a
   *  real query typed into it. `undefined` means no restriction (show every rule, as before). */
  visibleRuleIds?: Set<string>;
  /** Source/Destination directly, Output Router rolled up from its real targets — see
   *  `workerRowsForNode`/`useWorkerStatus`. `undefined` for every other kind, which has no
   *  real op-status signal at all. */
  workerRows?: WorkerStatusRow[];
  /** This node's own real product ('stream' | 'edge'), resolved by `FlowCanvas` from
   *  `node.workerGroupId` against `state.workerGroups` — picks "Worker"/"Workers" vs. "Node"/
   *  "Nodes" wherever `workerRows` is described (the alert badge's own aria-label/table column,
   *  `explainWorkerRows`'s own sentence). Defaults to `'stream'` (this component's own prior,
   *  always-"Worker" behavior) when omitted. */
  product?: GroupProductFilter;
  /** Real per-source-attribution end-to-end hover highlight — 'none' when nothing's hovered
   *  anywhere (the plain, everyday look), 'highlighted' when this card shares a real attributed
   *  Source with whatever's currently hovered, 'dimmed' when something else is hovered and this
   *  card doesn't share one. Computed by `FlowCanvas` (`nodeHighlightState`), which has the
   *  full graph/metrics context this component itself never needs. */
  highlightState?: 'none' | 'highlighted' | 'dimmed';
  /** Routes only — per-rule-row version of `highlightState` above, keyed by rule id (including
   *  `END_ROUTE_ID` when relevant). A rule id absent from this map, while a hover *is* active
   *  elsewhere, reads as 'dimmed' the same as `highlightState` would — see the render below. */
  ruleHighlightStates?: Map<string, 'highlighted' | 'dimmed'>;
  /** Routes only — each rule's own real status as a colored left edge (`route-rule-row--*`, the
   *  real Signal Path page's own established convention, already defined in the shared, read-only
   *  `NodeCard.css`). A rule id absent from this map (shouldn't normally happen) renders with no
   *  status class at all, the same plain neutral border the base `.route-rules-list li` rule
   *  already sets. */
  /** Each Route rule's own status, endRoute included under `END_ROUTE_ID` — see
   *  `deriveRouteRuleStatuses`. Painted on the rule rows only; the Routes card itself has none. */
  ruleHealthStates?: Map<string, HealthStatus>;
  /** Reports hover start/end up to `FlowCanvas`, which owns the actual highlight computation
   *  (it has the graph-wide metrics context; this component only ever reports "it's me/a specific
   *  rule" and renders whatever state comes back down). */
  onNodeHoverStart?: (nodeId: string) => void;
  onNodeHoverEnd?: () => void;
  onRuleHoverStart?: (ruleId: string) => void;
  onRuleHoverEnd?: () => void;
  /** Real display name of the Worker Group `node.chainsToGroupId` resolves to — undefined means
   *  either this isn't a cross-deployment hop at all, or it is one but resolved to a group the top
   *  bar's own picker can't select (see `SignalPathPage.tsx`'s `groupNameById`), in which case this
   *  renders as a plain Destination with no chain affordance. */
  chainGroupName?: string;
  /** Pivots the top bar to `node.chainsToGroupId` — only ever passed when `chainGroupName` is set. */
  onChainClick?: () => void;
}

export const NodeCard = forwardRef<HTMLDivElement, NodeCardProps>(function NodeCard(
  {
    node,
    pinned,
    onTogglePin,
    onSelect,
    onSelectRule,
    stats,
    functionErrors,
    visibleRuleIds,
    workerRows,
    product = 'stream',
    highlightState = 'none',
    ruleHighlightStates,
    ruleHealthStates,
    onNodeHoverStart,
    onNodeHoverEnd,
    onRuleHoverStart,
    onRuleHoverEnd,
    chainGroupName,
    onChainClick,
  },
  ref,
) {
  const typeLine = nodeTypeLine(node);
  const routeTable = node.kind === 'routes' ? (node.raw as { routes: RuleLike[] } | undefined) : undefined;
  const isPipelineRole = node.kind === 'pipeline' || node.kind === 'prePipeline' || node.kind === 'postPipeline';
  const showBytes = BYTES_KINDS.has(node.kind);
  const inValue = cardValue(stats, 'in', 'events');
  const outValue = cardValue(stats, 'out', 'events');
  const inBytesValue = cardValue(stats, 'in', 'bytes');
  const outBytesValue = cardValue(stats, 'out', 'bytes');
  const reduction = reductionPct(inValue, outValue);
  const errEvents = stats?.errEvents;

  // Every node kind has an Enabled/Disabled status — Source/Destination/Output Router read it
  // straight from real config (`RawInput.disabled`/`RawOutput.disabled`); Pipeline/Routes have no
  // such config field at all, so they're always Enabled (nothing can ever mark them otherwise).
  const enabled = !node.disabled;


  // The Routes card is a container for its rules and carries no status of its own — each rule row,
  // endRoute included, has its own rail below. A rolled-up colour on the card repeated whatever one
  // rule was saying, a second time and less precisely.
  const isRoutes = node.kind === 'routes';
  const health: HealthStatus | undefined = isRoutes ? undefined : deriveNodeStatus(node, stats, workerRows);

  // Why a grey rule is grey. "Not in use" on its own invites the question this answers: an enabled
  // `final` rule matching every event makes everything below it, and endRoute, unreachable.
  const blockingRule = isRoutes ? routeBlockingRule(node) : undefined;
  const ruleRowTitle = (status: HealthStatus, disabled: boolean | undefined, filter?: string) => {
    // A content-based filter (`sourcetype=='x'`, a field test) names no Source, so config cannot say
    // which Sources feed this rule — and the honest thing is to say so rather than draw a line from
    // every Source to it. Live traffic attribution still can, and is shown when it exists.
    const unresolved = isSourceUnresolvedFilter(filter)
      ? `\n\nThis rule filters on event content, so its configuration cannot say which Sources feed it. Only observed traffic can, and no Source → rule line is drawn from config alone.`
      : '';
    if (status !== 'inert') return `${HEALTH_LABEL[status]}${unresolved}`;
    if (disabled) return `${HEALTH_LABEL[status]} — disabled.${unresolved}`;
    return blockingRule
      ? `${HEALTH_LABEL[status]} — rule ${blockingRule.index} "${blockingRule.name}" matches every event and is Final, so nothing reaches this.${unresolved}`
      : `${HEALTH_LABEL[status]}${unresolved}`;
  };

  const clickable = node.kind !== 'routes' && Boolean(onSelect);
  const classNames = [
    'node-card',
    // Routes is a lane of individual rule boxes now, not a card holding rows. The container stays in
    // the DOM because the canvas measures it to place the lane and anchor every edge to it, but it
    // draws nothing itself.
    isRoutes && 'node-card--bare',
    health === undefined ? 'node-card--no-status' : `node-card--${HEALTH_APPEARANCE[health]}`,
    node.disabled && 'node-card--disabled',
    highlightState === 'highlighted' && 'node-card--highlighted',
    highlightState === 'dimmed' && 'node-card--dimmed',
    chainGroupName && 'node-card--cross-deployment',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      ref={ref}
      className={classNames}
      role="group"
      aria-label={`${node.label} — ${enabled ? 'Enabled' : 'Disabled'}`}
      title={health === undefined ? undefined : HEALTH_LABEL[health]}
      data-node-id={node.id}
      onMouseEnter={() => onNodeHoverStart?.(node.id)}
      onMouseLeave={() => onNodeHoverEnd?.()}
    >
      {/* A real, keyboard-focusable control stretched to cover the whole card — the primary way to
          open this node's detail drawer, matching the real Signal Path card's own fix for the same
          problem: nesting a real `<button>` (the redirect icon/error badge below) inside a
          `role="button"` container broke its own computed accessible name into a run-on sentence,
          a real axe-core `nested-interactive` failure. `.node-card-top` gets its own stacking
          context (NodeCard.css) so its buttons still paint, and stay independently clickable,
          above this one despite coming later in DOM order. Routes has none of this — its own card
          was never a single click target (only individual rule rows are, see below). */}
      {clickable && <button type="button" className="node-card-stretch-link" aria-label={`View ${node.label} details`} onClick={() => onSelect?.(node)} />}

      <div className={node.kind === 'routes' ? 'node-card-top node-card-top--routes' : 'node-card-top'}>
        <Text as="span" variant="body-sm-semibold" FORCE__className="node-card-label">
          {node.label}
        </Text>
        {/* One right-aligned group (`margin-left: auto` on the wrapper, not any individual child) —
            order matches the real Signal Path card's own: processing-error badge, blocked/degraded
            worker badge, the Enabled/Disabled square, then the redirect icon last. */}
        <div className="node-card-top-actions">
          {/* First in the group, and the only control here that changes the canvas rather than
              describing this component. Hidden until the card is hovered (or the pin is set) so a
              wall of cards doesn't read as a wall of buttons — see `.node-card-pin` in the CSS. */}
          {onTogglePin && (
            <button
              type="button"
              className={pinned ? 'node-card-pin is-pinned' : 'node-card-pin'}
              data-pin-toggle={node.id}
              aria-pressed={pinned ?? false}
              aria-label={pinned ? `Unpin ${node.label}'s path` : `Pin ${node.label}'s path`}
              title={pinned ? 'Unpin this path' : 'Keep this path drawn'}
              onClick={(e) => {
                // The whole card is a stretched link to the drawer; pinning must not open it.
                e.stopPropagation();
                e.preventDefault();
                onTogglePin();
              }}
            >
              {pinned ? <PushpinSolid /> : <PushpinOutlined />}
            </button>
          )}
          {/* The window-independent "last run failed" badge — the agreed mitigation for the two
              gaps the status model leaves open for Collectors. Run records expire with the job TTL
              (~4h) and narrowing the time picker can drop every run out of the window, either of
              which turns a real, ongoing failure into "no attempts visible", which the model reads
              as idle (blue). This badge is driven by the newest run on record rather than by the
              selected window, so the failure stays visible on the card even once the colour has
              honestly gone back to blue. */}
          {node.failureSummary && (
            <span
              className="node-card-last-failure-badge"
              title={node.failureSummary}
              aria-label={node.failureSummary}
            >
              <WarningOutlined />
            </span>
          )}
          {/* Real `pipe.err_events` — a genuine Function/processing error this Pipeline has thrown,
              distinct from an intentional volume drop, same reasoning the real Signal Path card
              uses for showing this as a badge rather than folding it into the stats area. */}
          {Boolean(errEvents) && (
            <FunctionErrorHover
              entries={functionErrors}
              ariaLabel={`${errEvents} processing error${errEvents === 1 ? '' : 's'} in this window — press Enter for details`}
              className="node-card-err-badge"
            >
              <WarningOutlined />
              {formatMetric(errEvents!, 'events')}
            </FunctionErrorHover>
          )}
          {/* Ported from the real Destination card's own blocked/degraded badge — now also shown
              for Source/Output Router, since all three kinds have a real per-worker signal here. */}
          {OP_STATUS_KINDS.has(node.kind) && <NodeCardWorkerAlertBadge rows={workerRows} product={product} />}
          {/* No Enabled/Disabled square here any more. It was a green "E" on all but a handful of
              components — a permanent square of card corner spent restating the overwhelmingly
              common case, in the row that also has to hold the pin, the badges and the redirect.
              Disabled is not lost: the card is dimmed (`.node-card--disabled`), its status reads
              inert, and hovering it says so. */}
          {node.configPath && (
            <Tooltip title="Open in Cribl" placement="top">
              <IconButton
                icon={ArrowUpRightFromSquare}
                aria-label={`Open ${node.label} in Cribl`}
                size="sm"
                variant="tertiary"
                FORCE__className="node-card-open"
                onClick={(e) => {
                  e.stopPropagation();
                  window.open(node.configPath, '_blank', 'noopener,noreferrer');
                }}
              />
            </Tooltip>
          )}
        </div>
      </div>
      {typeLine && (
        <Text as="span" variant="body-xs-normal" color="subtle" FORCE__className="node-card-type">
          {typeLine}
        </Text>
      )}
      {chainGroupName && (
        <button
          type="button"
          className="node-card-cross-deployment-link"
          onClick={(e) => {
            e.stopPropagation();
            onChainClick?.();
          }}
        >
          <ArrowUpRightFromSquare />
          <Text as="span" variant="body-xs-normal">
            continues in {chainGroupName}
          </Text>
        </button>
      )}

      {node.chainedPipelineId && (
        <div className="node-card-chain">
          <LinkOutlined />
          <Text as="span" variant="body-xs-normal" color="subtle">
            chains → {node.chainedPipelineId}
          </Text>
        </div>
      )}

      {isPipelineRole && node.functionCount !== undefined && (
        <Text as="span" variant="body-xs-normal" color="subtle">
          {node.functionCount} function{node.functionCount === 1 ? '' : 's'}
        </Text>
      )}

      {node.kind === 'outputRouter' && node.routerRuleIds && (
        <Text as="span" variant="body-xs-normal" color="subtle">
          routes to {node.routerRuleIds.length} destination{node.routerRuleIds.length === 1 ? '' : 's'}
        </Text>
      )}

      {node.kind !== 'routes' && (
        <div className="node-card-bottom node-card-bottom--io">
          <div className="node-card-io node-card-io--in">
            <Text as="span" variant="body-xs-normal" color="subtle">
              IN
            </Text>
            <Text as="span" variant="body-sm-semibold" FORCE__className="node-card-stat-value">
              {formatMetric(inValue, 'events')}
            </Text>
            {showBytes && (
              <Text as="span" variant="body-xs-normal" color="subtle" FORCE__className="node-card-stat-value">
                {formatMetric(inBytesValue, 'bytes')}
              </Text>
            )}
          </div>
          {isPipelineRole && (
            <div className="node-card-io node-card-io--reduction">
              <Text as="span" variant="body-xs-normal" color="subtle">
                REDUCTION
              </Text>
              <Text as="span" variant="body-sm-semibold" FORCE__className="node-card-stat-value">
                {reduction >= 0 ? `▼${Math.round(reduction)}%` : `▲${Math.round(Math.abs(reduction))}%`}
              </Text>
            </div>
          )}
          <div className="node-card-io node-card-io--out">
            <Text as="span" variant="body-xs-normal" color="subtle">
              OUT
            </Text>
            <Text as="span" variant="body-sm-semibold" FORCE__className="node-card-stat-value">
              {formatMetric(outValue, 'events')}
            </Text>
            {showBytes && (
              <Text as="span" variant="body-xs-normal" color="subtle" FORCE__className="node-card-stat-value">
                {formatMetric(outBytesValue, 'bytes')}
              </Text>
            )}
          </div>
        </div>
      )}

      {node.kind === 'routes' && (
        <>
          {visibleRuleIds &&
            (routeTable?.routes ?? []).every((r) => !visibleRuleIds.has(r.id)) &&
            !(node.endRoute && visibleRuleIds.has(END_ROUTE_ID)) && <div className="flow-lane-empty">No rules match the current filter</div>}
          <ol className="route-rules-list">
            {(routeTable?.routes ?? [])
              .filter((rule) => !visibleRuleIds || visibleRuleIds.has(rule.id))
              .map((rule, i) => (
              <li
                key={rule.id}
                data-rule-row-id={rule.id}
                className={[
                  rule.disabled ? 'is-disabled' : undefined,
                  'route-rule-clickable',
                  `route-rule-row--${ruleHealthStates ? HEALTH_APPEARANCE[ruleHealthStates.get(rule.id) ?? 'inert'] : 'default'}`,
                  ruleHighlightStates?.get(rule.id) === 'highlighted' && 'route-rule-highlighted',
                  ruleHighlightStates?.get(rule.id) === 'dimmed' && 'route-rule-dimmed',
                  // Config cannot attribute this rule to any Source. Carried as a class so the
                  // state is inspectable and styleable without changing this dense row's layout.
                  isSourceUnresolvedFilter(rule.filter) && 'route-rule-source-unresolved',
                ]
                  .filter(Boolean)
                  .join(' ')}
                role="button"
                tabIndex={0}
                title={ruleRowTitle(ruleHealthStates?.get(rule.id) ?? 'inert', rule.disabled, rule.filter)}
                onClick={() => onSelectRule?.(rule)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectRule?.(rule);
                  }
                }}
                onMouseEnter={() => onRuleHoverStart?.(rule.id)}
                onMouseLeave={() => onRuleHoverEnd?.()}
              >
                <div className="route-rule-row-top">
                  <span className="route-rule-index">{i + 1}</span>
                  <span className="route-rule-name">{rule.name}</span>
                  {/* This rule's own real Enabled/Disabled state — a rule, not the Routes table as
                      a whole, is what's actually enabled or disabled, so this replaces the single
                      always-"E" square the top card used to show for every Routes card regardless
                      of any individual rule's real state (see the top card's own doc comment). One
                      shared wrapper (not `.route-rule-final`'s own `margin-left: auto`, a rule this
                      component never edits — that file's own file is real, shared, read-only) keeps
                      the square and Final adjacent and pushes the pair together to the row's own
                      far right edge, the same "wrap the whole right-aligned group" fix already used
                      for the top card's own actions row. */}
                  {/* The Enabled/Disabled square went with the card's own (see there). A disabled
                      rule still reads as one: the row is dimmed (`.is-disabled`), its rail is
                      inert, and its hover title says so. `Final` stays — that one is not the
                      common case, and it changes what the rules below it do. */}
                  <span className="route-rule-row-actions">{rule.final && <span className="route-rule-final">Final</span>}</span>
                </div>
                <span className="route-rule-filter">{rule.filter || 'true'}</span>
              </li>
            ))}
          </ol>
          {node.endRoute && (!visibleRuleIds || visibleRuleIds.has(END_ROUTE_ID)) && (
            <ol className="route-rules-list route-rules-list--end-route">
              {/* Carries its own status rail like a real rule row — green when Sources no `final`
                  rule claimed are falling through to it, blue when none are, grey when an earlier
                  catch-all makes it unreachable. Never the default Destination's colour. */}
              <li
                data-rule-row-id={END_ROUTE_ID}
                className={`route-rule-row--${HEALTH_APPEARANCE[ruleHealthStates?.get(END_ROUTE_ID) ?? 'idle']}`}
                title={ruleRowTitle(ruleHealthStates?.get(END_ROUTE_ID) ?? 'idle', false)}
              >
                <div className="route-rule-row-top">
                  <span className="route-rule-index route-rule-index--end-route" aria-hidden="true">
                    ↳
                  </span>
                  <span className="route-rule-name">endRoute</span>
                </div>
                <span className="route-rule-filter">unrouted events → {node.endRoute.destinationLabel}</span>
              </li>
            </ol>
          )}
          {/* The card header is gone with the card (see `.node-card--bare`), and the lane's own
              "ROUTES" title already names this lane — but the link into Cribl it used to carry is
              still worth having, so it lands here as a quiet text link, the same shape the compact
              canvas uses. */}
          {node.configPath && (
            <button
              type="button"
              className="route-open-in-cribl"
              onClick={() => window.open(node.configPath, '_blank', 'noopener,noreferrer')}
            >
              Open routes table in Cribl
            </button>
          )}
        </>
      )}
    </div>
  );
});
