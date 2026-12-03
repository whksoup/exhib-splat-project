/**
 * Showcase camera paths (pure, unit tested in path.test.ts).
 *
 * A path is a JSON file of waypoints in the build's own frame (viewer units, the
 * same numbers the editor and `walkTeleport` use). Each waypoint has a camera
 * position `at` and a point it looks at, `look`. The camera follows a centripetal
 * Catmull-Rom curve through the positions at a constant speed in metres per
 * second (`speed` / `metresPerUnit`), easing in and out over `ease` seconds, and
 * the look target follows its own curve through the `look` points, in step with
 * the positions (waypoint i's look is reached when the camera is at waypoint i).
 *
 *   {
 *     "version": 1, "id": "lab", "title": "Open Silicon Lab", "model": "ArtScienceLab-10M",
 *     "metresPerUnit": 3.3, "speed": 0.45, "ease": 3, "closed": true, "fov": 60,
 *     "holdStart": 0, "holdEnd": 0, "floorY": -0.52,
 *     "zone": {"outer": [[x, z], ...], "holes": [[[x, z], ...]]},
 *     "points": [{"at": [x, y, z], "look": [x, y, z]}, ...]
 *   }
 *
 * `zone` is where the capture is good; it is only drawn (and checked) by the
 * editor. `holdStart` / `holdEnd` keep the camera still before and after the
 * move (seconds), e.g. while the splat reveals.
 */
import * as THREE from "three";

export type Vec3 = [number, number, number];
export type Vec2 = [number, number];

export interface PathPoint {
  at: Vec3;
  look: Vec3;
  /** Free text, kept by the editor. */
  note?: string;
}

export interface ShowcasePath {
  version: 1;
  id: string;
  title: string;
  model: string;
  metresPerUnit: number;
  /** Metres per second along the path. */
  speed: number;
  /** Seconds to speed up at the start and slow down at the end. */
  ease: number;
  closed: boolean;
  fov: number;
  holdStart: number;
  holdEnd: number;
  floorY?: number;
  zone?: { outer: Vec2[]; holes: Vec2[][] };
  notes?: string;
  /**
   * Overrides for the radial trail load-in (src/fineTrail.ts TrailParams, e.g. fullM, pointsM,
   * delayS, fadeS) when the build plays with `fine` preset "radial".
   */
  reveal?: Record<string, number>;
  points: PathPoint[];
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isVec = (v: unknown, n: number): boolean => Array.isArray(v) && v.length === n && v.every(isNum);

/** Validate and fill defaults. Throws with every problem found. */
export function parsePath(raw: unknown): ShowcasePath {
  const errors: string[] = [];
  const o = (raw ?? {}) as Record<string, unknown>;
  if (typeof raw !== "object" || raw === null) throw new Error("the path is not a JSON object");
  const points = Array.isArray(o.points) ? o.points : [];
  if (points.length < 2) errors.push("needs at least 2 points");
  points.forEach((p, i) => {
    const q = p as Record<string, unknown>;
    if (!isVec(q?.at, 3)) errors.push(`points[${i}].at must be [x, y, z]`);
    if (!isVec(q?.look, 3)) errors.push(`points[${i}].look must be [x, y, z]`);
  });
  const num = (k: string, d: number, min = 0) => {
    const v = o[k];
    if (v === undefined) return d;
    if (!isNum(v) || v < min) errors.push(`${k} must be a number >= ${min}`);
    return isNum(v) ? v : d;
  };
  const mpu = num("metresPerUnit", 1, 1e-6);
  const speed = num("speed", 0.6, 1e-3);
  const ease = num("ease", 3);
  const fov = num("fov", 60, 10);
  const holdStart = num("holdStart", 0);
  const holdEnd = num("holdEnd", 0);
  let zone: ShowcasePath["zone"];
  if (o.zone !== undefined) {
    const z = o.zone as Record<string, unknown>;
    const ring = (r: unknown) => Array.isArray(r) && r.length >= 3 && r.every((p) => isVec(p, 2));
    if (!ring(z?.outer)) errors.push("zone.outer must be a list of at least 3 [x, z] points");
    const holes = Array.isArray(z?.holes) ? (z.holes as unknown[]) : [];
    if (!holes.every(ring)) errors.push("zone.holes must be lists of [x, z] points");
    if (ring(z?.outer)) zone = { outer: z.outer as Vec2[], holes: holes.filter(ring) as Vec2[][] };
  }
  if (errors.length) throw new Error(`invalid showcase path: ${errors.join("; ")}`);
  return {
    version: 1,
    id: typeof o.id === "string" ? o.id : "path",
    title: typeof o.title === "string" ? o.title : typeof o.id === "string" ? o.id : "Path",
    model: typeof o.model === "string" ? o.model : "",
    metresPerUnit: mpu,
    speed,
    ease,
    closed: o.closed !== false,
    fov,
    holdStart,
    holdEnd,
    ...(isNum(o.floorY) && { floorY: o.floorY }),
    ...(zone && { zone }),
    ...(typeof o.notes === "string" && { notes: o.notes }),
    ...(typeof o.reveal === "object" && o.reveal !== null
      ? { reveal: Object.fromEntries(Object.entries(o.reveal as Record<string, unknown>).filter((e): e is [string, number] => isNum(e[1]))) }
      : {}),
    points: points.map((p) => {
      const q = p as PathPoint;
      return { at: [...q.at] as Vec3, look: [...q.look] as Vec3, ...(typeof q.note === "string" && q.note && { note: q.note }) };
    }),
  };
}

/** The path as it is saved: stable key order, rounded to 0.1 mm-ish. */
export function serializePath(p: ShowcasePath): string {
  const r = (v: number[]) => v.map((n) => Math.round(n * 1e4) / 1e4);
  const out = {
    version: 1,
    id: p.id,
    title: p.title,
    model: p.model,
    metresPerUnit: p.metresPerUnit,
    ...(p.notes && { notes: p.notes }),
    speed: p.speed,
    ease: p.ease,
    closed: p.closed,
    fov: p.fov,
    holdStart: p.holdStart,
    holdEnd: p.holdEnd,
    ...(p.floorY !== undefined && { floorY: p.floorY }),
    ...(p.zone && { zone: p.zone }),
    ...(p.reveal && { reveal: p.reveal }),
    points: p.points.map((q) => ({ at: r(q.at), look: r(q.look), ...(q.note && { note: q.note }) })),
  };
  return JSON.stringify(out, null, 1) + "\n";
}

/** Time-to-distance with a linear speed ramp at both ends. Pure. */
export function easedDistance(t: number, lengthM: number, speed: number, ease: number): { d: number; total: number } {
  const e = Math.min(ease, lengthM / speed); // a short path ramps for less
  const total = e > 0 ? lengthM / speed + e : lengthM / speed;
  if (t <= 0) return { d: 0, total };
  if (t >= total) return { d: lengthM, total };
  if (e <= 0) return { d: speed * t, total };
  if (t < e) return { d: (speed * t * t) / (2 * e), total };
  if (t > total - e) return { d: lengthM - (speed * (total - t) ** 2) / (2 * e), total };
  return { d: speed * (t - e / 2), total };
}

export interface Pose {
  position: THREE.Vector3;
  target: THREE.Vector3;
}

/** A playable path: curves, length and duration. */
export class PathPlayer {
  readonly path: ShowcasePath;
  readonly curve: THREE.CatmullRomCurve3;
  readonly lookCurve: THREE.CatmullRomCurve3;
  /** Length in metres. */
  readonly lengthM: number;
  /** Move time in seconds (without the holds). */
  readonly moveS: number;

  constructor(path: ShowcasePath) {
    this.path = path;
    const v = (a: Vec3) => new THREE.Vector3(a[0], a[1], a[2]);
    this.curve = new THREE.CatmullRomCurve3(path.points.map((p) => v(p.at)), path.closed, "centripetal");
    this.lookCurve = new THREE.CatmullRomCurve3(path.points.map((p) => v(p.look)), path.closed, "centripetal");
    this.curve.arcLengthDivisions = Math.max(200, path.points.length * 40);
    this.lengthM = this.curve.getLength() * path.metresPerUnit;
    this.moveS = easedDistance(0, this.lengthM, path.speed, path.ease).total;
  }

  /** Whole run including the holds, seconds. */
  get durationS(): number {
    return this.path.holdStart + this.moveS + this.path.holdEnd;
  }

  /** Pose at fraction `u` (0..1) of the path's length. */
  poseAtU(u: number, out?: Pose): Pose {
    const pose = out ?? { position: new THREE.Vector3(), target: new THREE.Vector3() };
    const uu = Math.min(1, Math.max(0, u));
    // Same curve parameter on both curves, so waypoint i's look lands with waypoint i.
    const t = this.curve.getUtoTmapping(uu, 0);
    this.curve.getPoint(t, pose.position);
    this.lookCurve.getPoint(t, pose.target);
    return pose;
  }

  /** Fraction of the length covered at time `s` since the run started (holds included). */
  uAtTime(s: number): number {
    const t = s - this.path.holdStart;
    if (this.lengthM <= 0) return 0;
    return easedDistance(t, this.lengthM, this.path.speed, this.path.ease).d / this.lengthM;
  }

  /** Curve parameter of waypoint i, as a fraction of the length. */
  uOfPoint(i: number): number {
    const n = this.path.points.length;
    const t = this.path.closed ? i / n : i / Math.max(1, n - 1);
    const lengths = this.curve.getLengths();
    const k = t * (lengths.length - 1);
    const lo = Math.floor(k);
    const hi = Math.min(lengths.length - 1, lo + 1);
    const at = lengths[lo] + (lengths[hi] - lengths[lo]) * (k - lo);
    return lengths[lengths.length - 1] > 0 ? at / lengths[lengths.length - 1] : 0;
  }
}

/** Point-in-polygon (even-odd) on [x, z]. */
export function insideRing(ring: Vec2[], x: number, z: number): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

/** True when [x, z] is in the zone's outer ring and in none of its holes (no zone: always true). */
export function insideZone(zone: ShowcasePath["zone"], x: number, z: number): boolean {
  if (!zone) return true;
  return insideRing(zone.outer, x, z) && !zone.holes.some((h) => insideRing(h, x, z));
}

/** Fractions (0..1, sampled) where the camera leaves the zone. Empty when it never does. */
export function zoneExits(player: PathPlayer, samples = 400): number[] {
  const zone = player.path.zone;
  if (!zone) return [];
  const out: number[] = [];
  const pose = { position: new THREE.Vector3(), target: new THREE.Vector3() };
  for (let i = 0; i <= samples; i++) {
    const u = i / samples;
    player.poseAtU(u, pose);
    if (!insideZone(zone, pose.position.x, pose.position.z)) out.push(u);
  }
  return out;
}
