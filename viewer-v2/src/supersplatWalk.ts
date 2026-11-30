/**
 * The exhibition walk on the SuperSplat viewer (@playcanvas/supersplat-viewer,
 * MIT) instead of Spark / GSL, for a like-for-like comparison: `?renderer=supersplat`
 * on the embedded walk URL (the exhibition's `?splatViewer=supersplat`).
 *
 * Everything the visitor sees and touches is the same code as the viewer-v2
 * walk: navigation (src/nav: player, collision, joystick, tap to move), the
 * exhibit layer (markers, compass, cards, guide, pause) and the host API
 * (src/embed.ts). Only the splat is drawn by SuperSplat:
 *   - it runs headless (ui: false) with its own walker and keyboard input off;
 *   - the walk moves a three.js proxy camera, and every frame that pose and
 *     field of view are copied onto SuperSplat's camera entity, after its own
 *     camera manager has run;
 *   - our builds are +Y up in scene units, so the 180° flip SuperSplat applies
 *     to SOG content is undone (scale stays 1: the walk works in scene units);
 *   - viewer.json `meshes` (the Oculus floor) load into the PlayCanvas scene,
 *     unlit like the viewer-v2 GLTF path.
 * SuperSplat picks WebGPU and falls back to WebGL2 by itself; the splat budget
 * is the walk's (budget / mobileBudget), in millions.
 */
import * as THREE from "three";
import { createViewer } from "@playcanvas/supersplat-viewer/viewer";
import "@playcanvas/supersplat-viewer/viewer.css";
import type { ViewerConfig } from "./config";
import type { DeviceInfo } from "./device";
import { failureReason } from "./embed";
import { connectWalk, embeddedFailure } from "./embedMain";
import { Navigation } from "./nav";

/** Minimal PlayCanvas surface used here (the package bundles its own engine types). */
type PcEntity = {
  name: string;
  setLocalEulerAngles(x: number, y: number, z: number): void;
  setPosition(x: number, y: number, z: number): void;
  setRotation(q: unknown): void;
  getRotation(): { constructor: new (x: number, y: number, z: number, w: number) => unknown };
  addChild(e: unknown): void;
  findComponents(type: string): { meshInstances?: { material: PcMaterial }[]; entity?: PcEntity }[];
  children: PcEntity[];
  on(name: string, fn: (e: PcEntity) => void): void;
  camera?: { fov: number; horizontalFov: boolean; nearClip: number; farClip: number };
};
type PcMaterial = {
  diffuse: { set(r: number, g: number, b: number): void };
  specular: { set(r: number, g: number, b: number): void };
  ambient: { set(r: number, g: number, b: number): void };
  useMetalness: boolean;
  update(): void;
};

export async function runSuperSplatWalk(app: HTMLElement, ui: HTMLElement, config: ViewerConfig, device: DeviceInfo, space: string): Promise<void> {
  const cam0 = config.camera;
  const fov = cam0?.fov ?? 60;
  const start = cam0?.position ?? [0, 0, 0];
  const look = cam0?.target ?? [start[0], start[1], start[2] - 1];
  const settings = {
    version: 2,
    tonemapping: "none",
    highPrecisionRendering: false,
    background: { color: [0, 0, 0] },
    postEffectSettings: {
      sharpness: { enabled: false, amount: 0 },
      bloom: { enabled: false, intensity: 0.1, blurLevel: 2 },
      grading: { enabled: false, brightness: 1, contrast: 1, saturation: 1, tint: [1, 1, 1] },
      vignette: { enabled: false, intensity: 0.5, inner: 0.3, outer: 0.75, curvature: 1 },
      fringing: { enabled: false, intensity: 0.5 },
    },
    animTracks: [],
    cameras: [{ initial: { position: start, target: look, fov } }],
    annotations: [],
    startMode: "default",
  };

  let ss: Awaited<ReturnType<typeof createViewer>>;
  try {
    app.hidden = false;
    ss = await createViewer({
      container: app,
      settings,
      contentUrl: new URL(config.models[0].url, location.href).href,
      ui: false,
      noanim: true,
      ...(config.budget ? { budget: Math.max(0.1, config.budget / 1e6) } : {}),
    });
  } catch (err) {
    app.hidden = true;
    embeddedFailure(failureReason(err), (err as Error).message);
    return;
  }
  const pc = ss.app as unknown as {
    root: PcEntity;
    graphicsDevice: { canvas: HTMLCanvasElement };
    renderNextFrame: boolean;
    on(name: string, fn: (dt: number) => void): void;
    assets: { loadFromUrl(url: string, type: string, cb: (err: unknown, asset: { resource: { instantiateRenderEntity(): PcEntity } }) => void): void };
    stats?: { frame?: { gsplats?: number } };
  };
  const errors: string[] = [];

  // Our SOG builds are +Y up; SuperSplat rotates SOG content 180° about Z. Undo it as the splat arrives.
  const unflip = (e: PcEntity) => {
    if (e.name === "gsplat") e.setLocalEulerAngles(0, 0, 0);
  };
  pc.root.on("childinsert", unflip);
  pc.root.children.forEach(unflip);
  // The keyboard belongs to the walk; SuperSplat's own pointer camera is overridden every frame.
  ss.state.inputEnabled = false;
  ss.state.cameraMode = "fly";

  // viewer.json meshes (the baked Oculus floor), unlit as in the viewer-v2 GLTF path.
  const meshes = Promise.all(
    config.meshes.map(
      (m) =>
        new Promise<void>((resolve) => {
          pc.assets.loadFromUrl(new URL(m.url, location.href).href, "container", (err, asset) => {
            if (err) {
              errors.push(`Mesh "${m.url}" failed to load: ${String(err)}`);
              return resolve();
            }
            const e = asset.resource.instantiateRenderEntity();
            for (const r of e.findComponents("render")) {
              for (const mi of r.meshInstances ?? []) {
                // The unlit material keeps a white diffuse that would pick up the viewer's blue-grey ambient.
                const mat = mi.material;
                mat.diffuse.set(0, 0, 0);
                mat.specular.set(0, 0, 0);
                mat.ambient.set(0, 0, 0);
                mat.useMetalness = false;
                mat.update();
              }
            }
            pc.root.addChild(e);
            resolve();
          });
        }),
    ),
  );

  const canvas = pc.graphicsDevice.canvas;
  const camera = new THREE.PerspectiveCamera(fov, 1, 0.01, 1000);
  camera.position.fromArray(start);
  camera.lookAt(new THREE.Vector3(...look));
  const scene = new THREE.Scene(); // the debug view's helpers; SuperSplat doesn't draw it
  const nav = new Navigation({
    config: config.navigation,
    scene,
    canvas,
    uiRoot: ui,
    cameraStart: cam0 ? { position: cam0.position, target: cam0.target } : undefined,
  });
  // Same default as the viewer-v2 rig (viewer.ts: unset = 0.2; the exhibition passes speed=1).
  nav.setSpeedScale(config.speed ?? 0.2);
  nav.setActive(true);

  const frameFns: ((now: number) => void)[] = [];
  const pcCam = pc.root.findComponents("camera")[0]?.entity;
  const Quat = pcCam?.getRotation().constructor;
  // After SuperSplat's camera manager (registered when the viewer was created): the walk moves the
  // proxy camera, then its pose becomes SuperSplat's camera.
  pc.on("update", () => {
    const now = performance.now();
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    if (camera.aspect !== w / h) {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    }
    nav.update(camera);
    for (const fn of frameFns) fn(now);
    if (pcCam?.camera && Quat) {
      const p = camera.position;
      const q = camera.quaternion;
      pcCam.setPosition(p.x, p.y, p.z);
      pcCam.setRotation(new Quat(q.x, q.y, q.z, q.w));
      pcCam.camera.horizontalFov = false;
      pcCam.camera.fov = camera.fov;
      pcCam.camera.nearClip = 0.01;
      pcCam.camera.farClip = 1000;
    }
    pc.renderNextFrame = true;
  });

  // Ready once the first frame has drawn (SuperSplat's `loaded`), the collision is in and the floor is placed.
  const loaded = ss.state.loaded ? Promise.resolve() : new Promise<void>((resolve) => ss.events.once("loaded:changed", () => resolve()));
  await Promise.all([loaded, nav.ready, meshes]);

  connectWalk(
    {
      canvas,
      camera,
      scene,
      setSuspended: (s) => nav.setActive(!s),
      onFrame: (fn) => frameFns.push(fn),
      diagnostics: () => ({
        renderer: `supersplat-${(ss.app as unknown as { graphicsDevice: { deviceType: string } }).graphicsDevice.deviceType}`,
        budget: config.budget ?? 0,
        activeSplats: pc.stats?.frame?.gsplats ?? (ss.state.loaded ? 1 : 0),
        models: config.models.map((m) => m.url),
        errors: [...errors],
      }),
      dispose: () => ss.destroy(),
    },
    nav,
    ui,
    config,
    device,
    space,
  );
}
