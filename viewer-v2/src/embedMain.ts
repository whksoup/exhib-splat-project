/**
 * Boot path for `?embedded=1` (see src/embed.ts): no viewer chrome, walk
 * controls only, and a `window.splatWalk` API plus ready / failed messages for
 * the exhibition host.
 *
 * The walk (navigation, exhibit layer, host API) is renderer-independent and
 * runs on a WalkHost: the viewer-v2 Viewer (Spark / GSL) by default, or the
 * SuperSplat viewer with `?renderer=supersplat` (src/supersplatWalk.ts).
 */
import { attachTier, type TierStatus } from "./tierRuntime";
import * as THREE from "three";
import { effectiveBudget, type ViewerConfig } from "./config";
import { resolveDevice, type DeviceInfo } from "./device";
import {
  createSplatWalk,
  embeddedSpace,
  FAILED_MESSAGE,
  failureReason,
  hasWebGpu,
  READY_MESSAGE,
  serveOverMessages,
  tellParent,
  type FailureReason,
} from "./embed";
import { ExhibitLayer } from "./exhibit/layer";
import { parseWorks } from "./exhibit/targeting";
import { attachNavigation, type Navigation } from "./nav";
import { Viewer } from "./viewer";

export function embeddedFailure(reason: FailureReason, message: string): void {
  console.warn(`[embed] ${reason}: ${message}`);
  tellParent({ type: FAILED_MESSAGE, reason, message });
  // Opened directly (testing, not inside the exhibition): say why the page is blank.
  if (window.parent === window) {
    const note = document.createElement("div");
    note.style.cssText = "position:fixed;inset:0;display:grid;place-items:center;color:#dde;font:15px/1.5 system-ui;padding:24px;text-align:center";
    note.textContent =
      reason === "no-webgpu" && !window.isSecureContext
        ? "WebGPU needs a secure page. Open this over https or localhost, or add this address under chrome://flags/#unsafely-treat-insecure-origin-as-secure and relaunch Chrome."
        : `The walk could not start (${reason}): ${message}`;
    document.body.appendChild(note);
  }
}

/** What the walk needs from a renderer. The walk drives `camera`; the host draws the splat from it. */
export interface WalkHost {
  canvas: HTMLCanvasElement;
  camera: THREE.PerspectiveCamera;
  /** Where the debug view adds its helpers. */
  scene: THREE.Scene;
  /** Stop or restart walking input (the exhibit layer pauses the walk). */
  setSuspended(suspended: boolean): void;
  /** Called every frame, after the walk has moved the camera. */
  onFrame(fn: (now: number) => void): void;
  diagnostics(): { renderer: string; budget: number; activeSplats: number; models: string[]; errors: string[]; tier?: TierStatus };
  dispose(): void;
}

export async function runEmbedded(app: HTMLElement, ui: HTMLElement, config: ViewerConfig): Promise<void> {
  const space = embeddedSpace(window.location.search);
  document.body.classList.add("embedded", "no-topbar");
  config.overlay = false;
  config.controls = "walk";
  if (config.models.length === 0) {
    embeddedFailure("config", "The walk config names no model.");
    return;
  }
  const device = resolveDevice(config.device);
  // The brush intro runs three streams of the model at once and is untested on phones (iOS kills tabs past
  // ~1 GB GPU): phones keep plain streaming under mobileBudget. ?brushIntro=1 forces it for testing.
  if (config.fine?.intro && (device.mobile || device.profile.id !== "desktop") && new URLSearchParams(location.search).get("brushIntro") !== "1") {
    delete config.fine;
  }
  config.budget = effectiveBudget(config, device);

  if (config.renderer === "supersplat") {
    // Comparison renderer: the same walk on the SuperSplat viewer (WebGPU, else WebGL2).
    const { runSuperSplatWalk } = await import("./supersplatWalk");
    await runSuperSplatWalk(app, ui, config, device, space);
    return;
  }
  // WebGPURenderer silently drops to its WebGL2 backend without WebGPU; the plan
  // falls back to the exhibition's own walk instead (?renderer=gsl-webgl opts in).
  if (config.renderer === "gsl" && !(await hasWebGpu())) {
    embeddedFailure("no-webgpu", "This browser does not offer WebGPU.");
    return;
  }

  let viewer: Viewer;
  try {
    app.hidden = false;
    viewer = await Viewer.create(app, config, device);
  } catch (err) {
    app.hidden = true;
    embeddedFailure(failureReason(err), (err as Error).message);
    return;
  }
  const nav = attachNavigation(viewer, ui);
  // Desktop GPU tier + frame-time governor (?tier=auto|high|mid|low; off unless set).
  // With the brush intro (fine.intro), the governor waits for the full room, and hands over to brush loading
  // when it runs out of cuts (src/brushDirector.ts).
  const brush: { director?: import("./brushDirector").BrushDirector } = {};
  const brushIntro = config.fine?.preset === "radial" && config.fine.intro === true;
  const tier = attachTier(
    viewer,
    config,
    brushIntro
      ? {
          armed: () => brush.director?.phase === "full",
          onExhausted: () => brush.director?.fallBack(viewer.camera.position),
          onIdle: () => brush.director?.recover(),
        }
      : {},
  );
  // Fine-chunk streaming pilot: take over LoD selection of the SOG stream before it first selects.
  if (config.fine && viewer.gsl) {
    // The radial trail preset drives the fine stream's selection itself (fineTrail.ts): no regions, no treatments.
    const fineOpts = config.fine.preset === "radial" ? { ...config.fine, mode: "radius" as const, far: "none" as const, anim: "instant" as const } : config.fine;
    const v = viewer;
    const { FineStream, attachFineHud, createCoverageMask } = await import("./fineStream");
    const { DotsLayer } = await import("./finePulse");
    const mask = createCoverageMask();
    v.coverageMask = mask;
    v.onMeshCreated = (entry) => {
      const stream = entry.stream;
      if (!stream || !("lodMultiplier" in stream)) return;
      const metaUrl = new URL(entry.spec.url, location.href).href;
      const fine = new FineStream(stream, metaUrl, config.navigation.metresPerUnit ?? 1, fineOpts, v.scene, mask, v.gsl!.splatRenderer);
      v.onFrame.push(({ now }) => fine.update(v.camera, now));
      const cloud = fine.opts.void === "cloud";
      const ctl: {
        grid?: THREE.Object3D;
        dots?: InstanceType<typeof DotsLayer>;
        tess?: import("./fineTess").TessLayer;
        density?: import("./fineDensity").DensityBuild;
        trail?: import("./fineTrail").TrailBuild;
      } = {};
      const radial = fine.opts.preset === "radial";
      const density = fine.opts.preset === "density" && fine.opts.mode === "region";
      const regionLike = fine.opts.mode === "region" || radial;
      const tessReady = fine.opts.mode === "region" && (fine.opts.void === "coarse" || cloud) ? import("./fineTess") : null;
      const noReveals = { revealed: new Set<number>() };
      if (regionLike && (fine.opts.void === "grid" || cloud)) {
        // Unloaded space as a dark blue void with a bobbing point grid on the floor plane.
        const mpu = config.navigation.metresPerUnit ?? 1;
        v.scene.background = new THREE.Color(0x050b1c);
        void fine.whenReady.then(async () => {
          const { createPointGrid } = await import("./gsl");
          const c = new THREE.Vector2(mask.min.x + mask.size.x / 2, mask.min.y + mask.size.y / 2);
          const grid = createPointGrid(
            cloud
              ? // Matched to the point cloud: smaller, dimmer, neutral, a slower gentler bob.
                { centre: c, extent: 300 / mpu, spacing: 1.5 / mpu, size: 0.035 / mpu, y: (config.navigation.fallbackFloorY ?? 0) + 0.03 / mpu, bob: 0.06 / mpu, color: [0.78, 0.8, 0.86], opacity: 0.55 }
              : { centre: c, extent: 300 / mpu, spacing: 2 / mpu, size: 0.07 / mpu, y: (config.navigation.fallbackFloorY ?? 0) + 0.03 / mpu, bob: 0.12 / mpu },
            mask,
          );
          v.scene.add(grid);
          ctl.grid = grid;
        });
      }
      if (regionLike && (fine.opts.void === "coarse" || cloud)) {
        // Unloaded space as sparse dots: a second stream over the same model, coarsest level only.
        const dotsStream = v.gsl!.addStream(entry.spec.url, v.camera, (msg) => v.errors.push(msg));
        v.root.add(dotsStream.group);
        const dots = new DotsLayer(dotsStream as typeof stream, () => fine.pulse ?? (radial ? noReveals : undefined), fine.opts.dotScale, fine.opts.dotOpacity, fine.opts.animSpeed);
        v.onFrame.push(() => dots.update());
        ctl.dots = dots;
        if (radial) {
          // Radial trail: full detail around the visitor, mid-level points in a wider ring, fading behind.
          const pointsStream = holdSelection(v.gsl!.addStream(entry.spec.url, v.camera, (msg) => v.errors.push(msg)));
          v.root.add(pointsStream.group);
          void Promise.all([import("./fineDensity"), import("./fineTrail"), fine.whenReady]).then(([{ LevelLayer }, { TrailBuild }]) => {
            const trail = new TrailBuild(
              () => fine.leafBoxes(),
              () => fine.l0Batches(),
              new LevelLayer(pointsStream as typeof stream, 1),
              dots as unknown as ConstructorParameters<typeof TrailBuild>[3],
              config.navigation.metresPerUnit ?? 1,
              v.scene,
            );
            ctl.trail = trail;
            fine.selectionHook = () => trail.wantedFull();
            fine.maskHook = (m) => trail.paintMask(m);
            // The floor dissolves into points like the splats (gsl.ts floorFx), cells sized in metres.
            void import("./gsl").then(({ floorFx }) => {
              const mpu = config.navigation.metresPerUnit ?? 1;
              floorFx.points.value = 1;
              floorFx.sparseCell.value = 0.9 / mpu;
              floorFx.denseCell.value = 0.25 / mpu;
            });
            trail.fineFade = (ms) => ((fine as unknown as { internals: { fadeDurationMs: number } }).internals.fadeDurationMs = ms);
            const look = new THREE.Vector3();
            v.onFrame.unshift(({ now }) => trail.update(v.camera.position, v.camera.getWorldDirection(look), now));
            if (brushIntro)
              void import("./brushDirector").then(({ BrushDirector }) => {
                const director = new BrushDirector(fine, trail, dots, mask, config.navigation.metresPerUnit ?? 1, [dotsStream.group, pointsStream.group]);
                brush.director = director;
                // The dark blue void belongs to the brush; the full room keeps the viewer's own clear colour.
                const voidBg = v.scene.background;
                director.onPhase = (p) => (v.scene.background = p === "full" ? null : voidBg);
                // Before the trail, so its circle override is in place for this frame.
                v.onFrame.unshift(({ now }) => director.update(v.camera.position, now));
                (window as unknown as { brushDirector: unknown }).brushDirector = director;
              });
          });
        }
        if (density) {
          // Sparse to dense from the capture's own levels: coarse and mid streams revealed behind one front.
          const coarseStream = holdSelection(v.gsl!.addStream(entry.spec.url, v.camera, (msg) => v.errors.push(msg)));
          const midStream = holdSelection(v.gsl!.addStream(entry.spec.url, v.camera, (msg) => v.errors.push(msg)));
          v.root.add(coarseStream.group, midStream.group);
          void import("./fineDensity").then(({ DensityBuild, LevelLayer }) => {
            const build = new DensityBuild(
              () => fine.pulse,
              // The denser point step and the optional full-size step both use the mid level (L1).
              new LevelLayer(coarseStream as typeof stream, 1),
              new LevelLayer(midStream as typeof stream, 1),
              dots as unknown as ConstructorParameters<typeof DensityBuild>[3],
              config.navigation.metresPerUnit ?? 1,
              v.scene,
              { animSpeed: fine.opts.animSpeed },
            );
            ctl.density = build;
            // Before fine.update, so the pulse sees this front's geometry when a region activates.
            v.onFrame.unshift(({ now }) => build.update(v.camera.position, now));
          });
        }
        {
          // Build the space in world-space triangles from the same coarse cloud (off: fineBuild=none, or the P panel).
          if (tessReady) void tessReady.then(({ TessLayer }) => {
            const tess = new TessLayer(dotsStream, () => fine.pulse, config.navigation.metresPerUnit ?? 1, { animSpeed: fine.opts.animSpeed, enabled: !density && fine.opts.build === "tess" });
            ctl.tess = tess;
            v.scene.add(tess.mesh);
            v.onFrame.push(({ now }) => tess.update(v.camera, now));
            (window as unknown as { fineTess: unknown }).fineTess = tess;
          });
        }
        (window as unknown as { fineDots: unknown }).fineDots = dots;
      }
      if (new URLSearchParams(location.search).get("fineHud") !== "0") attachFineHud(fine, ui);
      if (fine.opts.mode === "region")
        void Promise.all([fine.whenReady, tessReady, import("./fineDebug")]).then(([, , { attachDebugPanel }]) =>
          attachDebugPanel(ui, fineControls(fine, ctl)),
        );
      if (radial)
        void Promise.all([fine.whenReady, import("./fineDebug")]).then(([, { attachDebugPanel }]) => attachDebugPanel(ui, trailControls(ctl)));
      (window as unknown as { fineStream: unknown }).fineStream = fine;
      // Benchmarks build SplatEdits in the page (reports/benchmarks/2026-12-02-fine-stream/trailcost.mjs).
      void import("gaussian-splat-lite").then((g) => ((window as unknown as { __gslEdits: unknown }).__gslEdits = g));
    };
  }
  // The collision GLB loads beside the models; wait for it, since loading it respawns the player.
  // The baked floor (viewer.json `meshes`) loads alongside; a failure only adds to viewer.errors.
  await Promise.all([viewer.loadModels(false), viewer.loadSceneMeshes(), nav.ready]);
  if (viewer.models.length === 0) {
    viewer.dispose();
    nav.dispose();
    embeddedFailure("model", viewer.errors.join("; ") || "The model did not load.");
    return;
  }
  const v = viewer;
  if (config.walkBench)
    void import("./walkBench").then(({ attachWalkBench }) =>
      attachWalkBench(
        v,
        nav,
        () => (brush.director ? brush.director.phase === "full" : (v.gsl?.isIdle() ?? true)),
        () => ({ ...(tier?.status() ?? {}) }),
      ),
    );
  // Measurement hook for the fine-streaming benchmark (reports/benchmarks/2026-12-02-fine-stream/specs.mjs).
  (window as unknown as { walkStats: (windowMs?: number) => unknown }).walkStats = (windowMs = 600_000) => {
    const streams = (v.gsl?.streams ?? []).map((s) => s.stats);
    const total = (k: "downloadedBytes" | "visibleSplats" | "residentGpuBytes" | "residentCpuBytes" | "peakWasmMemoryBytes") =>
      streams.reduce((a, s) => a + (s[k] ?? 0), 0);
    const gpu = "summary" in v.gpu ? v.gpu.summary(windowMs) : null;
    return {
      downloadedBytes: total("downloadedBytes"),
      visibleSplats: total("visibleSplats"),
      residentGpuBytes: total("residentGpuBytes"),
      residentCpuBytes: total("residentCpuBytes"),
      peakWasmBytes: total("peakWasmMemoryBytes"),
      gpuMs: gpu,
      pos: v.camera.position.toArray(),
    };
  };
  (window as unknown as { walkTeleport: (p: [number, number, number], yaw: number, pitch?: number) => void }).walkTeleport = (p, yaw, pitch = 0) =>
    nav.teleport({ position: p, yaw, pitch });
  connectWalk(
    {
      canvas: v.renderer.domElement,
      camera: v.camera,
      scene: v.scene,
      setSuspended: (s) => v.rig.setSuspended(s),
      onFrame: (fn) => v.onFrame.push(({ now }) => fn(now)),
      diagnostics: () => ({
        renderer: v.rendererKind,
        budget: v.budget,
        activeSplats: v.activeSplats,
        models: v.models.map((m) => m.spec.url),
        errors: [...v.errors],
        ...(tier && { tier: tier.status() }),
      }),
      dispose: () => v.dispose(),
    },
    nav,
    ui,
    config,
    device,
    space,
  );
}

/** The exhibit layer and the host API on top of a renderer and its navigation; tells the host the walk is ready. */
export function connectWalk(host: WalkHost, nav: Navigation, ui: HTMLElement, config: ViewerConfig, device: DeviceInfo, space: string): void {
  let api: ReturnType<typeof createSplatWalk> | null = null;
  const mpu = config.navigation.metresPerUnit ?? 1;
  // ?exhibitDebug=1 (the exhibition's ?walkDebug=1): fly freely through everything, drag to look, edit colliders.
  const debug = new URLSearchParams(window.location.search).get("exhibitDebug") === "1";
  const setFlying = (on: boolean) => {
    nav.player.cfg.allowFly = nav.player.cfg.allowFly || on;
    nav.player.noclip = on;
    nav.setMode(on ? "fly" : "walk");
  };
  const exhibit = new ExhibitLayer({
    ui,
    canvas: host.canvas,
    camera: host.camera,
    setSuspended: (s) => host.setSuspended(s),
    allowPointerLock: (a) => nav.setPointerLockAllowed(a),
    metresPerUnit: config.navigation.metresPerUnit,
    onOpenWork: (id) => api?.openWork(id),
    onReset: () => api?.reset(),
    onChange: () => api?.publish(),
    onEditWork: (edit) => api?.editWork(edit),
    debug,
    setFlying,
    scene: host.scene,
    eyeHeight: Math.round(nav.config.eyeHeight * mpu * 100) / 100,
    setEyeHeight: (metres) => {
      const cfg = nav.player.cfg;
      cfg.eyeHeight = metres / mpu;
      // The capsule must stay taller than the eye.
      cfg.height = Math.max(cfg.height, cfg.eyeHeight + 0.1 / mpu);
    },
    walkTo: (origin, direction, blockAt) => nav.walkToRay(origin, direction, blockAt),
  });
  host.onFrame((now) => exhibit.update(now));
  const layer = {
    setWorks: (works: unknown) => exhibit.setWorks(parseWorks(works)),
    showGuide: () => exhibit.showGuide(),
    setPreview: (id: string | null) => exhibit.setPreview(id),
    pause: (focus?: boolean) => exhibit.pause(focus),
    resume: () => exhibit.resume(),
    escape: () => exhibit.escape(),
    setEditStatus: (text: string) => exhibit.setEditStatus(text),
    get inView() {
      return exhibit.inView;
    },
    get navigation() {
      return exhibit.navigation;
    },
  };

  api = createSplatWalk({
    space,
    layer,
    target: {
      getPose: () => nav.getPose(),
      teleport: (pose) => nav.teleport(pose),
      respawn: () => nav.respawn(),
      getMode: () => nav.getMode(),
      // The debug view always flies; the visitor's walk never does (a debug snapshot can come back in history).
      setMode: (mode) => (debug ? (setFlying(true), nav.getMode()) : nav.setMode(mode === "fly" ? "walk" : mode)),
      pointerLocked: () => document.pointerLockElement !== null,
    },
    diagnostics: () => ({
      ...host.diagnostics(),
      device: device.profile.id,
      mobile: device.mobile,
      collision: nav.collisionStatus,
      exhibit: exhibit.diagnostics,
    }),
    dispose: () => {
      stopServing();
      exhibit.dispose();
      nav.dispose();
      host.dispose();
    },
  });
  const walk = api;
  const stopServing = window.parent !== window ? serveOverMessages(walk, window.parent) : () => {};
  (window as unknown as { splatWalk: typeof walk }).splatWalk = walk;
  tellParent({ type: READY_MESSAGE });
}

/** Reload with another region-mode look (the panel's settings are not kept). */
function switchPreset(preset: "density" | "triangles" | "radial"): void {
  const q = new URLSearchParams(location.search);
  q.set("finePreset", preset);
  location.search = q.toString();
}

/** The P panel's controls for the fine-streaming pilot (region mode). */
function fineControls(
  fine: import("./fineStream").FineStream,
  ctl: { grid?: THREE.Object3D; dots?: import("./finePulse").DotsLayer; tess?: import("./fineTess").TessLayer; density?: import("./fineDensity").DensityBuild },
): import("./fineDebug").Control[] {
  const o = fine.opts;
  const pulse = fine.pulse!;
  const tp = () => ctl.tess?.params;
  return [
    { kind: "button", label: "Replay load-in", run: () => pulse.replay() },
    { kind: "heading", label: `Preset: ${o.preset === "density" ? "sparse to dense" : "triangles + pulse"}` },
    { kind: "button", label: "Switch to sparse to dense", run: () => switchPreset("density") },
    { kind: "button", label: "Switch to triangles + pulse", run: () => switchPreset("triangles") },
    { kind: "button", label: "Switch to brush (radial)", run: () => switchPreset("radial") },
    { kind: "heading", label: "Sparse to dense" },
    { kind: "range", label: "Denser points size (mid level)", min: 0.02, max: 1, step: 0.01, get: () => ctl.density?.params.pointScale ?? 0, set: (v) => ctl.density && (ctl.density.params.pointScale = v) },
    { kind: "toggle", label: "Extra step: mid level at full size", get: () => ctl.density?.params.useMid ?? false, set: (v) => ctl.density && (ctl.density.params.useMid = v) },
    { kind: "range", label: "Front speed", min: 2, max: 60, step: 1, unit: " m/s", get: () => ctl.density?.params.buildSpeedM ?? 0, set: (v) => ctl.density && (ctl.density.params.buildSpeedM = v) },
    { kind: "range", label: "Points show for (before next step)", min: 0.1, max: 4, step: 0.05, unit: " s", get: () => ctl.density?.params.lagMidS ?? 0, set: (v) => ctl.density && (ctl.density.params.lagMidS = v) },
    { kind: "range", label: "Before full detail", min: 0.1, max: 4, step: 0.05, unit: " s", get: () => ctl.density?.params.lagFullS ?? 0, set: (v) => ctl.density && (ctl.density.params.lagFullS = v) },
    { kind: "heading", label: "Timing" },
    {
      kind: "range", label: "Load-in speed", min: 0.1, max: 2, step: 0.05, get: () => o.animSpeed,
      set: (s) => {
        fine.setAnimSpeed(s);
        ctl.dots?.setAnimSpeed(s);
        if (tp()) tp()!.animSpeed = s;
        if (ctl.density) ctl.density.params.animSpeed = s;
      },
    },
    { kind: "range", label: "Pulse sweep (at speed 1)", min: 100, max: 3000, step: 50, unit: " ms", get: () => o.pulseMs, set: (v) => ((o.pulseMs = v), fine.setAnimSpeed(o.animSpeed)) },
    { kind: "range", label: "Min build before pulse (speed 1)", min: 0, max: 5000, step: 100, unit: " ms", get: () => o.minBuildMs, set: (v) => ((o.minBuildMs = v), fine.setAnimSpeed(o.animSpeed)) },
    { kind: "heading", label: "Blue pulse" },
    { kind: "toggle", label: "Blue shimmer on the reveal edge", get: () => pulse.shimmer, set: (v) => (pulse.shimmer = v) },
    { kind: "heading", label: "Triangles" },
    { kind: "toggle", label: "Build in triangles", get: () => tp()?.enabled ?? false, set: (v) => (tp() && (tp()!.enabled = v), fine.setBuildEnabled(v)) },
    { kind: "toggle", label: "Blue triangle edges", get: () => tp()?.blueEdge ?? false, set: (v) => tp() && (tp()!.blueEdge = v) },
    { kind: "range", label: "Triangle span (point spacing)", min: 0.15, max: 2.5, step: 0.05, unit: " m", get: () => tp()?.spanM ?? 0, set: (v) => tp() && (tp()!.spanM = v) },
    { kind: "range", label: "Triangle count", min: 20000, max: 400000, step: 10000, get: () => tp()?.targetTriangles ?? 0, set: (v) => tp() && (tp()!.targetTriangles = v) },
    { kind: "range", label: "Build front speed", min: 2, max: 60, step: 1, unit: " m/s", get: () => tp()?.buildSpeedM ?? 0, set: (v) => tp() && (tp()!.buildSpeedM = v) },
    { kind: "range", label: "Lead ahead of you (front offset)", min: 0, max: 3, step: 0.05, unit: " s", get: () => tp()?.behindS ?? 0, set: (v) => tp() && (tp()!.behindS = v) },
    { kind: "range", label: "Splats trail triangles by", min: 0.1, max: 4, step: 0.05, unit: " s", get: () => tp()?.splatLagS ?? 0, set: (v) => tp() && (tp()!.splatLagS = v) },
    { kind: "range", label: "Unfold time", min: 0.05, max: 2, step: 0.05, unit: " s", get: () => tp()?.unfoldS ?? 0, set: (v) => tp() && (tp()!.unfoldS = v) },
    { kind: "range", label: "Triangle opacity", min: 0.1, max: 1, step: 0.05, get: () => tp()?.opacity ?? 0, set: (v) => tp() && (tp()!.opacity = v) },
    { kind: "heading", label: "Unloaded space" },
    { kind: "range", label: "Point cloud dot size", min: 0.01, max: 0.5, step: 0.01, get: () => ctl.dots?.dotScale ?? 0, set: (v) => ctl.dots && (ctl.dots.dotScale = v) },
    { kind: "range", label: "Point cloud opacity", min: 0, max: 1, step: 0.05, get: () => ctl.dots?.dotOpacity ?? 0, set: (v) => ctl.dots && (ctl.dots.dotOpacity = v) },
    { kind: "toggle", label: "Floor point grid", get: () => ctl.grid?.visible ?? false, set: (v) => ctl.grid && (ctl.grid.visible = v) },
    { kind: "heading", label: "Regions" },
    { kind: "range", label: "Look-ahead", min: 0, max: 30, step: 1, unit: " m", get: () => o.prefetchM, set: (v) => (o.prefetchM = v) },
    { kind: "range", label: "Keep loaded until", min: 1, max: 30, step: 1, unit: " m", get: () => o.exitM, set: (v) => (o.exitM = v) },
  ];
}

/** The P panel for the radial trail preset. */
function trailControls(ctl: {
  grid?: THREE.Object3D;
  dots?: import("./finePulse").DotsLayer;
  trail?: import("./fineTrail").TrailBuild;
}): import("./fineDebug").Control[] {
  const t = () => ctl.trail?.params;
  type TP = import("./fineTrail").TrailParams;
  type NumKey = { [K in keyof TP]: TP[K] extends number ? K : never }[keyof TP];
  const range = (label: string, key: NumKey, min: number, max: number, step: number, unit = ""): import("./fineDebug").Control => ({
    kind: "range", label, min, max, step, unit, get: () => t()?.[key] ?? 0, set: (v) => t() && (t()![key] = v),
  });
  return [
    { kind: "heading", label: "Preset: brush (radial)" },
    { kind: "button", label: "Switch to sparse to dense", run: () => switchPreset("density") },
    { kind: "button", label: "Switch to triangles + pulse", run: () => switchPreset("triangles") },
    { kind: "heading", label: "Around you" },
    range("Full detail radius", "fullM", 2, 30, 0.5, " m"),
    range("Points radius", "pointsM", 4, 60, 1, " m"),
    range("Load ahead by", "lookAheadM", 0, 20, 1, " m"),
    range("Points size (mid level)", "pointScale", 0.02, 1, 0.01),
    range("Brush edge softness", "softM", 0, 6, 0.1, " m"),
    range("Brush ahead of you", "forwardM", 0, 10, 0.5, " m"),
    range("Chunk fade-in", "fadeInMs", 0, 2000, 50, " ms"),
    { kind: "heading", label: "Strokes" },
    { kind: "toggle", label: "Fade only once the brush has left (off: fade by age)", get: () => t()?.fadeMode === "cover", set: (v) => t() && (t()!.fadeMode = v ? "cover" : "age") },
    range("Strokes hold for", "delayS", 0, 30, 0.5, " s"),
    range("Then fade over", "fadeS", 0.2, 20, 0.2, " s"),
    range("Stroke spacing", "spacingM", 0.5, 8, 0.5, " m"),
    range("Max strokes", "maxSamples", 2, 96, 1),
    { kind: "heading", label: "Unloaded space" },
    { kind: "range", label: "Point cloud dot size", min: 0.01, max: 0.5, step: 0.01, get: () => ctl.dots?.dotScale ?? 0, set: (v) => ctl.dots && (ctl.dots.dotScale = v) },
    { kind: "range", label: "Point cloud opacity", min: 0, max: 1, step: 0.05, get: () => ctl.dots?.dotOpacity ?? 0, set: (v) => ctl.dots && (ctl.dots.dotOpacity = v) },
    { kind: "toggle", label: "Floor point grid", get: () => ctl.grid?.visible ?? false, set: (v) => ctl.grid && (ctl.grid.visible = v) },
  ];
}

/**
 * A helper stream whose layer (LevelLayer) installs itself only after the fine stream is ready, which over a
 * real network can take seconds. Until then GSL would select on its own: it downloads chunks nobody shows, and
 * its stored [leaf, ordinal] pairs then point past the layer's one-level lists, so every frame throws in
 * selectRegions. Select nothing until the layer takes over.
 */
function holdSelection<T>(stream: T): T {
  (stream as unknown as { loader: { selectLod(request: unknown): Promise<Uint32Array> } }).loader.selectLod = async () => new Uint32Array(0);
  return stream;
}
