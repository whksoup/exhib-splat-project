/**
 * Tessellation build-in (fine-streaming pilot, region mode): the space is built out in front of the
 * visitor in world-space triangles before the full-detail splats take over.
 *
 * Source: the coarse (L2) point cloud the dots layer already decodes (SplatMesh.forEachSplat). Each
 * leaf's usable points (opacity > 0.2) are cached once. Triangles connect real cloud points: from a
 * seed point, two neighbours roughly `spanM` away (and roughly `spanM` from each other), so the
 * triangles lie on the captured surfaces and a larger span draws between farther-apart points.
 * Colour: the three points' mean. Seeds are thinned so the total stays near `targetTriangles`.
 *
 * Timing (per region, when it becomes active): each triangle starts after its floor distance at
 * `buildSpeedM` plus up to `behindS` for being off to the side or behind, so the build fans out ahead
 * of the visitor. It unfolds from its centroid (spin about its normal, scale, a lift off the surface),
 * optionally with a blue edge, then settles to its colour. When the region's pulse reaches a leaf, that
 * leaf's triangles fade out as the splats arrive. Leaving a region hides its triangles.
 *
 * One InstancedMesh; per-triangle corners, colour and times in instanced attributes, positions in the
 * vertex shader; drawn before the splats with no depth write. Everything in `params` is live
 * (the debug panel, P); changing `spanM` or `targetTriangles` rebuilds the triangles.
 */
import * as THREE from "three";
import { MeshBasicNodeMaterial } from "three/webgpu";
import {
  attribute,
  clamp,
  cos,
  float,
  instancedDynamicBufferAttribute,
  min,
  mix,
  sin,
  smoothstep,
  step,
  uniform,
  vec2,
  vec3,
} from "three/tsl";
import type { RegionPulse } from "./finePulse";

const FAR = 1e9;
// TSL attribute nodes are typed Node<string>; name the vector type they carry.
const v3 = (n: unknown) => n as ReturnType<typeof vec3>;
const v2 = (n: unknown) => n as ReturnType<typeof vec2>;

export interface TessParams {
  /** Draw the triangle build at all. */
  enabled: boolean;
  /** Distance between the points a triangle connects, metres. */
  spanM: number;
  /** Rough total triangle count (seeds are thinned to it). */
  targetTriangles: number;
  /** Build front speed over the floor, metres per second (divided into delays with animSpeed). */
  buildSpeedM: number;
  /** How far the build favours the view direction: the front starts this many seconds' travel ahead of the visitor, halved (s). */
  behindS: number;
  /** Splats follow the triangle front this many seconds behind (and never before the detail has loaded). */
  splatLagS: number;
  /** One triangle's unfold time, seconds. */
  unfoldS: number;
  /** Fade-out time once the splats arrive, seconds. */
  fadeS: number;
  /** Blue edge while a triangle builds. */
  blueEdge: boolean;
  /** Opacity of the settled triangles. */
  opacity: number;
  animSpeed: number;
}

export const TESS_DEFAULTS: TessParams = {
  enabled: true,
  spanM: 0.4,
  targetTriangles: 250_000,
  buildSpeedM: 20,
  behindS: 0.6,
  splatLagS: 0.9,
  unfoldS: 0.45,
  fadeS: 0.5,
  blueEdge: true,
  opacity: 0.95,
  animSpeed: 1,
};

const CAPACITY = 400_000;

/** The parts of the dots stream's GSL scheduler we read (GSL 1.4.0). */
interface DotsInternals {
  lodLeaves: Map<number, { id: number; lods: { file: number; offset: number; count: number }[] }>;
  chunks: { batch?: SplatSource; batchSlots: Map<number, number> }[];
  leaves: Map<number, { current?: { range: object } }>;
}
interface SplatSource {
  numSplats: number;
  forEachSplat(cb: (i: number, c: THREE.Vector3, s: THREE.Vector3, q: THREE.Quaternion, o: number, col: THREE.Color) => void): void;
}

interface LeafPoints {
  pos: Float32Array;
  col: Float32Array;
  n: number;
}

interface LeafBlock {
  offset: number;
  count: number;
  /** Splat-front start this block's fade-out was last timed for. */
  fadedFor: number;
  /** Region activation this block was last timed for; -1 = hidden. */
  timedFor: number;
  revealed: boolean;
}

export class TessLayer {
  readonly mesh: THREE.InstancedMesh;
  readonly params: TessParams;
  private used = 0;
  private readonly cornerA: THREE.InstancedBufferAttribute;
  private readonly cornerB: THREE.InstancedBufferAttribute;
  private readonly cornerC: THREE.InstancedBufferAttribute;
  private readonly color: THREE.InstancedBufferAttribute;
  /** x: start time, y: fade-out time (seconds, layer clock). */
  private readonly times: THREE.InstancedBufferAttribute;
  private readonly points = new Map<number, LeafPoints>();
  private readonly blocks = new Map<number, LeafBlock>();
  private readonly nowU = uniform(0);
  private readonly unfoldU = uniform(0.45);
  private readonly fadeU = uniform(0.5);
  private readonly edgeU = uniform(1);
  private readonly opacityU = uniform(0.95);
  private readonly t0 = performance.now();
  private lastHarvest = 0;
  private builtFor = "";
  private totalPoints = 0;

  constructor(
    private readonly dots: object,
    private readonly pulse: () => RegionPulse | undefined,
    private readonly metresPerUnit: number,
    params: Partial<TessParams> = {},
  ) {
    this.params = { ...TESS_DEFAULTS, ...params };
    const mk = (n: number) => new THREE.InstancedBufferAttribute(new Float32Array(CAPACITY * n), n).setUsage(THREE.DynamicDrawUsage);
    this.cornerA = mk(3);
    this.cornerB = mk(3);
    this.cornerC = mk(3);
    this.color = mk(3);
    this.times = mk(2);
    (this.times.array as Float32Array).fill(FAR);

    // A triangle whose corners are picked by barycentric weights in the shader.
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
    geo.setAttribute("bary", new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1], 3));

    const A = v3(instancedDynamicBufferAttribute(this.cornerA, "vec3"));
    const B = v3(instancedDynamicBufferAttribute(this.cornerB, "vec3"));
    const C = v3(instancedDynamicBufferAttribute(this.cornerC, "vec3"));
    const aCol = v3(instancedDynamicBufferAttribute(this.color, "vec3"));
    const aT = v2(instancedDynamicBufferAttribute(this.times, "vec2"));
    const bary = v3(attribute("bary", "vec3"));
    const age = this.nowU.sub(aT.x);
    const p = clamp(age.div(this.unfoldU), 0, 1);
    const e = smoothstep(float(0), float(1), p);
    const centroid = A.add(B).add(C).div(3);
    const corner = A.mul(bary.x).add(B.mul(bary.y)).add(C.mul(bary.z));
    const normal = B.sub(A).cross(C.sub(A)).normalize();
    // Rodrigues rotation of the corner offset about the normal (the spin), then scale and lift.
    const off = corner.sub(centroid);
    const th = float(1).sub(e).mul(2.4);
    const rot = off.mul(cos(th)).add(normal.cross(off).mul(sin(th))).add(normal.mul(normal.dot(off)).mul(float(1).sub(cos(th))));
    const lift = float(0.35 / metresPerUnit);
    const mat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    mat.positionNode = centroid.add(rot.mul(e)).add(normal.mul(float(1).sub(e)).mul(lift));
    const edge = float(1).sub(smoothstep(float(0.02), float(0.14), min(bary.x, min(bary.y, bary.z))));
    const settle = float(1).sub(smoothstep(this.unfoldU, this.unfoldU.mul(3), age));
    const glow = clamp(edge.mul(settle).add(float(1).sub(p).mul(0.7)), 0, 1).mul(this.edgeU);
    mat.colorNode = mix(aCol, vec3(0.35, 0.7, 1.6), glow);
    const out = float(1).sub(clamp(this.nowU.sub(aT.y).div(this.fadeU), 0, 1));
    mat.opacityNode = step(aT.x, this.nowU).mul(out).mul(this.opacityU);

    this.mesh = new THREE.InstancedMesh(geo, mat, CAPACITY);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -1;
    this.mesh.name = "fine-tess";
  }

  private nowS(now = performance.now()): number {
    return (now - this.t0) / 1000;
  }

  /** Every frame: apply live params, cache newly decoded leaves, (re)build, time active regions, fade revealed leaves. */
  update(camera: THREE.Camera, now: number): void {
    const P = this.params;
    this.nowU.value = this.nowS(now);
    this.unfoldU.value = P.unfoldS / P.animSpeed;
    this.fadeU.value = P.fadeS / P.animSpeed;
    this.edgeU.value = P.blueEdge ? 1 : 0;
    this.opacityU.value = P.opacity;
    this.mesh.visible = P.enabled;
    const pulse = this.pulse();
    if (!pulse) return;
    // Couple the splat reveal to this build: same front, splats trailing by splatLagS.
    pulse.coupled = P.enabled
      ? { v: (P.buildSpeedM * P.animSpeed) / this.metresPerUnit, half: P.behindS / P.animSpeed / 2, lag: P.splatLagS / P.animSpeed }
      : null;
    if (now - this.lastHarvest > 250) {
      this.lastHarvest = now;
      const added = this.harvest();
      const key = `${P.spanM}|${P.targetTriangles}`;
      if (key !== this.builtFor) {
        this.builtFor = key;
        this.rebuild(pulse, false);
      } else if (added) this.rebuild(pulse, true);
    }
    void camera;
    const active = (pulse as unknown as { active: Map<number, { activatedAt: number; q: THREE.Vector2; phase: string; t0: number }> }).active;
    const half = P.behindS / P.animSpeed / 2;
    for (const [leaf, block] of this.blocks) {
      const st = active.get(pulse.regionOfLeaf(leaf));
      if (!st) {
        if (block.timedFor !== -1) {
          this.setTimes(block, FAR, FAR);
          block.timedFor = -1;
          block.revealed = false;
        }
        continue;
      }
      if (block.timedFor !== st.activatedAt) {
        block.timedFor = st.activatedAt;
        block.revealed = false;
        block.fadedFor = -1;
        this.timeBlock(block, this.nowS(st.activatedAt) + half, st.q, 0);
      }
      // Once the region's splat front starts, each triangle fades as the front reaches it.
      if (st.phase !== "loading" && block.fadedFor !== st.t0 && !block.revealed) {
        block.fadedFor = st.t0;
        this.timeBlock(block, this.nowS(st.t0), st.q, 1);
      }
    }
  }

  /**
   * Times along the build front: a circle centred at q (ahead of the visitor) growing at buildSpeed,
   * so each triangle's time is base + |centroid - q| / v. which 0 = start (and clear the fade),
   * 1 = fade-out (the splat front arriving).
   */
  private timeBlock(block: LeafBlock, base: number, q: THREE.Vector2, which: 0 | 1): void {
    const A = this.cornerA.array as Float32Array, B = this.cornerB.array as Float32Array, C = this.cornerC.array as Float32Array;
    const t = this.times.array as Float32Array;
    const speed = (this.params.buildSpeedM * this.params.animSpeed) / this.metresPerUnit;
    for (let i = block.offset; i < block.offset + block.count; i++) {
      const cx = (A[i * 3] + B[i * 3] + C[i * 3]) / 3, cz = (A[i * 3 + 2] + B[i * 3 + 2] + C[i * 3 + 2]) / 3;
      const at = base + Math.hypot(cx - q.x, cz - q.y) / speed;
      if (which === 0) {
        t[i * 2] = at + Math.random() * 0.08;
        t[i * 2 + 1] = FAR;
      } else t[i * 2 + 1] = at;
    }
    this.times.addUpdateRange(block.offset * 2, block.count * 2);
    this.times.needsUpdate = true;
  }

  private setTimes(block: LeafBlock, start: number, end: number): void {
    const t = this.times.array as Float32Array;
    for (let i = block.offset; i < block.offset + block.count; i++) (t[i * 2] = start), (t[i * 2 + 1] = end);
    this.times.addUpdateRange(block.offset * 2, block.count * 2);
    this.times.needsUpdate = true;
  }

  /** Cache the usable points of every coarse leaf the dots stream has drawn and we have not cached. */
  private harvest(): boolean {
    const d = this.dots as unknown as DotsInternals;
    const byBatch = new Map<SplatSource, { leaf: number; start: number; count: number }[]>();
    for (const [leaf, entry] of d.lodLeaves) {
      if (this.points.has(leaf) || !entry.lods.length) continue;
      const range = entry.lods[0];
      const chunk = d.chunks[range.file];
      const start = chunk?.batchSlots.get(range.offset);
      if (!chunk?.batch || start === undefined || d.leaves.get(leaf)?.current?.range !== range) continue;
      const list = byBatch.get(chunk.batch) ?? [];
      list.push({ leaf, start, count: range.count });
      byBatch.set(chunk.batch, list);
    }
    if (!byBatch.size) return false;
    for (const [batch, leaves] of byBatch) {
      const owner = new Int32Array(batch.numSplats).fill(-1);
      leaves.forEach((l, k) => owner.fill(k, l.start, Math.min(batch.numSplats, l.start + l.count)));
      const pos: number[][] = leaves.map(() => []);
      const col: number[][] = leaves.map(() => []);
      batch.forEachSplat((i, c, _s, _q, o, k) => {
        const j = owner[i];
        if (j < 0 || o < 0.2) return;
        pos[j].push(c.x, c.y, c.z);
        col[j].push(k.r, k.g, k.b);
      });
      leaves.forEach((l, j) => {
        this.points.set(l.leaf, { pos: Float32Array.from(pos[j]), col: Float32Array.from(col[j]), n: pos[j].length / 3 });
        this.totalPoints += pos[j].length / 3;
      });
    }
    return true;
  }

  /** Rebuild every cached leaf's triangles at the current span. Revealed leaves stay hidden; active ones re-time. */
  private rebuild(pulse: RegionPulse, onlyNew: boolean): void {
    if (!onlyNew) {
      this.used = 0;
      this.blocks.clear();
    }
    const span = this.params.spanM / this.metresPerUnit;
    const keep = Math.min(1, this.params.targetTriangles / Math.max(1, this.totalPoints));
    for (const [leaf, pts] of this.points) {
      if (this.blocks.has(leaf)) continue;
      const offset = this.used;
      const count = this.buildLeaf(pts, span, keep, offset);
      this.used += count;
      const block: LeafBlock = { offset, count, timedFor: -1, fadedFor: -1, revealed: false };
      if (pulse.revealed.has(leaf)) {
        // Already showing splats: no build.
        block.revealed = true;
        block.timedFor = (pulse as unknown as { active: Map<number, { activatedAt: number }> }).active.get(pulse.regionOfLeaf(leaf))?.activatedAt ?? -1;
      }
      this.setTimes(block, FAR, FAR);
      this.blocks.set(leaf, block);
    }
    for (const a of [this.cornerA, this.cornerB, this.cornerC, this.color]) {
      a.clearUpdateRanges();
      a.needsUpdate = true;
    }
    this.times.clearUpdateRanges();
    this.times.needsUpdate = true;
    this.mesh.count = this.used;
  }

  /** Triangles between neighbouring points about `span` apart; returns how many were written at `offset`. */
  private buildLeaf(pts: LeafPoints, span: number, keep: number, offset: number): number {
    const { pos, col, n } = pts;
    const cell = span;
    const grid = new Map<string, number[]>();
    const key = (x: number, y: number, z: number) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
    for (let i = 0; i < n; i++) {
      const k = key(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      let list = grid.get(k);
      if (!list) grid.set(k, (list = []));
      list.push(i);
    }
    const lo = 0.55 * span, hi = 1.3 * span;
    const lo2 = lo * lo, hi2 = hi * hi;
    const A = this.cornerA.array as Float32Array, B = this.cornerB.array as Float32Array, C = this.cornerC.array as Float32Array, K = this.color.array as Float32Array;
    const d2 = (i: number, j: number) => {
      const dx = pos[i * 3] - pos[j * 3], dy = pos[i * 3 + 1] - pos[j * 3 + 1], dz = pos[i * 3 + 2] - pos[j * 3 + 2];
      return dx * dx + dy * dy + dz * dz;
    };
    let w = 0;
    const cand: number[] = [];
    for (let s = 0; s < n && offset + w < CAPACITY; s++) {
      if (Math.random() > keep) continue;
      const cx = Math.floor(pos[s * 3] / cell), cy = Math.floor(pos[s * 3 + 1] / cell), cz = Math.floor(pos[s * 3 + 2] / cell);
      cand.length = 0;
      for (let dx = -1; dx <= 1; dx++)
        for (let dy = -1; dy <= 1; dy++)
          for (let dz = -1; dz <= 1; dz++) {
            const list = grid.get(`${cx + dx},${cy + dy},${cz + dz}`);
            if (list) for (const j of list) if (j !== s) {
              const dd = d2(s, j);
              if (dd >= lo2 && dd <= hi2) cand.push(j);
            }
          }
      if (cand.length < 2) continue;
      const a = cand[(Math.random() * cand.length) | 0];
      let b = -1;
      for (let tries = 0; tries < 8; tries++) {
        const c = cand[(Math.random() * cand.length) | 0];
        if (c === a) continue;
        const dd = d2(a, c);
        if (dd >= lo2 && dd <= hi2) {
          b = c;
          break;
        }
      }
      if (b < 0) continue;
      const i = offset + w;
      for (let k = 0; k < 3; k++) {
        A[i * 3 + k] = pos[s * 3 + k];
        B[i * 3 + k] = pos[a * 3 + k];
        C[i * 3 + k] = pos[b * 3 + k];
        K[i * 3 + k] = (col[s * 3 + k] + col[a * 3 + k] + col[b * 3 + k]) / 3;
      }
      w++;
    }
    return w;
  }

  stats(): { triangles: number; leaves: number; points: number } {
    return { triangles: this.used, leaves: this.blocks.size, points: this.totalPoints };
  }
}
