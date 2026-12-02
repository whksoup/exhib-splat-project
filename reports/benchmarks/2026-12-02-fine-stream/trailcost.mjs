// node trailcost.mjs
// What would a radial reveal with a fading trail cost? Loads the density preset at spawn, waits for it
// to settle, then puts an N-cylinder SplatEdit (one cylinder per trail sample) on every full-detail
// and dots batch and moves the cylinders every frame, as a trail following the visitor would. GPU time
// (WebGPU timestamp queries, render + compute) and frame time are measured for 6 s per N.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE ?? 'http://localhost:5190';
const W = 1600, H = 900, PORT = 9399;
const NS = (process.env.NS ?? '0,1,6,12,24,48').split(',').map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'trailcost-'));
const chrome = spawn(CHROME, [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, `--window-size=${W + 16},${H + 140}`,
  '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows', 'about:blank'], { stdio: 'ignore' });
const out = [];
try {
  let page;
  for (let k = 0; k < 50 && !page; k++) { await sleep(200); try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((p) => p.type === 'page'); } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
  let id = 0; const pending = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) (pending.get(m.id)(m), pending.delete(m.id)); };
  const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  const ev = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }))?.result?.result?.value;
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `${BASE}/?config=configs/oculus-fine.json&embedded=1&space=b2&fineHud=0&spawnYaw=231` });
  await sleep(14000);
  for (const n of NS) {
    const r = await ev(`(async () => {
      const G = window.__gslEdits, f = window.fineStream, d = window.fineDots;
      const batches = [...f.internals.chunks, ...(d ? d.internals.chunks : [])].map((c) => c.batch).filter(Boolean);
      const sdfs = [];
      for (let i = 0; i < ${n}; i++) {
        const s = new G.SplatEditSdf({ type: G.SplatEditSdfType.CYLINDER, radius: 50, opacity: 0 });
        s.scale.set(1, 50, 1); s.updateMatrixWorld(true); sdfs.push(s);
      }
      const edit = new G.SplatEdit({ rgbaBlendMode: G.SplatEditRgbaBlendMode.MULTIPLY_RGBA, invert: true, softEdge: 0.05, sdfs });
      for (const b of batches) b.edits = ${n} ? [edit] : null;
      const frames = []; let last = performance.now(); const t0 = last; let go = true;
      const step = (now) => {
        frames.push(now - last); last = now;
        sdfs.forEach((s, i) => { s.position.set(Math.sin(now / 700 + i) * 0.3, 0, Math.cos(now / 900 + i) * 0.3); s.updateMatrixWorld(true); });
        if (now - t0 < 6000) requestAnimationFrame(step); else go = false;
      };
      requestAnimationFrame(step);
      while (go) await new Promise((r) => setTimeout(r, 100));
      const w = window.walkStats(5500);
      for (const b of batches) b.edits = null;
      frames.sort((a, b) => a - b);
      return { n: ${n}, batches: batches.length, splatsM: +(w.visibleSplats / 1e6).toFixed(2), gpuP50: w.gpuMs?.median, gpuP95: w.gpuMs?.p95,
        frameP50: frames[frames.length >> 1], frameP95: frames[Math.floor(frames.length * 0.95)] };
    })()`);
    console.log(JSON.stringify(r));
    out.push(r);
    await sleep(1500);
  }
  ws.close();
} finally {
  chrome.kill();
}
fs.writeFileSync(path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), 'specs', 'trailcost.json'), JSON.stringify(out, null, 1));
