/**
 * Region loading with a pulse reveal, over a field of sparse dots (fine-streaming pilot).
 *
 * Regions: the leaves are grouped by a subtree depth of the LoD tree (depth 3 = 8 regions of 8
 * leaves for the Oculus). The visitor is in the region of the tightest leaf whose floor footprint
 * contains them (else the nearest leaf). That region's leaves load at L0. A region the visitor has
 * left stays loaded until they are `exitM` metres from all of its leaves.
 *
 * Pulse: a region's L0 stays hidden until every one of its leaves has arrived; then a ring expands
 * over the floor from the visitor (an infinitely tall cylinder SDF), revealing L0 inside it. Each
 * leaf the ring reaches counts as revealed: its dots fade out and its floor appears.
 *
 * Dots: a second GSL stream draws every unrevealed leaf at its coarsest level with splats shrunk to
 * `dotScale` (and dimmed), so unloaded space reads as sparse dots.
 *
 * L0 visibility per chunk batch is a SplatEdit: alpha is zeroed outside the union of the revealed
 * leaves' boxes and the active pulse rings. Batches whose drawn leaves are all revealed and not
 * pulsing carry no edit.
 */
import * as THREE from "three";
import { SplatEdit, SplatEditRgbaBlendMode, SplatEditSdf, SplatEditSdfType, type SogStreamScheduler } from "gaussian-splat-lite";
import { pulseFx } from "./gsl";

/** How long the ring takes to sweep a region. */
export const PULSE_MS = 600;
/** Shimmer band width at the ring's edge, metres. */
const SHIMMER_M = 1.5;
/** Shimmer tint, multiplied into the splats' colour inside the band (an inverse ring cancels it behind the band). */
const SHIMMER = { r: 0.25, g: 0.6, b: 1.8 };
/** SDFs are full height: half-height in world units. */
const TALL = 50;
const easeOut = (u: number) => 1 - (1 - u) ** 3;
/** Multiply-mode colours: GSL multiplies rgb by the given value. */
const tint = (k: number) => ({ r: 1 + (SHIMMER.r - 1) * k, g: 1 + (SHIMMER.g - 1) * k, b: 1 + (SHIMMER.b - 1) * k });
const inverseTint = (k: number) => {
  const t = tint(k);
  return { r: 1 / t.r, g: 1 / t.g, b: 1 / t.b };
};

export interface PulseLeaf {
  id: number;
  box: THREE.Box3;
  region: number;
}

interface Batch extends THREE.Object3D {
  edits: SplatEdit[] | null;
  opacity: number;
  updateVersion(o?: { sort?: boolean }): void;
}

interface RegionState {
  id: number;
  /** Coupled build: the build front's centre, a little ahead of where the visitor stood and looked at activation. */
  q: THREE.Vector2;
  /** performance.now() when the region became active (the tessellation build times from it). */
  activatedAt: number;
  durationMs: number;
  phase: "loading" | "pulsing" | "shown";
  t0: number;
  centre: THREE.Vector2;
  reach: number;
  ring?: SplatEditSdf;
  glowOuter?: SplatEditSdf;
  glowInner?: SplatEditSdf;
}

/** Floor-plane distance (world units) from a point to a box. */
function xzDist(box: THREE.Box3, x: number, z: number): number {
  return Math.hypot(Math.max(box.min.x - x, 0, x - box.max.x), Math.max(box.min.z - z, 0, z - box.max.z));
}

export class RegionPulse {
  readonly revealed = new Set<number>();
  readonly regions: number[][] = [];
  current = -1;
  private readonly active = new Map<number, RegionState>();
  private readonly holder = new THREE.Group();
  private readonly boxSdf = new Map<number, SplatEditSdf>();
  private readonly batchState = new WeakMap<object, { edit: SplatEdit; glowA: SplatEdit; glowB: SplatEdit; key: string }>();

  constructor(
    private readonly leaves: PulseLeaf[],
    private readonly metresPerUnit: number,
    scene: THREE.Scene,
    public exitM: number,
    public pulseMs = PULSE_MS,
    public prefetchM = 8,
    /** The pulse waits at least this long after a region activates (time for the triangle build). */
    public minBuildMs = 0,
  ) {
    for (const l of leaves) (this.regions[l.region] ??= []).push(l.id);
    this.holder.name = "fine-pulse-sdfs";
    scene.add(this.holder);
  }

  /**
   * Coupled to the triangle build (fineTess.ts): the splat front is the same circle the triangles
   * grow along, centred `v * half` ahead of the visitor's view at activation and growing at `v`;
   * triangles reach a point at activation + half + |x - q| / v, splats `lag` seconds later (and not
   * before the region's detail has loaded). v in world units per second, half and lag in seconds.
   */
  coupled: { v: number; half: number; lag: number } | null = null;

  /** Blue shimmer on the reveal edge (splats, floor and grid). */
  shimmer = true;

  regionOfLeaf(leaf: number): number {
    return this.leaves[leaf]?.region ?? -1;
  }

  /** Forget every region, so the current ones load in again (from cache) and their build and pulse replay. */
  replay(): void {
    for (const st of this.active.values()) for (const sdf of [st.ring, st.glowOuter, st.glowInner]) sdf?.removeFromParent();
    this.active.clear();
    this.revealed.clear();
  }

  /** The region of the tightest leaf whose floor footprint holds the point, else the nearest leaf's. */
  regionAt(p: THREE.Vector3): number {
    let best = -1;
    let bestArea = Infinity;
    let near = -1;
    let nearD = Infinity;
    for (const l of this.leaves) {
      const d = xzDist(l.box, p.x, p.z);
      if (d === 0) {
        const area = (l.box.max.x - l.box.min.x) * (l.box.max.z - l.box.min.z);
        if (area < bestArea) (bestArea = area), (best = l.region);
      } else if (d < nearD) (nearD = d), (near = l.region);
    }
    return best >= 0 ? best : near;
  }

  /** Regions under the visitor and under points on two rings around them (radius r and r/2, metres). */
  regionsNear(p: THREE.Vector3, rM: number): Set<number> {
    const out = new Set<number>([this.regionAt(p)]);
    const q = new THREE.Vector3();
    for (const f of [0.5, 1])
      for (let i = 0; i < 12; i++) {
        const a = (i / 12) * Math.PI * 2;
        const r = (rM * f) / this.metresPerUnit;
        out.add(this.regionAt(q.set(p.x + Math.cos(a) * r, p.y, p.z + Math.sin(a) * r)));
      }
    out.delete(-1);
    return out;
  }



  /** Leaves to load at L0: every leaf of every active region, current region first, nearest first. */
  wanted(p: THREE.Vector3): number[] {
    const ids: number[] = [];
    const order = [...this.active.keys()].sort((a, b) => (a === this.current ? -1 : b === this.current ? 1 : 0));
    for (const r of order) {
      const leaves = [...this.regions[r]].sort((a, b) => xzDist(this.leaves[a].box, p.x, p.z) - xzDist(this.leaves[b].box, p.x, p.z));
      ids.push(...leaves);
    }
    return ids;
  }

  phase(region: number): string {
    return this.active.get(region)?.phase ?? "-";
  }

  /** Every frame: track the visitor's region, start pulses when a region is fully loaded, advance them. */
  update(p: THREE.Vector3, dir: THREE.Vector3, now: number, attached: (leaf: number) => boolean): void {
    const cp = this.coupled;
    const fl = Math.hypot(dir.x, dir.z) || 1;
    const cur = this.regionAt(p);
    this.current = cur;
    // Look ahead: any region found within prefetchM of the visitor starts loading (and pulses when
    // ready), so the next area is there before they reach it. Regions stay until no longer found
    // within prefetchM + exitM.
    const near = this.regionsNear(p, this.prefetchM);
    const keep = this.regionsNear(p, this.prefetchM + this.exitM);
    for (const r of [cur, ...near])
      if (r >= 0 && !this.active.has(r)) {
        const ahead = cp ? cp.v * cp.half : 0;
        const q = new THREE.Vector2(p.x + (dir.x / fl) * ahead, p.z + (dir.z / fl) * ahead);
        this.active.set(r, { id: r, q, activatedAt: now, durationMs: 0, phase: "loading", t0: 0, centre: new THREE.Vector2(), reach: 0 });
      }
    for (const [id, st] of this.active) {
      if (id === cur || keep.has(id)) continue;
      this.active.delete(id);
      st.ring?.removeFromParent();
      for (const leaf of this.regions[id]) this.revealed.delete(leaf);
    }
    pulseFx.active.value = 0;
    for (const st of this.active.values()) {
      const leaves = this.regions[st.id];
      const due = cp ? now - st.activatedAt >= (cp.half + cp.lag) * 1000 : now - st.activatedAt >= this.minBuildMs;
      if (st.phase === "loading" && due && leaves.every(attached)) {
        st.phase = "pulsing";
        st.t0 = now;
        if (cp) st.centre.copy(st.q);
        else st.centre.set(p.x, p.z);
        // Reach: the farthest leaf centre plus 10 m, so the ring clears the region's walls.
        st.reach = 0;
        const c = new THREE.Vector3();
        for (const id of leaves) {
          this.leaves[id].box.getCenter(c);
          st.reach = Math.max(st.reach, Math.hypot(c.x - st.centre.x, c.z - st.centre.y));
        }
        st.reach += 10 / this.metresPerUnit;
        st.durationMs = cp ? (st.reach / cp.v) * 1000 : this.pulseMs;
        st.ring = new SplatEditSdf({ type: SplatEditSdfType.CYLINDER, radius: 0, opacity: 0 });
        st.ring.position.set(st.centre.x, p.y, st.centre.y);
        st.ring.scale.set(1, TALL, 1);
        this.holder.add(st.ring);
        // Shimmer: add blue inside the ring, take it away again inside a slightly smaller ring.
        st.glowOuter = new SplatEditSdf({ type: SplatEditSdfType.CYLINDER, radius: 0, color: tint(1) });
        st.glowInner = new SplatEditSdf({ type: SplatEditSdfType.CYLINDER, radius: 0, color: inverseTint(1) });
        for (const g of [st.glowOuter, st.glowInner]) {
          g.position.copy(st.ring.position);
          g.scale.set(1, TALL, 1);
          this.holder.add(g);
        }
      }
      if (st.phase !== "pulsing") continue;
      const u = Math.min(1, (now - st.t0) / st.durationMs);
      // Coupled: grow at the triangles' speed (linear), so splats trail the triangle front by `lag`.
      const r = cp ? st.reach * u : st.reach * (0.25 * easeOut(u) + 0.75 * u);
      st.ring!.radius = Math.max(1e-4, r);
      st.ring!.updateMatrixWorld(true);
      const w = SHIMMER_M / this.metresPerUnit;
      const flicker = 0.75 + 0.25 * Math.sin(now / 23) * Math.sin(now / 41);
      st.glowOuter!.radius = Math.max(1e-4, r);
      st.glowInner!.radius = Math.max(1e-4, r - w);
      st.glowOuter!.color = tint(flicker);
      st.glowInner!.color = inverseTint(flicker);
      st.glowOuter!.updateMatrixWorld(true);
      st.glowInner!.updateMatrixWorld(true);
      pulseFx.centre.value.set(st.centre.x, st.centre.y);
      pulseFx.radius.value = r;
      pulseFx.width.value = w;
      pulseFx.active.value = this.shimmer ? 1 : 0;
      // A leaf counts as reached when the ring passes its footprint centre (leaf boxes overlap a lot).
      const c = new THREE.Vector3();
      for (const id of leaves) {
        this.leaves[id].box.getCenter(c);
        if (Math.hypot(c.x - st.centre.x, c.z - st.centre.y) <= r) this.revealed.add(id);
      }
      if (u >= 1) {
        st.phase = "shown";
        for (const id of leaves) this.revealed.add(id);
        for (const sdf of [st.ring, st.glowOuter, st.glowInner]) sdf?.removeFromParent();
        st.ring = st.glowOuter = st.glowInner = undefined;
      }
    }
  }

  /** Hide each L0 batch outside the revealed boxes and the active rings. `leafIds`: the leaves the batch serves. */
  applyEdits(batches: { batch: object; leafIds: number[] }[]): void {
    for (const { batch: b, leafIds } of batches) {
      const batch = b as Batch;
      const rings: SplatEditSdf[] = [];
      const glowOut: SplatEditSdf[] = [];
      const glowIn: SplatEditSdf[] = [];
      for (const st of this.active.values())
        if (st.ring && leafIds.some((id) => this.leaves[id].region === st.id)) {
          rings.push(st.ring);
          if (this.shimmer) {
            glowOut.push(st.glowOuter!);
            glowIn.push(st.glowInner!);
          }
        }
      // Boxes only for leaves of finished regions: during a pulse the ring alone decides.
      const shownHere = leafIds.filter((id) => this.active.get(this.leaves[id].region)?.phase === "shown");
      const activeHere = leafIds.filter((id) => this.active.has(this.leaves[id].region));
      const allRevealed = activeHere.every((id) => this.active.get(this.leaves[id].region)?.phase === "shown");
      const prev = this.batchState.get(batch);
      if (allRevealed && rings.length === 0) {
        if (prev) {
          batch.edits = null;
          this.batchState.delete(batch);
        }
        continue;
      }
      const key = shownHere.join(",") + "|" + rings.map((r) => r.id).join(",") + (this.shimmer ? "|s" : "");
      if (prev && prev.key === key) continue;
      const sdfs = [...shownHere.map((id) => this.box(id)), ...rings];
      // An empty union would show everything: hide with a zero-size box far away instead.
      if (sdfs.length === 0) sdfs.push(this.nothing());
      const st0 = prev ?? {
        edit: new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, invert: true, softEdge: 0.05 }),
        glowA: new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, softEdge: 0.08 }),
        glowB: new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, softEdge: 0.08 }),
        key,
      };
      st0.edit.sdfs = sdfs;
      st0.glowA.sdfs = glowOut;
      st0.glowB.sdfs = glowIn;
      st0.key = key;
      batch.edits = glowOut.length ? [st0.edit, st0.glowA, st0.glowB] : [st0.edit];
      this.batchState.set(batch, st0);
    }
  }

  /** Coverage mask channels: finished regions (red) and regions being revealed (green, the ring decides in the shader). */
  coverage(): { key: string; shown: (x: number, z: number) => boolean; pulsing: (x: number, z: number) => boolean } {
    const shown: THREE.Box3[] = [];
    const pulsing: THREE.Box3[] = [];
    let key = "";
    for (const st of this.active.values()) {
      const boxes = this.regions[st.id].map((id) => this.leaves[id].box);
      if (st.phase === "shown") (shown.push(...boxes), (key += `s${st.id};`));
      else if (st.phase === "pulsing") (pulsing.push(...boxes), (key += `p${st.id};`));
    }
    const inside = (b: THREE.Box3, x: number, z: number) => x >= b.min.x && x <= b.max.x && z >= b.min.z && z <= b.max.z;
    return { key, shown: (x, z) => shown.some((b) => inside(b, x, z)), pulsing: (x, z) => pulsing.some((b) => inside(b, x, z)) };
  }

  private box(id: number): SplatEditSdf {
    let sdf = this.boxSdf.get(id);
    if (!sdf) {
      const b = this.leaves[id].box;
      sdf = new SplatEditSdf({ type: SplatEditSdfType.BOX, radius: 0, opacity: 0 });
      b.getCenter(sdf.position);
      sdf.scale.set((b.max.x - b.min.x) / 2, TALL, (b.max.z - b.min.z) / 2);
      this.holder.add(sdf);
      sdf.updateMatrixWorld(true);
      this.boxSdf.set(id, sdf);
    }
    return sdf;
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

/** The GSL internals the dots layer drives (GSL 1.4.0, as in fineStream.ts). */
interface DotsInternals {
  loader: { selectLod(request: unknown): Promise<Uint32Array> };
  lastRequestedKey: string;
  /** GSL's last accepted [leaf, ordinal] pairs, re-resolved against lodLeaves every frame. */
  selection: Uint32Array;
  lodLeaves: Map<number, { id: number; lods: object[] }>;
  manifest?: { leafOffsets: Uint32Array; lods: Float64Array };
  chunks: { batch?: object }[];
  fadeDurationMs: number;
}

/** Every unrevealed leaf at its coarsest level, drawn as small dim dots. */
export class DotsLayer {
  private selection = new Uint32Array(0);
  private key = "";
  private ready = false;
  private readonly internals: DotsInternals;
  private leafCount = 0;

  constructor(
    readonly stream: SogStreamScheduler,
    private readonly pulse: () => { revealed: Set<number> } | undefined,
    public dotScale: number,
    public dotOpacity: number,
    animSpeed = 1,
  ) {
    this.internals = stream as unknown as DotsInternals;
    this.internals.loader.selectLod = async () => this.selection;
    this.internals.fadeDurationMs = 350 / animSpeed;
    void stream.initialized.then(() => {
      const m = this.internals.manifest!;
      this.leafCount = m.leafOffsets.length - 1;
      for (let id = 0; id < this.leafCount; id++) {
        let coarse: { leaf: number; level: number; file: number; offset: number; count: number } | undefined;
        for (let i = m.leafOffsets[id]; i < m.leafOffsets[id + 1]; i++) {
          const o = i * 4;
          if (m.lods[o + 1] >= 0 && m.lods[o + 3] > 0 && (!coarse || m.lods[o] > coarse.level))
            coarse = { leaf: id, level: m.lods[o], file: m.lods[o + 1], offset: m.lods[o + 2], count: m.lods[o + 3] };
        }
        this.internals.lodLeaves.set(id, { id, lods: coarse ? [coarse] : [] });
      }
      // Any selection GSL accepted before this layer took over indexes the old lists: drop it.
      this.internals.selection = new Uint32Array(0);
      this.internals.lastRequestedKey = "";
      this.ready = true;
    });
  }

  setAnimSpeed(s: number): void {
    this.internals.fadeDurationMs = 350 / s;
  }

  /** Off: select nothing, so GSL releases the dots (brush director's full-room mode). */
  enabled = true;

  update(): void {
    const pulse = this.pulse();
    if (!this.ready || !pulse) return;
    const sel: number[] = [];
    if (this.enabled)
      for (let id = 0; id < this.leafCount; id++) if (!pulse.revealed.has(id) && this.internals.lodLeaves.get(id)!.lods.length) sel.push(id, 0);
    const key = sel.join(",");
    if (key !== this.key) {
      this.key = key;
      this.selection = Uint32Array.from(sel);
      this.internals.lastRequestedKey = "";
    }
    for (const chunk of this.internals.chunks) {
      const batch = chunk.batch as Batch | undefined;
      if (!batch) continue;
      if (batch.userData.fineScale !== this.dotScale) {
        batch.userData.fineScale = this.dotScale;
        batch.updateVersion({ sort: false });
      }
      if (batch.opacity !== this.dotOpacity) batch.opacity = this.dotOpacity;
    }
  }
}
