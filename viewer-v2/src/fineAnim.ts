/**
 * Load-in treatments for the fine-streaming pilot (src/fineStream.ts).
 *
 * GSL draws each chunk file as one SplatMesh batch, with one region per leaf. What we can drive:
 *  - per-batch splat size: GSL scales splats by the object's world scale through the
 *    `objectLnScale` uniform. We add a per-mesh factor (`userData.fineScale`) to it in the
 *    accumulator's prepareUniforms, so splats shrink or grow without their centres moving.
 *  - per-batch RGBA edits: a SplatEdit with a sphere SDF hides everything outside a radius.
 *  - per-region opacity: GSL's own fade (fadeDurationMs) when a leaf's region appears.
 *
 * Coarse (L2) batches always draw at `pointScale`, so far leaves read as sparse points. When a leaf
 * comes into the fine radius its L0 region replaces the points and the treatment plays:
 *  - instant:  L0 appears at once (no fade).
 *  - dissolve: a 450 ms opacity crossfade from the points.
 *  - grow:     the L0 splats start at point size and swell into full splats (sparse to dense).
 *  - ripple:   L0 appears inside a sphere that expands outwards from the visitor.
 * Size and ripple act per chunk file (2-3 leaves): they play when a file's batch first appears.
 * A leaf added later to a batch already on screen gets the opacity fade only.
 */
import * as THREE from "three";
import { SplatEdit, SplatEditRgbaBlendMode, SplatEditSdf, SplatEditSdfType } from "gaussian-splat-lite";

export const TREATMENTS = ["grow", "ripple", "dissolve", "instant"] as const;
export type Treatment = (typeof TREATMENTS)[number];

/** Region fade (GSL fadeDurationMs) each treatment uses. */
export const FADE_MS: Record<Treatment, number> = { instant: 0, dissolve: 450, grow: 200, ripple: 600 };
const GROW_MS = 1100;
const RIPPLE_MS = 1200;

interface Batch extends THREE.Object3D {
  edits: SplatEdit[] | null;
  updateVersion(o?: { sort?: boolean }): void;
}

let patched = false;

/** Make GSL honour `mesh.userData.fineScale` (splat size factor). Patches the accumulator once. */
export function installSplatScale(splatRenderer: object): void {
  if (patched) return;
  const display = (splatRenderer as { display?: object }).display;
  const proto = display && (Object.getPrototypeOf(display) as { prepareUniforms?: (...a: unknown[]) => void });
  if (!proto?.prepareUniforms) {
    console.warn("[fine] GSL accumulator not found; splat size treatments disabled");
    return;
  }
  const orig = proto.prepareUniforms;
  proto.prepareUniforms = function (this: unknown, mesh: THREE.Object3D, uniforms: { objectLnScale: { value: THREE.Vector3 } }, ...rest: unknown[]) {
    orig.call(this, mesh, uniforms, ...rest);
    const s = mesh.userData?.fineScale as number | undefined;
    if (s !== undefined && s !== 1 && s > 0) uniforms.objectLnScale.value.addScalar(Math.log(s));
  } as typeof orig;
  patched = true;
}

const easeOut = (u: number) => 1 - (1 - u) ** 3;
const easeInOut = (u: number) => (u < 0.5 ? 4 * u ** 3 : 1 - (-2 * u + 2) ** 3 / 2);

interface Playing {
  batch: Batch;
  t0: number;
  treatment: Treatment;
  edit?: SplatEdit;
  sdf?: SplatEditSdf;
  /** Ripple: radius that covers the batch's leaves, world units. */
  reach: number;
}

export class FineAnimator {
  treatment: Treatment;
  private readonly seen = new WeakSet<object>();
  private readonly playing: Playing[] = [];
  private readonly holder = new THREE.Group();

  constructor(
    treatment: Treatment,
    private readonly pointScale: number,
    scene: THREE.Scene,
  ) {
    this.treatment = treatment;
    this.holder.name = "fine-anim-sdfs";
    scene.add(this.holder);
  }

  /**
   * Every frame. `batches` maps each chunk file's current batch to its LoD level and the leaf
   * boxes it serves; `centre` is the visitor in the stream's local frame.
   */
  update(batches: { batch: object; level: number; boxes: THREE.Box3[] }[], centre: THREE.Vector3, now: number): void {
    for (const { batch: b, level, boxes } of batches) {
      const batch = b as Batch;
      if (level > 0) {
        this.setScale(batch, this.pointScale);
        continue;
      }
      if (this.seen.has(batch)) continue;
      this.seen.add(batch);
      if (this.treatment === "grow") {
        this.setScale(batch, this.pointScale);
        this.playing.push({ batch, t0: now, treatment: "grow", reach: 0 });
      } else if (this.treatment === "ripple") {
        let reach = 0;
        const corner = new THREE.Vector3();
        for (const box of boxes)
          for (let i = 0; i < 8; i++) {
            corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
            reach = Math.max(reach, corner.distanceTo(centre));
          }
        const sdf = new SplatEditSdf({ type: SplatEditSdfType.SPHERE, radius: 0, opacity: 0 });
        sdf.position.copy(centre);
        this.holder.add(sdf);
        sdf.updateMatrixWorld(true);
        const edit = new SplatEdit({ rgbaBlendMode: SplatEditRgbaBlendMode.MULTIPLY_RGBA, invert: true, softEdge: 0.25, sdfs: [sdf] });
        batch.edits = [edit];
        this.playing.push({ batch, t0: now, treatment: "ripple", edit, sdf, reach });
      }
    }
    for (let i = this.playing.length - 1; i >= 0; i--) {
      const p = this.playing[i];
      const done = this.step(p, now);
      if (done) this.playing.splice(i, 1);
    }
  }

  private step(p: Playing, now: number): boolean {
    if (p.treatment === "grow") {
      const u = Math.min(1, (now - p.t0) / GROW_MS);
      this.setScale(p.batch, this.pointScale + (1 - this.pointScale) * easeInOut(u));
      return u >= 1;
    }
    const u = Math.min(1, (now - p.t0) / RIPPLE_MS);
    p.sdf!.radius = p.reach * easeOut(u);
    p.sdf!.updateMatrixWorld(true);
    p.batch.updateVersion({ sort: false });
    if (u < 1) return false;
    p.batch.edits = null;
    p.sdf!.removeFromParent();
    return true;
  }

  private setScale(batch: Batch, s: number): void {
    if (batch.userData.fineScale === s) return;
    batch.userData.fineScale = s;
    batch.updateVersion({ sort: false });
  }

  /** Forget which batches have played, so a replay plays them again. */
  reset(): void {
    for (const p of this.playing) {
      if (p.edit) p.batch.edits = null;
      p.sdf?.removeFromParent();
      p.batch.userData.fineScale = 1;
      p.batch.updateVersion({ sort: false });
    }
    this.playing.length = 0;
  }
}
