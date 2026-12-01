# Changelog

All notable changes to Data Flow Monitor for Cribl are documented here.

## 1.1.3

- Updated dependencies and resolved npm audit findings.
- Preserved Cribl app-platform product tags and support email in the package manifest.
- Added ignore rules for temporary development files.

## 1.1.2

Documentation only. No changes to the app itself.


## 1.1.1

Packaging changes required for listing in the Cribl Marketplace. No changes to the app itself.

- **The package now declares which Cribl products the app supports.** Stream and Edge are listed
  in the package metadata, so the app is identified against the right products in the Cribl
  Marketplace.

- **The README now ships inside the package.** It previously lived only alongside the source, which
  meant an installed package carried no description of what the app does, how to configure it, or
  how to get support.

- **The license text now ships inside the package.** The package has always declared Apache-2.0;
  the full license text is now included with it.

## 1.1.0

- **Improved consistency and calculation of statistics across different views.**

- **New Compact view in Signal Path.** A denser second layout, switchable from the top bar, that
  fits a large deployment on one screen. Each component is displayed as a labelled chip, and a
  component's path through the group is drawn on hover rather than every path at once.

- **Pin a path in Signal Path.** Keep a component's path drawn while you look at something else,
  instead of losing it as soon as the pointer moves.

- **Pull Sources now appear across every view.** Collectors — S3, Azure Blob, Google Cloud Storage,
  Filesystem, REST, Database, Cribl Lake, Health Check — are shown as real Sources in Signal Path,
  Flow Explorer, the Overview KPIs and Volume Matrix, and the License by-source breakdown, wired
  through Routes (or straight to a Destination). Previously only Push and Internal Sources were
  shown.

- **Collection runs in the detail panel.** Opening a Collector now shows its recent runs — when each
  started, how it was triggered, whether it succeeded, how much it collected and how long it took —
  with the selected run's own task log underneath, including the reason any task failed.

- **Routes are wired more precisely.** A connection now lands on the individual rule it belongs to
  rather than the Routes panel as a whole, a Source is drawn only into the rule that actually claims
  it, and hovering highlights that one rule instead of the entire table.

- **Sources now show their category** (Streaming, Scheduled or Internal) on the component itself and
  in its detail panel.

- **More room for the diagram.** The volume summary moved onto the filter row, and the pending
  Commit & Deploy notice is now a single indicator that appears only when something is waiting to
  reach the Workers, with its guidance in one place.

- Volume from manually triggered ("Run now") collections is now attributed to the Collector it came
  from instead of being dropped.

- **New Idle status.** A source that runs on a schedule and is simply between runs is now shown as
  Idle rather than "No data", and stays visible under the default Active filter instead of being
  hidden alongside genuinely silent components.

- **Scheduled sources that stop are now flagged.** A source that goes well past its own schedule is
  shown as Degraded, with the expected schedule and the time of last arrival in its detail panel.
  This applies to Collectors and other scheduled sources, and to sources that receive in bursts on a
  regular rhythm — a monitored directory receiving a file on a cycle, for example, where the rhythm
  is measured rather than declared.

- **New source type filter** in the top bar: All, Streaming, Scheduled, or Internal. It combines
  with the status filter rather than replacing it.

- **Empty sections within the drawer panel are now collapsible**, making room for other sections,
  with a Collapse empty control and a setting under General to turn the automatic behaviour off.

- **Dark is now the default theme.** Light and System remain available in Settings, and an existing
  choice is unaffected.

## 1.0.0

First release.

- **Overview**: a fleet-level dashboard with KPIs, an Alert Feed, a Volume Matrix, Daily Ingest against your license entitlement, Worker Inventory, and Worker Comparison.
- **Signal Path**: a live, end-to-end wiring diagram from Source through Routes, Pipelines, and Functions to Destination, with real health coloring, hover highlighting, per-node detail panels, and Live Capture at all four checkpoints.
- **Flow Explorer**: the same flow data as a sortable, searchable table, with an inline expandable view of each flow's full chain.
- Support for both Cribl Stream and Cribl Edge, including a merged view across every Worker Group or Edge Fleet.
- Dark and light themes.
