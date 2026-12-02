// node cast.mjs <name> "<query>" <fromS> <toS> [actionAtS] [actionJs]
// Records the viewer with CDP screencast between two times after navigation and writes a contact
// sheet (every frame as JPEG plus an index.html strip) to casts/<name>/. Optionally runs a JS
// snippet in the page at a given time (e.g. "fineStream.replay()") to trigger a treatment.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CHROME = process.env.CHROME ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const BASE = process.env.BASE ?? 'http://localhost:5190';
const W = 1600, H = 900, PORT = 9390;
const [name, query, fromS, toS, actionAt, actionJs] = process.argv.slice(2);
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1'));
const out = path.join(here, 'casts', name);
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'finecast-'));
const chrome = spawn(CHROME, [`--user-data-dir=${profile}`, `--remote-debugging-port=${PORT}`, `--window-size=${W + 16},${H + 140}`,
  '--no-first-run', '--no-default-browser-check', '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows', 'about:blank'], { stdio: 'ignore' });
try {
  let page;
  for (let k = 0; k < 50 && !page; k++) { await sleep(200); try { page = (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()).find((p) => p.type === 'page'); } catch {} }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
  let id = 0; const pending = new Map(); const frames = []; let t0 = 0; let recording = false; let allFrames = 0;
  const send = (method, params = {}) => new Promise((res) => { const n = ++id; pending.set(n, res); ws.send(JSON.stringify({ id: n, method, params })); });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) (pending.get(m.id)(m), pending.delete(m.id));
    if (m.method === 'Page.screencastFrame') {
      const s = (Date.now() - t0) / 1000;
      allFrames++;
      if (recording) frames.push({ s, data: m.params.data });
      send('Page.screencastFrameAck', { sessionId: m.params.sessionId });
    }
  };
  await send('Page.enable'); await send('Network.enable'); await send('Network.setCacheDisabled', { cacheDisabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  t0 = Date.now();
  await send('Page.navigate', { url: `${BASE}/?${query}` });
  await sleep(1500);
  await send('Page.startScreencast', { format: 'jpeg', quality: 70, maxWidth: 800, maxHeight: 450, everyNthFrame: 1 });
  let acted = !actionAt;
  while ((Date.now() - t0) / 1000 < Number(toS)) {
    const s = (Date.now() - t0) / 1000;
    recording = s >= Number(fromS);
    if (!acted && s >= Number(actionAt)) {
      acted = true;
      await send('Runtime.evaluate', { expression: actionJs });
    }
    await sleep(20);
  }
  if (process.env.FINAL) console.log(JSON.stringify((await send('Runtime.evaluate', { expression: process.env.FINAL, returnByValue: true }))?.result?.result?.value));
  await send('Page.stopScreencast');
  frames.forEach((f, i) => fs.writeFileSync(path.join(out, `f${String(i).padStart(3, '0')}-${f.s.toFixed(2)}s.jpg`), Buffer.from(f.data, 'base64')));
  console.log(JSON.stringify({ allFrames, frames: frames.length, first: frames[0]?.s, last: frames.at(-1)?.s }));
  ws.close();
} finally {
  chrome.kill();
}
