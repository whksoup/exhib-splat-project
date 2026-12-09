/**
 * Fine-chunk streaming pilot (viewer.json `fine` block, Oculus first).
 *
 * Replaces GSL's distance-band LoD selection for one SOG stream with a radial
 * policy around the visitor: leaves whose bounds come within `enterM` metres
 * get their finest level (L0), nearest first, and nothing else is requested.
 * The loaded area grows outwards as chunks arrive, because only `frontier` new
 * chunk files may be outstanding at a time. A leaf stays loaded until it is
 * `exitM` metres away (hysteresis), then GSL fades it out and frees it after
 * its cooldown, so a glance back within the cooldown reuses it.
 *
 * Optional `far: "sparse"` gives every leaf outside the fine set its coarsest
 * level (L2), as a sparse long view; `far: "none"` leaves the far room to the
 * scene meshes (floor and architectural shell).
 *
 * Hook point: GSL 1.4.0's SogStreamScheduler asks its worker for a selection
 * (loader.selectLod -> [leaf id, LoD ordinal] pairs in priority order) and
 * resolves, requests and draws whatever that returns. We answer that call
 * ourselves, so request order, cancellation of stale loads (chunks no longer
 * wanted are aborted), dedup of shared files and per-leaf drawing all stay in
 * GSL's own code. Nothing in node_modules is changed.
 */
import * as THREE from "three";
import type { SogStreamScheduler } from "gaussian-splat-lite";
import type { CoverageMask } from "./gsl";
import { RegionPulse } from "./finePulse";
import { FADE_MS, FineAnimator, installSplatScale, TREATMENTS, type Treatment } from "./fineAnim";

const MASK_RES = 256;

/** An empty coverage mask (nothing drawn: the shell shows everywhere) until a FineStream fills it. */
export function createCoverageMask(): CoverageMask {
  const tex = new THREE.DataTexture(new Uint8Array(MASK_RES * MASK_RES * 4), MASK_RES, MASK_RES, THREE.RGBAFormat);
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.needsUpdate = true;
  return { texture: tex, min: new THREE.Vector2(0, 0), size: new THREE.Vector2(1, 1) };
}

export interface FineStreamOptions {
  /** A leaf joins the fine set when its bounds come this close (metres). */
  enterM?: number;
  /** ...and leaves it beyond this distance (metres, > enterM). */
  exitM?: number;
  /** New chunk files allowed in flight or queued at once; small = visibly radial growth. */
  frontier?: number;
  /** What leaves outside the fine set draw: nothing, or their coarsest level. */
  far?: "none" | "sparse";
  /** Stop adding fine leaves past this many splats. */
  maxSplats?: number;
  /** "region": load the visitor's region group with a pulse over sparse dots (src/finePulse.ts); "radius": distance bands. */
  mode?: "region" | "radius";
  /** Region mode: regions are LoD-tree subtrees at this depth. */
  regionDepth?: number;
  /** Region mode, unloaded space: "cloud" = the coarse point cloud plus a matching floor grid over a dark void; "grid" = floor grid only; "coarse" = point cloud only. */
  void?: "cloud" | "grid" | "coarse";
  /** Region mode: how long the reveal ring takes to sweep a region, at animSpeed 1. */
  pulseMs?: number;
  /** Region mode: start loading any region within this many metres of the visitor (0 = only the one they are in). */
  prefetchM?: number;
  /** Region mode look: "density" = sparse-to-dense from the real LoD levels (fineDensity.ts); "triangles" = triangle build + blue pulse (fineTess.ts). */
  preset?: "density" | "triangles" | "radial";
  /** Region mode: build the space in world-space triangles before the splats arrive (src/fineTess.ts). */
  build?: "tess" | "none";
  /** Region mode, build "tess": the pulse waits at least this long (at animSpeed 1) after a region activates. */
  minBuildMs?: number;
  /** Region mode: speed of the load-in (pulse sweep and fades); 0.5 = half speed. Durations divide by it. */
  animSpeed?: number;
  /** Region mode: splat size factor and opacity of the unloaded-space dots ("coarse"). */
  dotScale?: number;
  dotOpacity?: number;
  /** Load-in treatment for fine leaves (src/fineAnim.ts). */
  anim?: Treatment;
  /** Splat size factor for coarse (L2) leaves: small = sparse points. */
  pointScale?: number;
  /** Show the leaf boxes coloured by state. */
  boxes?: boolean;
  /**
   * Preset "radial" only: the brush opens the walk, then the full room takes over (stock streaming
   * under the tier budget), and brush loading returns only when frame rate can't hold (brushDirector.ts).
   */
  intro?: boolean;
}

const DEFAULTS: Required<FineStreamOptions> = {
  enterM: 2,
  exitM: 8,
  frontier: 2,
  far: "sparse",
  mode: "region",
  regionDepth: 3,
  void: "cloud",
  pulseMs: 600,
  animSpeed: 0.5,
  prefetchM: 8,
  preset: "density",
  build: "tess",
  minBuildMs: 1500,
  dotScale: 0.05,
  dotOpacity: 0.8,
  anim: "grow",
  pointScale: 0.15,
  maxSplats: 8_000_000,
  boxes: false,
  intro: false,
};

/** GSL's SogLodRange; GSL compares these by identity, so each leaf keeps one object per level. */
interface Range {
  leaf: number;
  level: number;
  file: number;
  offset: number;
  count: number;
}

interface LeafInfo {
  id: number;
  box: THREE.Box3;
  region: number;
  fine: Range;
  /** The coarsest non-empty level, when it differs from L0. */
  coarse?: Range;
  fineFile: number;
  fineCount: number;
  /** Every level in manifest order, the same Range objects as fine / coarse (stock mode's lists: GSL compares ranges by identity). */
  all: Range[];
  /** Hysteresis state: inside the fine radius. */
  inside: boolean;
  distM: number;
  helper?: THREE.Box3Helper;
}

/** The parts of GSL 1.4.0's scheduler this pilot reaches into (private there, stable within the pinned release). */
interface SchedulerInternals {
  loader: {
    selectLod(request: unknown): Promise<Uint32Array>;
    load(url: string, count: number, signal: AbortSignal): Promise<unknown>;
  };
  lastRequestedKey: string;
  /** Leaf id -> its LoD list (coarse to fine), cached by GSL from the packed index. */
  lodLeaves: Map<number, { id: number; lods: Range[] }>;
  manifest?: { leafOffsets: Uint32Array; lods: Float64Array; urls: string[] };
  chunks: { data?: { alive: boolean }; controller?: AbortController; batch?: object }[];
  fadeDurationMs: number;
  leaves: Map<number, { current?: { range: { level: number; file: number }; opacity: number } }>;
  /** The last selection GSL resolved ([leaf, ordinal] pairs, re-resolved every frame against lodLeaves). */
  selection: Uint32Array;
}

export interface ChunkRequest {
  url: string;
  file: number;
  level: number;
  startMs: number;
  endMs?: number;
  outcome?: "ok" | "aborted" | "failed";
}

export interface FineStreamStats {
  enterM: number;
  exitM: number;
  far: string;
  insideLeaves: number;
  selectedFine: number;
  drawingFine: number;
  drawingCoarse: number;
  filesResident: number;
  filesLoading: number;
  requests: number;
  aborted: number;
  coarseRequests: number;
  downloadedMB: number;
  visibleSplats: number;
  medianChunkMs: number | null;
  anim: string;
}

const LEVEL_SHOWN = new THREE.Color(0x3ccf6e);
const LEVEL_LOADING = new THREE.Color(0xf2b233);
const LEVEL_SPARSE = new THREE.Color(0x5b8cff);
const LEVEL_OFF = new THREE.Color(0x555555);

export class FineStream {
  readonly opts: Required<FineStreamOptions>;
  readonly requests: ChunkRequest[] = [];
  private leaves: LeafInfo[] = [];
  private selection = new Uint32Array(0);
  private selectionKey = "";
  private ready = false;
  private readonly internals: SchedulerInternals;
  private readonly fileLevel = new Map<number, number>();
  private readonly camPos = new THREE.Vector3();
  private readonly camDir = new THREE.Vector3();
  private readonly boxGroup = new THREE.Group();
  private lastTick = 0;
  private selectedFine = 0;

  constructor(
    readonly stream: SogStreamScheduler,
    private readonly metaUrl: string,
    private readonly metresPerUnit: number,
    opts: FineStreamOptions,
    private readonly scene: THREE.Scene,
    private readonly mask: CoverageMask | null = null,
    splatRenderer: object | null = null,
  ) {
    this.opts = { ...DEFAULTS, ...stripUndefined(opts) };
    if (this.opts.exitM <= this.opts.enterM) this.opts.exitM = this.opts.enterM + 5;
    this.internals = stream as unknown as SchedulerInternals;
    this.boxGroup.name = "fine-stream-leaves";
    this.boxGroup.visible = this.opts.boxes;
    scene.add(this.boxGroup);

    // Until the leaf bounds are in, select nothing (the far room stays on the scene meshes).
    const loader = this.internals.loader;
    const stockSelect = loader.selectLod.bind(loader);
    loader.selectLod = async (request) => {
      if (!this.stock) return this.selection;
      const picked = await stockSelect(request);
      const keep = this.stockFilter?.();
      if (!keep) return picked;
      // Near-only stock mode (brush fallback): GSL's own levels, but only for the leaves the brush covers.
      const out: number[] = [];
      for (let i = 0; i + 1 < picked.length; i += 2) if (keep.has(picked[i])) out.push(picked[i], picked[i + 1]);
      return Uint32Array.from(out);
    };
    const load = loader.load.bind(loader);
    loader.load = async (url, count, signal) => {
      const file = this.internals.manifest?.urls.indexOf(url) ?? -1;
      const req: ChunkRequest = { url, file, level: this.fileLevel.get(file) ?? -1, startMs: performance.now() };
      this.requests.push(req);
      try {
        const out = await load(url, count, signal);
        req.outcome = signal.aborted ? "aborted" : "ok";
        return out;
      } catch (err) {
        req.outcome = signal.aborted ? "aborted" : "failed";
        throw err;
      } finally {
        req.endMs = performance.now();
      }
    };
    if (splatRenderer) installSplatScale(splatRenderer);
    this.animator = new FineAnimator(this.opts.anim, this.opts.pointScale, scene);
    this.setTreatment(this.opts.anim);
    void this.init();
  }

  private async init(): Promise<void> {
    const [meta] = await Promise.all([fetch(this.metaUrl).then((r) => r.json()), this.stream.initialized]);
    const manifest = this.internals.manifest;
    if (!manifest) throw new Error("fine stream: GSL manifest missing");
    // Leaf ids follow a preorder walk of the tree (GSL parseSogLodManifest); check against the packed index.
    const nodes: { bound: { min: number[]; max: number[] }; lods: Record<string, { file: number; count: number }>; region: number }[] = [];
    let regionCount = 0;
    const walk = (n: { lods?: unknown; children?: unknown[]; bound: unknown }, depth: number, region: number) => {
      if (depth === this.opts.regionDepth || (region < 0 && n.lods)) region = regionCount++;
      if (n.lods) nodes.push({ ...(n as Omit<(typeof nodes)[number], "region">), region });
      for (const c of (n.children ?? []) as (typeof n)[]) walk(c, depth + 1, region);
    };
    walk(meta.tree, 0, -1);
    const leafCount = manifest.leafOffsets.length - 1;
    if (nodes.length !== leafCount) throw new Error(`fine stream: ${nodes.length} leaves in JSON, ${leafCount} in GSL`);
    this.leaves = nodes.map((n, id) => {
      const ranges: Range[] = [];
      for (let i = manifest.leafOffsets[id]; i < manifest.leafOffsets[id + 1]; i++) {
        const o = i * 4;
        ranges.push({ leaf: id, level: manifest.lods[o], file: manifest.lods[o + 1], offset: manifest.lods[o + 2], count: manifest.lods[o + 3] });
        this.fileLevel.set(manifest.lods[o + 1], manifest.lods[o]);
      }
      const fine = ranges.find((r) => r.level === 0);
      const coarse = ranges.find((r) => r.file >= 0 && r.count > 0);
      if (!fine || fine.count !== n.lods["0"]?.count) throw new Error(`fine stream: leaf ${id} does not match the packed index`);
      const box = new THREE.Box3(new THREE.Vector3(...n.bound.min), new THREE.Vector3(...n.bound.max));
      const leaf: LeafInfo = {
        id,
        box,
        region: n.region,
        fine,
        ...(coarse && coarse !== fine && { coarse }),
        fineFile: fine.file,
        fineCount: fine.count,
        all: ranges,
        inside: false,
        distM: Infinity,
      };
      leaf.helper = new THREE.Box3Helper(box, LEVEL_OFF.clone());
      this.boxGroup.add(leaf.helper);
      return leaf;
    });
    if (this.opts.mode === "region") {
      this.opts.far = "none";
      this.pulse = new RegionPulse(this.leaves, this.metresPerUnit, this.scene, this.opts.exitM, this.opts.pulseMs / this.opts.animSpeed, this.opts.prefetchM, this.opts.build === "tess" ? this.opts.minBuildMs / this.opts.animSpeed : 0);
      // The triangles preset keeps its blue pulse; sparse to dense starts without the shimmer.
      this.pulse.shimmer = this.opts.preset === "triangles";
      this.internals.fadeDurationMs = 150 / this.opts.animSpeed;
    }
    this.setLodLists();
    if (this.mask) {
      const b = new THREE.Box3();
      for (const l of this.leaves) b.union(l.box);
      this.mask.min.set(b.min.x, b.min.z);
      this.mask.size.set(b.max.x - b.min.x, b.max.z - b.min.z);
    }
    this.ready = true;
    this.resolveReady();
  }

  /** Region mode: change the load-in speed live (pulse sweep, minimum build time, L0 fade). */
  setAnimSpeed(s: number): void {
    this.opts.animSpeed = s;
    if (!this.pulse) return;
    this.pulse.pulseMs = this.opts.pulseMs / s;
    this.setBuildEnabled(this.opts.build === "tess");
    this.internals.fadeDurationMs = 150 / s;
  }

  /** Region mode: whether the pulse waits for the triangle build (minBuildMs). */
  setBuildEnabled(on: boolean): void {
    this.opts.build = on ? "tess" : "none";
    if (this.pulse) {
      this.pulse.minBuildMs = on ? this.opts.minBuildMs / this.opts.animSpeed : 0;
      // The triangle layer sets pulse.coupled each frame while it is enabled.
      if (!on) this.pulse.coupled = null;
    }
  }

  /**
   * Stock mode: hand selection back to GSL (distance bands under the viewer's budget, every level),
   * as if this pilot weren't installed. The brush director (brushDirector.ts) uses it after the
   * opening brush reveal, and leaves it when frame rate can't hold.
   */
  stock = false;
  /** Stock mode: keep only these leaves of GSL's selection (null = all). Call refreshStock() when the set changes. */
  stockFilter: (() => Set<number>) | null = null;

  setStock(on: boolean): void {
    if (this.stock === on) return;
    this.stock = on;
    if (this.ready) {
      const before = new Map([...this.internals.lodLeaves].map(([id, e]) => [id, e.lods]));
      // Stock: every level, so GSL's ordinals resolve. GSL fills lodLeaves lazily, so build from our own ranges.
      if (on) for (const leaf of this.leaves) this.internals.lodLeaves.set(leaf.id, { id: leaf.id, lods: leaf.all });
      else this.setLodLists();
      // GSL re-resolves its last selection against these lists every frame: remap its ordinals to the same
      // ranges in the new lists (dropping any the new lists lack), so drawn leaves stay drawn and nothing throws.
      const old = this.internals.selection;
      const out: number[] = [];
      for (let i = 0; i + 1 < old.length; i += 2) {
        const range = before.get(old[i])?.[old[i + 1]];
        const ord = range ? (this.internals.lodLeaves.get(old[i])?.lods.indexOf(range) ?? -1) : -1;
        if (ord >= 0) out.push(old[i], ord);
      }
      this.internals.selection = Uint32Array.from(out);
    }
    this.selectionKey = "";
    this.internals.lastRequestedKey = "";
  }

  /** Stock mode: ask GSL to select again (the filter changed). */
  refreshStock(): void {
    this.internals.lastRequestedKey = "";
  }

  /** Every batch the stream holds (any level): reveals in stock mode cover them all. */
  allBatches(): object[] {
    const out: object[] = [];
    this.internals.chunks.forEach((c) => c.batch && out.push(c.batch));
    return out;
  }

  /** Another controller (fineTrail.ts) picks the L0 leaves instead of the radius / region logic. */
  selectionHook?: () => number[];
  /** ...and paints the floor coverage mask. */
  maskHook?: (mask: CoverageMask) => void;

  /** Leaf ids and bounds, once known. */
  leafBoxes(): { id: number; box: THREE.Box3 }[] {
    return this.leaves;
  }

  /** Current full-detail (L0) batches. */
  l0Batches(): object[] {
    const out: object[] = [];
    this.internals.chunks.forEach((c, file) => {
      if (c.batch && (this.fileLevel.get(file) ?? 0) === 0) out.push(c.batch);
    });
    return out;
  }

  /** Region mode only, once the leaves are known. */
  pulse?: RegionPulse;
  private resolveReady!: () => void;
  readonly whenReady = new Promise<void>((r) => (this.resolveReady = r));

  /**
   * What GSL believes each leaf's levels are. With only [L0], its cold-start
   * resolver (which first loads a leaf's coarsest level) loads L0 directly and
   * L1/L2 are never requested. Sparse mode adds the coarsest level: far leaves
   * draw it, and near leaves refine from it straight to L0 (L1 is skipped).
   */
  private setLodLists(): void {
    for (const leaf of this.leaves) {
      const lods = this.opts.far === "sparse" && leaf.coarse ? [leaf.coarse, leaf.fine] : [leaf.fine];
      this.internals.lodLeaves.set(leaf.id, { id: leaf.id, lods });
    }
  }

  private fineOrdinal(leaf: LeafInfo): number {
    return this.opts.far === "sparse" && leaf.coarse ? 1 : 0;
  }

  /** Switch the far field between nothing and the coarsest level. */
  setFar(far: "none" | "sparse"): void {
    this.opts.far = far;
    if (this.ready) this.setLodLists();
    this.selectionKey = "";
    this.invalidate();
  }

  /** Call every frame before the GSL update, with the walking camera. */
  update(camera: THREE.Camera, now: number): void {
    if (!this.ready) return;
    camera.getWorldPosition(this.camPos);
    this.stream.group.worldToLocal(this.camPos);
    camera.getWorldDirection(this.camDir);
    if (this.stock) {
      // GSL selects; only the floor paint (maskHook) still follows the brush.
      this.updateMask();
      return;
    }
    if (now - this.lastTick >= 50) {
      this.lastTick = now;
      this.select(now);
    }
    this.animate(now);
  }

  private readonly animator: FineAnimator;
  private replayUntil = 0;

  setTreatment(t: Treatment): void {
    this.opts.anim = t;
    this.animator.treatment = t;
    this.internals.fadeDurationMs = FADE_MS[t];
  }

  /** Drop the fine leaves for a moment, then load them again from cache, so the treatment replays. */
  replay(): void {
    this.replayUntil = performance.now() + Math.max(300, FADE_MS[this.opts.anim] + 250);
    this.animator.reset();
    this.invalidate();
  }

  private animate(now: number): void {
    if (this.pulse) {
      const pulse = this.pulse;
      pulse.exitM = this.opts.exitM;
      pulse.prefetchM = this.opts.prefetchM;
      pulse.update(this.camPos, this.camDir, now, (id) => this.internals.leaves.get(id)?.current?.range.level === 0);
      const l0: { batch: object; leafIds: number[] }[] = [];
      this.internals.chunks.forEach((chunk, file) => {
        if (chunk.batch && (this.fileLevel.get(file) ?? 0) === 0) l0.push({ batch: chunk.batch, leafIds: this.leaves.filter((l) => l.fine.file === file).map((l) => l.id) });
      });
      pulse.applyEdits(l0);
      this.updateMask();
      return;
    }
    const batches: { batch: object; level: number; boxes: THREE.Box3[] }[] = [];
    this.internals.chunks.forEach((chunk, file) => {
      if (!chunk.batch) return;
      const level = this.fileLevel.get(file) ?? 0;
      const boxes = this.leaves.filter((l) => (level === 0 ? l.fine.file : l.coarse?.file) === file).map((l) => l.box);
      batches.push({ batch: chunk.batch, level, boxes });
    });
    this.animator.update(batches, this.camPos, now);
  }

  private select(now: number): void {
    const { enterM, exitM, frontier, far, maxSplats } = this.opts;
    for (const leaf of this.leaves) {
      // Floor-plane distance: the visitor's eye height is fixed, so height doesn't decide what loads.
      const dx = Math.max(leaf.box.min.x - this.camPos.x, 0, this.camPos.x - leaf.box.max.x);
      const dz = Math.max(leaf.box.min.z - this.camPos.z, 0, this.camPos.z - leaf.box.max.z);
      leaf.distM = Math.hypot(dx, dz) * this.metresPerUnit;
      leaf.inside = leaf.distM <= (leaf.inside ? exitM : enterM);
    }
    const near = this.leaves.filter((l) => l.inside).sort((a, b) => a.distM - b.distM);
    const sel: number[] = [];
    const fine = new Set<number>();
    const pendingFiles = new Set<number>();
    let splats = 0;
    const external = this.selectionHook?.() ?? (this.pulse ? this.pulse.wanted(this.camPos) : null);
    if (external) {
      for (const id of external) {
        sel.push(id, this.fineOrdinal(this.leaves[id]));
        fine.add(id);
      }
    }
    for (const leaf of external || now < this.replayUntil ? [] : near) {
      if (splats + leaf.fineCount > maxSplats) continue;
      if (!this.fileReady(leaf.fineFile) && !this.drawsLevel(leaf, 0)) {
        // A new file: only `frontier` of them may be outstanding, so detail grows outwards.
        if (!pendingFiles.has(leaf.fineFile)) {
          if (pendingFiles.size >= frontier) continue;
          pendingFiles.add(leaf.fineFile);
        }
      }
      sel.push(leaf.id, this.fineOrdinal(leaf));
      fine.add(leaf.id);
      splats += leaf.fineCount;
    }
    if (far === "sparse") {
      for (const leaf of [...this.leaves].sort((a, b) => a.distM - b.distM)) {
        if (!fine.has(leaf.id) && leaf.coarse) sel.push(leaf.id, 0);
      }
    }
    this.selectedFine = fine.size;
    const key = sel.join(",");
    if (key !== this.selectionKey) {
      this.selectionKey = key;
      this.selection = Uint32Array.from(sel);
      // Make GSL ask again even though the camera may not have moved.
      this.internals.lastRequestedKey = "";
    }
    if (this.boxGroup.visible) this.colourBoxes(fine);
    this.updateMask();
  }

  private maskKey = "";

  /** Paint the XZ footprint of every leaf that currently draws splats (any level) into the coverage mask. */
  private updateMask(): void {
    const mask = this.mask;
    if (!mask) return;
    if (this.maskHook) {
      this.maskHook(mask);
      return;
    }
    const data = (mask.texture.image as { data: Uint8Array }).data;
    if (this.pulse) {
      const cov = this.pulse.coverage();
      if (cov.key === this.maskKey) return;
      this.maskKey = cov.key;
      for (let z = 0; z < MASK_RES; z++)
        for (let x = 0; x < MASK_RES; x++) {
          const wx = mask.min.x + ((x + 0.5) / MASK_RES) * mask.size.x;
          const wz = mask.min.y + ((z + 0.5) / MASK_RES) * mask.size.y;
          const o = (z * MASK_RES + x) * 4;
          data[o] = cov.shown(wx, wz) ? 255 : 0;
          data[o + 1] = cov.pulsing(wx, wz) ? 255 : 0;
        }
      mask.texture.needsUpdate = true;
      return;
    }
    const drawn = this.leaves.filter((l) => this.drawsLevel(l, 0));
    const key = drawn.map((l) => l.id).join(",");
    if (key === this.maskKey) return;
    this.maskKey = key;
    data.fill(0);
    const px = (v: number, min: number, size: number) => Math.round(((v - min) / size) * MASK_RES);
    for (const l of drawn) {
      const x0 = Math.max(0, px(l.box.min.x, mask.min.x, mask.size.x)), x1 = Math.min(MASK_RES, px(l.box.max.x, mask.min.x, mask.size.x));
      const z0 = Math.max(0, px(l.box.min.z, mask.min.y, mask.size.y)), z1 = Math.min(MASK_RES, px(l.box.max.z, mask.min.y, mask.size.y));
      for (let z = z0; z < z1; z++) data.fill(255, (z * MASK_RES + x0) * 4, (z * MASK_RES + x1) * 4);
    }
    mask.texture.needsUpdate = true;
  }

  private fileReady(file: number): boolean {
    return this.internals.chunks[file]?.data?.alive === true;
  }

  private drawsLevel(leaf: LeafInfo, level: number): boolean {
    const cur = this.internals.leaves.get(leaf.id)?.current;
    return !!cur && cur.range.level === level && cur.opacity > 0;
  }

  private drawsCoarse(leaf: LeafInfo): boolean {
    const cur = this.internals.leaves.get(leaf.id)?.current;
    return !!cur && cur.range.level > 0 && cur.opacity > 0;
  }

  private colourBoxes(fine: Set<number>): void {
    for (const leaf of this.leaves) {
      const c = (leaf.helper!.material as THREE.LineBasicMaterial).color;
      if (this.drawsLevel(leaf, 0)) c.copy(LEVEL_SHOWN);
      else if (fine.has(leaf.id)) c.copy(LEVEL_LOADING);
      else if (this.drawsCoarse(leaf)) c.copy(LEVEL_SPARSE);
      else c.copy(LEVEL_OFF);
    }
  }

  setBoxes(on: boolean): void {
    this.opts.boxes = on;
    this.boxGroup.visible = on;
  }

  /** Re-run the selection on the next frame (after a live option change). */
  invalidate(): void {
    this.lastTick = 0;
  }

  /** Change the radii live; keeps exit > enter. */
  setRadius(enterM: number): void {
    const gap = this.opts.exitM - this.opts.enterM;
    this.opts.enterM = Math.max(2, enterM);
    this.opts.exitM = this.opts.enterM + gap;
  }

  stats(): FineStreamStats {
    let drawingFine = 0;
    let drawingCoarse = 0;
    for (const leaf of this.leaves) {
      if (this.drawsLevel(leaf, 0)) drawingFine++;
      else if (this.drawsCoarse(leaf)) drawingCoarse++;
    }
    const chunks = this.internals.chunks;
    const done = this.requests.filter((r) => r.outcome === "ok" && r.endMs !== undefined).map((r) => r.endMs! - r.startMs);
    done.sort((a, b) => a - b);
    const s = this.stream.stats;
    return {
      enterM: this.opts.enterM,
      exitM: this.opts.exitM,
      far: this.opts.far,
      insideLeaves: this.leaves.filter((l) => l.inside).length,
      selectedFine: this.selectedFine,
      drawingFine,
      drawingCoarse,
      filesResident: chunks.filter((c) => c.data?.alive).length,
      filesLoading: chunks.filter((c) => c.controller).length,
      requests: this.requests.length,
      aborted: this.requests.filter((r) => r.outcome === "aborted").length,
      coarseRequests: this.requests.filter((r) => r.level > 0).length,
      downloadedMB: s.downloadedBytes / 1e6,
      visibleSplats: s.visibleSplats,
      medianChunkMs: done.length ? done[done.length >> 1] : null,
      anim: this.opts.anim,
    };
  }

  dispose(): void {
    this.boxGroup.removeFromParent();
  }
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** A small corner readout and keys: [ / ] radius, \ far mode, B leaf boxes. */
export function attachFineHud(fine: FineStream, ui: HTMLElement): () => void {
  const el = document.createElement("div");
  el.className = "fine-hud";
  el.style.cssText =
    "position:fixed;left:8px;top:8px;z-index:50;font:12px/1.4 ui-monospace,Consolas,monospace;" +
    "color:#e8e8e8;background:rgba(0,0,0,.6);padding:6px 8px;border-radius:4px;pointer-events:none;white-space:pre";
  ui.appendChild(el);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "[") fine.setRadius(fine.opts.enterM - 5);
    else if (e.key === "]") fine.setRadius(fine.opts.enterM + 5);
    else if (e.key === "\\") fine.setFar(fine.opts.far === "none" ? "sparse" : "none");
    else if (e.key === "b" || e.key === "B") fine.setBoxes(!fine.opts.boxes);
    else if (e.key === "n" || e.key === "N") fine.setTreatment(TREATMENTS[(TREATMENTS.indexOf(fine.opts.anim) + 1) % TREATMENTS.length]);
    else if (e.key === "r" || e.key === "R") fine.replay();
    else return;
    fine.invalidate();
  };
  window.addEventListener("keydown", onKey);
  const timer = window.setInterval(() => {
    const s = fine.stats();
    el.textContent =
      `fine radius  ${s.enterM} m in / ${s.exitM} m out   far: ${s.far}\n` +
      `leaves       ${s.drawingFine} L0 drawn, ${s.selectedFine} selected, ${s.insideLeaves} in radius` +
      (s.drawingCoarse ? `, ${s.drawingCoarse} sparse` : "") +
      `\nfiles        ${s.filesResident} resident, ${s.filesLoading} loading\n` +
      `requests     ${s.requests} (${s.aborted} cancelled, ${s.coarseRequests} L1/L2)   ${s.downloadedMB.toFixed(1)} MB\n` +
      `chunk ready  ${s.medianChunkMs === null ? "-" : `${Math.round(s.medianChunkMs)} ms median`}   splats ${(s.visibleSplats / 1e6).toFixed(2)}M\n` +
      (fine.pulse
        ? `region       ${fine.pulse.current} (${fine.pulse.phase(fine.pulse.current)}), ${fine.pulse.revealed.size} leaves revealed\n`
        : `load-in      ${s.anim}\n`) +
      `[ ] radius   \\ far sparse/none   N load-in   R replay   B leaf boxes`;
  }, 250);
  return () => {
    window.clearInterval(timer);
    window.removeEventListener("keydown", onKey);
    el.remove();
  };
}
