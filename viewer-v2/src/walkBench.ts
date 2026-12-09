/**
 * ?walkBench=1: a scripted walk for measuring a device by hand (ka's 2021 MacBook, 9 Dec 2026).
 *
 * Waits for the room to settle (brush full phase, or 15 s), then walks a fixed route from the spawn:
 * forward, a quick turn, back, a slow look round, standing still. It samples every frame and shows
 * one summary line with a Copy button, to paste back into the thread. The route ignores collision
 * (nav.moveTo), so each config points it along open floor with walkBenchYaw.
 */
import * as THREE from "three";
import type { Navigation } from "./nav";
import type { Viewer } from "./viewer";

interface Leg {
  /** Metres forward / right of the spawn, in the spawn's heading. */
  f: number;
  r: number;
  /** Yaw relative to the spawn's, degrees. */
  yaw: number;
  ms: number;
  label: string;
}

const ROUTE: Leg[] = [
  { f: 0, r: 0, yaw: 0, ms: 2000, label: "still" },
  { f: 8, r: 0, yaw: 0, ms: 5700, label: "walk" },
  { f: 8, r: 0, yaw: 180, ms: 700, label: "fast turn" },
  { f: 0, r: 0, yaw: 180, ms: 5700, label: "walk back" },
  { f: 0, r: 0, yaw: 360, ms: 6000, label: "look round" },
  { f: 3, r: 3, yaw: 405, ms: 3000, label: "diagonal" },
  { f: 3, r: 3, yaw: 405, ms: 3000, label: "still" },
];

const pct = (a: number[], p: number) => {
  if (!a.length) return NaN;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.min(s.length - 1, Math.floor(s.length * p))];
};

export function attachWalkBench(
  viewer: Viewer,
  nav: Navigation,
  ready: () => boolean,
  status: () => Record<string, unknown>,
): void {
  const box = document.createElement("div");
  box.style.cssText =
    "position:fixed;right:8px;top:8px;z-index:60;max-width:46ch;font:12px/1.45 ui-monospace,monospace;color:#eef;background:#000c;padding:8px 10px;border-radius:6px;white-space:pre-wrap";
  box.textContent = "Walk bench: waiting for the room to load…";
  document.body.appendChild(box);

  const startAt = performance.now();
  let phase: "wait" | "walk" | "done" = "wait";
  let leg = -1;
  const frames: number[] = [];
  const gpu: number[] = [];
  const drawn: number[] = [];
  const perLeg = new Map<string, number[]>();
  let origin: { x: number; y: number; z: number; yaw: number } | null = null;

  // ?walkBenchM= / config walkBenchM: length of the walk legs (default 8 m; the Lab has about 7 m of floor).
  const k = (viewer.config.walkBenchM ?? 8) / 8;
  const pose = (l: Leg) => {
    const o = origin!;
    const h = THREE.MathUtils.degToRad(o.yaw);
    // forward = (-sin yaw, -cos yaw), right = (cos yaw, -sin yaw); feet move in metres / mpu.
    const u = 1 / (viewer.config.navigation.metresPerUnit ?? 1);
    const x = o.x + (-Math.sin(h) * l.f + Math.cos(h) * l.r) * u * k;
    const z = o.z + (-Math.cos(h) * l.f - Math.sin(h) * l.r) * u * k;
    return { position: [x, o.y, z] as [number, number, number], yaw: o.yaw + l.yaw, pitch: 0 };
  };

  const next = () => {
    leg++;
    if (leg >= ROUTE.length) return finish();
    void nav.moveTo(pose(ROUTE[leg]), ROUTE[leg].ms).then((ok) => ok && phase === "walk" && next());
  };

  const finish = () => {
    phase = "done";
    const stats = (window as unknown as { walkStats?: () => Record<string, number> }).walkStats?.() ?? {};
    const s = status();
    const fps = (ms: number) => (1000 / ms).toFixed(0);
    const legs = [...perLeg].map(([k, v]) => `${k} p90 ${pct(v, 0.9).toFixed(1)}`).join(", ");
    const line =
      `walkBench ${new Date().toISOString().slice(0, 16)} | ${navigator.userAgent.match(/(Mac OS X [\d_]+|Windows NT [\d.]+)/)?.[0] ?? "?"} | ` +
      `tier ${s.tier ?? "-"} (${s.reason ?? "-"}) gpu "${s.gpu ?? "-"}" | px ${viewer.pixelRatio.toFixed(2)} budget ${(viewer.budget / 1e6).toFixed(2)}M | ` +
      `frame p50 ${pct(frames, 0.5).toFixed(1)} p90 ${pct(frames, 0.9).toFixed(1)} p99 ${pct(frames, 0.99).toFixed(1)} ms (${fps(pct(frames, 0.5))} fps median) | ` +
      `gpu p50 ${gpu.length ? pct(gpu, 0.5).toFixed(1) : "n/a"} p90 ${gpu.length ? pct(gpu, 0.9).toFixed(1) : "n/a"} ms | ` +
      `drawn p50 ${(pct(drawn, 0.5) / 1e6).toFixed(2)}M max ${(Math.max(...drawn) / 1e6).toFixed(2)}M | ` +
      `legs: ${legs} | ` +
      `download ${((stats.downloadedBytes ?? 0) / 1e6).toFixed(0)} MB, gpu mem ${((stats.residentGpuBytes ?? 0) / 1e6).toFixed(0)} MB, cpu mem ${((stats.residentCpuBytes ?? 0) / 1e6).toFixed(0)} MB | ` +
      `wait ${((walkStart - startAt) / 1000).toFixed(1)} s`;
    console.info(line);
    box.textContent = line + "\n\n";
    const copy = document.createElement("button");
    copy.textContent = "Copy";
    copy.style.cssText = "font:inherit;padding:2px 10px;cursor:pointer";
    copy.onclick = () => void navigator.clipboard?.writeText(line).then(() => (copy.textContent = "Copied"));
    box.appendChild(copy);
    (window as unknown as { walkBenchResult: string }).walkBenchResult = line;
  };

  let walkStart = 0;
  const gpuTimer = viewer.gpu as { supported?: boolean; samples: { latest(): number | null } };
  let lastGpu: number | null = null;
  viewer.onFrame.push(({ dtMs, now }) => {
    if (phase === "wait") {
      if (ready() || now - startAt > 15000) {
        phase = "walk";
        walkStart = now;
        const p = nav.getPose();
        // ?walkBenchYaw= / config walkBenchYaw turns the route away from obstacles (Lobby: the map stand is ahead of the spawn).
        origin = { x: p.position[0], y: p.position[1], z: p.position[2], yaw: (p.yaw ?? 0) + (viewer.config.walkBenchYaw ?? 0) };
        box.textContent = "Walk bench: walking (about 26 s)… keep the window in front.";
        next();
      }
      return;
    }
    if (phase !== "walk" || dtMs <= 0 || dtMs > 1000) return;
    frames.push(dtMs);
    const label = ROUTE[leg]?.label ?? "?";
    if (!perLeg.has(label)) perLeg.set(label, []);
    perLeg.get(label)!.push(dtMs);
    const g = gpuTimer.supported ? gpuTimer.samples.latest() : null;
    if (g !== null && g !== lastGpu) gpu.push(g);
    lastGpu = g;
    drawn.push(viewer.activeSplats);
  });
}
