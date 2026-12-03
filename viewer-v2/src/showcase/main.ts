/**
 * Showcase mode (`?showcase=1`): play one splat along a camera path, for the kiosk
 * loop in the In the Ether repo (dist/showcase/). No walking, no chrome.
 *
 *   index.html?showcase=1&config=models/<name>/viewer.json&path=<path.json>
 *     &autoplay=1         play as soon as ready (default when not in an iframe)
 *     &loop=1             start again after the end (standalone only)
 *     &edit=1             path editor (src/showcase/editor.ts): fly, add / move / delete points, save
 *     &save=<url>         editor Save button PUTs the path JSON there (the exhibition's local server)
 *     &readyTimeout=30    seconds to wait for detail at the first pose before reporting ready anyway
 *     &fine=1&finePreset=radial   radial trail load-in (needs a multi-level LoD build)
 *
 * Messages to the parent window (same origin):
 *   {type: "splat-showcase-ready", durationS, lengthM}   first pose loaded; waiting for play
 *   {type: "splat-showcase-progress", u, t}              once a second while playing
 *   {type: "splat-showcase-done"}                        the camera reached the end
 *   {type: "splat-showcase-failed", reason, message}     reason: no-webgpu | renderer | config | path | model
 * The parent sends {type: "splat-showcase-play"} (or "-pause", "-seek" with u) to the frame.
 * `window.splatShowcase` has the same controls for a same-origin host or the console.
 */
import * as THREE from "three";
import { effectiveBudget, type ViewerConfig } from "../config";
import { resolveDevice } from "../device";
import { failureReason, hasWebGpu } from "../embed";
import { attachFinePilot } from "../finePilot";
import { Viewer } from "../viewer";
import { parsePath, PathPlayer, type ShowcasePath } from "./path";
import "./showcase.css";

export const SHOWCASE = {
  READY: "splat-showcase-ready",
  PROGRESS: "splat-showcase-progress",
  DONE: "splat-showcase-done",
  FAILED: "splat-showcase-failed",
  PLAY: "splat-showcase-play",
  PAUSE: "splat-showcase-pause",
  SEEK: "splat-showcase-seek",
} as const;

export type ShowcaseFailure = "no-webgpu" | "renderer" | "config" | "path" | "model";
export type ShowcaseState = "loading" | "ready" | "playing" | "paused" | "done" | "failed";

export function isShowcase(search: string): boolean {
  const v = new URLSearchParams(search).get("showcase");
  return v === "1" || v === "true";
}

function tell(message: { type: string; [k: string]: unknown }): void {
  if (window.parent !== window) window.parent.postMessage(message, window.location.origin);
}

function fail(ui: HTMLElement, reason: ShowcaseFailure, message: string): void {
  console.warn(`[showcase] ${reason}: ${message}`);
  tell({ type: SHOWCASE.FAILED, reason, message });
  if (window.parent === window) {
    const card = document.createElement("div");
    card.className = "showcase-error";
    card.textContent = `Showcase could not start (${reason}): ${message}`;
    ui.append(card);
  }
}

/** Load the path file named by ?path= (relative to the page). */
export async function loadPath(url: string): Promise<ShowcasePath> {
  const res = await fetch(url, { cache: "no-store" });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return parsePath(await res.json());
}

export async function runShowcase(app: HTMLElement, ui: HTMLElement, config: ViewerConfig): Promise<void> {
  const q = new URLSearchParams(window.location.search);
  const edit = q.get("edit") === "1";
  const framed = window.parent !== window;
  document.body.classList.add("showcase", "no-topbar");
  if (edit) document.body.classList.add("showcase-edit");
  config.overlay = q.get("overlay") === "1";
  // "walk" with no walk controller attached freezes the rig: the path drives the camera.
  config.controls = edit ? "fly" : "walk";

  const pathUrl = q.get("path");
  if (!pathUrl) return fail(ui, "config", "No ?path= given.");
  let path: ShowcasePath;
  try {
    path = await loadPath(pathUrl);
  } catch (err) {
    return fail(ui, "path", (err as Error).message);
  }
  if (config.models.length === 0) return fail(ui, "config", "The config names no model.");
  const device = resolveDevice(config.device);
  config.budget = effectiveBudget(config, device);
  if (config.renderer === "gsl" && !(await hasWebGpu())) return fail(ui, "no-webgpu", "This browser does not offer WebGPU.");

  let player = new PathPlayer(path);
  const start = player.poseAtU(0);
  config.camera = { position: start.position.toArray(), target: start.target.toArray(), fov: path.fov };
  // Speeds of the editor's fly camera in metres (the build's units are not metres).
  config.navigation.metresPerUnit = config.navigation.metresPerUnit ?? path.metresPerUnit;

  let viewer: Viewer;
  try {
    app.hidden = false;
    viewer = await Viewer.create(app, config, device);
  } catch (err) {
    app.hidden = true;
    const reason = failureReason(err);
    return fail(ui, reason === "no-webgpu" ? "no-webgpu" : "renderer", (err as Error).message);
  }
  viewer.camera.fov = path.fov;
  viewer.camera.updateProjectionMatrix();

  let trailReady = !config.fine;
  if (config.fine && viewer.gsl) {
    await attachFinePilot(viewer, config, ui, {
      onTrail: (trail) => {
        if (path.reveal) Object.assign(trail.params, path.reveal);
        trailReady = true;
      },
    });
  }
  await Promise.all([viewer.loadModels(false), viewer.loadSceneMeshes()]);
  if (viewer.models.length === 0) {
    viewer.dispose();
    return fail(ui, "model", viewer.errors.join("; ") || "The model did not load.");
  }

  // --- Playback -------------------------------------------------------------
  let state: ShowcaseState = "loading";
  let clock = 0; // seconds into the run (holds included)
  let lastNow: number | null = null;
  let lastProgress = 0;
  let follow = !edit; // the path drives the camera (the editor turns this on while previewing)
  const pose = { position: new THREE.Vector3(), target: new THREE.Vector3() };
  const listeners = new Set<(s: ShowcaseState) => void>();
  const setState = (s: ShowcaseState) => {
    state = s;
    for (const fn of listeners) fn(s);
  };
  const applyPose = (u: number) => {
    player.poseAtU(u, pose);
    viewer.camera.position.copy(pose.position);
    viewer.camera.lookAt(pose.target);
  };
  applyPose(0);

  viewer.onFrame.push(({ now }) => {
    const dt = lastNow === null ? 0 : Math.min(0.1, (now - lastNow) / 1000); // a hitch never jumps the camera far
    lastNow = now;
    if (state === "playing") {
      clock += dt;
      if (clock >= player.durationS) {
        clock = player.durationS;
        setState("done");
        tell({ type: SHOWCASE.DONE });
        if (!framed && q.get("loop") === "1" && !edit) window.setTimeout(() => api.play(0), 1500);
      }
      if (now - lastProgress > 1000) {
        lastProgress = now;
        tell({ type: SHOWCASE.PROGRESS, u: player.uAtTime(clock), t: clock });
      }
    }
    if (follow) applyPose(player.uAtTime(clock));
  });

  const api = {
    get state() {
      return state;
    },
    get path() {
      return player.path;
    },
    get player() {
      return player;
    },
    get clock() {
      return clock;
    },
    viewer,
    /** Play from `atSeconds` (default: from where it is, or the start after the end). */
    play(atSeconds?: number) {
      if (state === "loading" || state === "failed") return false;
      if (atSeconds !== undefined) clock = Math.max(0, Math.min(player.durationS, atSeconds));
      else if (state === "done") clock = 0;
      follow = true;
      setState("playing");
      return true;
    },
    pause() {
      if (state === "playing") setState("paused");
    },
    /** Jump to fraction `u` of the path (holds skipped) and hold there. */
    seek(u: number) {
      // Find the run time whose eased distance is u (bisection; the ease is monotonic).
      let lo = player.path.holdStart,
        hi = player.path.holdStart + player.moveS;
      for (let i = 0; i < 40; i++) {
        const mid = (lo + hi) / 2;
        if (player.uAtTime(mid) < u) lo = mid;
        else hi = mid;
      }
      clock = hi;
      follow = true;
      if (state === "playing") return;
      if (state !== "loading") setState("paused");
    },
    /** Hand the camera back to free flight (editor). */
    release() {
      follow = false;
      if (state === "playing") setState("paused");
    },
    /** Swap in an edited path (editor), keeping the time fraction. */
    setPath(next: ShowcasePath) {
      const u = player.uAtTime(clock);
      player = new PathPlayer(next);
      clock = player.path.holdStart + u * player.moveS;
      viewer.camera.fov = next.fov;
      viewer.camera.updateProjectionMatrix();
    },
    onState(fn: (s: ShowcaseState) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  (window as unknown as { splatShowcase: typeof api }).splatShowcase = api;

  window.addEventListener("message", (e) => {
    if (e.origin !== window.location.origin || e.source !== window.parent) return;
    const m = e.data as { type?: string; u?: number; t?: number };
    if (m?.type === SHOWCASE.PLAY) api.play(typeof m.t === "number" ? m.t : undefined);
    else if (m?.type === SHOWCASE.PAUSE) api.pause();
    else if (m?.type === SHOWCASE.SEEK && typeof m.u === "number") api.seek(m.u);
  });

  if (edit) {
    const { PathEditor } = await import("./editor");
    new PathEditor(viewer, ui, api, { saveUrl: q.get("save"), pathUrl });
  }

  // Ready: the first pose has its detail (GSL idle for a second), or the timeout passed.
  // With the radial trail the reveal is the show, so ready as soon as the trail exists.
  const timeoutMs = (Number(q.get("readyTimeout")) || 30) * 1000;
  const t0 = performance.now();
  await new Promise<void>((resolve) => {
    let idleSince: number | null = null;
    const tick = () => {
      const now = performance.now();
      const idle = viewer.isLodIdle();
      idleSince = idle ? (idleSince ?? now) : null;
      const settled = config.fine ? trailReady : idleSince !== null && now - idleSince > 1000;
      if (settled || now - t0 > timeoutMs) resolve();
      else window.setTimeout(tick, 100);
    };
    tick();
  });
  setState("ready");
  tell({ type: SHOWCASE.READY, durationS: player.durationS, lengthM: player.lengthM, waitedMs: Math.round(performance.now() - t0) });
  const autoplay = q.get("autoplay");
  if (!edit && (autoplay === "1" || (!framed && autoplay !== "0"))) api.play(0);
}
