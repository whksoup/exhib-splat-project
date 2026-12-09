/**
 * Brush director (mid-range PC plan, 9 Dec 2026): the brush reveal opens every walk, then the
 * full room takes over, and the brush comes back only when frame rate can't hold.
 *
 *   intro    The brush preset (fineTrail.ts) as built in the fine-streaming pilot: the room starts
 *            as sparse dots, and full detail paints in around the visitor as chunks arrive.
 *   expand   Once the space around the visitor has loaded, selection goes back to GSL's own
 *            distance bands under the tier budget (FineStream stock mode), and the brush circle
 *            grows out over the whole room, so the space visibly spreads from the visitor.
 *   full     Brush off: no reveals, no dots, stock GSL streaming. The tier governor is armed here.
 *   shrink   The governor ran out of cuts (budget at its floor, resolution at its minimum, still
 *            over target): the circle shrinks from the room to the fallback radius.
 *   brush    Near-only: GSL still picks the levels under the budget, but only leaves within the
 *            brush (and its fading strokes) are kept; outside is the void and the floor's dots.
 *            No dots stream and no points layer: the 9 Dec check showed the intro's brush (all L0
 *            inside, L1 points, L2 dots) drawing 6.1M splats where the full room drew 1.8M.
 *
 * From brush, long headroom (governor idle windows) grows back to full.
 */
import * as THREE from "three";
import type { CoverageMask } from "./gsl";
import type { FineStream } from "./fineStream";
import type { TrailBuild, TrailParams } from "./fineTrail";

export type BrushPhase = "intro" | "expand" | "full" | "shrink" | "brush";

export interface BrushDirectorOptions {
  /** Intro lasts at least this long (ms)... */
  introMinMs: number;
  /** ...until the near chunks are in, and at most this long. */
  introMaxMs: number;
  /** How fast the circle grows out over the room / shrinks back (metres per second)... */
  growMps: number;
  /** ...but never longer than this (ms): the Lobby's leaf bounds reach ~180 m, which took 24 s at 28 m/s. */
  maxGrowMs: number;
  /** The dots stay this far (metres) beyond the growing full-detail edge, so no gap opens. */
  dotsLeadM: number;
  /** Brush radii and timings when frame rate forces brush loading. */
  fallback: Partial<TrailParams>;
  /** Grow back to the full room after this many governor windows under half the target. */
  recoverWindows: number;
}

export const BRUSH_DIRECTOR_DEFAULTS: BrushDirectorOptions = {
  introMinMs: 2500,
  introMaxMs: 12000,
  growMps: 28,
  maxGrowMs: 5000,
  dotsLeadM: 4,
  fallback: { fullM: 12, pointsM: 12, lookAheadM: 6, delayS: 4, fadeS: 3 },
  recoverWindows: 45,
};

export class BrushDirector {
  phase: BrushPhase = "intro";
  readonly opts: BrushDirectorOptions;
  private readonly startedAt = performance.now();
  private radiusM = 0;
  private lastAt = 0;
  private readonly introParams: TrailParams;
  private readonly room = new THREE.Box3();
  /** Called when the full room has taken over (arm the governor here). */
  onFull?: () => void;
  /** Phase changes, for the HUD and logs. */
  onPhase?: (phase: BrushPhase) => void;

  constructor(
    private readonly fine: FineStream,
    private readonly trail: TrailBuild,
    private readonly dots: { enabled: boolean } | null,
    private readonly mask: CoverageMask | null,
    private readonly metresPerUnit: number,
    /** The dots and points streams' groups: hidden outside the intro, so GSL gives their budget back. */
    private readonly brushGroups: THREE.Object3D[] = [],
    opts: Partial<BrushDirectorOptions> = {},
  ) {
    this.opts = { ...BRUSH_DIRECTOR_DEFAULTS, ...opts, fallback: { ...BRUSH_DIRECTOR_DEFAULTS.fallback, ...opts.fallback } };
    this.introParams = { ...trail.params };
    for (const l of fine.leafBoxes()) this.room.union(l.box);
  }

  /** Every frame, before the trail updates. `eye` in the stream's frame (world = stream frame here). */
  update(eye: THREE.Vector3, now: number): void {
    const dt = this.lastAt ? Math.min(0.1, (now - this.lastAt) / 1000) : 0;
    this.lastAt = now;
    const t = now - this.startedAt;
    switch (this.phase) {
      case "intro": {
        const loading = (this.fine.stream.stats as { loadingChunks?: number }).loadingChunks ?? 0;
        if ((t >= this.opts.introMinMs && loading === 0 && this.fine.l0Batches().length > 0) || t >= this.opts.introMaxMs) this.startExpand();
        break;
      }
      case "expand": {
        this.radiusM += this.growRate(eye) * dt;
        this.setCircle(this.radiusM);
        if (this.radiusM >= this.roomReachM(eye)) this.enterFull();
        break;
      }
      case "brush":
        this.refreshFilter();
        break;
      case "shrink": {
        this.refreshFilter();
        const target = this.trail.params.fullM;
        this.radiusM = Math.max(target, this.radiusM - this.growRate(eye) * 1.5 * dt);
        this.setCircle(this.radiusM);
        if (this.radiusM <= target) this.enterBrush();
        break;
      }
      default:
        break;
    }
  }

  /** Governor: nothing left to cut and still over target. */
  fallBack(eye: THREE.Vector3): void {
    if (this.phase !== "full") return;
    Object.assign(this.trail.params, this.opts.fallback);
    this.trail.revealBatches = () => this.fine.allBatches();
    this.trail.pointsOff = true;
    this.trail.setOff(false, this.mask, []);
    // Stock selection stays on, filtered to the leaves the brush covers.
    this.fine.stockFilter = () => this.near;
    this.radiusM = this.roomReachM(eye);
    this.setCircle(this.radiusM, 0);
    this.setPhase("shrink");
  }

  private near = new Set<number>();
  private nearKey = "";

  private refreshFilter(): void {
    const ids = this.trail.wantedFull();
    const key = ids.join(",");
    if (key === this.nearKey) return;
    this.nearKey = key;
    this.near = new Set(ids);
    this.fine.refreshStock();
  }

  /** Governor: long headroom while brush loading. */
  recover(): void {
    if (this.phase !== "brush") return;
    this.startExpand();
  }

  private startExpand(): void {
    this.fine.stockFilter = null;
    this.fine.refreshStock();
    this.trail.pointsOff = false;
    this.fine.setStock(true);
    this.trail.revealBatches = () => this.fine.allBatches();
    this.radiusM = this.trail.params.fullM;
    this.setCircle(this.radiusM);
    this.setPhase("expand");
  }

  private enterFull(): void {
    this.trail.override = null;
    this.trail.setOff(true, this.mask, this.fine.allBatches());
    if (this.dots) this.dots.enabled = false;
    for (const g of this.brushGroups) g.visible = false;
    // The intro's radii come back if the brush is needed later with other params reset.
    Object.assign(this.trail.params, this.introParams);
    this.setPhase("full");
    this.onFull?.();
  }

  private enterBrush(): void {
    // Keep stock selection + filter and the reveal on every level; the strokes now use the fallback radii.
    this.trail.override = null;
    this.setPhase("brush");
  }

  /** Metres per second: growMps, faster in big rooms so a sweep stays within maxGrowMs. */
  private growRate(eye: THREE.Vector3): number {
    return Math.max(this.opts.growMps, this.roomReachM(eye) / (this.opts.maxGrowMs / 1000));
  }

  private setCircle(fullM: number, lead = this.opts.dotsLeadM): void {
    this.trail.override = { fullM, pointsM: fullM + lead };
  }

  /** Metres from the visitor to the farthest corner of the room on the floor plane, plus the soft edge. */
  private roomReachM(eye: THREE.Vector3): number {
    const dx = Math.max(Math.abs(eye.x - this.room.min.x), Math.abs(eye.x - this.room.max.x));
    const dz = Math.max(Math.abs(eye.z - this.room.min.z), Math.abs(eye.z - this.room.max.z));
    return Math.hypot(dx, dz) * this.metresPerUnit + this.trail.params.softM + this.opts.dotsLeadM;
  }

  private setPhase(p: BrushPhase): void {
    this.phase = p;
    console.info(`[brush] ${p}`);
    this.onPhase?.(p);
  }
}
