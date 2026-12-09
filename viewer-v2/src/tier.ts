/**
 * Desktop GPU tiers and a frame-time governor (mid-range PC plan, 9 Dec 2026).
 *
 * Every desktop used to get the model's full budget (16.3M Oculus splats, 9.9M
 * Lobby/Lab) at up to 2x pixel ratio: right for an RTX 5080, far too much for
 * an RTX 3060-class card (~4x slower) or integrated graphics (15-25x slower).
 *
 * - A tier (high / mid / low) caps the splat budget and pixel ratio and sets a
 *   frame-time target. It comes from ?tier=, else a guess from the GPU name
 *   (unknown GPUs start at mid; the governor raises them if they cope).
 * - The governor watches frame times in one-second windows. Over target for
 *   two windows: step down (budget first, then render scale). Well under target
 *   for five windows: step up again, never past the tier's caps. Budget steps
 *   only re-select GSL detail, which GSL fades, so steps don't pop.
 *
 * Phones keep their own path (mobileBudget, PHONE_STREAMING); this is desktop only.
 */

export type TierId = "high" | "mid" | "low";

export interface Tier {
  id: TierId;
  /** Splat budget cap (null = the model's own budget). */
  maxBudget: number | null;
  /** The governor never goes below this budget. */
  minBudget: number;
  /** Device pixel ratio cap. */
  maxPixelRatio: number;
  /** Lowest render scale (fraction of the capped pixel ratio) the governor may use. */
  minScale: number;
  /** Starting render scale. */
  startScale: number;
  /** Frame-time target in ms (p90 over a window). */
  targetMs: number;
}

export const TIERS: Record<TierId, Tier> = {
  high: { id: "high", maxBudget: null, minBudget: 4_000_000, maxPixelRatio: 2, minScale: 0.75, startScale: 1, targetMs: 17.5 },
  mid: { id: "mid", maxBudget: 5_000_000, minBudget: 1_500_000, maxPixelRatio: 1, minScale: 0.7, startScale: 1, targetMs: 22 },
  low: { id: "low", maxBudget: 2_000_000, minBudget: 600_000, maxPixelRatio: 1, minScale: 0.6, startScale: 0.75, targetMs: 25 },
};

export function isTierId(v: unknown): v is TierId {
  return v === "high" || v === "mid" || v === "low";
}

/**
 * Tier from the GPU name (WebGPU adapter info or the WebGL renderer string). Coarse on purpose:
 * browsers often hide the model, so anything unrecognised starts at mid and the governor decides.
 */
export function guessTier(gpu: string): { tier: TierId; reason: string; sure: boolean } {
  const s = gpu.toLowerCase();
  // Integrated graphics.
  if (/intel.*(uhd|hd graphics|iris)|intel\(r\) (uhd|hd)|\bgen-1[12]lp\b|radeon\(tm\) graphics|radeon graphics|vega \d+ graphics|adreno|mali|swiftshader|llvmpipe|microsoft basic/.test(s))
    return { tier: "low", reason: "integrated or software GPU", sure: true };
  // Intel Arc, Apple (WebGPU hides the chip), older, older/entry discrete cards.
  if (/gtx (9\d\d|10[5-7]\d|16\d\d)|rtx (2050|2060|3050|3060|4050|4060)|rx (5[5-7]00|6[4-6]00|7600)|\barc a[3-7]\d\d|\bapple\b/.test(s))
    return { tier: "mid", reason: "mid-range GPU", sure: !/apple/.test(s) };
  if (/rtx (20[7-8]0|30[7-9]0|40[7-9]0|50[6-9]0)|rx (6[7-9]00|7[7-9]00|9070)/.test(s))
    return { tier: "high", reason: "high-end GPU", sure: true };
  // Vendor known but model hidden (Chrome's WebGPU adapter info usually gives vendor + architecture only).
  if (/nvidia/.test(s) && /(ampere|ada|lovelace|blackwell)/.test(s)) return { tier: "mid", reason: "recent NVIDIA, model hidden", sure: false };
  return { tier: "mid", reason: "unrecognised GPU", sure: false };
}

/** p90 of a list (null when empty). */
export function p90(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))];
}

export interface GovernorState {
  budget: number;
  scale: number;
}

export interface GovernorStep extends GovernorState {
  reason: string;
}

const WINDOW_MS = 1000;
const DOWN_WINDOWS = 2;
const UP_WINDOWS = 5;
const DOWN_FACTOR = 0.75;
const UP_FACTOR = 1.15;
const SCALE_STEP = 0.1;
/** Up only when p90 is under this share of the target (headroom). */
const HEADROOM = 0.7;
/** Down when p90 is over this share of the target. */
const OVER = 1.15;

/**
 * Frame-time governor. Feed it every frame's duration (rAF interval, or GPU ms when timestamp
 * queries work: an rAF interval can't drop below the display's refresh, so it can't show headroom
 * on a 60 Hz screen with a 17.5 ms target). It returns a step when budget or scale should change.
 */
export class FrameGovernor {
  private windowStart = -1;
  private samples: number[] = [];
  private over = 0;
  private under = 0;
  /** Windows to skip after a step, so the change shows in the numbers before the next. */
  private settle = 0;
  state: GovernorState;
  readonly maxBudget: number;
  history: { at: number; p90: number; step?: GovernorStep }[] = [];

  /**
   * `ceiling`: the tier whose budget cap the governor may climb to. Same as `tier` when the tier is
   * forced or the GPU was recognised; "high" when it was a guess (Chrome's WebGPU adapter info often
   * names only vendor and architecture), so a fast unknown GPU earns the full budget back.
   */
  constructor(
    readonly tier: Tier,
    modelBudget: number,
    ceiling: Tier = tier,
  ) {
    const cap = (t: Tier) => Math.max(1, Math.min(modelBudget, t.maxBudget ?? Infinity));
    this.maxBudget = Math.max(cap(tier), cap(ceiling));
    this.state = { budget: cap(tier), scale: tier.startScale };
  }

  /** One frame's cost in ms; returns a step when the window that just closed calls for one. */
  sample(now: number, ms: number): GovernorStep | null {
    if (this.windowStart < 0) this.windowStart = now;
    if (ms > 0 && ms < 1000) this.samples.push(ms);
    if (now - this.windowStart < WINDOW_MS) return null;
    const p = p90(this.samples);
    this.samples = [];
    this.windowStart = now;
    if (p === null) return null;
    const entry: { at: number; p90: number; step?: GovernorStep } = { at: now, p90: p };
    this.history.push(entry);
    if (this.history.length > 120) this.history.shift();
    if (this.settle > 0) {
      this.settle--;
      return null;
    }
    const t = this.tier.targetMs;
    this.over = p > t * OVER ? this.over + 1 : 0;
    this.under = p < t * HEADROOM ? this.under + 1 : 0;
    let step: GovernorStep | null = null;
    if (this.over >= DOWN_WINDOWS) step = this.down(p);
    else if (this.under >= UP_WINDOWS) step = this.up(p);
    if (step) {
      this.over = this.under = 0;
      this.settle = 1;
      entry.step = step;
    }
    return step;
  }

  private down(p: number): GovernorStep | null {
    const { budget, scale } = this.state;
    const tier = this.tier;
    // Budget first (fewer splats sorted and drawn), then resolution (fill rate).
    if (budget > tier.minBudget) {
      this.state = { budget: Math.max(tier.minBudget, Math.round(budget * DOWN_FACTOR)), scale };
      return { ...this.state, reason: `p90 ${p.toFixed(1)} ms > ${tier.targetMs} ms: fewer splats` };
    }
    if (scale > tier.minScale + 1e-6) {
      this.state = { budget, scale: Math.max(tier.minScale, round2(scale - SCALE_STEP)) };
      return { ...this.state, reason: `p90 ${p.toFixed(1)} ms > ${tier.targetMs} ms: lower resolution` };
    }
    return null;
  }

  private up(p: number): GovernorStep | null {
    const { budget, scale } = this.state;
    // Resolution back first (sharpness everywhere), then splats.
    if (scale < 1 - 1e-6) {
      this.state = { budget, scale: Math.min(1, round2(scale + SCALE_STEP)) };
      return { ...this.state, reason: `p90 ${p.toFixed(1)} ms, headroom: higher resolution` };
    }
    if (budget < this.maxBudget) {
      this.state = { budget: Math.min(this.maxBudget, Math.round(budget * UP_FACTOR)), scale };
      return { ...this.state, reason: `p90 ${p.toFixed(1)} ms, headroom: more splats` };
    }
    return null;
  }
}

const round2 = (v: number) => Math.round(v * 100) / 100;
