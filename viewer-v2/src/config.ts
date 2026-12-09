/**
 * Viewer configuration: an optional JSON file (?config=...) overlaid by URL
 * query parameters. URL params always win so a tester can tweak one value
 * without editing the JSON.
 *
 * Phase 3 (tour) will extend ViewerConfigFile with `viewpoints` / `hotspots`;
 * Phase 4 (WebXR) with an `xr` block. Unknown keys are ignored here.
 */
import type { DeviceProfileId } from "./device";
import type { FineStreamOptions } from "./fineStream";
import { isTierId, type TierId } from "./tier";

const isTreatment = (v: string | null) => v === "grow" || v === "ripple" || v === "dissolve" || v === "instant";
import {
  navStartsFirstPerson,
  resolveNavigationConfig,
  type NavigationConfig,
  type NavigationConfigFile,
} from "./nav/navConfig";

export type Vec3 = [number, number, number];

export interface ModelSpec {
  url: string;
  /** Stream with Spark's paged loader. Default: true for .rad (and a GSL-only lod-meta.json), false otherwise. */
  paged?: boolean;
  /** Build an LoD tree in the browser for plain files (.ply/.spz/.sog). */
  lod?: boolean | "quality";
  /** Force a file type when it can't be inferred (e.g. "ply", "spz", "pcsogszip", "rad"). */
  fileType?: string;
  /** Per-mesh LoD detail multiplier (SplatMesh.lodScale). */
  lodScale?: number;
  /** Scene part id (scene editor only). */
  id?: string;
  /** Column-major 4x4 of the mesh inside Viewer.root (scene editor; identity when omitted). */
  matrix?: number[];
  /**
   * Another build of the same model per desktop GPU tier (src/tierRuntime.ts), e.g. the Lobby's SH3 set for
   * "high" while `url` is the lighter SH1 set (phones, mid and low). Same frame and budget; chosen once, before loading.
   */
  tiers?: Partial<Record<TierId, string>>;
}

export interface CameraSpec {
  position: Vec3;
  target: Vec3;
  fov?: number;
}

/** "walk" = first-person collision navigation (src/nav/); "fly" = Spark debug fly (no collision). */
export type ControlsMode = "orbit" | "fly" | "walk";

/** Splat renderer: Spark (default) or Gaussian Splat Lite on WebGPU / its WebGL2 backend (src/gsl.ts). */
/** "supersplat": the embedded walk on the SuperSplat viewer, for comparison (src/supersplatWalk.ts; embedded only, elsewhere it runs as gsl). */
export type RendererKind = "spark" | "gsl" | "gsl-webgl" | "supersplat";
const RENDERER_KINDS: RendererKind[] = ["spark", "gsl", "gsl-webgl", "supersplat"];

/** Gaussian Splat Lite streaming settings (?gslCooldown= etc.); unset = GSL / viewer defaults. */
export interface GslOptions {
  /** RadStreamScheduler.cooldownMs: how long unused detail stays cached (viewer default 10000; GSL's own is 2000). */
  cooldownMs?: number;
  /** RadStreamScheduler.maxConcurrentLoads (GSL default 4). */
  maxConcurrentLoads?: number;
  /** RadStreamScheduler.fadeDurationMs (GSL default 200; 0 switches detail instantly). */
  fadeDurationMs?: number;
  /** Per-part CPU and GPU cache cap in MB (default: room for the whole budget, at least 1 GiB). */
  memMB?: number;
  /** How the budget is split between parts: by demand (default) or by screen coverage only. */
  share?: "demand" | "coverage";
}

/** A static mesh shown with the splats (viewer.json `meshes`), e.g. a baked floor: a GLB in world coordinates. */
export interface SceneMeshSpec {
  url: string;
  /** Optional column-major 4x4 placing the GLB in the scene (e.g. an exhibition-frame model mapped into the splat frame). */
  matrix?: number[];
  /** "ghost": unlit translucent faces plus edge lines that never hide splats (an architectural shell). "reveal": drawn only where the capture is loaded (coverage mask). */
  style?: "ghost" | "reveal";
  /** Ghost only: [start, end] metres from the camera over which the shell fades in (hidden nearer than start). */
  fadeM?: [number, number];
  /** Object names in the GLB to leave out (e.g. a floor already covered by another mesh). */
  hide?: string[];
}

export interface ViewerConfig {
  models: ModelSpec[];
  /** Static GLB meshes drawn with the splats (Viewer.loadSceneMeshes). */
  meshes: SceneMeshSpec[];
  /** ?renderer=spark|gsl|gsl-webgl. */
  renderer: RendererKind;
  gsl: GslOptions;
  camera?: CameraSpec;
  /** Force a device profile (testing a phone budget on desktop, etc.). */
  device?: DeviceProfileId;
  /** Base splat budget -> SparkRenderer.lodSplatCount. Unset = Spark platform default. */
  budget?: number;
  /**
   * Budget cap for phones and tablets (Spark isMobile, or any non-desktop profile).
   * Applied over `budget` by effectiveBudget(); unset = no cap. Published models
   * start near 3M (exhibition embedding plan, decision 7).
   */
  mobileBudget?: number;
  /** Budget multiplier -> SparkRenderer.lodSplatScale. Unset = 2 on desktop, 1 on phones (viewer.ts). */
  lodScale?: number;
  /** Camera movement speed multiplier (fly / walk / orbit pan + zoom). Unset = 0.2 (viewer.ts). */
  speed?: number;
  /** Streaming pool size in 65,536-splat pages (SparkRenderer.maxPagedSplats). Unset = sized from the detail setting on desktop. */
  pages?: number;
  /** Renderer pixel ratio. Unset = devicePixelRatio capped per profile. */
  pixelRatio?: number;
  /** SparkRenderer.maxStdDev (default sqrt(8); sqrt(5) suggested for Quest). */
  maxStdDev?: number;
  /** SparkRenderer.lodRenderScale (min splat pixel size, default 1). */
  lodRenderScale?: number;
  /** SparkRenderer.pagedExtSplats (paged) / SplatMesh.extSplats (plain files). */
  extSplats?: boolean;
  controls: ControlsMode;
  /** First-person collision navigation (src/nav/navConfig.ts). */
  navigation: NavigationConfig;
  overlay: boolean;
  /** How long Spark must stay idle before LoD counts as "settled". */
  settleWindowMs: number;
  /** Run the orbit benchmark (bench.ts) for this many seconds once LoD first settles. */
  benchSeconds?: number;
  /** Where the JSON config came from, if any (echoed into results). */
  configUrl?: string;
  /** Fine-chunk streaming pilot for SOG LoD models (src/fineStream.ts); off unless set. ?fine=0 turns it off. */
  fine?: FineStreamOptions;
  /**
   * Desktop GPU tier (src/tier.ts): "auto" guesses from the GPU name, or force high / mid / low.
   * Unset or "off" = today's behaviour (the model's full budget). ?tier= overrides.
   */
  tier?: TierId | "auto" | "off";
  /** With a tier: adapt budget and resolution to frame time (default on). ?governor=0 turns it off. */
  governor?: boolean;
  /** Override the tier's frame-time target in ms (testing the governor on a fast GPU: ?tierTargetMs=2). */
  tierTargetMs?: number;
  /** Below high: stop drawing while the camera is still and nothing streams (default on; ?idleRender=0). */
  idleRender?: boolean;
  /** Render scale while moving, overriding the tier's (?motionScale=; 1 = off). */
  motionScale?: number;
  /** Scripted walk with a one-line result to paste back (?walkBench=1, src/walkBench.ts). */
  walkBench?: boolean;
  /** Turn the bench route by this many degrees from the spawn heading (positive = left). */
  walkBenchYaw?: number;
  /** Length of the bench route's walk legs in metres (default 8). */
  walkBenchM?: number;
  /** Show the tier / governor readout (?tierHud=1). */
  tierHud?: boolean;
}

/** Shape of the optional JSON file. Everything optional; URL params override. */
export interface ViewerConfigFile extends Partial<Omit<ViewerConfig, "models" | "meshes" | "navigation" | "gsl">> {
  meshes?: (SceneMeshSpec | string)[];
  gsl?: GslOptions;
  navigation?: NavigationConfigFile;
  models?: (ModelSpec | string)[];
  model?: string;
}

const DEVICE_IDS: DeviceProfileId[] = ["desktop", "iphone", "android", "quest", "visionpro"];

function num(v: string | null): number | undefined {
  if (v === null || v.trim() === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Pool pages: a whole number from 1 to 2048 (2048 pages = 134M splats). */
function pageCount(v: string | null): number | undefined {
  const n = num(v);
  return n !== undefined && Number.isInteger(n) && n >= 1 && n <= 2048 ? n : undefined;
}

/** Accepts plain numbers plus "1.5M" / "500k" shorthand. */
function count(v: string | null): number | undefined {
  if (v === null) return undefined;
  const m = /^\s*([\d.]+)\s*([kKmM]?)\s*$/.exec(v);
  if (!m) return num(v);
  const base = Number(m[1]);
  const mult = m[2].toLowerCase() === "m" ? 1e6 : m[2].toLowerCase() === "k" ? 1e3 : 1;
  return Number.isFinite(base) ? Math.round(base * mult) : undefined;
}

function bool(v: string | null): boolean | undefined {
  if (v === null) return undefined;
  return !["0", "false", "no", "off"].includes(v.toLowerCase());
}

function vec3(v: string | null): Vec3 | undefined {
  if (!v) return undefined;
  const parts = v.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return undefined;
  return [parts[0], parts[1], parts[2]];
}

/** "Math.sqrt(5)"-style values are awkward in URLs, so accept "sqrt5" too. */
function stdDev(v: string | null): number | undefined {
  if (!v) return undefined;
  const m = /^sqrt\(?([\d.]+)\)?$/i.exec(v.trim());
  return m ? Math.sqrt(Number(m[1])) : num(v);
}

export function isRadUrl(url: string): boolean {
  return /\.rad(?:$|[?#])/i.test(url);
}

/** A streamed SOG index (splat-transform `lod-meta.json`): GSL path only. */
export function isSogLodUrl(url: string): boolean {
  return /(?:^|\/)lod-meta\.json(?:$|[?#])/i.test(url);
}

function normalizeModel(m: ModelSpec | string): ModelSpec {
  return typeof m === "string" ? { url: m } : { ...m };
}

/**
 * @param base  config to start from instead of a ?config= file (the scene editor
 *              passes the scene's model, camera and navigation here). URL params still win.
 */
export async function loadConfig(search = window.location.search, base?: ViewerConfigFile): Promise<ViewerConfig> {
  const q = new URLSearchParams(search);
  let file: ViewerConfigFile = base ? { ...base } : {};
  const configUrl = base ? undefined : (q.get("config") ?? undefined);
  if (configUrl) {
    const res = await fetch(configUrl, { cache: "no-store" });
    if (!res.ok) throw new Error(`Config "${configUrl}" failed to load: HTTP ${res.status}`);
    file = (await res.json()) as ViewerConfigFile;
  }

  // Models: ?model= may repeat (one SplatMesh per zone). URL replaces file list.
  const urlModels = q.getAll("model").filter(Boolean);
  let models: ModelSpec[] = urlModels.length
    ? urlModels.map((url) => ({ url }))
    : (file.models ?? (file.model ? [file.model] : [])).map(normalizeModel);

  // Per-model URL overrides apply to every model loaded via the URL.
  const paged = bool(q.get("paged"));
  const lodParam = q.get("lod");
  const lod = lodParam === "quality" ? "quality" : bool(lodParam);
  const fileType = q.get("type") ?? undefined;
  const meshLodScale = num(q.get("meshLodScale"));
  models = models.map((m) => ({
    ...m,
    ...(paged !== undefined && { paged }),
    ...(lod !== undefined && { lod }),
    ...(fileType && { fileType }),
    ...(meshLodScale !== undefined && { lodScale: meshLodScale }),
  }));

  const camPos = vec3(q.get("cam"));
  const camTarget = vec3(q.get("target"));
  const fov = num(q.get("fov"));
  let camera: CameraSpec | undefined = file.camera ? { ...file.camera } : undefined;
  if (camPos || camTarget) {
    camera = {
      position: camPos ?? camera?.position ?? [0, 0, 3],
      target: camTarget ?? camera?.target ?? [0, 0, 0],
      fov: camera?.fov,
    };
  }
  if (camera && fov !== undefined) camera.fov = fov;

  const deviceParam = q.get("device") as DeviceProfileId | null;
  const device = deviceParam && DEVICE_IDS.includes(deviceParam) ? deviceParam : file.device;
  const controlsParam = q.get("controls");
  const controls: ControlsMode =
    controlsParam === "fly" || controlsParam === "orbit" || controlsParam === "walk"
      ? controlsParam
      : q.get("nav") === "walk" || q.get("nav") === "fly"
        ? "walk"
        : (file.controls ?? (navStartsFirstPerson(file.navigation, q) ? "walk" : "orbit"));

  const rendererParam = (q.get("renderer") ?? file.renderer) as RendererKind | undefined;
  const nonNegInt = (v: string | null) => {
    const n = num(v);
    return n !== undefined && Number.isInteger(n) && n >= 0 ? n : undefined;
  };
  const shareParam = q.get("gslShare") ?? file.gsl?.share;
  const gsl: GslOptions = {
    cooldownMs: nonNegInt(q.get("gslCooldown")) ?? file.gsl?.cooldownMs,
    maxConcurrentLoads: nonNegInt(q.get("gslLoads")) || file.gsl?.maxConcurrentLoads,
    fadeDurationMs: nonNegInt(q.get("gslFade")) ?? file.gsl?.fadeDurationMs,
    memMB: nonNegInt(q.get("gslMemMB")) || file.gsl?.memMB,
    share: shareParam === "coverage" || shareParam === "demand" ? shareParam : undefined,
  };

  // ?meshes=0 hides them (before/after comparisons).
  const meshes = bool(q.get("meshes")) === false ? [] : (file.meshes ?? []).map((m) => (typeof m === "string" ? { url: m } : {
          url: m.url,
          ...(m.matrix?.length === 16 && { matrix: m.matrix }),
          ...((m.style === "ghost" || m.style === "reveal") && { style: m.style }),
          ...(m.fadeM?.length === 2 && { fadeM: m.fadeM }),
          ...(Array.isArray(m.hide) && { hide: m.hide }),
        }));

  // ?fine=1 turns the pilot on with defaults, ?fine=0 off; ?fineEnter= / ?fineExit= (metres), ?fineFrontier=, ?fineFar=none|sparse, ?fineBoxes=1.
  const fineParam = bool(q.get("fine"));
  const fineFar = q.get("fineFar");
  const fineEnter = num(q.get("fineEnter"));
  const fineExit = num(q.get("fineExit"));
  const fineFrontier = num(q.get("fineFrontier"));
  const fineBoxes = bool(q.get("fineBoxes"));
  const fine: FineStreamOptions | undefined =
    fineParam === false || (fineParam === undefined && !file.fine)
      ? undefined
      : {
          ...file.fine,
          ...(fineEnter !== undefined && { enterM: fineEnter }),
          ...(fineExit !== undefined && { exitM: fineExit }),
          ...(fineFrontier !== undefined && { frontier: Math.max(1, Math.round(fineFrontier)) }),
          ...((fineFar === "none" || fineFar === "sparse") && { far: fineFar }),
          ...(fineBoxes !== undefined && { boxes: fineBoxes }),
          ...(isTreatment(q.get("fineAnim")) && { anim: q.get("fineAnim") as FineStreamOptions["anim"] }),
          ...(num(q.get("finePoints")) !== undefined && { pointScale: num(q.get("finePoints")) }),
          ...((q.get("fineMode") === "region" || q.get("fineMode") === "radius") && { mode: q.get("fineMode") as "region" | "radius" }),
          ...(num(q.get("fineRegionDepth")) !== undefined && { regionDepth: num(q.get("fineRegionDepth")) }),
          ...(num(q.get("fineDots")) !== undefined && { dotScale: num(q.get("fineDots")) }),
          ...(num(q.get("finePulseMs")) !== undefined && { pulseMs: num(q.get("finePulseMs")) }),
          ...((num(q.get("fineAnimSpeed")) ?? 0) > 0 && { animSpeed: num(q.get("fineAnimSpeed")) }),
          ...(["density", "triangles", "radial"].includes(q.get("finePreset") ?? "") && { preset: q.get("finePreset") as "density" | "triangles" | "radial" }),
          ...((q.get("fineBuild") === "tess" || q.get("fineBuild") === "none") && { build: q.get("fineBuild") as "tess" | "none" }),
          ...(num(q.get("fineMinBuildMs")) !== undefined && { minBuildMs: num(q.get("fineMinBuildMs")) }),
          ...(bool(q.get("brushIntro")) !== undefined && { intro: bool(q.get("brushIntro")) }),
          ...(num(q.get("finePrefetch")) !== undefined && { prefetchM: Math.max(0, num(q.get("finePrefetch"))!) }),
          ...(["cloud", "grid", "coarse"].includes(q.get("fineVoid") ?? "") && { void: q.get("fineVoid") as "cloud" | "grid" | "coarse" }),
        };

  return {
    models,
    meshes,
    renderer: rendererParam && RENDERER_KINDS.includes(rendererParam) ? rendererParam : "spark",
    gsl,
    camera,
    device,
    budget: count(q.get("budget")) ?? file.budget,
    mobileBudget: count(q.get("mobileBudget")) ?? file.mobileBudget,
    lodScale: num(q.get("lodScale")) ?? file.lodScale,
    speed: num(q.get("speed")) ?? file.speed,
    pages: pageCount(q.get("pages")) ?? file.pages,
    pixelRatio: num(q.get("pixelRatio")) ?? file.pixelRatio,
    maxStdDev: stdDev(q.get("maxStdDev")) ?? file.maxStdDev,
    lodRenderScale: num(q.get("lodRenderScale")) ?? file.lodRenderScale,
    extSplats: bool(q.get("extSplats")) ?? file.extSplats,
    controls,
    navigation: resolveNavigationConfig(file.navigation, q),
    overlay: bool(q.get("overlay")) ?? file.overlay ?? true,
    settleWindowMs: num(q.get("settleMs")) ?? file.settleWindowMs ?? 1500,
    benchSeconds: num(q.get("bench")) ?? file.benchSeconds,
    configUrl,
    ...(fine && { fine }),
    ...(tierParam(q.get("tier") ?? file.tier) && { tier: tierParam(q.get("tier") ?? file.tier) }),
    governor: bool(q.get("governor")) ?? file.governor ?? true,
    tierHud: bool(q.get("tierHud")) ?? file.tierHud ?? false,
    ...((num(q.get("motionScale")) ?? file.motionScale ?? 0) > 0 && { motionScale: Math.min(1, (num(q.get("motionScale")) ?? file.motionScale)!) }),
    walkBench: bool(q.get("walkBench")) ?? file.walkBench ?? false,
    ...((bool(q.get("idleRender")) ?? file.idleRender) !== undefined && { idleRender: (bool(q.get("idleRender")) ?? file.idleRender)! }),
    ...((num(q.get("walkBenchM")) ?? file.walkBenchM ?? 0) > 0 && { walkBenchM: (num(q.get("walkBenchM")) ?? file.walkBenchM)! }),
    ...((num(q.get("walkBenchYaw")) ?? file.walkBenchYaw) !== undefined && { walkBenchYaw: (num(q.get("walkBenchYaw")) ?? file.walkBenchYaw)! }),
    ...((num(q.get("tierTargetMs")) ?? 0) > 0 && { tierTargetMs: num(q.get("tierTargetMs")) }),
  };
}

function tierParam(v: unknown): ViewerConfig["tier"] | undefined {
  return isTierId(v) || v === "auto" || v === "off" ? v : undefined;
}

/**
 * The base budget for this device: `budget`, capped by `mobileBudget` on phones
 * and tablets. Undefined when neither is set (renderer default). Pure; unit tested.
 */
export function effectiveBudget(
  config: Pick<ViewerConfig, "budget" | "mobileBudget">,
  device: { mobile: boolean; profile: { id: DeviceProfileId } },
): number | undefined {
  const handheld = device.mobile || device.profile.id !== "desktop";
  if (!handheld || config.mobileBudget === undefined) return config.budget;
  return config.budget === undefined ? config.mobileBudget : Math.min(config.budget, config.mobileBudget);
}
