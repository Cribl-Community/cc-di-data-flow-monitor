// Renders the four README screenshots in dark mode from the reconstructed demo dataset.
//
// Dark is driven by the browser's own `prefers-color-scheme`, because the app's default theme
// preference is 'system' and `lib/theme.ts` resolves that by tracking the media query live — so
// `colorScheme: 'dark'` exercises the real code path a viewer in a dark Cribl session gets, rather
// than forcing an override the app wouldn't normally take.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const FX = process.env.FXDIR, BASE = process.env.APP_URL, SHOTS = process.env.SHOTDIR;
fs.mkdirSync(SHOTS, { recursive: true });
const fx = (n) => JSON.parse(fs.readFileSync(path.join(FX, `${n}.json`), 'utf8'));
const API = 'https://demo.cribl.cloud/api/v1';
const init = `data:text/javascript,${encodeURIComponent(
  `window.CRIBL_API_URL=${JSON.stringify(API)};window.CRIBL_BASE_PATH='/';` +
  `window.getCriblUser=()=>Promise.resolve({id:'jordan',username:'jordan',firstName:'Jordan'});`
)}`;

const workerInfo = fx('workerInfo');
const targets = fx('workerTargets');
// CPU% is a two-poll delta, so each /system/info call advances that worker's tick counters by an
// amount whose busy:idle ratio *is* the percentage we want it to render.
const polls = new Map();
const infoWithCpu = (id) => {
  const base = workerInfo[id];
  if (!base) return { items: [], count: 0 };
  const n = (polls.get(id) ?? 0) + 1;
  polls.set(id, n);
  const pct = targets[id]?.cpu ?? 0;
  const busy = n * pct * 1000, idle = n * (100 - pct) * 1000;
  return { items: [{ ...base, cpus: Array.from({ length: 8 }, () => ({
    model: 'Intel Xeon', speed: 2500,
    times: { user: busy * 0.8, nice: 0, sys: busy * 0.2, idle, irq: 0 },
  })) }], count: 1 };
};
const workerOut = fx('workerOutputStatus');
const workerIn = fx('workerInputStatus');

const metricFor = (b) => {
  const aggs = (b.aggs?.aggregations ?? []).join(' ');
  const split = (b.aggs?.splitBys ?? []).join(',');
  const bytes = aggs.includes('_bytes');
  if (split === '' && b.aggs?.cumulative === false) return fx('m_trend');
  if (split === 'input' && b.aggs?.cumulative === false) return fx('m_arrivals');
  if (split === 'input') return fx(bytes ? 'm_inBytes' : 'm_inEvents');
  if (split === 'output') return fx(bytes ? 'm_outBytes' : 'm_outEvents');
  if (split === 'route,input') return fx(bytes ? 'm_routeSrcBytes' : 'm_routeSrcEvents');
  if (split === 'route') return fx(bytes ? 'm_routeBytes' : 'm_routeEvents');
  if (split === 'id') return fx('m_pipe');
  // Per-worker queries all split by hostname, so they must be told apart by metric name, not split.
  if (aggs.includes('blocked.outputs')) return fx('m_blockedOutputs');
  if (aggs.includes('total.blocked_eps')) return fx('m_blockedEps');
  if (aggs.includes('heartbeat_lag')) return fx('m_lag');
  if (split.includes('__worker_node_hostname')) return fx('m_workerVolume');
  return { results: [] };
};

const browser = await chromium.launch();
const ctx = await browser.newContext({
  viewport: { width: 1920, height: 1080 },
  deviceScaleFactor: 2,          // matches the originals' 3840x2160
  colorScheme: 'dark',
  locale: 'en-US',   // the originals' date formatting
});
const page = await ctx.newPage();
const errors = [];
const unmatched = new Set();
page.on('pageerror', (e) => errors.push(String(e)));

await page.route('**/demo.cribl.cloud/**', async (route) => {
  const url = new URL(route.request().url());
  const p = url.pathname.replace('/api/v1', '');
  const q = p + (url.search || '');
  const json = (d) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(d) });

  if (p.startsWith('/master/groups')) return json(fx('groups'));
  if (p === '/master/workers') return json(fx('workers'));
  if (p.startsWith('/m/default/routes')) return json(fx('routes'));
  if (p.startsWith('/m/default/pipelines')) return json(fx('pipelines'));
  if (p.startsWith('/m/default/system/inputs')) return json(fx('inputs'));
  if (p.startsWith('/m/default/system/outputs')) return json(fx('outputs'));
  if (p.startsWith('/m/default/system/status/inputs')) return json(fx('statusInputs'));
  if (p.startsWith('/m/default/system/status/outputs')) return json(fx('statusOutputs'));
  if (p === '/system/licenses') return json(fx('licenses'));
  if (p === '/system/licenses/usage') return json(fx('licenseUsage'));
  if (p === '/system/metrics/query') return json(metricFor(route.request().postDataJSON()));

  // Per-output/per-input worker status is addressed one component at a time.
  const wo = /^\/w\/([^/]+)\/system\/status\/outputs\/([^/]+)$/.exec(p);
  if (wo) return json(workerOut[`${wo[1]}/${decodeURIComponent(wo[2])}`] ?? { items: [], count: 0 });
  const wi = /^\/w\/([^/]+)\/system\/status\/inputs\/([^/]+)$/.exec(p);
  if (wi) return json(workerIn[wi[1]] ?? { items: [], count: 0 });
  const wm = /^\/w\/([^/]+)\/system\/(info|metrics)$/.exec(p);
  if (wm) return json(wm[2] === 'info' ? infoWithCpu(wm[1]) : { items: [], count: 0 });
  if (/^\/w\/[^/]+\//.test(p)) return json({ items: [], count: 0 });
  if (q.startsWith('/kvstore')) return route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"nf"}' });
  unmatched.add(p);
  return json({ items: [], count: 0 });
});

const shot = async (name, clip) => {
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`), ...(clip ? { clip } : {}) });
  console.log(`  captured ${name}.png`);
};

/**
 * A shot cropped to where the content actually ends.
 *
 * The demo group is deliberately small, so a full-frame capture of a view built to hold hundreds of
 * components is mostly empty canvas below the last card — which reads, in a README, as something
 * failing to render rather than as a view with room to spare. Measured rather than a fixed number,
 * so these stay right if the demo dataset changes.
 */
const contentShot = async (name, selector, pad = 28) => {
  const bottom = await page.evaluate((s) => {
    const el = document.querySelector(s);
    return el ? Math.ceil(el.getBoundingClientRect().bottom) : 0;
  }, selector);
  if (!bottom) return shot(name);
  return shot(name, { x: 0, y: 0, width: 1920, height: Math.min(1080, Math.max(520, bottom + pad)) });
};

// 1. Overview
await page.goto(`${BASE}/overview?init=${init}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(5000);
// CPU% needs a second poll to diff against, so refresh once before capturing.
await page.locator('button[aria-label*="Refresh" i], button[title*="Refresh" i]').first().click().catch(() => {});
await page.waitForTimeout(5000);
await shot('overview');

// 2. Signal Path — "All" status filter, matching the original.
await page.goto(`${BASE}/signal-path?init=${init}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(4500);
await page.locator('button', { hasText: /^All$/ }).first().click().catch(() => {});
await page.waitForTimeout(2500);
await contentShot('signal-path', '.flow-canvas-lanes');

// 3. Signal Path, Compact layout — same group, second layout, with one component's path traced
// so the picture shows what hovering actually does rather than an untouched grid of chips.
await page.locator('button', { hasText: /^Compact$/ }).first().click();
await page.waitForTimeout(2500);
// A Pipeline rather than a Source: it traces in both directions, and its hover card lands clear of
// the canvas hint in the lower left instead of sitting on top of it.
await page.locator('.compact-chip', { hasText: 'clean_apache' }).first().hover();
await page.waitForTimeout(1200);
// Cropped to the lanes. Compact's whole point is that it needs a fraction of the height, so a
// full-frame shot of this group is mostly empty canvas — which reads as a rendering fault rather
// than as the feature working.
await shot('signal-path-compact', { x: 0, y: 0, width: 1920, height: 560 });
await page.locator('button', { hasText: /^Detailed$/ }).first().click();
await page.waitForTimeout(2500);

// 4. Signal Path with the degraded destination's drawer open.
const card = page.locator('[class*="node-card"]', { hasText: 'splunk_prod' }).first();
await card.locator('button').first().click();
await page.waitForTimeout(3000);
await shot('signal-path-drawer');

// 5. Flow Explorer, rows expanded as in the original.
await page.goto(`${BASE}/flow-explorer?init=${init}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(4500);
await page.locator('button', { hasText: /Expand all/i }).first().click().catch(() => {});
await page.waitForTimeout(2000);
await contentShot('flow-explorer', '.flow-explorer-scroll');

console.log('unmatched paths:', [...unmatched].join(', ') || 'none');
console.log('page errors:', errors.length ? errors.slice(0, 5) : 'none');
await browser.close();
