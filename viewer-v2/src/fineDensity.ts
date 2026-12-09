/**
 * Sparse-to-dense build (fine-streaming pilot, region mode, preset "density"): the space fills in
 * from the capture's own LoD levels along one moving front, so nothing on screen is invented.
 *
 *   dots (the coarse level, ~1M in the room, as tiny points)  ->  the mid level (~4M) as points
 *   ->  [optional: the mid level at full splat size]  ->  full detail (~17M, the fine stream)
 * Point counts rise 1M -> 4M -> 17M along the front; every point is a real splat centre.
 *
 * Each step is revealed behind a front: a circle centred a little ahead of where the visitor stood
 * and looked when the region activated, growing at `buildSpeedM` (the triangle preset's speed).
 * Step k starts `lag[k]` seconds after the previous one (and not before its level has loaded for the
 * region), so each density shows for a moment before the next replaces it. Fronts are cylinder SDF
 * edits: a level shows inside its own front and hides inside the next one; the dots hide inside the
 * first. The final (full-detail) front is RegionPulse's coupled pulse, so the floor reveal and the
 * dots' per-leaf fade follow it as before.
 */
import * as THREE from "three";
import { SplatEdit, SplatEditRgbaBlendMode, SplatEditSdf, SplatEditSdfType, type SogStreamScheduler } from "gaussian-splat-lite";
import type { RegionPulse } from "./finePulse";

const TALL = 50;

export interface DensityParams {
  /** Front speed over the floor, metres per second (divided by animSpeed into times). */
  buildSpeedM: number;
  /** The front starts this many seconds' travel ahead of the visitor, halved. */
  leadS: number;
  /** Seconds each step shows before the next: coarse -> mid, mid (or coarse) -> full. */
  lagMidS: number;
  lagFullS: number;
  /** Splat size of the denser point step (the mid level), 1 = full size. */
  pointScale: number;
  /** Add a step showing the mid level at full splat size before full detail. */
  useMid: boolean;
  animSpeed: number;
}

export const DENSITY_DEFAULTS: DensityParams = { buildSpeedM: 20, leadS: 0.6, lagMidS: 0.7, lagFullS: 0.7, pointScale: 0.1, useMid: false, animSpeed: 0.5 };

interface Range {
  leaf: number;
  level: number;
  file: number;
  offset: number;
  count: number;
}

/** The GSL internals a level layer drives (GSL 1.4.0, as in fineStream.ts). */
interface LayerInternals {
  loader: { selectLod(request: unknown): Promise<Uint32Array> };
  lastRequestedKey: string;
  /** GSL's last accepted [leaf, ordinal] pairs, re-resolved against lodLeaves every frame. */
  selection: Uint32Array;
  lodLeaves: Map<number, { id: number; lods: Range[] }>;
  manifest?: { leafOffsets: Uint32Array; lods: Float64Array };
  chunks: { batch?: THREE.Object3D & { edits: SplatEdit[] | null; updateVersion(o?: { sort?: boolean }): void } }[];
  leaves: Map<number, { current?: { range: Range } }>;
  fadeDurationMs: number;
}

/** One GSL stream showing one LoD level for a chosen set of leaves. level: "coarse" = the coarsest, else the exact level. */
export class LevelLayer {
  private selection = new Uint32Array(0);
  private key = "";
  ready = false;
  readonly internals: LayerInternals;
  private readonly ranges = new Map<number, Range>();

  constructor(
    readonly stream: SogStreamScheduler,
    level: "coarse" | number,
  ) {
    this.internals = stream as unknown as LayerInternals;
    this.internals.loader.selectLod = async () => this.selection;
    this.internals.fadeDurationMs = 0;
    void stream.initialized.then(() => {
      const m = this.internals.manifest!;
      for (let id = 0; id < m.leafOffsets.length - 1; id++) {
        let pick: Range | undefined;
        for (let i = m.leafOffsets[id]; i < m.leafOffsets[id + 1]; i++) {
          const o = i * 4;
          const r: Range = { leaf: id, level: m.lods[o], file: m.lods[o + 1], offset: m.lods[o + 2], count: m.lods[o + 3] };
          if (r.file < 0 || r.count <= 0) continue;
          if (level === "coarse" ? !pick || r.level > pick.level : r.level === level) pick = r;
        }
        if (pick) this.ranges.set(id, pick);
        this.internals.lodLeaves.set(id, { id, lods: pick ? [pick] : [] });
      }
      // Any selection GSL accepted before this layer took over indexes the old lists: drop it.
      this.internals.selection = new Uint32Array(0);
      this.internals.lastRequestedKey = "";
      this.ready = true;
    });
  }

  /** Show these leaves (others are released). */
  select(leaves: number[]): void {
    if (!this.ready) return;
    const sel: number[] = [];
    for (const id of leaves) if (this.ranges.has(id)) sel.push(id, 0);
    const key = sel.join(",");
    if (key === this.key) return;
    this.key = key;
    this.selection = Uint32Array.from(sel);
    this.internals.lastRequestedKey = "";
  }

  attached(leaf: number): boolean {
    const r = this.ranges.get(leaf);
    return !r || this.internals.leaves.get(leaf)?.current?.range === r;
  }

  /** Splat size factor (fineAnim's per-mesh scale). */
  scale = 1;

  batches(): (THREE.Object3D & { edits: SplatEdit[] | null })[] {
    const out = this.internals.chunks.map((c) => c.batch).filter((b): b is NonNullable<typeof b> => !!b);
    for (const b of out)
      if ((b.userData.fineScale ?? 1) !== this.scale) {
        b.userData.fineScale = this.scale;
        b.updateVersion({ sort: false });
      }
    return out;
  }
}

interface RegionState {
  activatedAt: number;
  q: THREE.Vector2;
  phase: string;
  t0: number;
  reach: number;
}

interface Fronts {
  /** performance.now() each step started, or 0. */
  start: number[];
  rings: SplatEditSdf[];
  reach: number;
}

export class DensityBuild {
  readonly params: DensityParams;
  private readonly fronts = new Map<number, Fronts>();
  private readonly holder = new THREE.Group();
  private readonly edits = new WeakMap<object, SplatEdit[]>();
  enabled = true;

  constructor(
    private readonly pulse: () => RegionPulse | undefined,
    private readonly coarse: LevelLayer,
    private readonly mid: LevelLayer | null,
    private readonly dots: { internals: { chunks: { batch?: THREE.Object3D & { edits: SplatEdit[] | null } }[] } } | null,
    private readonly metresPerUnit: number,
    scene: THREE.Scene,
    params: Partial<DensityParams> = {},
  ) {
    this.params = { ...DENSITY_DEFAULTS, ...params };
    this.holder.name = "fine-density-fronts";
    scene.add(this.holder);
  }

  private get v(): number {
    return (this.params.buildSpeedM * this.params.animSpeed) / this.metresPerUnit;
  }

  update(p: THREE.Vector3, now: number): void {
    const pulse = this.pulse();
    if (!pulse || !this.enabled) return;
    const P = this.params;
    const useMid = P.useMid && !!this.mid;
    this.coarse.scale = P.pointScale;
    const half = P.leadS / P.animSpeed / 2;
    const lagMid = useMid ? P.lagMidS / P.animSpeed : 0;
    const lagFull = P.lagFullS / P.animSpeed;
    // The full-detail front is the pulse, starting lagMid + lagFull after the coarse front.
    pulse.coupled = { v: this.v, half, lag: lagMid + lagFull };
    const active = (pulse as unknown as { active: Map<number, RegionState> }).active;

    // Region bookkeeping and coarse / mid fronts.
    for (const [id, f] of this.fronts) if (!active.has(id)) (f.rings.forEach((r) => r.removeFromParent()), this.fronts.delete(id));
    const coarseLeaves: number[] = [];
    const midLeaves: number[] = [];
    for (const [id, st] of active) {
      const leaves = pulse.regions[id];
      let f = this.fronts.get(id);
      if (!f || f.start.length === 0 || (f as Fronts & { at?: number }).at !== st.activatedAt) {
        f?.rings.forEach((r) => r.removeFromParent());
        const rings = [0, 1, 2].map(() => {
          const s = new SplatEditSdf({ type: SplatEditSdfType.CYLINDER, radius: 1e-4, opacity: 0 });
          s.position.set(st.q.x, p.y, st.q.y);
          s.scale.set(1, TALL, 1);
          this.holder.add(s);
          s.updateMatrixWorld(true);
          return s;
        });
        let reach = 0;
        const c = new THREE.Vector3();
        for (const leaf of leaves) {
          (pulse as unknown as { leaves: { box: THREE.Box3 }[] }).leaves[leaf].box.getCenter(c);
          reach = Math.max(reach, Math.hypot(c.x - st.q.x, c.z - st.q.y));
        }
        f = Object.assign({ start: [0, 0, 0], rings, reach: reach + 10 / this.metresPerUnit }, { at: st.activatedAt });
        this.fronts.set(id, f);
      }
      const shown = st.phase === "shown";
      if (!shown) {
        coarseLeaves.push(...leaves);
        if (useMid) midLeaves.push(...leaves);
      }
      // Step 0: coarse at activation + half, once its level is in.
      if (!f.start[0] && now >= st.activatedAt + half * 1000 && leaves.every((l) => this.coarse.attached(l))) f.start[0] = now;
      // Step 1: mid, lagMid later.
      if (useMid && f.start[0] && !f.start[1] && now >= f.start[0] + lagMid * 1000 && leaves.every((l) => this.mid!.attached(l))) f.start[1] = now;
      // Step 2: full detail = the pulse's front.
      f.start[2] = st.phase === "loading" ? 0 : st.t0;
      for (let k = 0; k < 3; k++) {
        const r = shown ? f.reach : f.start[k] ? Math.min(f.reach, (this.v * (now - f.start[k])) / 1000) : 1e-4;
        f.rings[k].radius = Math.max(1e-4, r);
        f.rings[k].updateMatrixWorld(true);
      }
    }
    this.coarse.select(coarseLeaves);
    this.mid?.select(midLeaves);

    const rings = (k: number) => [...this.fronts.values()].filter((f) => f.start[k] || f.rings[k].radius > 1e-3).map((f) => f.rings[k]);
    const next = (k: number) => (k === 0 ? (useMid ? 1 : 2) : 2);
    this.applyLevel(this.coarse.batches(), rings(0), rings(next(0)));
    if (this.mid) this.applyLevel(useMid ? this.mid.batches() : [], rings(1), rings(2));
    // Dots vanish inside the coarse front.
    if (this.dots) for (const b of this.dots.internals.chunks.map((c) => c.batch).filter(Boolean)) this.setEdits(b!, [], rings(0));
  }

  /** Show inside `showIn` (if given), hide inside `hideIn`. */
  private applyLevel(batches: (THREE.Object3D & { edits: SplatEdit[] | null })[], showIn: SplatEditSdf[], hideIn: SplatEditSdf[]): void {
    for (const b of batches) this.setEdits(b, showIn.length ? showIn : [this.nothing()], hideIn);
  }

  private setEdits(batch: THREE.Object3D & { edits: SplatEdit[] | null }, showIn: SplatEditSdf[], hideIn: SplatEditSdf[]): void {
    let e = this.edits.get(batch);
    if (!e) {
      e = [
        new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, invert: true, softEdge: 0.05 }),
        new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, invert: false, softEdge: 0.05 }),
      ];
      this.edits.set(batch, e);
    }
    e[0].sdfs = showIn;
    e[1].sdfs = hideIn;
    const list = [...(showIn.length ? [e[0]] : []), ...(hideIn.length ? [e[1]] : [])];
    batch.edits = list.length ? list : null;
  }

  private nothingSdf?: SplatEditSdf;
  private nothing(): SplatEditSdf {
    if (!this.nothingSdf) {
      this.nothingSdf = new SplatEditSdf({ type: SplatEditSdfType.SPHERE, radius: 1e-4, opacity: 0 });
      this.nothingSdf.position.set(1e6, 1e6, 1e6);
      this.holder.add(this.nothingSdf);
      this.nothingSdf.updateMatrixWorld(true);
    }
    return this.nothingSdf;
  }
}
