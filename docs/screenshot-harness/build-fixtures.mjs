// Rebuilds the curated demo dataset behind the README screenshots.
//
// The original harness that produced docs/screenshots/*.png no longer exists, so this is
// reconstructed from the four PNGs themselves: same sources, routes, pipelines, destinations,
// workers, volumes and the one degraded destination. Derived figures (reduction %, chain-propagated
// pipeline totals) fall out of the metrics below rather than being set directly, so they should
// land on the same numbers the originals show.
import fs from 'node:fs';
import path from 'node:path';

const OUT = process.env.OUTDIR;
fs.mkdirSync(OUT, { recursive: true });
const w = (n, d) => fs.writeFileSync(path.join(OUT, `${n}.json`), JSON.stringify(d, null, 1));
const list = (items) => ({ items, count: items.length });

const KB = 1024;
const now = Date.now();

// --- volumes, chosen so formatBytes()/formatEvents() render exactly what the originals show ----
const V = {
  web_edge:           { ev: 842_000, by: 822 * KB },
  network_gear:       { ev: 310_000, by: 303 * KB },
  domain_controllers: { ev: 118_000, by: 115 * KB },
  idle_collector:     { ev: 0, by: 0 },
};
const OUTV = {
  splunk_prod:     { ev: 780_000, by: 762 * KB },
  dest_router:     { ev: 123_000, by: 120 * KB },
  s3_archive:      { ev: 118_000, by: 115 * KB },
  devnull_metrics: { ev: 5_000, by: 4.88 * KB },
};

w('groups', list([
  { id: 'default', name: 'default', type: 'stream', description: 'Default Worker Group', configVersion: 'a1b2c3d', git: { commit: 'a1b2c3d', localChanges: 0 } },
  { id: 'default_fleet', name: 'default_fleet', type: 'edge', isFleet: true, description: 'Default Fleet', configVersion: 'e4f5a6b' },
]));

w('inputs', list([
  { id: 'web_edge', type: 'apache_httpd', disabled: false, sendToRoutes: true },
  { id: 'network_gear', type: 'syslog', disabled: false, sendToRoutes: true },
  { id: 'domain_controllers', type: 'wineventlog', disabled: false, sendToRoutes: true },
  { id: 'idle_collector', type: 'http', disabled: false, sendToRoutes: true },
]));

w('outputs', list([
  { id: 'splunk_prod', type: 'splunk', disabled: false, pipeline: 'post_splunk' },
  { id: 'dest_router', type: 'router', disabled: false, rules: [
    { filter: "sourcetype=='syslog'", output: 's3_archive', final: true },
    { filter: 'true', output: 'devnull_metrics', final: true },
  ] },
  { id: 's3_archive', type: 's3', disabled: false },
  { id: 'devnull_metrics', type: 'devnull', disabled: false },
  { id: 'default', type: 'default', defaultId: 'devnull_metrics' },
]));

w('routes', list([{ id: 'default', routes: [
  { id: 'apache_to_splunk', name: 'apache_to_splunk', final: true, disabled: false, filter: "__inputId=='apache_httpd:web_edge'", pipeline: 'clean_apache', output: 'splunk_prod' },
  { id: 'syslog_to_router', name: 'syslog_to_router', final: true, disabled: false, filter: "__inputId=='syslog:network_gear'", pipeline: 'clean_syslog', output: 'dest_router' },
  { id: 'winlog_to_s3', name: 'winlog_to_s3', final: true, disabled: false, filter: "__inputId=='wineventlog:domain_controllers'", pipeline: 'passthru', output: 's3_archive' },
]}]));

const fn = (id, desc) => ({ id, disabled: false, description: desc });
w('pipelines', list([
  { id: 'clean_apache', conf: { functions: [fn('eval', 'Normalise fields'), fn('mask', 'Redact client IPs')] } },
  { id: 'clean_syslog', conf: { functions: [fn('parser', 'Extract syslog fields')] } },
  { id: 'passthru', conf: { functions: [] } },
  { id: 'post_splunk', conf: { functions: [] } },
]));

const green = { health: 'Green', healthCounts: { Green: 3 }, timestamp: now };
w('statusInputs', list(Object.keys(V).map((id) => ({
  id, type: { web_edge: 'apache_httpd', network_gear: 'syslog', domain_controllers: 'wineventlog', idle_collector: 'http' }[id],
  status: { ...green },
}))));
w('statusOutputs', list([
  // The one deliberately unhealthy component in the demo: degraded on 1 of 3 workers.
  { id: 'splunk_prod', type: 'splunk', status: { health: 'Yellow', healthCounts: { Green: 2, Red: 1 }, timestamp: now } },
  { id: 'dest_router', type: 'router', status: { ...green } },
  { id: 's3_archive', type: 's3', status: { ...green } },
  { id: 'devnull_metrics', type: 'devnull', status: { ...green } },
]));

// --- workers ---------------------------------------------------------------------------------
const GB = 1024 ** 3;
const workers = [
  { id: 'w1', host: 'stream-worker-01', cpu: 17, mem: 35, disk: 40 },
  { id: 'w2', host: 'stream-worker-02', cpu: 26, mem: 35, disk: 33 },
  { id: 'w3', host: 'stream-worker-03', cpu: 88, mem: 82, disk: 88 },
];
w('workers', list(workers.map((k) => ({
  id: k.id, group: 'default', status: 'healthy', workerProcesses: 2, disconnected: false, lastMsgTime: now - 4000,
  info: { hostname: k.host, platform: 'linux', cpus: 8, totalmem: 32 * GB, conn_ip: `10.0.4.${10 + workers.indexOf(k)}`,
          totalDiskSpace: 100 * GB, freeDiskSpace: Math.round((100 - k.disk) * GB) },
}))));
// Each worker's own CPU/mem/disk targets. CPU can't be stated directly — the app derives it from
// the *delta* between two /system/info polls (computeCpuPct), so the harness serves advancing tick
// counters built from `cpu` below; see shots.mjs.
w('workerTargets', Object.fromEntries(workers.map((k) => [k.id, k])));
w('workerInfo', Object.fromEntries(workers.map((k) => [k.id, {
  hostname: k.host,
  uptime: 10 * 86400,
  memory: { total: 32 * GB, free: Math.round(32 * GB * (1 - k.mem / 100)) },
  // `diskUsage`, not `disk` — the field name the app actually reads.
  diskUsage: { diskPath: '/', totalDiskSize: 100 * GB,
               bytesUsed: Math.round(100 * GB * (k.disk / 100)),
               bytesAvailable: Math.round(100 * GB * (1 - k.disk / 100)) },
  os: { platform: 'linux', arch: 'x64' },
  workerProcesses: 2,
  conf: { confVersion: 'a1b2c3d', inputs: 4, outputs: 4, routes: 3, pipelines: 4 },
}])));

// splunk_prod is degraded on worker-01 only — the scenario the drawer screenshot shows.
// Keyed `<workerId>/<outputId>`: the real endpoint is per-output
// (/w/:wid/system/status/outputs/:outputId), not a list.
const outStatus = {};
for (const k of workers) {
  for (const out of ['splunk_prod', 'dest_router', 's3_archive', 'devnull_metrics']) {
    const broken = k.id === 'w1' && out === 'splunk_prod';
    outStatus[`${k.id}/${out}`] = list([{
      id: out,
      status: broken
        ? { health: 'Red', error: { message: 'connect ETIMEDOUT 10.0.4.20:8088' },
            metrics: { connected: false, numBytesInBuffer: 4.5 * 1024 * 1024, numEventsInBuffer: 18_400 } }
        : { health: 'Green', metrics: { connected: true } },
    }]);
  }
}
w('workerOutputStatus', outStatus);

w('workerInputStatus', Object.fromEntries(workers.map((k) => [k.id, list(
  Object.keys(V).map((id) => ({ id, status: { health: 'Green', connected: true } })),
)])));

// --- licence ---------------------------------------------------------------------------------
w('licenses', list([{ id: 'lic', cls: 'prod', title: 'Cribl Stream', quota: 500,
  exp: Math.floor(new Date('2027-04-24T12:00:00Z').getTime() / 1000), iat: Math.floor((now - 300 * 86400_000) / 1000) }]));

// 30 days of daily ingest, gently varying — the shape the Daily Ingest panel shows.
const usage = [];
for (let d = 29; d >= 0; d--) {
  const start = new Date(now - d * 86400_000).setHours(0, 0, 0, 0);
  const gb = 300 + Math.round(90 * Math.sin(d / 3.1) + 60 * Math.cos(d / 1.7));
  usage.push({ startTime: start, endTime: start + 86400_000, inBytes: gb * GB, outBytes: Math.round(gb * GB * 0.94),
    inEvents: gb * 1_000_000, outEvents: Math.round(gb * 940_000), droppedBytes: 0, exemptedLicenseInBytes: Math.round(gb * GB * 0.02) });
}
w('licenseUsage', list(usage));

// --- metrics ---------------------------------------------------------------------------------
const key = { web_edge: 'apache_httpd:web_edge', network_gear: 'syslog:network_gear',
              domain_controllers: 'wineventlog:domain_controllers', idle_collector: 'http:idle_collector' };
const outKey = { splunk_prod: 'splunk:splunk_prod', dest_router: 'router:dest_router',
                 s3_archive: 's3:s3_archive', devnull_metrics: 'devnull:devnull_metrics' };

const rows = (o) => ({ results: o });
w('m_inEvents', rows(Object.entries(V).filter(([, v]) => v.ev > 0).map(([k2, v]) => ({ input: key[k2], in: v.ev, out: v.ev }))));
w('m_inBytes', rows(Object.entries(V).filter(([, v]) => v.by > 0).map(([k2, v]) => ({ input: key[k2], in: v.by, out: v.by }))));
w('m_outEvents', rows(Object.entries(OUTV).map(([k2, v]) => ({ output: outKey[k2], in: v.ev, out: v.ev, dropped: 0 }))));
w('m_outBytes', rows(Object.entries(OUTV).map(([k2, v]) => ({ output: outKey[k2], in: v.by, out: v.by, dropped: 0 }))));

// Route in/out drives each Pipeline's headline numbers and its REDUCTION figure.
const routeVol = {
  apache_to_splunk: { inEv: 842_000, outEv: 780_000, inBy: 822 * KB, outBy: 762 * KB },
  syslog_to_router: { inEv: 310_000, outEv: 305_000, inBy: 303 * KB, outBy: 297 * KB },
  winlog_to_s3:     { inEv: 118_000, outEv: 118_000, inBy: 115 * KB, outBy: 115 * KB },
};
w('m_routeEvents', rows(Object.entries(routeVol).map(([r, v]) => ({ route: r, in: v.inEv, out: v.outEv, dropped: 0 }))));
w('m_routeBytes', rows(Object.entries(routeVol).map(([r, v]) => ({ route: r, in: v.inBy, out: v.outBy, dropped: 0 }))));

const routeSrc = { apache_to_splunk: 'web_edge', syslog_to_router: 'network_gear', winlog_to_s3: 'domain_controllers' };
w('m_routeSrcEvents', rows(Object.entries(routeSrc).map(([r, s]) => ({ route: r, input: key[s], v: routeVol[r].inEv }))));
w('m_routeSrcBytes', rows(Object.entries(routeSrc).map(([r, s]) => ({ route: r, input: key[s], v: routeVol[r].inBy }))));

w('m_pipe', rows([
  { id: 'clean_apache', in: 842_000, out: 780_000, dropped: 62_000, err: 0 },
  { id: 'clean_syslog', in: 310_000, out: 305_000, dropped: 5_000, err: 0 },
  { id: 'passthru', in: 118_000, out: 118_000, dropped: 0, err: 0 },
  { id: 'post_splunk', in: 780_000, out: 780_000, dropped: 0, err: 0 },
]));

// Bucketed series: the drawer's Trend chart, and arrival history for cadence detection.
const buckets = [];
const arrivals = [];
for (let i = 30; i >= 0; i--) {
  const t = Math.floor((now - i * 120_000) / 1000);
  buckets.push({ starttime: t, v: Math.round(58_000 + 9_000 * Math.sin(i / 3.4) + 4_000 * Math.cos(i / 1.6)) });
}
for (let i = 160; i >= 0; i--) {
  const t = Math.floor((now - i * 900_000) / 1000);
  for (const k2 of ['web_edge', 'network_gear', 'domain_controllers']) arrivals.push({ starttime: t, input: key[k2], v: 500 });
}
// Only worker-01 is blocked, matching the original's Alert Feed and its BLOCKED column.
w('m_blockedEps', rows([{ input: key.web_edge, __worker_node_hostname: 'stream-worker-01', v: 3 }]));
w('m_blockedOutputs', rows([]));
w('m_lag', rows(workers.map((k) => ({ __worker_node_hostname: k.host, lag: 0.2 }))));

// Per-worker volume for Worker Inventory, split the way workerMetrics queries it.
w('m_workerVolume', rows(workers.flatMap((k, i) => [
  { __worker_node_hostname: k.host, input: key.web_edge, v: Math.round((254 + i * 5) * KB) },
  { __worker_node_hostname: k.host, output: outKey.splunk_prod, v: Math.round((234 + i * 4) * KB) },
])));

w('m_trend', rows(buckets));
w('m_arrivals', rows(arrivals));

console.log(`demo fixtures written to ${OUT}`);
