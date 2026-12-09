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
  /**
   * Splat footprint: GSL draws each Gaussian out to this many standard deviations (default sqrt(8)).
   * Smaller = fewer fragments per splat, which is what costs on tile GPUs (Apple M1) with heavy overdraw.
   */
  maxStdDev: number;
  /** Fragments fainter than this alpha are skipped (GSL default 0.5/255). */
  minAlpha: number;
  /** Render scale while the camera moves (back to full 300 ms after it stops): motion hides the softness. */
  motionScale: number;
  /**
   * GSL streaming: drop detail the view left after this long (ms), and load this many chunks at once.
   * A 4 s cooldown on mid made a 26 s walk download the Lobby twice (424 MB for a 193 MB model):
   * turning away and back evicted and refetched; 10 s brought it to 292 MB but held 1.2 GB CPU / 509 MB GPU.
   * Mid sits between (7 s); the pruned builds are what really bring memory down.
   */
  cooldownMs: number;
  maxConcurrentLoads: number;
}

export const TIERS: Record<TierId, Tier> = {
  high: { id: "high", maxBudget: null, minBudget: 4_000_000, maxPixelRatio: 2, minScale: 0.75, startScale: 1, targetMs: 17.5, maxStdDev: Math.sqrt(8), minAlpha: 0.5 / 255, motionScale: 1, cooldownMs: 10000, maxConcurrentLoads: 4 },
  mid: { id: "mid", maxBudget: 5_000_000, minBudget: 2_000_000, maxPixelRatio: 1, minScale: 0.7, startScale: 1, targetMs: 22, maxStdDev: Math.sqrt(6), minAlpha: 1 / 255, motionScale: 0.75, cooldownMs: 7000, maxConcurrentLoads: 3 },
  low: { id: "low", maxBudget: 3_000_000, minBudget: 1_500_000, maxPixelRatio: 1, minScale: 0.6, startScale: 0.75, targetMs: 25, maxStdDev: Math.sqrt(5), minAlpha: 2 / 255, motionScale: 0.65, cooldownMs: 6000, maxConcurrentLoads: 2 },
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
  // Apple silicon: Chrome's WebGL string names the chip ("ANGLE Metal Renderer: Apple M1"); WebGPU says only "apple".
  if (/apple m\d+ (pro|max|ultra)/.test(s)) return { tier: "high", reason: "Apple Pro/Max/Ultra", sure: true };
  if (/apple m\d+\b/.test(s)) return { tier: "mid", reason: "Apple M-series base chip", sure: true };
  // Intel Arc, Apple (chip hidden), older, older/entry discrete cards.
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
/** Budget growth per up step when the budget limits what is drawn / when it doesn't. */
const UP_FACTOR = 1.15;
const UP_FACTOR_FREE = 1.5;
const SCALE_STEP = 0.1;
/** Up only when p90 is under this share of the target (headroom). */
const HEADROOM = 0.7;
/** Down when p90 is over this share of the target. */
const OVER = 1.15;
/** The budget limits the frame when GSL draws at least this share of it. */
const BINDING = 0.85;
/** After a budget step down, drawn falling under this share of before = a quality cliff (fell to a coarse level). */
const CLIFF = 0.5;
/** ...and falling by less than this share of the budget's cut = the step did nothing (single-level model). */
const NO_EFFECT = 0.3;

/**
 * Frame-time governor. Feed it every frame's duration (rAF interval, or GPU ms when timestamp
 * queries work: an rAF interval can't drop below the display's refresh, so it can't show headroom
 * on a 60 Hz screen) and the splats drawn. It returns a step when budget or scale should change.
 *
 * Checked on the RTX 5080 (9 Dec): budget steps only help while the budget is what limits the
 * frame. Below the level a view needs, GSL drops to a coarser LoD (Oculus: 2.07M drawn -> 0.39M,
 * walls turn to dots), and on single-level models (Lobby-10M) the budget does nothing at all. So
 * a budget step is judged one window later: a cliff or no effect reverts it and makes the old
 * budget a floor; resolution steps take over from there.
 */
export class FrameGovernor {
  private windowStart = -1;
  private samples: number[] = [];
  private drawn = 0;
  private over = 0;
  private under = 0;
  /** Windows to skip after a step, so the change shows in the numbers before the next. */
  private settle = 0;
  /** A budget step waiting for its verdict. */
  private pending: { from: number; drawnBefore: number } | null = null;
  /** Lowest budget worth using (raised when a step down hit a cliff or did nothing). */
  floor: number;
  /** Consecutive windows over target with nothing left to cut (budget at floor, scale at minimum). */
  exhaustedWindows = 0;
  /** Consecutive windows under half the target. */
  idleWindows = 0;
  state: GovernorState;
  readonly maxBudget: number;
  history: { at: number; p90: number; drawn: number; step?: GovernorStep }[] = [];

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
    this.floor = Math.min(tier.minBudget, cap(tier));
    this.state = { budget: cap(tier), scale: tier.startScale };
  }

  /** One frame: its cost in ms and the splats drawn. Returns a step when the window that just closed calls for one. */
  sample(now: number, ms: number, drawn = 0): GovernorStep | null {
    if (this.windowStart < 0) this.windowStart = now;
    if (ms > 0 && ms < 1000) this.samples.push(ms);
    this.drawn = drawn;
    if (now - this.windowStart < WINDOW_MS) return null;
    const p = p90(this.samples);
    this.samples = [];
    this.windowStart = now;
    if (p === null) return null;
    const entry: { at: number; p90: number; drawn: number; step?: GovernorStep } = { at: now, p90: p, drawn };
    this.history.push(entry);
    if (this.history.length > 120) this.history.shift();
    let step: GovernorStep | null = null;
    if (this.pending) step = this.judge(p);
    else if (this.settle > 0) this.settle--;
    else {
      const t = this.tier.targetMs;
      this.over = p > t * OVER ? this.over + 1 : 0;
      this.under = p < t * HEADROOM ? this.under + 1 : 0;
      this.idleWindows = p < t * 0.5 ? this.idleWindows + 1 : 0;
      if (this.over >= DOWN_WINDOWS) {
        step = this.down(p);
        this.exhaustedWindows = step ? 0 : this.exhaustedWindows + 1;
      } else {
        if (p <= t * OVER) this.exhaustedWindows = 0;
        if (this.under >= UP_WINDOWS) step = this.up(p);
      }
    }
    if (step) {
      this.over = this.under = 0;
      if (!this.pending) this.settle = 1;
      entry.step = step;
    }
    return step;
  }

  /** The window after a budget step down: keep it, or revert it and raise the floor. */
  private judge(p: number): GovernorStep | null {
    const { from, drawnBefore } = this.pending!;
    this.pending = null;
    this.settle = 1;
    const ratio = drawnBefore > 0 ? this.drawn / drawnBefore : 1;
    const cut = 1 - this.state.budget / from;
    const noEffect = 1 - ratio < cut * NO_EFFECT;
    if (ratio >= CLIFF && !noEffect) return null;
    this.floor = from;
    this.state = { budget: from, scale: this.state.scale };
    const why = ratio < CLIFF ? "dropped to a coarse level" : "had no effect";
    return { ...this.state, reason: `p90 ${p.toFixed(1)} ms: fewer splats ${why}, budget back` };
  }

  private down(p: number): GovernorStep | null {
    const { budget, scale } = this.state;
    const tier = this.tier;
    const binding = this.drawn >= budget * BINDING;
    // Budget first while it is what limits the frame, then resolution (fill rate).
    if (binding && budget > this.floor) {
      this.pending = { from: budget, drawnBefore: this.drawn };
      this.state = { budget: Math.max(this.floor, Math.round(budget * DOWN_FACTOR)), scale };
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
      const f = this.drawn >= budget * BINDING ? UP_FACTOR : UP_FACTOR_FREE;
      this.state = { budget: Math.min(this.maxBudget, Math.round(budget * f)), scale };
      return { ...this.state, reason: `p90 ${p.toFixed(1)} ms, headroom: more splats` };
    }
    return null;
  }
}

/** Start over after the scene changed under the governor (e.g. a switch to brush loading). */
export function resetGovernor(g: FrameGovernor): void {
  g.exhaustedWindows = 0;
  g.idleWindows = 0;
}

const round2 = (v: number) => Math.round(v * 100) / 100;
