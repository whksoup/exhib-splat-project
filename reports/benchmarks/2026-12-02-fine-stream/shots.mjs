// node shots.mjs <outName> "<query>" [seconds list, default 1,2,4,8,15]
// Fresh Chrome profile (real GPU, WebGPU), cache off, 1600x900. Captures the viewer at the given
// times after navigation, and logs every splat chunk request (URL, tier, bytes) plus the pilot's stats.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE ?? 'http://localhost:5190';
const PORT = 9362, W = 1600, H = 900;
const [name, query, timesArg] = process.argv.slice(2);
const times = (timesArg ?? '1,2,4,8,15').split(',').map(Number);
const out = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), 'shots');
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const url = `${BASE}/?${query}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fineshots-'));
const chrome = spawn(CHROME, [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, `--window-size=${W + 16},${H + 140}`,
  '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows', 'about:blank'], { stdio: 'ignore' });
const result = { name, url, shots: [], requests: [], stats: [], logs: [] };
try {
  let page;
  for (let i = 0; i < 50 && !page; i++) { await sleep(200); try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((t) => t.type === 'page'); } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
  let id = 0; const pending = new Map(); const reqs = new Map(); let t0 = 0;
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data); const p = m.params;
    if (m.id && pending.has(m.id)) (pending.get(m.id)(m), pending.delete(m.id));
    if (m.method === 'Runtime.exceptionThrown') result.logs.push('EXC ' + (p.exceptionDetails.exception?.description ?? p.exceptionDetails.text).slice(0, 300));
    if (m.method === 'Runtime.consoleAPICalled' && p.type === 'error') result.logs.push('ERR ' + p.args.map((a) => a.value ?? a.description).join(' ').slice(0, 200));
    if (m.method === 'Network.requestWillBeSent') reqs.set(p.requestId, { url: p.request.url, t: Date.now() - t0 });
    if (m.method === 'Network.loadingFinished' || m.method === 'Network.loadingFailed') {
      const r = reqs.get(p.requestId); if (!r) return;
      const tier = r.url.match(/\/([012])_\d+\//)?.[1];
      result.requests.push({ ...r, end: Date.now() - t0, bytes: p.encodedDataLength ?? 0, tier: tier === undefined ? null : Number(tier), failed: m.method === 'Network.loadingFailed' ? p.errorText : undefined });
    }
  };
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const evaluate = async (expression) => (await send('Runtime.evaluate', { expression, returnByValue: true }))?.result?.result?.value;
  await send('Runtime.enable'); await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  t0 = Date.now();
  await send('Page.navigate', { url });
  let acted = false;
  for (const s of times) {
    if (process.env.ACTION && !acted && s >= Number(process.env.ACTION_AT ?? 0)) { acted = true; await evaluate(process.env.ACTION).catch(() => null); }
    while (Date.now() - t0 < s * 1000) {
      await sleep(250);
      const st = await evaluate('window.fineStream?.stats?.() ?? null').catch(() => null);
      if (st) result.stats.push({ t: Date.now() - t0, ...st });
      if (process.env.PROBE) result.probe = [...(result.probe ?? []), [Date.now() - t0, await evaluate(process.env.PROBE).catch((e) => String(e))]];
    }
    const img = await send('Page.captureScreenshot', { format: 'jpeg', quality: 85 });
    const file = `${name}-${String(s).padStart(2, '0')}s.jpg`;
    fs.writeFileSync(path.join(out, file), Buffer.from(img.result.data, 'base64'));
    result.shots.push(file);
  }
  ws.close();
} finally {
  chrome.kill();
}
const splat = result.requests.filter((r) => r.tier !== null);
result.summary = {
  splatRequests: splat.length,
  byTier: [0, 1, 2].map((t) => ({ tier: t, n: splat.filter((r) => r.tier === t).length, MB: +(splat.filter((r) => r.tier === t).reduce((s, r) => s + r.bytes, 0) / 1e6).toFixed(1) })),
  totalMB: +(result.requests.reduce((s, r) => s + r.bytes, 0) / 1e6).toFixed(1),
  last: result.stats.at(-1) ?? null,
};
fs.writeFileSync(path.join(out, `${name}.json`), JSON.stringify(result, null, 1));
console.log(JSON.stringify({ shots: result.shots, ...result.summary, logs: result.logs.slice(0, 8) }, null, 1));
