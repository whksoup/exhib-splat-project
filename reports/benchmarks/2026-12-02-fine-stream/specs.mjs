// node specs.mjs [runsPerVariant=3]
// Stock GSL streaming vs the fine pilot on one scripted walk, alternating runs, fresh Chrome profile
// each run (cache off, real GPU, 1600x900, DPR 1). The route is driven inside the page by teleporting
// the walker every frame along fixed waypoints (walking 2.2 m/s), so both variants see the same path.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE ?? 'http://localhost:5190';
const W = 1600, H = 900;
const RUNS = Number(process.argv[2] ?? 3);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const out = path.join(here, 'specs');
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Q = 'config=configs/oculus-fine.json&embedded=1&space=b2&fineHud=0';
const VARIANTS = { stock: `${Q}&fine=0`, fine: Q, notess: `${Q}&fineBuild=none`, triangles: `${Q}&finePreset=triangles`, radial: `${Q}&finePreset=radial` };

const MPU = 7.375, SPEED = 2.2 / MPU, Y = -0.167;
const SPAWN = [-5.369, 6.973], MIMUS_VIEW = [-5.62, 7.284], CENTRE = [-2.8, 3.75];
const legs = [
  { to: SPAWN, yaw: 141.1, dwell: 4 }, // cold start at spawn, facing Mimus
  { to: MIMUS_VIEW, yaw: 141.1, dwell: 3 }, // approach to the close view
  { to: CENTRE, yaw: -38.9, dwell: 0 }, // walk away into the room
  { to: CENTRE, yaw: 141.1, secs: 0.5, dwell: 0 }, // fast turn
  { to: MIMUS_VIEW, yaw: 141.1, dwell: 5 }, // walk back, end dwell
];
const ROUTE = [];
let t = 0;
let prev = { to: SPAWN, yaw: 141.1 };
for (const l of legs) {
  const d = Math.hypot(l.to[0] - prev.to[0], l.to[1] - prev.to[1]);
  const secs = l.secs ?? d / SPEED;
  if (secs > 0) ROUTE.push({ t0: t, t1: t + secs, from: prev.to, to: l.to, yaw0: prev.yaw, yaw1: l.yaw });
  t += secs;
  if (l.dwell) ROUTE.push({ t0: t, t1: t + l.dwell, from: l.to, to: l.to, yaw0: l.yaw, yaw1: l.yaw, dwell: true });
  t += l.dwell;
  prev = l;
}
const TOTAL = t;
const CLOSE_AT = 4 + Math.hypot(MIMUS_VIEW[0] - SPAWN[0], MIMUS_VIEW[1] - SPAWN[1]) / SPEED + 3; // end of the close-view dwell

function pageScript(route, total) {
  return `(() => {
  const route = ${JSON.stringify(route)}, total = ${total}, Y = ${Y};
  const lerpYaw = (a, b, u) => { const d = ((b - a + 540) % 360) - 180; return a + d * u; };
  const rec = { frames: [], samples: [], done: false, t0: performance.now() };
  window.__route = rec;
  let last = rec.t0, nextSample = 0;
  const step = (now) => {
    const s = (now - rec.t0) / 1000;
    rec.frames.push(now - last); last = now;
    const leg = route.find((l) => s < l.t1) ?? route[route.length - 1];
    const u = Math.min(1, Math.max(0, (s - leg.t0) / Math.max(1e-6, leg.t1 - leg.t0)));
    const x = leg.from[0] + (leg.to[0] - leg.from[0]) * u, z = leg.from[1] + (leg.to[1] - leg.from[1]) * u;
    window.walkTeleport([x, Y, z], lerpYaw(leg.yaw0, leg.yaw1, u), 0);
    if (s >= nextSample) {
      nextSample += 0.25;
      const w = window.walkStats();
      const f = window.fineStream && window.fineStream.stats ? window.fineStream.stats() : null;
      rec.samples.push(Object.assign({ s }, w, { heap: performance.memory ? performance.memory.usedJSHeapSize : null,
        fine: f ? { drawingFine: f.drawingFine, requests: f.requests, coarse: f.coarseRequests, aborted: f.aborted } : null }));
    }
    if (s < total) requestAnimationFrame(step); else rec.done = true;
  };
  requestAnimationFrame(step);
  return true;
})()`;
}

async function run(variant, i) {
  const port = 9370 + i * 2 + (variant === 'fine' ? 1 : 0);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'finespecs-'));
  const chrome = spawn(CHROME, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, `--window-size=${W + 16},${H + 140}`,
    '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows', 'about:blank'], { stdio: 'ignore' });
  try {
    let page;
    for (let k = 0; k < 50 && !page; k++) {
      await sleep(200);
      try { page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((p) => p.type === 'page'); } catch {}
    }
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
    let id = 0;
    const pending = new Map();
    const logs = [];
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) (pending.get(m.id)(m), pending.delete(m.id));
      if (m.method === 'Runtime.exceptionThrown') logs.push(m.params.exceptionDetails.text);
    };
    const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
    const ev = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.result?.value;
    await send('Runtime.enable');
    await send('Network.enable');
    await send('Network.setCacheDisabled', { cacheDisabled: true });
    await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
    const tNav = Date.now();
    await send('Page.navigate', { url: `${BASE}/?${VARIANTS[variant]}` });
    while (!(await ev('typeof window.walkStats === "function" && typeof window.walkTeleport === "function"').catch(() => false))) await sleep(50);
    const walkReadyMs = Date.now() - tNav;
    await ev(pageScript(ROUTE, TOTAL));
    let shot = false;
    while (!(await ev('window.__route.done'))) {
      await sleep(200);
      if (!shot && (await ev('(performance.now() - window.__route.t0) / 1000')) >= CLOSE_AT - 0.15) {
        shot = true;
        const img = await send('Page.captureScreenshot', { format: 'jpeg', quality: 85 });
        fs.writeFileSync(path.join(out, `${variant}-${i}-close.jpg`), Buffer.from(img.result.data, 'base64'));
      }
    }
    const rec = await ev('window.__route');
    ws.close();
    return { variant, i, walkReadyMs, logs, ...summarize(rec) };
  } finally {
    chrome.kill();
  }
}

function pct(a, q) {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
}

function summarize(rec) {
  const S = rec.samples;
  const last = S.at(-1);
  const first = S.find((x) => x.visibleSplats > 0);
  const atClose = S.filter((x) => x.s <= CLOSE_AT).at(-1);
  const frames = rec.frames.slice(5);
  return {
    MB: +(last.downloadedBytes / 1e6).toFixed(1),
    MBatClose: +(atClose.downloadedBytes / 1e6).toFixed(1),
    firstSplatS: first ? +first.s.toFixed(2) : null,
    splatsPeakM: +(Math.max(...S.map((x) => x.visibleSplats)) / 1e6).toFixed(2),
    splatsMedianM: +(pct(S.map((x) => x.visibleSplats), 0.5) / 1e6).toFixed(2),
    gpuResidentPeakMB: Math.round(Math.max(...S.map((x) => x.residentGpuBytes)) / 1e6),
    cpuResidentPeakMB: Math.round(Math.max(...S.map((x) => x.residentCpuBytes)) / 1e6),
    heapPeakMB: Math.round(Math.max(...S.map((x) => x.heap ?? 0)) / 1e6),
    frameMs: { p50: +pct(frames, 0.5).toFixed(1), p95: +pct(frames, 0.95).toFixed(1), p99: +pct(frames, 0.99).toFixed(1), over50: frames.filter((f) => f > 50).length },
    gpuMs: last.gpuMs ? { p50: +last.gpuMs.median.toFixed(2), p95: +last.gpuMs.p95.toFixed(2) } : null,
    fine: last.fine,
    samples: S.map((x) => ({ s: +x.s.toFixed(2), MB: +(x.downloadedBytes / 1e6).toFixed(1), splatsM: +(x.visibleSplats / 1e6).toFixed(2), gpuMB: Math.round(x.residentGpuBytes / 1e6), fine: x.fine })),
  };
}

const results = [];
for (let r = 0; r < RUNS; r++) {
  for (const v of (process.env.VARIANTS ?? 'stock,fine').split(',')) {
    const res = await run(v, r);
    results.push(res);
    const { samples, ...brief } = res;
    console.log(JSON.stringify(brief));
  }
}
fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ route: ROUTE, total: TOTAL, closeAt: CLOSE_AT, results }, null, 1));
const med = (v, f) => pct(results.filter((x) => x.variant === v).map(f), 0.5);
const keys = {
  MB: (x) => x.MB, MBatClose: (x) => x.MBatClose, firstSplatS: (x) => x.firstSplatS, splatsPeakM: (x) => x.splatsPeakM, splatsMedianM: (x) => x.splatsMedianM,
  gpuResidentPeakMB: (x) => x.gpuResidentPeakMB, cpuResidentPeakMB: (x) => x.cpuResidentPeakMB, heapPeakMB: (x) => x.heapPeakMB,
  frameP50: (x) => x.frameMs.p50, frameP95: (x) => x.frameMs.p95, frameP99: (x) => x.frameMs.p99, framesOver50ms: (x) => x.frameMs.over50,
  gpuP50: (x) => x.gpuMs?.p50 ?? NaN, gpuP95: (x) => x.gpuMs?.p95 ?? NaN,
};
const names = (process.env.VARIANTS ?? 'stock,fine').split(',');
console.log('\nmedian over runs   ' + names.join('   '));
for (const [k, f] of Object.entries(keys)) console.log(k.padEnd(18), ...names.map((n) => String(med(n, f)).padStart(7)));
console.log(`route ${TOTAL.toFixed(1)} s, close view at ${CLOSE_AT.toFixed(1)} s`);
