# Screenshot harness

Regenerates the four screenshots in `docs/screenshots/` that the project README embeds.

It is checked in because it has now been lost and rebuilt twice — the second time costing a full
reconstruction of the demo dataset from the PNGs themselves, because a screenshot cannot be
recoloured. It is **not** part of the shipped app: `scripts/pkgutil.mjs` builds its artifact from an
explicit allow-list (`dist/`, the two `config/*.yml` files, a generated `package.json`), so nothing
under `docs/` ever reaches a customer, and Playwright stays outside this project's dependency tree.

## Screenshots are dark mode only

Standing project rule. `capture.mjs` sets `colorScheme: 'dark'` on the browser context, which drives
the app's real `theme: 'system'` path through `prefers-color-scheme` — the same code a viewer in a
dark Cribl session gets, rather than forcing an override the app would not normally take. Do not
replace this with a manual theme override, and do not commit light-mode screenshots.

## Running it

Playwright is deliberately not a dependency of this project. Install it somewhere outside the repo:

```sh
mkdir /tmp/shots && cd /tmp/shots && npm install playwright
```

Then, from the repo root, with the dev server running (`npm run dev` — note vite auto-increments the
port if 5173 is taken):

```sh
OUTDIR=/tmp/shots/fx node docs/screenshot-harness/build-fixtures.mjs
FXDIR=/tmp/shots/fx SHOTDIR=docs/screenshots APP_URL=http://localhost:5174 \
  node /tmp/shots/capture.mjs
```

(`capture.mjs` must run from the directory holding `node_modules/playwright`; `build-fixtures.mjs`
has no dependencies and runs anywhere.)

## The demo dataset

`build-fixtures.mjs` writes a self-contained fixture set — no Cribl org required, and deliberately
so: the screenshots use curated names (`web_edge`, `network_gear`, `splunk_prod`, `stream-worker-01`)
rather than a real environment's, and one deliberately degraded destination so the README can show a
real failure. Volumes are chosen so `formatBytes`/`formatEvents` render exactly the intended strings
— e.g. `822 * 1024` renders as `822KB`.

Three things about this dataset are easy to get wrong, each found only by a screenshot rendering
incorrectly rather than by any error:

- **Per-worker Destination status is addressed per output** (`/w/:wid/system/status/outputs/:id`),
  not as a list, and nests its fields under `status.metrics`.
- **Worker disk** comes from `diskUsage.{totalDiskSize,bytesUsed,bytesAvailable}`, not a `disk`
  object.
- **Every per-worker metric query splits by `__worker_node_hostname`**, so a mock keyed on the split
  feeds blocked-event queries volume data. They must be told apart by metric name.

**CPU% cannot be stated in a fixture at all.** The app derives it from the delta between two
`/system/info` polls (`computeCpuPct`), so `capture.mjs` serves advancing tick counters whose
busy:idle ratio *is* the percentage wanted, and refreshes the Overview page once before capturing.

## Output

3840x2160 (1920x1080 at `deviceScaleFactor: 2`), matching the originals, with `locale: 'en-US'` for
consistent date formatting.
