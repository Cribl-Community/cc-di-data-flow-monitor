/**
 * One way to add up flow volume, shared by every page that shows a total.
 *
 * The rule is deliberately simple: **a total is the sum of the rows it sits above.** Flow Explorer's
 * chicklets used to derive IN a different way from the IN column beneath them — per distinct Source
 * from that Source's own node-level ingest — which is a defensible number (it counts everything that
 * entered Cribl) but not the one the table shows. It reads higher by exactly the volume no visible
 * row accounts for: events dropped at Routes, claimed by a disabled rule, or never attributed to a
 * pair at all. Measured on the fault fixture that gap was 15.7% of IN, and Reduction inherited it
 * (29% against the 18% the columns imply). A reader adding up the column and getting a different
 * answer from the headline is a bug in the headline, so the headline moved.
 *
 * IN still guards the one case that genuinely double-counts. A Route-based row carries that
 * Source→Destination pair's own attributed share, so those sum cleanly. A QuickConnect row carries
 * the Source's *whole* ingest, repeated once per connection (see `buildFlowGraph`, where a
 * QuickConnect leg is modelled as lossless pass-through), so a Source wired straight to three
 * Destinations would otherwise count its ingest three times — those take the maximum per Source
 * instead of the sum. OUT needs no equivalent: every row's OUT is a distinct, real delivery.
 */
import type { FlowSummary, VolumeUnit } from './types';

export interface VolumeTotals {
  /** How many things the page is showing: Source→Destination pairs in Flow Explorer, components on
   *  a Signal Path canvas. Deliberately *not* the sum of the "Rules" column — that counts
   *  contributing Route rules and reads 6 above a table of 25 rows, which is a headline contradicting
   *  the table beneath it. The column keeps that figure under its own name. */
  flowCount: number;
  inValue: number;
  outValue: number;
}

export function totalsFromFlowRows(rows: Iterable<FlowSummary>, unit: VolumeUnit): VolumeTotals {
  let flowCount = 0;
  let outValue = 0;
  const routedBySource = new Map<string, number>();
  const directBySource = new Map<string, number>();
  for (const row of rows) {
    flowCount += 1;
    const rowIn = unit === 'events' ? row.inEvents : row.inBytes;
    outValue += unit === 'events' ? row.outEvents : row.outBytes;
    if (row.routeIds.length > 0) {
      routedBySource.set(row.sourceId, (routedBySource.get(row.sourceId) ?? 0) + rowIn);
    } else {
      directBySource.set(row.sourceId, Math.max(directBySource.get(row.sourceId) ?? 0, rowIn));
    }
  }
  let inValue = 0;
  for (const value of routedBySource.values()) inValue += value;
  for (const value of directBySource.values()) inValue += value;
  return { flowCount, inValue, outValue };
}

/**
 * The same three figures for a page that has no flow rows at all.
 *
 * Signal Path's graph is config-only (`buildConfigOnlyGraph` — its `flowSummaries` is empty by
 * construction), so there are no pairs to add up there; the endpoints themselves are what it draws.
 * IN sums what every visible Source received, OUT what every visible Destination sent. Same
 * question, asked of what that page actually shows.
 *
 * This reads slightly higher on IN than Flow Explorer's row-based total for the same deployment, and
 * the difference is real rather than an inconsistency to paper over: it is the volume that entered
 * Cribl without reaching any Source→Destination pair. Signal Path has no per-pair attribution to
 * subtract it with, and inventing one would be worse than the honest gap.
 */
/** What a canvas reports upward for its own chicklets: the three figures plus, when one component
 *  is focused, what that component is. `scopeLabel` is what turns "everything on screen" into "this
 *  Source" without the reader having to guess which the numbers mean. */
export interface CanvasVolumeTotals extends VolumeTotals {
  scopeLabel?: string;
}

/**
 * One component's own figures, for when the canvas is focused on it.
 *
 * Deliberately each node's own IN and OUT rather than the endpoint-role split `totalsFromEndpoints`
 * uses: a focused Source has both (what arrived, and what it handed on), and reporting OUT as zero
 * because a Source is not a Destination would be a worse answer than no answer.
 */
export function totalsFromNodes(
  ids: Iterable<string>,
  statsById: Map<string, { inEvents?: number; outEvents?: number; inBytes?: number; outBytes?: number }> | undefined,
  unit: VolumeUnit,
): VolumeTotals {
  let inValue = 0;
  let outValue = 0;
  let flowCount = 0;
  for (const id of ids) {
    const stats = statsById?.get(id);
    if (!stats) continue;
    flowCount += 1;
    inValue += (unit === 'events' ? stats.inEvents : stats.inBytes) ?? 0;
    outValue += (unit === 'events' ? stats.outEvents : stats.outBytes) ?? 0;
  }
  return { flowCount, inValue, outValue };
}

/**
 * Whether the summary will narrow to this component when it is focused.
 *
 * Only the two kinds `totalsFromEndpoints` actually sums: a Source, for its IN, and a
 * Destination, for its OUT. That keeps the focused figure a member of the same population as
 * the unfocused total — point at one Source and you are seeing its share of the very number the
 * tiles showed a moment ago, rather than a different measurement under the same heading.
 *
 * It also stops the tiles reporting a flat zero. Bytes exist only for Source and Destination
 * (`ComponentStats`); Pre-Processing, Pipeline, Post-Processing and an Output Router have no byte
 * counters at all, so narrowing to one of those in Bytes rendered `In 0B / Out 0B` for a component
 * moving tens of thousands of events. A component's own figures are still on its card, in both
 * units, and in its drawer.
 */
export function narrowsSummary(kind: string): boolean {
  return kind === 'source' || kind === 'destination';
}

export function totalsFromEndpoints(
  nodes: Iterable<{ kind: string; id: string }>,
  statsById: Map<string, { inEvents?: number; outEvents?: number; inBytes?: number; outBytes?: number }> | undefined,
  unit: VolumeUnit,
): VolumeTotals {
  let inValue = 0;
  let outValue = 0;
  let flowCount = 0;
  for (const node of nodes) {
    // Counted for every visible component, not just Sources, and *before* the stats check: this
    // figure sits in the same slot as Flow Explorer's, where it means "rows on screen", so here it
    // means "cards on screen". Counting it after the check made it miss every card with no metrics
    // row of its own — the Routes card always, so it read one short of what was drawn (24 against
    // 25 cards on the test org).
    flowCount += 1;
    const stats = statsById?.get(node.id);
    if (!stats) continue;
    if (node.kind === 'source') {
      inValue += (unit === 'events' ? stats.inEvents : stats.inBytes) ?? 0;
    } else if (node.kind === 'destination') {
      // Destinations only — an Output Router is a routing construct that forwards to real
      // Destinations, which are themselves counted here, so adding its OUT as well counts the same
      // delivery twice. Measured: it put OUT above IN on the test org (429K against 378K, a
      // nonsensical -14% "reduction"), which is how this was caught.
      outValue += (unit === 'events' ? stats.outEvents : stats.outBytes) ?? 0;
    }
  }
  return { flowCount, inValue, outValue };
}
