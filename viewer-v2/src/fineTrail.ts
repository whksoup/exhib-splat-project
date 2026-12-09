/**
 * Brush (fine-streaming pilot, preset "radial"): the visitor is a brush. Space within the brush's
 * radius is painted (sparse to dense: dots -> mid-level points -> full detail, with a soft edge), and
 * the painted strokes stay while the brush is near them, then fade back to dots once the visitor has
 * been away from them for `delayS` (fadeMode "cover"; "age" = the older radial trail, fading by time
 * since a stroke was laid). The brush centre sits `forwardM` ahead along the view, so painting leads
 * the visitor. Chunk arrivals fade in (`fadeInMs`) so data loading never pops a block into view.
 *
 * Circles on the floor: one at the visitor, and one per trail sample dropped every `spacingM` along
 * their path. A sample keeps full size for `delayS`, then shrinks to nothing over `fadeS`. Each
 * circle has two radii: full detail (L0) inside `fullM`, the mid level as points inside `pointsM`.
 *
 *   inside a full circle  -> full detail (the fine stream)
 *   inside a points circle -> mid level (L1) as small points
 *   elsewhere              -> the coarse dots
 *
 * Reveals are cylinder SDF edits (one per circle, union): L0 shows inside the full circles; L1 shows
 * inside the points circles and hides inside the full ones; dots hide inside the points circles. The
 * floor shows inside the full circles (coverage mask). Loading follows the same circles: a leaf is
 * selected while it is within a circle's radius, plus `lookAheadM` for the visitor's own circle, so
 * data is resident before the circle reaches it; leaves the trail has left are dropped and GSL frees
 * them after its cooldown (returning within it costs no download).
 */
import * as THREE from "three";
import { SplatEdit, SplatEditRgbaBlendMode, SplatEditSdf, SplatEditSdfType } from "gaussian-splat-lite";
import type { CoverageMask } from "./gsl";
import type { LevelLayer } from "./fineDensity";

const TALL = 50;
const MASK_RES = 256;

export interface TrailParams {
  fullM: number;
  pointsM: number;
  lookAheadM: number;
  delayS: number;
  fadeS: number;
  spacingM: number;
  pointScale: number;
  /** Soft edge of the reveals, metres. */
  softM: number;
  maxSamples: number;
  /** Brush centre ahead of the visitor along the view, metres. */
  forwardM: number;
  /** "cover": a stroke fades only after the brush has left it for delayS; "age": by time since laid. */
  fadeMode: "cover" | "age";
  /** Chunk arrivals fade in over this long, ms (full detail and points). */
  fadeInMs: number;
}

export const TRAIL_DEFAULTS: TrailParams = {
  fullM: 8,
  pointsM: 18,
  lookAheadM: 10,
  delayS: 8,
  fadeS: 5,
  spacingM: 1.5,
  pointScale: 0.1,
  softM: 2.5,
  maxSamples: 64,
  forwardM: 2,
  fadeMode: "cover",
  fadeInMs: 500,
};

interface Sample {
  x: number;
  z: number;
  t: number;
  /** Last time the brush covered this stroke. */
  covered: number;
}

type Batch = THREE.Object3D & { edits: SplatEdit[] | null };

function xzDist(box: THREE.Box3, x: number, z: number): number {
  return Math.hypot(Math.max(box.min.x - x, 0, x - box.max.x), Math.max(box.min.z - z, 0, z - box.max.z));
}

export class TrailBuild {
  readonly params: TrailParams;
  private samples: Sample[] = [];
  private readonly holder = new THREE.Group();
  private readonly fullPool: SplatEditSdf[] = [];
  private readonly pointsPool: SplatEditSdf[] = [];
  private fullSdfs: SplatEditSdf[] = [];
  private pointsSdfs: SplatEditSdf[] = [];
  private readonly edits = new WeakMap<object, SplatEdit[]>();
  private circles: { x: number; z: number; full: number; points: number; current: boolean }[] = [];
  private lastMask = 0;
  /** Set by the host: apply the fade-in to the full-detail stream. */
  fineFade?: (ms: number) => void;
  /**
   * Brush director (brushDirector.ts): radii (metres) for the visitor's own circle in place of
   * fullM / pointsM, while the space grows out to the whole room or shrinks back to the brush.
   * While set, the points layer keeps its selection (a growing circle would request L1 everywhere).
   */
  override: { fullM: number; pointsM: number } | null = null;
  /** Reveal full detail on these batches instead of the L0 ones (the fine stream in stock mode draws every level). */
  revealBatches: (() => object[]) | null = null;
  /** Full-room mode: no reveals anywhere, the floor solid, nothing selected by the brush. */
  off = false;
  /** No mid-level points (brush fallback: GSL's own levels inside the circle, void outside). */
  pointsOff = false;

  constructor(
    private readonly leaves: () => { id: number; box: THREE.Box3 }[],
    private readonly l0Batches: () => object[],
    private readonly points: LevelLayer,
    private readonly dots: { internals: { chunks: { batch?: Batch }[] } } | null,
    private readonly metresPerUnit: number,
    scene: THREE.Scene,
    params: Partial<TrailParams> = {},
  ) {
    this.params = { ...TRAIL_DEFAULTS, ...params };
    this.holder.name = "fine-trail-sdfs";
    scene.add(this.holder);
  }

  get sampleCount(): number {
    return this.samples.length;
  }

  /** Every frame, before the fine stream selects. */
  update(eye: THREE.Vector3, dir: THREE.Vector3, now: number): void {
    if (this.off) return;
    const P = this.params;
    const u = 1 / this.metresPerUnit;
    // The brush centre, a little ahead of the visitor.
    const fl = Math.hypot(dir.x, dir.z) || 1;
    const p = new THREE.Vector3(eye.x + (dir.x / fl) * P.forwardM * u, eye.y, eye.z + (dir.z / fl) * P.forwardM * u);
    // Strokes: the brush refreshes every stroke it covers, and lays a new one where none is close.
    const reach = P.fullM * u;
    let near = false;
    for (const s of this.samples) {
      const d = Math.hypot(p.x - s.x, p.z - s.z);
      if (d <= reach) s.covered = now;
      if (d < P.spacingM * u) near = true;
    }
    if (!near) this.samples.push({ x: p.x, z: p.z, t: now, covered: now });
    const born = (s: Sample) => (P.fadeMode === "cover" ? s.covered : s.t);
    const life = (P.delayS + P.fadeS) * 1000;
    this.samples = this.samples.filter((s) => now - born(s) < life);
    if (this.samples.length > P.maxSamples) this.samples = this.samples.sort((a, b) => born(a) - born(b)).slice(-P.maxSamples);
    const k = (s: Sample) => {
      const age = (now - born(s)) / 1000;
      const x = THREE.MathUtils.clamp((age - P.delayS) / Math.max(1e-3, P.fadeS), 0, 1);
      return 1 - x * x * (3 - 2 * x);
    };
    const own = this.override ?? P;
    this.circles = [
      { x: p.x, z: p.z, full: own.fullM * u, points: own.pointsM * u, current: true },
      ...this.samples.map((s) => ({ x: s.x, z: s.z, full: P.fullM * u * k(s), points: P.pointsM * u * k(s), current: false })),
    ].filter((c) => c.points > 1e-3);

    // SDFs, one per circle per radius.
    this.fullSdfs = this.circles.map((c, i) => this.place(this.fullPool, i, c.x, p.y, c.z, c.full));
    this.pointsSdfs = this.circles.map((c, i) => this.place(this.pointsPool, i, c.x, p.y, c.z, c.points));
    for (let i = this.circles.length; i < this.fullPool.length; i++) this.fullPool[i].visible = false;

    // Loading: the points level for the outer circles, look-ahead on the visitor's own.
    this.points.scale = P.pointScale;
    this.points.internals.fadeDurationMs = P.fadeInMs;
    this.fineFade?.(P.fadeInMs);
    if (this.pointsOff) this.points.select([]);
    else if (!this.override) this.points.select(this.wanted((c) => c.points + (c.current ? P.lookAheadM * u : 0)));

    // Reveals.
    for (const b of (this.revealBatches ?? this.l0Batches)()) this.setEdits(b as Batch, this.fullSdfs, []);
    for (const b of this.points.batches()) this.setEdits(b, this.pointsSdfs, this.fullSdfs);
    if (this.dots) for (const c of this.dots.internals.chunks) if (c.batch) this.setEdits(c.batch, null, this.pointsSdfs);
  }

  /** Full-room mode on: clear every reveal (all drawn), release the points, paint the floor solid. */
  setOff(on: boolean, mask: CoverageMask | null, fineBatches: object[]): void {
    this.off = on;
    if (!on) return;
    for (const b of fineBatches) (b as Batch).edits = null;
    for (const b of this.points.batches()) b.edits = null;
    this.points.select([]);
    for (const s of [...this.fullPool, ...this.pointsPool]) s.visible = false;
    this.circles = [];
    if (mask) {
      const data = (mask.texture.image as { data: Uint8Array }).data;
      for (let i = 0; i < data.length; i += 4) (data[i] = 255), (data[i + 1] = 0), (data[i + 2] = 255);
      mask.texture.needsUpdate = true;
    }
  }

  /** L0 leaves for the fine stream: within a full circle (plus look-ahead on the visitor's), nearest first. */
  wantedFull(): number[] {
    return this.wanted((c) => c.full + (c.current ? this.params.lookAheadM / this.metresPerUnit : 0));
  }

  private wanted(radius: (c: (typeof this.circles)[number]) => number): number[] {
    const cur = this.circles[0];
    if (!cur) return [];
    const out: { id: number; d: number }[] = [];
    for (const leaf of this.leaves()) {
      if (this.circles.some((c) => xzDist(leaf.box, c.x, c.z) <= radius(c))) out.push({ id: leaf.id, d: xzDist(leaf.box, cur.x, cur.z) });
    }
    return out.sort((a, b) => a.d - b.d).map((o) => o.id);
  }

  /**
   * Floor paint, 20 Hz: red = full-detail paint, blue = points paint, each soft-edged over softM
   * (max over circles). The floor shader dissolves between solid, dense dots and sparse dots on these.
   */
  paintMask(mask: CoverageMask): void {
    if (this.off) return;
    const now = performance.now();
    if (now - this.lastMask < 50) return;
    this.lastMask = now;
    const data = (mask.texture.image as { data: Uint8Array }).data;
    for (let i = 0; i < data.length; i += 4) (data[i] = 0), (data[i + 1] = 0), (data[i + 2] = 0);
    const soft = Math.max(1e-4, this.params.softM / this.metresPerUnit);
    const sx = MASK_RES / mask.size.x, sz = MASK_RES / mask.size.y;
    const paint = (cx: number, cz: number, r: number, ch: number) => {
      if (r <= 1e-4) return;
      const x0 = Math.max(0, Math.floor((cx - r - mask.min.x) * sx)), x1 = Math.min(MASK_RES - 1, Math.ceil((cx + r - mask.min.x) * sx));
      const z0 = Math.max(0, Math.floor((cz - r - mask.min.y) * sz)), z1 = Math.min(MASK_RES - 1, Math.ceil((cz + r - mask.min.y) * sz));
      for (let z = z0; z <= z1; z++) {
        const wz = mask.min.y + (z + 0.5) / sz;
        for (let x = x0; x <= x1; x++) {
          const wx = mask.min.x + (x + 0.5) / sx;
          const d = Math.hypot(wx - cx, wz - cz);
          if (d >= r) continue;
          const v = Math.round(255 * Math.min(1, (r - d) / soft));
          const o = (z * MASK_RES + x) * 4 + ch;
          if (v > data[o]) data[o] = v;
        }
      }
    };
    for (const c of this.circles) {
      paint(c.x, c.z, c.full, 0);
      paint(c.x, c.z, c.points, 2);
    }
    mask.texture.needsUpdate = true;
  }

  private place(pool: SplatEditSdf[], i: number, x: number, y: number, z: number, r: number): SplatEditSdf {
    let s = pool[i];
    if (!s) {
      s = new SplatEditSdf({ type: SplatEditSdfType.CYLINDER, radius: 1e-4, opacity: 0 });
      s.scale.set(1, TALL, 1);
      this.holder.add(s);
      pool[i] = s;
    }
    s.visible = true;
    s.position.set(x, y, z);
    s.radius = Math.max(1e-4, r);
    s.updateMatrixWorld(true);
    return s;
  }

  /** showIn: null = no show edit (always visible), [] = hidden everywhere; hideIn: hide inside these. */
  private setEdits(batch: Batch, showIn: SplatEditSdf[] | null, hideIn: SplatEditSdf[]): void {
    let e = this.edits.get(batch);
    const soft = this.params.softM / this.metresPerUnit;
    if (!e) {
      e = [
        new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, invert: true, softEdge: soft }),
        new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, invert: false, softEdge: soft }),
      ];
      this.edits.set(batch, e);
    }
    e[0].softEdge = e[1].softEdge = soft;
    const list: SplatEdit[] = [];
    if (showIn) {
      e[0].sdfs = showIn.length ? showIn : [this.nothing()];
      list.push(e[0]);
    }
    if (hideIn.length) {
      e[1].sdfs = hideIn;
      list.push(e[1]);
    }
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
