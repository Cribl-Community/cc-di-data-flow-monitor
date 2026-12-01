# Data Flow Monitor for Cribl

End-to-end visibility into your Cribl data flows — from every Source, through each Route,
Pipeline, and Function, to every Destination — showing not just how they are wired but how they
are actually behaving right now.

## What This App Does

This app answers two questions that otherwise require cross-referencing several screens: *is this
flow wired the way I think it is*, and *where are events dropping, blocking, or degrading* —
ideally before a downstream team notices.

**Key capabilities**

- A live wiring diagram of any flow, end to end, with cards colored by observed health rather
  than configuration state.
- Plain-language fault explanation — a blocked destination reads as "1 of 3 workers reports
  connection error," not a wall of counters.
- Per-worker drill-down, including per-worker Source and Destination status that group-level
  aggregates can hide.
- Live Capture at each of Cribl's four checkpoints, without leaving the diagram.
- Fleet-level KPIs, Alert Feed, Volume Matrix, license consumption against entitlement, and
  Worker Comparison.
- Pull Sources (Collectors) treated as first-class Sources, with run history and health.

**Intended users** — Cribl administrators, platform owners, and the on-call engineers who get
asked why data stopped arriving.

**Supported products and deployments** — Cribl Stream and Cribl Edge, on Cribl.Cloud. Worker
Groups and Edge Fleets can be viewed individually or merged into a single diagram.

## When to Use This App

- **Verifying a new or changed flow.** Confirm a Source reaches the Destination you intended,
  through the Routes and Pipelines you intended, before you trust it in production.
- **Investigating a data-loss or delay report.** Find the stage where volume drops, or the
  Destination that is blocked, without opening each component's own page in turn.
- **Watching a fleet you do not look at daily.** The Alert Feed surfaces backpressure, low disk,
  and blocked destinations without you going looking for them.
- **Capacity and license review.** Daily Ingest tracks real usage against entitlement and calls
  out over-quota days; Worker Comparison identifies the outlier under the most pressure.
- **Explaining the environment to someone else.** The diagram is the artifact to share in an
  incident channel or a handover.

## Before You Install

**Required**

- Cribl Stream or Cribl Edge on Cribl.Cloud.
- An org administrator to perform the install — the install flow requires reviewing and accepting
  the product API permissions the app declares.

**Not required**

- No credentials, API keys, or secrets. The platform injects authentication; the app never sees
  a token and has no login screen.
- No external accounts or services. The app makes no calls outside your Cribl org.
- No post-install configuration. The app works on first open with safe defaults.

**Know before you install**

- The app is **read-only against your Cribl configuration.** It never creates, modifies, or
  deletes a Source, Route, Pipeline, Destination, or job. The only data it writes is its own
  per-user preferences.

## Installation

Install this app from your organization's App Library, the same way as any other Cribl App. It
runs inside Cribl's own sandboxed iframe and never handles credentials directly — the platform
takes care of authentication.

If you are installing a release package manually, get the `.tgz` from the app's own repository,
listed under [Cribl-Community repositories](https://github.com/orgs/Cribl-Community/repositories),
and upload it in your Cribl org's App Library.

At install time, the platform shows every product API path the app declares. Review that list —
it is generated from the calls the code actually makes.

## Configuration

No configuration is required. Every setting below is optional, lives in **Settings**, and is
**per user** — each person's choices are stored separately and do not affect anyone else in the
org.

| Setting | Default | What it does |
|---|---|---|
| Theme | Dark | Dark, Light, or System. System tracks your OS preference live. |
| Default view | Overview | Which view opens when you launch the app. |
| Sidebar | Collapsed | Whether the navigation sidebar starts expanded. |
| Auto-refresh | 2 minutes | How often data reloads. 30s / 1m / 2m / 3m / 5m / Off. |
| Canvas layout | Detailed | Signal Path's default layout. Compact fits a large deployment on one screen. |
| Flow animation | None | Whether active connections animate on the canvas. |
| Collapse empty drawer sections | On | Whether a detail drawer hides its own empty sections on open. Never removes your ability to expand them. |
| Top Sources count | 10 | How many Sources the "Top N Active" filter narrows to when switched on. |
| CPU / Memory / Disk warn threshold | 70% | The amber cutoff on Worker Inventory's utilization bars, set separately for Stream and Edge. The red cutoff is fixed at 85% and is not configurable. These affect bar color only — never a component's reported health. |

The last Worker Group, time range, and unit (Events or Bytes) you used are also remembered per
user. **Saved Views** store a named combination of view, Worker Groups, unit, time range, and
status filter; they are per-user and not shared. To share a scope with a colleague, copy the
address bar instead — the URL carries the current Worker Group, range, filter, and unit.

## How to Use

**First run checklist**

1. Open the app. It lands on **Overview**, scoped to your first Worker Group and the last hour.
2. Use the **Stream / Edge** toggle at top left to pick the product, then the Worker Group or
   Edge Fleet next to it.
3. Check the **Alert Feed**. If it is empty, nothing currently needs attention.
4. Open **Signal Path**. You should see one card per Source, Route, Pipeline, and Destination,
   joined by lines whose thickness reflects real traffic.
5. Hover any card. Its full upstream and downstream path lights up; everything unrelated fades.
6. Click a card to open its detail panel.

**Typical investigation**

Start at Overview to see whether anything is wrong. Open Flow Explorer, filter to Unhealthy, and
scan the Status and Details columns — Details reports the underlying fault in Cribl's own
wording. Expand the row to see the full chain inline. Switch to Signal Path for the same flow
when you want the spatial view, and open the failing component's detail panel for per-worker
status, volume trend, per-source attribution, and Persistent Queue backlog. If you need to see
the events themselves, use the capture icon at the nearest checkpoint.

**What you should see** — every figure on screen comes from a live Cribl API call. There is no
demo mode and no synthetic data. A component showing no volume genuinely has none in the selected
time range.

### Overview

![Overview dashboard](docs/screenshots/overview.png)

Fleet-level KPIs, Alert Feed, Volume Matrix of Source-to-Destination pairs, Daily Ingest against
license entitlement, Worker Inventory with sortable CPU/memory/disk bars, and Worker Comparison
with automatic outlier detection.

### Signal Path

![Signal Path canvas](docs/screenshots/signal-path.png)

Every Source, Pre-Processing Pipeline, Route, Pipeline, Post-Processing stage, and Destination as
its own card, connected the way Cribl actually routes events — including Output Routers, chained
Pipelines, and the implicit fallthrough for anything no rule claims.

![Node detail panel](docs/screenshots/signal-path-drawer.png)

Pin a component to keep its path drawn while you look elsewhere.

![Signal Path, Compact layout](docs/screenshots/signal-path-compact.png)

Compact reduces each component to a labelled chip and draws a path on hover rather than drawing
every path at once.

### Flow Explorer

![Flow Explorer table](docs/screenshots/flow-explorer.png)

The same data as a sortable, searchable table, one row per Source-to-Destination pair, with a
path glyph, trend sparkline, and volume reduction. Expand a row for the full chain.

## Permissions and External Access

**The app makes no external network calls.** `config/proxies.yml` declares no domains, and the
app contains no outbound requests to any host other than your own Cribl org's API. No data leaves
your Cribl environment.

Every Cribl product API path the app requires is declared in `config/policies.yml` and shown to
the administrator at install time.

**Secrets** — the app stores none, reads none, and has no field to enter one.

## Data and Storage

**What the app reads** — your Cribl configuration and operational metrics, live, through the
Cribl product API. Nothing is cached beyond the browser session.

**What the app writes** — only its own preferences, in the app-scoped Cribl KV store at
`/api/v1/a/cc-di-data-flow-monitor/kvstore/`. Two keys, each suffixed with the signed-in user's
sanitized ID so that every user has their own:

| Key | Contents |
|---|---|
| `preferences/<user-id>` | The settings in the Configuration table, plus last-used Worker Group, time range, and unit. |
| `saved-views/<user-id>` | Saved Views: name, view, Worker Group IDs, unit, time range, status filter, timestamps. |

Both are small — typically well under a kilobyte per user. The app uses no browser storage:
no `localStorage`, `sessionStorage`, `IndexedDB`, or cookies.

**Customer data** — the app does not extract, copy, export, or transmit your data anywhere.
Captured events from Live Capture are streamed to your browser for display and are never
persisted, by this app or anywhere else.

**Cleanup** — deleting a Saved View removes it immediately. Preferences persist until you change
them. Because the KV namespace is keyed on the app ID, preferences and Saved Views do not carry
across a change of app ID — the previous entries are left orphaned rather than migrated.

## Known Limitations and Troubleshooting

**Measurement limits — these are Cribl API limits, not bugs**

- **Destination reduction always reads 0%.** A Destination's inbound volume is not measured
  separately from its outbound; both figures come from the same counter. Reduction is meaningful
  at Pipeline and flow level, not at a Destination.
- **Bytes are unavailable for Routes and Pipelines.** Cribl publishes byte counters only for
  Sources and Destinations. These components show `n/a` for Bytes rather than a misleading zero.
  Events are available everywhere.
- **Edge per-node resource figures come from an on-demand snapshot**, not the metrics store,
  which cannot attribute system metrics per node for Edge Fleets. They reflect the moment of the
  call rather than a smoothed average.

**Troubleshooting**

| Symptom | Cause and fix |
|---|---|
| A component shows no volume | Most often genuine — nothing flowed in the selected time range. Widen the time range before assuming a fault. |
| A Collector does not appear as a Source | Collectors require the `/m/:gid/lib/jobs` permission. Confirm it was granted at install. |
| Per-function error counts are missing in Signal Path | The `/system/logs/search` permission was not granted, or is restricted by org policy. The rest of Signal Path is unaffected. |
| The per-node trend chart is empty in Worker Inventory | The `/w/:wid/system/metrics` permission was not granted. Everything else in Worker Inventory still works. |
| License pages show no data | The license endpoints are documented as on-premises-only. They return live data on Cribl.Cloud in testing, but this is not guaranteed for every org. |
| Settings or Saved Views reset after an upgrade | Expected if the app ID changed between versions — preferences are keyed on the app ID and are not migrated. See **Data and Storage**. |
| Nothing loads at all | Check that the org admin accepted the full permission list at install; a partially granted policy set fails the topology fetch first. |

## Support Model

Built and maintained by [Discovered Intelligence](https://discoveredintelligence.ca), who own
support and maintenance for this app.

- **Questions, issues, feature requests** — <support@discoveredintelligence.ca>

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

## Development packaging

Run `npm ci` to install dependencies and `npm run build` to build the app. To package the
version already in `package.json`, run `npm run package -- --version 1.1.3` (using the desired
version). Packaging builds the app and writes the archive to `build/`. Without `--version`,
the packaging command increments the patch version.

For Git-based installation, run `node scripts/prepare-git-pack.mjs` after building to populate
the root `static/` and `default/` directories.
