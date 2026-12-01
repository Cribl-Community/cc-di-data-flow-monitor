/**
 * One collapsible section of the node detail drawer.
 *
 * The drawer stacks up to nine sections, and several are routinely empty for any given node — a
 * Source has no Functions, a Pipeline has no Persistent Queue, a component with no traffic this
 * window has no Trend and no Sources table. Each empty one still costs its full heading and card
 * height, pushing whatever the reader actually opened the drawer for below the fold. Collapsing is
 * the fix; collapsing the *empty* ones automatically is what makes it worth having.
 *
 * `isEmpty` is supplied by the caller rather than inferred from `children`, deliberately: only the
 * caller knows whether a section is genuinely empty (no data points, no rows, every figure absent)
 * as opposed to merely rendering something small. A section that says "no data available" still
 * renders real DOM, so any structural guess here would be wrong.
 */

import { useEffect, useId, useState } from 'react';
import { ChevronDown, ChevronRight } from '@capra/icons';

export interface DrawerSectionProps {
  title: React.ReactNode;
  /** True when this section has nothing in it — drives auto-collapse and the "Collapse empty"
   *  control. A section that is *not* empty is never collapsed automatically. */
  isEmpty?: boolean;
  /** The user's preference. When false, sections open expanded and stay that way until collapsed
   *  by hand — the reader keeps every manual control either way. */
  autoCollapseEmpty: boolean;
  /**
   * Changes whenever the drawer's subject changes (a different node, a different rule). Collapse
   * state is per-section-per-subject: without this, collapsing Trend on one node would leave it
   * collapsed on the next, where it may well have data and be the thing the reader wants.
   */
  resetKey: string;
  /**
   * Bumped by the drawer's own collapse/expand controls, carrying which of the two was pressed.
   *
   * It used to be a bare counter that only ever collapsed, and only ever the *empty* sections. That
   * left no way back: once sections were closed, every one had to be reopened by hand. With an
   * expand control beside it the collapse can safely act on everything, because it is now one click
   * to undo.
   */
  sectionSignal?: { seq: number; mode: 'collapse' | 'expand' };
  /** Optional trailing control rendered in the header, right-aligned before the chevron. */
  headerAction?: React.ReactNode;
  children: React.ReactNode;
}

export function DrawerSection({
  title,
  isEmpty = false,
  autoCollapseEmpty,
  resetKey,
  sectionSignal,
  headerAction,
  children,
}: DrawerSectionProps) {
  const [collapsed, setCollapsed] = useState(() => autoCollapseEmpty && isEmpty);
  // Whether the reader has toggled *this* section for *this* subject. Once they have, their choice
  // wins and nothing reopens or recloses it behind them.
  const [touched, setTouched] = useState(false);
  const bodyId = useId();

  // A new subject is a fresh start — the reader's choices applied to the previous node.
  useEffect(() => {
    setTouched(false);
  }, [resetKey]);

  /**
   * Auto-collapse follows `isEmpty` for as long as the reader hasn't intervened.
   *
   * Tracking `isEmpty` here (rather than sampling it once on mount) is what makes this correct for
   * sections whose data arrives asynchronously: Collection runs fetches its own history after the
   * drawer opens, so at first paint it is legitimately empty and would otherwise auto-collapse and
   * stay that way even once five runs had loaded — which is exactly what it did before this.
   * `touched` is what keeps that from fighting the reader: the moment they open or close a section
   * by hand, this stops adjusting it.
   */
  useEffect(() => {
    if (touched) return;
    setCollapsed(autoCollapseEmpty && isEmpty);
  }, [autoCollapseEmpty, isEmpty, touched]);

  // The drawer's collapse/expand controls. Applies to every section, empty or not — the reader
  // asked for all of them, and the opposite control is right there. Marks the section touched so
  // the auto-collapse effect above doesn't immediately undo it.
  useEffect(() => {
    if (!sectionSignal || sectionSignal.seq === 0) return;
    setCollapsed(sectionSignal.mode === 'collapse');
    setTouched(true);
    // Fires on the sequence alone; re-running when `isEmpty` changes would move sections the reader
    // had since adjusted by hand.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sectionSignal?.seq]);

  const toggle = () => {
    setTouched(true);
    setCollapsed((c) => !c);
  };

  return (
    <div className={collapsed ? 'node-detail-section node-detail-section--collapsed' : 'node-detail-section'}>
      <div className="node-detail-section-head">
        {/* The whole heading is the toggle — a small chevron-only hit area would be a poor target,
            and the heading text is the obvious thing to click. */}
        <button
          type="button"
          className="node-detail-section-toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          onClick={toggle}
        >
          <span className="node-detail-section-chevron" aria-hidden="true">
            {collapsed ? <ChevronRight /> : <ChevronDown />}
          </span>
          <span className="node-detail-section-title">{title}</span>
          {isEmpty && collapsed && (
            <span className="node-detail-section-empty-hint" aria-hidden="true">
              empty
            </span>
          )}
        </button>
        {headerAction}
      </div>
      {/* Unmounted rather than hidden when collapsed — a collapsed chart or long table costs
          nothing to render this way. Note the data fetches themselves live in the drawer's own
          hooks, not in these children, so collapsing does not cancel any request; it only skips
          the render. */}
      {!collapsed && <div id={bodyId}>{children}</div>}
    </div>
  );
}
