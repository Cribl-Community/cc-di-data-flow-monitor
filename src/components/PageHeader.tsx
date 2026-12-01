import { Text } from '@capra/core';
import { useAppState } from '../state/AppState';
import {
  ALL_GROUPS_ID,
  CANVAS_STYLE_OPTIONS,
  TIME_RANGE_OPTIONS,
  type GroupProductFilter,
  type StatusFilter,
} from '../lib/types';
import { isGroupOfProduct, isSupportedGroup } from '../api/groups';
import {
  SOURCE_CATEGORY_FILTER_LABEL,
  SOURCE_CATEGORY_FILTER_ORDER,
  type SourceCategoryFilter,
} from '../lib/sourceCategory';
import type { CriblUser } from '../lib/cribl-globals';
import { CommitDeployStatus } from './CommitDeployStatus';
import './PageHeader.css';

/** Prefers the real first name over the bare `username` — a friendlier greeting than an account
 *  handle where the platform gives us one. `username` is the one field `CriblUser` always has, so
 *  this only ever returns `undefined` while the identity itself hasn't loaded yet (see
 *  `AppState.tsx`'s own doc comment on `state.criblUser`). */
function displayNameFor(user: CriblUser | undefined): string | undefined {
  if (!user) return undefined;
  return user.firstName ?? user.username;
}

const PRODUCT_FILTER_ORDER: GroupProductFilter[] = ['stream', 'edge'];
const PRODUCT_FILTER_LABEL: Record<GroupProductFilter, string> = {
  stream: 'Stream',
  edge: 'Edge',
};
// The Worker Group dropdown's own sentinel "everything in scope" option — worded to match
// whichever product the toggle above currently has selected ("Worker Group" is Stream's own
// vocabulary; Edge calls the same concept a "Fleet").
const ALL_GROUPS_LABEL: Record<GroupProductFilter, string> = {
  stream: 'All Worker Groups',
  edge: 'All Fleets',
};

// Plain native <select> controls, restyled as pills, for Worker Group / Time Range — Capra's
// AutocompleteField/Menu are the better long-term fit but their exact selection-callback
// contracts weren't confirmed safe to rely on blind; see CLAUDE.md open questions.

// The one status-filter pack every dashboard's top bar shows — originally built for Signal Path's
// own config-only validation page, promoted here once that page became the real Signal Path (see
// `StatusFilter`'s own doc comment, `lib/types.ts`). No standalone "Degraded" button: `degraded`
// can now only ever mean one specific thing app-wide (a Destination blocked on some, but not all,
// Worker processes — see `deriveHealth`/`withWorkerAlert`), which `matchesStatusFilter` already
// folds into "Unhealthy" itself, so a separate button for it would be an unreachable duplicate.
// On Signal Path/Flow Explorer, a 6th button ("Top N Active," gated by `showTopSourcesToggle`) is
// appended to this same row below, real `StatusFilter` type though it isn't — see
// `AppState.tsx`'s own `topSourcesEnabled` field for why it's mutually exclusive with these five
// rather than a plain 6th `StatusFilter` value (it needs to *rank* nodes, not just test one at a
// time, which every real `StatusFilter` value's own predicate does).
// Two ids are deliberately absent from the bar while staying fully supported everywhere else —
// both keep their `StatusFilter` value and their `matchesStatusFilter` case, so a saved view or a
// shared URL naming either still resolves:
//   `nodata` ("Not in use") — every other option answers "show me a thing to look at"; this one
//     answered "show me the things there is nothing to say about".
//   `enabled` — nearly everything enabled is also active, so it sat next to "Active" selecting
//     almost the same set, for a button's worth of a row that runs out of width first on a small
//     screen.
const STATUS_FILTER_ORDER: StatusFilter[] = ['all', 'active', 'unhealthy'];
// The `nodata` *id* is kept so existing Saved Views and shared URLs keep resolving; what it matches
// is now `inert` (see `matchesStatusFilter`), so the label says that rather than "No data", which
// described a symptom the model no longer has a state for.
const STATUS_FILTER_LABEL: Record<StatusFilter, string> = {
  all: 'All',
  enabled: 'Enabled',
  active: 'Active',
  unhealthy: 'Unhealthy',
  nodata: 'Not in use',
};

interface PageHeaderProps {
  title: string;
  children?: React.ReactNode;
  /** Omits the shared status-filter segmented control — for a page (Overview) whose own panels
   *  don't read `state.statusFilter` at all and already have their own, more specific local
   *  filtering (Node Inventory's own search box), where the shared control would just be a
   *  second, redundant, and disconnected filter mechanism. Every other page still gets it by
   *  default. */
  showStatusFilter?: boolean;
  /** Omits the shared Events/Bytes segmented control — for Signal Path, whose canvas/cards show
   *  Events only by deliberate design (Bytes appears only as a secondary line/local switcher on
   *  individual cards, never as a page-level unit toggle). Every other page still gets it. */
  showMetricToggle?: boolean;
  /** Adds a "Top N Active" button to the shared status-filter row — a real 6th, mutually-exclusive
   *  option alongside All/Enabled/Active/Unhealthy/Not in use (see `AppState.tsx`'s own `statusFilter/
   *  set`/`topSources/setEnabled` reducer cases), narrowing the page's own view down to just the top
   *  `state.topSourcesCount` *active* (real, non-zero-volume) Sources by volume in the selected time
   *  range — and, on Signal Path, everything those Sources actually reach. Off by default; only
   *  Signal Path and Flow Explorer opt in, since Overview has no equivalent per-Source canvas/table
   *  to narrow. Requires `showStatusFilter` — there's no separate row to add it to otherwise. */
  showTopSourcesToggle?: boolean;
  /** Shows the Detailed/Compact canvas switcher — Signal Path only, since it is the one page with
   *  two renderers for the same graph. See `CanvasStyle`. */
  showCanvasStyle?: boolean;
  /** The page's own summary figures, pinned to the right end of the control row beside the pending
   *  Commit & Deploy warning. Here rather than in a row of their own: a strip holding four numbers
   *  cost a whole band of vertical space above the content it described, and the control row had
   *  room going spare at its right end. */
  summary?: React.ReactNode;
}

export function PageHeader({
  title,
  children,
  showStatusFilter = true,
  showMetricToggle = true,
  showTopSourcesToggle = false,
  showCanvasStyle = false,
  summary,
}: PageHeaderProps) {
  const { state, dispatch } = useAppState();
  const welcomeName = displayNameFor(state.criblUser);
  // Scoped to just the top-left Stream/Edge toggle's own current product — "All Worker Groups"
  // and every commit/deploy figure below are both scoped through this same filtered list, not the
  // wider `isSupportedGroup` set, so switching products always narrows everything consistently.
  const supportedGroups = state.workerGroups.filter(isSupportedGroup).filter((g) => isGroupOfProduct(g, state.groupProductFilter));

  // Scoped to exactly what the Worker Group select above shows: every supported group under "All
  // Worker Groups," or just the one selected group otherwise — same real, already-fetched
  // `state.workerGroups` data (see `api/groups.ts`'s own doc comment for where `pendingCommits`/
  // `pendingDeploy` come from), no separate fetch needed.
  const isAllGroups = state.selectedGroupId === ALL_GROUPS_ID;
  const commitDeployScope = isAllGroups ? supportedGroups : supportedGroups.filter((g) => g.id === state.selectedGroupId);
  const pendingCommits = commitDeployScope.reduce((sum, g) => sum + g.pendingCommits, 0);
  const pendingDeployGroups = commitDeployScope.filter((g) => g.pendingDeploy).length;
  // No single real group to name in the redirect URL under "All Worker Groups" — the icon hides
  // itself rather than guessing which one the user actually meant.
  const commitDeployRedirectGroupId = isAllGroups ? undefined : state.selectedGroupId;

  return (
    <header className="page-header">
      <div className="page-header-top">
        <Text as="h1" variant="heading">
          {title}
        </Text>
        {welcomeName && (
          <Text as="span" variant="body-sm-normal" color="subtle" FORCE__className="page-header-welcome">
            Welcome {welcomeName}
          </Text>
        )}
      </div>

      <div className="control-bar">
        <div className="segmented" role="group" aria-label="Product">
          {PRODUCT_FILTER_ORDER.map((product) => (
            <button
              key={product}
              type="button"
              className={state.groupProductFilter === product ? 'active' : ''}
              aria-pressed={state.groupProductFilter === product}
              onClick={() => dispatch({ type: 'groupProductFilter/set', product })}
            >
              {PRODUCT_FILTER_LABEL[product]}
            </button>
          ))}
        </div>

        <select
          className="pill-select"
          aria-label={state.groupProductFilter === 'edge' ? 'Fleet' : 'Worker Group'}
          // `?? ALL_GROUPS_ID`, not `?? ''` — a bare `''` matches no real `<option>` here, which a
          // native `<select>` silently resolves by *displaying* whichever option is listed first
          // (`ALL_GROUPS_ID`'s own option, below) regardless of what `selectedGroupId` actually is.
          // That's exactly what let a real, confirmed bug hide in plain sight: `selectedGroupId`
          // could be a bare `undefined` (meaning "not really set to anything yet") while this
          // dropdown *looked* like "All Worker Groups" was a real, deliberate selection — see
          // `AppState.tsx`'s own `preferences/reset` doc comment for the full incident. Falling
          // back to the real sentinel here makes the display's own fallback intent explicit rather
          // than an accidental side effect of option ordering.
          value={state.selectedGroupId ?? ALL_GROUPS_ID}
          onChange={(e) => dispatch({ type: 'group/select', groupId: e.target.value })}
          disabled={state.workerGroupsStatus === 'loading'}
        >
          <option value={ALL_GROUPS_ID}>{ALL_GROUPS_LABEL[state.groupProductFilter]}</option>
          {supportedGroups.map((g) => (
            <option key={g.id} value={g.id}>
              {g.name}
            </option>
          ))}
        </select>

        <select
          className="pill-select"
          aria-label="Time Range"
          value={state.timeRangeId}
          onChange={(e) => dispatch({ type: 'timeRange/set', timeRangeId: e.target.value as (typeof TIME_RANGE_OPTIONS)[number]['id'] })}
        >
          {TIME_RANGE_OPTIONS.map((t) => (
            <option key={t.id} value={t.id}>
              {t.label}
            </option>
          ))}
        </select>

        {/* Which canvas draws the same graph. Placed with the other view-shaping controls rather
            than beside the filters, because it changes how the page is drawn, not what is on it. */}
        {showCanvasStyle && (
          <div className="segmented" role="group" aria-label="Canvas style">
            {CANVAS_STYLE_OPTIONS.map((o) => (
              <button
                key={o.id}
                type="button"
                className={state.canvasStyle === o.id ? 'active' : ''}
                aria-pressed={state.canvasStyle === o.id}
                onClick={() => dispatch({ type: 'canvasStyle/set', canvasStyle: o.id })}
              >
                {o.label}
              </button>
            ))}
          </div>
        )}

        {showMetricToggle && (
          <div className="segmented" role="group" aria-label="Metric">
            <button
              type="button"
              className={state.metric === 'events' ? 'active' : ''}
              aria-pressed={state.metric === 'events'}
              onClick={() => dispatch({ type: 'metric/set', metric: 'events' })}
            >
              Events
            </button>
            <button
              type="button"
              className={state.metric === 'bytes' ? 'active' : ''}
              aria-pressed={state.metric === 'bytes'}
              onClick={() => dispatch({ type: 'metric/set', metric: 'bytes' })}
            >
              Bytes
            </button>
          </div>
        )}

        {showStatusFilter && (
          // Source *type*, deliberately a separate control from the status filter below and from
          // the time range beside it. It narrows on what a Source is (how it's configured), while
          // the status filter narrows on how it's currently behaving — two independent axes that
          // combine. Notably the time range is NOT coupled to this: health is derived from volume
          // in the selected window, so widening that window for one Source type would quietly make
          // continuously-receiving Sources read healthy long after they'd died. Cadence-based
          // idle/overdue detection uses its own separate history window instead — see
          // `api/metrics.ts`'s `fetchArrivalHistory`.
          <select
            className="pill-select"
            aria-label="Source type"
            value={state.sourceCategory}
            onChange={(e) => dispatch({ type: 'sourceCategory/set', sourceCategory: e.target.value as SourceCategoryFilter })}
          >
            {SOURCE_CATEGORY_FILTER_ORDER.map((c) => (
              <option key={c} value={c}>
                {SOURCE_CATEGORY_FILTER_LABEL[c]}
              </option>
            ))}
          </select>
        )}

        {showStatusFilter && (
          <div className="segmented" role="group" aria-label="Status filter">
            {STATUS_FILTER_ORDER.map((status) => (
              <button
                key={status}
                type="button"
                className={!state.topSourcesEnabled && state.statusFilter === status ? 'active' : ''}
                aria-pressed={!state.topSourcesEnabled && state.statusFilter === status}
                onClick={() => dispatch({ type: 'statusFilter/set', statusFilter: status })}
              >
                {STATUS_FILTER_LABEL[status]}
              </button>
            ))}
            {showTopSourcesToggle && (
              <button
                type="button"
                className={state.topSourcesEnabled ? 'active' : ''}
                aria-pressed={state.topSourcesEnabled}
                title={`Show only the top ${state.topSourcesCount} active Sources by volume in the selected time range`}
                onClick={() => dispatch({ type: 'topSources/setEnabled', enabled: true })}
              >
                Top {state.topSourcesCount} Active
              </button>
            )}
          </div>
        )}

        {children}

        {/* Pinned to the right end as one unit, warning first: the warning is an exception that
            appears and disappears, so anchoring the figures to the edge instead keeps them from
            shifting sideways every time a commit lands. */}
        <div className="control-bar-trailing">
          <CommitDeployStatus
            pendingCommits={pendingCommits}
            pendingDeployGroups={pendingDeployGroups}
            redirectGroupId={commitDeployRedirectGroupId}
            redirectProduct={state.groupProductFilter}
          />
          {summary}
        </div>
      </div>
    </header>
  );
}
