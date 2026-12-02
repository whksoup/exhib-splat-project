/**
 * Tessellation build-in (fine-streaming pilot, region mode): the space is built out in front of the
 * visitor in small world-space triangles before the full-detail splats take over.
 *
 * Source: the coarse (L2) point cloud the dots layer already decodes. Each kept splat becomes one
 * triangle centred on it, lying in the plane of its two largest axes (so it sits on the wall or floor
 * it came from), sized from those axes, in the splat's colour. Triangles are grouped per leaf.
 *
 * Timing (per region, when it becomes active): each triangle starts after a delay from its floor
 * distance to the visitor (buildSpeedM) plus a penalty for its angle away from the view direction, so
 * the build fans out ahead of the visitor first. It unfolds from its centre (spin, scale, a lift off
 * the surface) with a blue edge, then settles to its colour. When the region's pulse ring reaches a
 * leaf, that leaf's triangles fade out as the splats arrive. Leaving a region hides its triangles.
 *
 * One InstancedMesh; all per-triangle data in instanced attributes, positions computed in the vertex
 * shader; drawn before the splats with no depth write, so arriving splats cover it.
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
  positionGeometry,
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

export interface TessOptions {
  /** Keep at most this many triangles in total (the cloud is thinned evenly). */
  maxTriangles: number;
  /** Build front speed over the floor, metres per second (at animSpeed 1). */
  buildSpeedM: number;
  /** Extra delay for triangles behind the visitor, seconds (scaled by 1 - cos angle / 2). */
  behindS: number;
  /** One triangle's unfold time, seconds. */
  unfoldS: number;
  /** Fade-out time once the splats arrive, seconds. */
  fadeS: number;
  /** Triangle edge length limits, metres. */
  minSizeM: number;
  maxSizeM: number;
  animSpeed: number;
}

export const TESS_DEFAULTS: TessOptions = {
  maxTriangles: 300_000,
  buildSpeedM: 20,
  behindS: 0.6,
  unfoldS: 0.45,
  fadeS: 0.5,
  minSizeM: 0.18,
  maxSizeM: 0.6,
  animSpeed: 1,
};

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

interface LeafBlock {
  offset: number;
  count: number;
  /** Region activation this block was last timed for (so a re-entry re-times it). */
  timedFor: number;
  revealed: boolean;
}

export class TessLayer {
  readonly mesh: THREE.InstancedMesh;
  private readonly opts: TessOptions;
  private readonly cap: number;
  private used = 0;
  private readonly centre: THREE.InstancedBufferAttribute;
  private readonly axisU: THREE.InstancedBufferAttribute;
  private readonly axisV: THREE.InstancedBufferAttribute;
  private readonly color: THREE.InstancedBufferAttribute;
  /** x: start time, y: fade-out time (seconds, layer clock). */
  private readonly times: THREE.InstancedBufferAttribute;
  private readonly blocks = new Map<number, LeafBlock>();
  private readonly nowU = uniform(0);
  private readonly t0 = performance.now();
  private lastHarvest = 0;
  /** Keep 1 in `stride` usable splats. */
  private stride = 3;

  constructor(
    private readonly dots: object,
    private readonly pulse: () => RegionPulse | undefined,
    private readonly metresPerUnit: number,
    opts: Partial<TessOptions> = {},
  ) {
    this.opts = { ...TESS_DEFAULTS, ...opts };
    this.cap = this.opts.maxTriangles;
    const mk = (n: number) => new THREE.InstancedBufferAttribute(new Float32Array(this.cap * n), n).setUsage(THREE.DynamicDrawUsage);
    this.centre = mk(3);
    this.axisU = mk(3);
    this.axisV = mk(3);
    this.color = mk(3);
    this.times = mk(2);
    (this.times.array as Float32Array).fill(FAR);

    // One equilateral triangle, unit edge, centred on its centroid; barycentrics for the edge glow.
    const geo = new THREE.BufferGeometry();
    const h = Math.sqrt(3) / 2;
    geo.setAttribute("position", new THREE.Float32BufferAttribute([-0.5, -h / 3, 0, 0.5, -h / 3, 0, 0, (2 * h) / 3, 0], 3));
    geo.setAttribute("bary", new THREE.Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1], 3));

    const s = this.opts.animSpeed;
    const unfold = float(this.opts.unfoldS / s);
    const fade = float(this.opts.fadeS / s);
    const aC = v3(instancedDynamicBufferAttribute(this.centre, "vec3"));
    const aU = v3(instancedDynamicBufferAttribute(this.axisU, "vec3"));
    const aV = v3(instancedDynamicBufferAttribute(this.axisV, "vec3"));
    const aCol = v3(instancedDynamicBufferAttribute(this.color, "vec3"));
    const aT = v2(instancedDynamicBufferAttribute(this.times, "vec2"));
    const age = this.nowU.sub(aT.x);
    const p = clamp(age.div(unfold), 0, 1);
    const e = smoothstep(float(0), float(1), p);
    const spin = float(1).sub(e).mul(2.4);
    const lx = positionGeometry.x;
    const ly = positionGeometry.y;
    const rx = lx.mul(cos(spin)).sub(ly.mul(sin(spin)));
    const ry = lx.mul(sin(spin)).add(ly.mul(cos(spin)));
    const normal = aU.cross(aV).normalize();
    const lift = float(0.35 / metresPerUnit);
    const mat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide });
    mat.positionNode = aC.add(aU.mul(rx).add(aV.mul(ry)).mul(e)).add(normal.mul(float(1).sub(e)).mul(lift));
    const bary = v3(attribute("bary", "vec3"));
    const edge = float(1).sub(smoothstep(float(0.02), float(0.14), min(bary.x, min(bary.y, bary.z))));
    // Edge glow while building, fading out over ~2 unfold times; the whole triangle starts blue.
    const settle = float(1).sub(smoothstep(unfold, unfold.mul(3), age));
    const glow = clamp(edge.mul(settle).add(float(1).sub(p).mul(0.7)), 0, 1);
    mat.colorNode = mix(aCol, vec3(0.35, 0.7, 1.6), glow);
    const out = float(1).sub(clamp(this.nowU.sub(aT.y).div(fade), 0, 1));
    mat.opacityNode = step(aT.x, this.nowU).mul(out).mul(0.95);

    this.mesh = new THREE.InstancedMesh(geo, mat, this.cap);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = -1;
    this.mesh.name = "fine-tess";
  }

  private nowS(now = performance.now()): number {
    return (now - this.t0) / 1000;
  }

  /** Every frame: harvest newly decoded leaves, time regions that became active, fade revealed leaves. */
  update(camera: THREE.Camera, now: number): void {
    this.nowU.value = this.nowS(now);
    const pulse = this.pulse();
    if (!pulse) return;
    if (now - this.lastHarvest > 250) {
      this.lastHarvest = now;
      this.harvest();
    }
    const cam = camera.getWorldPosition(new THREE.Vector3());
    const dir = camera.getWorldDirection(new THREE.Vector3());
    const active = (pulse as unknown as { active: Map<number, { id: number; activatedAt?: number }> }).active;
    for (const [leaf, block] of this.blocks) {
      const region = this.regionOf(pulse, leaf);
      const st = active.get(region);
      if (!st) {
        // Region left: hide its triangles until it is entered again.
        if (block.timedFor !== -1) {
          this.setTimes(block, FAR, FAR);
          block.timedFor = -1;
          block.revealed = false;
        }
        continue;
      }
      const at = st.activatedAt ?? 0;
      if (block.timedFor !== at) {
        block.timedFor = at;
        block.revealed = false;
        this.timeBlock(block, Math.max(this.nowS(at), this.nowS(now) - 0.05), cam, dir);
      }
      if (!block.revealed && pulse.revealed.has(leaf)) {
        block.revealed = true;
        const t = this.nowS(now);
        const y = this.times.array as Float32Array;
        for (let i = block.offset; i < block.offset + block.count; i++) y[i * 2 + 1] = t;
        this.times.addUpdateRange(block.offset * 2, block.count * 2);
        this.times.needsUpdate = true;
      }
    }
  }

  private regionCache = new Map<number, number>();
  private regionOf(pulse: RegionPulse, leaf: number): number {
    let r = this.regionCache.get(leaf);
    if (r === undefined) {
      r = pulse.regions.findIndex((ids) => ids?.includes(leaf));
      this.regionCache.set(leaf, r);
    }
    return r;
  }

  /** Start times: floor distance at buildSpeed, plus a penalty for being off to the side or behind. */
  private timeBlock(block: LeafBlock, base: number, cam: THREE.Vector3, dir: THREE.Vector3): void {
    const c = this.centre.array as Float32Array;
    const t = this.times.array as Float32Array;
    const speed = (this.opts.buildSpeedM * this.opts.animSpeed) / this.metresPerUnit;
    const behind = this.opts.behindS / this.opts.animSpeed;
    const fx = dir.x, fz = dir.z;
    const fl = Math.hypot(fx, fz) || 1;
    for (let i = block.offset; i < block.offset + block.count; i++) {
      const dx = c[i * 3] - cam.x, dz = c[i * 3 + 2] - cam.z;
      const d = Math.hypot(dx, dz);
      const cosA = d > 1e-6 ? (dx * fx + dz * fz) / (d * fl) : 1;
      t[i * 2] = base + d / speed + ((1 - cosA) / 2) * behind + Math.random() * 0.08;
      t[i * 2 + 1] = FAR;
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

  /** Turn every coarse leaf the dots stream has drawn, and we have not yet, into triangles. */
  private harvest(): void {
    const d = this.dots as unknown as DotsInternals;
    const byBatch = new Map<SplatSource, { leaf: number; start: number; count: number }[]>();
    for (const [leaf, entry] of d.lodLeaves) {
      if (this.blocks.has(leaf) || !entry.lods.length) continue;
      const range = entry.lods[0];
      const chunk = d.chunks[range.file];
      const start = chunk?.batchSlots.get(range.offset);
      if (!chunk?.batch || start === undefined || d.leaves.get(leaf)?.current?.range !== range) continue;
      const list = byBatch.get(chunk.batch) ?? [];
      list.push({ leaf, start, count: range.count });
      byBatch.set(chunk.batch, list);
    }
    if (!byBatch.size) return;
    const q = new THREE.Quaternion();
    const ax = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const minS = this.opts.minSizeM / this.metresPerUnit, maxS = this.opts.maxSizeM / this.metresPerUnit;
    for (const [batch, leaves] of byBatch) {
      leaves.sort((a, b) => a.start - b.start);
      const owner = new Int32Array(batch.numSplats).fill(-1);
      for (let k = 0; k < leaves.length; k++) owner.fill(k, leaves[k].start, Math.min(batch.numSplats, leaves[k].start + leaves[k].count));
      const tris: number[][] = leaves.map(() => []);
      let n = 0;
      batch.forEachSplat((i, c, s, quat, o, col) => {
        const k = owner[i];
        if (k < 0 || o < 0.2 || n++ % this.stride !== 0) return;
        q.copy(quat);
        ax[0].set(1, 0, 0).applyQuaternion(q).multiplyScalar(s.x);
        ax[1].set(0, 1, 0).applyQuaternion(q).multiplyScalar(s.y);
        ax[2].set(0, 0, 1).applyQuaternion(q).multiplyScalar(s.z);
        // The plane of the two largest axes; edge from their geometric mean, clamped.
        const order = [0, 1, 2].sort((a, b) => [s.x, s.y, s.z][b] - [s.x, s.y, s.z][a]);
        const u = ax[order[0]].clone().normalize();
        const v = ax[order[1]].clone().normalize();
        const size = THREE.MathUtils.clamp(2 * Math.sqrt([s.x, s.y, s.z][order[0]] * [s.x, s.y, s.z][order[1]]), minS, maxS);
        // A random in-plane rotation so the tiling doesn't line up.
        const a = Math.random() * Math.PI * 2, ca = Math.cos(a), sa = Math.sin(a);
        const U = u.clone().multiplyScalar(ca).addScaledVector(v, sa).multiplyScalar(size);
        const V = v.clone().multiplyScalar(ca).addScaledVector(u, -sa).multiplyScalar(size);
        tris[k].push(c.x, c.y, c.z, U.x, U.y, U.z, V.x, V.y, V.z, col.r, col.g, col.b);
      });
      for (let k = 0; k < leaves.length; k++) this.addBlock(leaves[k].leaf, tris[k]);
    }
  }

  private addBlock(leaf: number, data: number[]): void {
    const count = Math.min(data.length / 12, this.cap - this.used);
    const offset = this.used;
    const C = this.centre.array as Float32Array, U = this.axisU.array as Float32Array, V = this.axisV.array as Float32Array, K = this.color.array as Float32Array;
    for (let j = 0; j < count; j++) {
      const i = offset + j, o = j * 12;
      C.set(data.slice(o, o + 3), i * 3);
      U.set(data.slice(o + 3, o + 6), i * 3);
      V.set(data.slice(o + 6, o + 9), i * 3);
      K.set(data.slice(o + 9, o + 12), i * 3);
    }
    for (const attr of [this.centre, this.axisU, this.axisV, this.color]) {
      attr.addUpdateRange(offset * 3, count * 3);
      attr.needsUpdate = true;
    }
    this.used += count;
    this.mesh.count = this.used;
    this.blocks.set(leaf, { offset, count, timedFor: -1, revealed: false });
  }

  stats(): { triangles: number; leaves: number } {
    return { triangles: this.used, leaves: this.blocks.size };
  }
}
