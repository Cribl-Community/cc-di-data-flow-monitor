// @capra/icons ships `CollapseAllOutlined`/`ExpandAllOutlined`, but both draw a document/panel
// metaphor (a bordered box with a rule through it) that reads as "collapse this tree node" rather
// than "close every section of this drawer". These two are hand-drawn to the same convention
// `ThemeIcons.tsx`/`SidebarModeIcons.tsx` already use — 20x20 viewBox, 1em sizing, currentColor,
// stroke-based glyphs at 1.5 — so they sit beside the app's other icons without reading as imports
// from somewhere else.
//
// The pair is one idea shown twice: arrows and rules, differing only in direction. Collapse drives
// two arrows inward onto a single rule; Expand pushes two rules apart with the arrows leading away.
// That makes the two legible as opposites at 14px, which a box-and-line metaphor is not.
//
// Drawn with chevron heads and inset rules rather than the solid triangles and edge-to-edge bars of
// the usual treatment, which is what keeps them recognisably this app's rather than generic.

const SHAFT = { stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round' as const };
const HEAD = { ...SHAFT, strokeLinejoin: 'round' as const, fill: 'none' };

function Glyph({ children }: { children: React.ReactNode }) {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" width="1em" height="1em" viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

/** Two arrows closing onto one rule — every section folds to a single line. */
export function CollapseSectionsIcon() {
  return (
    <Glyph>
      <line x1="3.25" y1="10" x2="16.75" y2="10" {...SHAFT} />
      {/* Above: pointing down onto the rule. */}
      <line x1="10" y1="2.25" x2="10" y2="6.75" {...SHAFT} />
      <polyline points="7.6,4.6 10,7 12.4,4.6" {...HEAD} />
      {/* Below: pointing up onto the same rule. */}
      <line x1="10" y1="17.75" x2="10" y2="13.25" {...SHAFT} />
      <polyline points="7.6,15.4 10,13 12.4,15.4" {...HEAD} />
    </Glyph>
  );
}

/** Two rules driven apart, arrows leading away — every section opens out again. */
export function ExpandSectionsIcon() {
  return (
    <Glyph>
      <line x1="3.25" y1="8" x2="16.75" y2="8" {...SHAFT} />
      <line x1="3.25" y1="12" x2="16.75" y2="12" {...SHAFT} />
      {/* Above: leading up and away from the upper rule. */}
      <line x1="10" y1="6" x2="10" y2="2.25" {...SHAFT} />
      <polyline points="7.6,4.65 10,2.25 12.4,4.65" {...HEAD} />
      {/* Below: leading down and away from the lower rule. */}
      <line x1="10" y1="14" x2="10" y2="17.75" {...SHAFT} />
      <polyline points="7.6,15.35 10,17.75 12.4,15.35" {...HEAD} />
    </Glyph>
  );
}
