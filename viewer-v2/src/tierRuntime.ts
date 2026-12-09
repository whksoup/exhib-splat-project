/**
 * Applies a desktop GPU tier to a running viewer and drives the frame-time governor (src/tier.ts).
 */
import * as THREE from "three";
import type { ViewerConfig } from "./config";
import { FrameGovernor, guessTier, resetGovernor, TIERS, type GovernorStep, type TierId } from "./tier";
import type { Viewer } from "./viewer";

export interface TierStatus {
  tier: TierId;
  forced: boolean;
  reason: string;
  gpu: string;
  budget: number;
  scale: number;
  pixelRatio: number;
  moving: boolean;
  governor: boolean;
  lastStep?: GovernorStep;
}

/** The WebGL renderer string from a throwaway context ("" when unavailable). */
function webglRenderer(): string {
  try {
    const gl = document.createElement("canvas").getContext("webgl2") ?? document.createElement("canvas").getContext("webgl");
    if (!gl) return "";
    const ext = gl.getExtension("WEBGL_debug_renderer_info");
    const name = String(gl.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER));
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    return name;
  } catch {
    return "";
  }
}

export interface TierHooks {
  /** The governor waits for this too (the brush director arms it once the full room has taken over). */
  armed?: () => boolean;
  /** Over target for `exhaustedAfter` windows with nothing left to cut. */
  onExhausted?: () => void;
  exhaustedAfter?: number;
  /** Under half the target for this many windows in a row. */
  onIdle?: () => void;
  idleAfter?: number;
}

/** Desktop only: phones keep mobileBudget and PHONE_STREAMING. Returns null when no tier applies. */
export function attachTier(viewer: Viewer, config: ViewerConfig, hooks: TierHooks = {}): { status: () => TierStatus; governor: FrameGovernor } | null {
  const choice = config.tier;
  if (!choice || choice === "off") return null;
  if (viewer.device.mobile || viewer.device.profile.id !== "desktop") return null;

  // WebGPU's adapter info often names only vendor + architecture ("nvidia blackwell"); Chrome's WebGL
  // renderer string names the model ("ANGLE (NVIDIA, NVIDIA GeForce RTX 5080 ...)"), so ask both.
  const gpu = [viewer.gpuInfo(), webglRenderer()].filter(Boolean).join(" | ");
  const guess = guessTier(gpu);
  const forced = choice !== "auto";
  const base = TIERS[forced ? choice : guess.tier];
  const tier = config.tierTargetMs ? { ...base, targetMs: config.tierTargetMs } : base;
  // An unsure guess may climb to the full budget if frame times allow.
  const ceiling = forced || guess.sure ? tier : TIERS.high;
  // Per-tier builds of a model (ModelSpec.tiers): picked from the starting tier, before anything loads.
  for (const m of config.models) {
    const url = m.tiers?.[tier.id];
    if (url && url !== m.url) {
      console.info(`[tier] ${tier.id}: ${m.url} -> ${url}`);
      m.url = url;
    }
  }
  const modelBudget = viewer.budget;
  const governor = new FrameGovernor(tier, modelBudget, ceiling);
  const basePixelRatio = Math.min(window.devicePixelRatio || 1, tier.maxPixelRatio, config.pixelRatio ?? Infinity);
  let lastStep: GovernorStep | undefined;

  // Motion resolution: render smaller while the camera moves, full again once it has been still for 300 ms.
  const motionScale = config.motionScale ?? tier.motionScale;
  let moving = false;
  let stillSince = 0;
  const lastCam = new THREE.Matrix4();
  const apply = () => {
    viewer.detail = viewer.detail * (governor.state.budget / Math.max(1, viewer.budget));
    viewer.setPixelRatio(basePixelRatio * governor.state.scale * (moving ? motionScale : 1));
  };
  if (motionScale < 1)
    viewer.onFrame.push(({ now }) => {
      const m = viewer.camera.matrixWorld;
      let delta = 0;
      for (let i = 0; i < 16; i++) delta = Math.max(delta, Math.abs(m.elements[i] - lastCam.elements[i]));
      lastCam.copy(m);
      if (delta > 1e-4) {
        stillSince = now;
        if (!moving) {
          moving = true;
          apply();
        }
      } else if (moving && now - stillSince > 300) {
        moving = false;
        apply();
      }
    });
  // Streaming limits for the tier (8 GB unified memory on a base MacBook), unless the config / URL set them.
  // The models load after this, so every stream gets them.
  const gslOpts = (viewer.gsl as unknown as { opts?: { cooldownMs?: number; maxConcurrentLoads?: number } } | null)?.opts;
  if (gslOpts && tier.id !== "high") {
    if (config.gsl?.cooldownMs === undefined) gslOpts.cooldownMs = tier.cooldownMs;
    if (config.gsl?.maxConcurrentLoads === undefined) gslOpts.maxConcurrentLoads = tier.maxConcurrentLoads;
  }
  apply();
  // Splat footprint and faint-fragment cut: fewer fragments per splat, which is what tile GPUs (Apple M1) pay for.
  const sr = viewer.gsl?.splatRenderer as { maxStdDev: number; minAlpha: number } | undefined;
  if (sr && tier.id !== "high") {
    if (config.maxStdDev === undefined) sr.maxStdDev = tier.maxStdDev;
    sr.minAlpha = tier.minAlpha;
  }
  console.info(`[tier] ${tier.id} (${forced ? "forced" : guess.reason}; GPU "${gpu}"): budget ${governor.state.budget}, px ${viewer.pixelRatio.toFixed(2)}`);

  // Render on demand below high: once the camera has been still for 1 s and nothing is streaming, stop
  // drawing (the canvas keeps the last frame), redrawing once a second in case anything animates.
  if (tier.id !== "high" && config.idleRender !== false) {
    let lastDrawn = 0;
    let movedAt = 0;
    const prev = new THREE.Matrix4();
    const prevProj = new THREE.Matrix4();
    let prevPx = 0;
    viewer.skipRender = (now) => {
      const m = viewer.camera.matrixWorld;
      // Moving, resizing (projection) or a resolution step all need fresh frames.
      if (!m.equals(prev) || !viewer.camera.projectionMatrix.equals(prevProj) || viewer.pixelRatio !== prevPx) {
        prev.copy(m);
        prevProj.copy(viewer.camera.projectionMatrix);
        prevPx = viewer.pixelRatio;
        movedAt = now;
      }
      const quiet = now - movedAt > 1000 && (viewer.gsl?.isIdle() ?? true) && (hooks.armed?.() ?? true);
      if (!quiet || now - lastDrawn > 1000) {
        lastDrawn = now;
        return false;
      }
      return true;
    };
  }

  if (config.governor !== false) {
    const gpuTimer = viewer.gpu as { supported?: boolean; samples: { latest(): number | null } };
    // Ignore the load: first frames run 33-67 ms while the model streams in, which read as a slow GPU.
    // Arm once 3 s have passed and GSL has nothing in flight, or after 20 s regardless.
    const startedAt = performance.now();
    let armed = false;
    viewer.onFrame.push(({ dtMs, now }) => {
      if (document.hidden || dtMs <= 0 || viewer.renderSkipped) return;
      if (!armed) {
        const t = now - startedAt;
        armed = (hooks.armed?.() ?? true) && ((t > 3000 && !(viewer.gsl?.isFetching() ?? false)) || t > 20000);
        if (!armed) return;
        console.info(`[tier] governor armed after ${(t / 1000).toFixed(1)} s`);
      }
      // GPU time shows headroom under vsync; a long rAF interval shows trouble the GPU timer misses (CPU sort, uploads).
      const gpuMs = gpuTimer.supported ? gpuTimer.samples.latest() : null;
      const ms = gpuMs !== null && dtMs < 20 ? gpuMs : dtMs;
      const step = governor.sample(now, ms, viewer.activeSplats);
      if (hooks.onExhausted && governor.exhaustedWindows >= (hooks.exhaustedAfter ?? 3)) {
        console.info(`[tier] nothing left to cut, still over ${tier.targetMs} ms`);
        resetGovernor(governor);
        hooks.onExhausted();
      }
      if (hooks.onIdle && governor.idleWindows >= (hooks.idleAfter ?? 45)) {
        resetGovernor(governor);
        hooks.onIdle();
      }
      if (!step) return;
      lastStep = step;
      apply();
      console.info(`[tier] ${step.reason} -> budget ${step.budget}, scale ${step.scale}`);
    });
  }

  const status = (): TierStatus => ({
    tier: tier.id,
    forced,
    reason: forced ? "forced" : guess.reason,
    gpu,
    budget: Math.round(viewer.budget),
    scale: governor.state.scale,
    pixelRatio: viewer.pixelRatio,
    moving,
    governor: config.governor !== false,
    ...(lastStep && { lastStep }),
  });

  if (config.tierHud) {
    const hud = document.createElement("div");
    hud.style.cssText =
      "position:fixed;left:8px;bottom:8px;z-index:50;font:11px/1.4 ui-monospace,monospace;color:#cfe;background:#0009;padding:6px 8px;border-radius:4px;pointer-events:none;white-space:pre";
    document.body.appendChild(hud);
    const last = () => governor.history.at(-1)?.p90;
    setInterval(() => {
      const s = status();
      hud.textContent =
        `tier ${s.tier} (${s.reason})\n` +
        `budget ${(s.budget / 1e6).toFixed(2)}M  drawn ${(viewer.activeSplats / 1e6).toFixed(2)}M\n` +
        `px ${s.pixelRatio.toFixed(2)} (scale ${s.scale}${s.moving ? ", moving" : ""})  p90 ${last()?.toFixed(1) ?? "-"} ms / ${tier.targetMs}\n` +
        `floor ${(governor.floor / 1e6).toFixed(2)}M` +
        ((window as unknown as { brushDirector?: { phase: string } }).brushDirector ? `  brush ${(window as unknown as { brushDirector: { phase: string } }).brushDirector.phase}` : "") +
        "\n" +
        (s.lastStep ? `last: ${s.lastStep.reason}` : "");
    }, 500);
  }
  return { status, governor };
}
