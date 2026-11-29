/**
 * The exhibition's walking interface over the splat (embedded mode only):
 * artwork markers, the in-view card, the crosshair, the controls guide, and
 * pause / resume. It mirrors the exhibition's old walk
 * (dist/oculus-walk-prototype) so visitors find the same things in the
 * high-resolution rooms. Opening an artwork is the host's job: the layer only
 * reports which one (onOpenWork) and pauses.
 *
 * Navigation states, as in the old walk:
 *   paused   input stopped, the toolbar offers Resume / drag-to-look / Reset
 *   explore  walking; Escape (or losing the mouse capture) pauses
 */
import * as THREE from "three";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { compassItems, compassTicks } from "./compass";
import { editOf, gizmoAxes, uprightQuaternion, workFromObject, type GizmoMode, type WorkEdit } from "./colliderEdit";
import {
  createPreviewTracker,
  lookOffset,
  pickWork,
  previewCandidate,
  surfaceDistance,
  widgetScale,
  type Vec3,
  type WalkWork,
} from "./targeting";

export type NavigationState = "paused" | "explore";

export interface ExhibitLayerOptions {
  ui: HTMLElement;
  canvas: HTMLCanvasElement;
  camera: THREE.PerspectiveCamera;
  /** Stop or restart walking input (CameraRig.setSuspended). */
  setSuspended(suspended: boolean): void;
  /** Whether a click on the canvas may capture the mouse (false = drag to look). */
  allowPointerLock(allowed: boolean): void;
  /** Metres per world unit, for the distances below (1 for builds in metres). */
  metresPerUnit?: number;
  onOpenWork(id: string): void;
  /** Reset view: back to where this walk started. */
  onReset(): void;
  /** Called when the state or the in-view artwork changes (the host saves it). */
  onChange?(): void;
  /** Debug mode: artwork spheres in the scene and a tuning panel (the host's ?walkDebug=1). */
  debug?: boolean;
  /** Where the debug spheres go. */
  scene?: THREE.Scene;
  /** Eye height in metres now, and a way to change it live (debug panel). */
  eyeHeight?: number;
  setEyeHeight?(metres: number): void;
  /**
   * Debug mode: Save sends each edited collider here. The host saves it; a
   * returned text (or promise of one) shows as the save status.
   */
  onEditWork?(edit: WorkEdit): unknown;
  /** Debug mode: fly freely through everything instead of walking. */
  setFlying?(on: boolean): void;
  /**
   * Tap-to-move: a click / tap on the canvas that opens no artwork walks to
   * where this view ray meets the floor (or stops in front of a wall).
   * Returns true when a walk started.
   */
  walkTo?(origin: [number, number, number], direction: [number, number, number], blockAt?: number): boolean;
}

/**
 * Tuning, in metres and degrees. One rule picks the focused artwork, and the
 * centre dot, the in-view card, the artwork's centre widget and click / Enter
 * all follow it, so they always agree: the artwork the view ray goes through,
 * else the one nearest the centre of view within `lookAngleDeg`, within
 * `focusRange` of its surface. `dwellMs` / `departureMs` steady it.
 */
export const LAYER_TUNING = Object.freeze({ focusRange: 10, lookAngleDeg: 8, markerRange: 30, dwellMs: 120, departureMs: 300 });

const CSS = `
body.embedded .nav-hud, body.embedded .nav-cross { display: none !important; }
.ex-tap { position: fixed; width: 34px; height: 34px; margin: -17px 0 0 -17px; border: 2px solid #fbfaf6; border-radius: 50%;
  box-shadow: 0 0 0 1px #2222227a; pointer-events: none !important; animation: ex-tap .55s ease-out forwards; z-index: 5; }
@keyframes ex-tap { from { transform: scale(.4); opacity: 1; } to { transform: scale(1.15); opacity: 0; } }
/* Light-mode ArtScience-style chrome (In the Ether style study, Nov 2026): Plus Jakarta Sans standing
   in for Artex, paper surfaces, charcoal ink, 24/16 px cards, pill actions, instant hover colour. */
@font-face { font-family: "Plus Jakarta Sans"; src: url("fonts/plus-jakarta-sans-400.woff2") format("woff2"); font-weight: 400; font-display: swap; }
@font-face { font-family: "Plus Jakarta Sans"; src: url("fonts/plus-jakarta-sans-700.woff2") format("woff2"); font-weight: 700; font-display: swap; }
.ex-layer { --ex-paper: #fbfaf6; --ex-paper-glass: #fbfaf6f0; --ex-ink: #222222; --ex-soft: #4d4f49; --ex-rule: #e1e1e1; --ex-focus: #1f5fbf;
  position: fixed; inset: 0; pointer-events: none !important; font: 14px/1.4 "Plus Jakarta Sans", Arial, sans-serif; letter-spacing: .1px; color: var(--ex-ink); }
.ex-layer button { font: 700 14px/16px "Plus Jakarta Sans", Arial, sans-serif; letter-spacing: .16px; cursor: pointer; color: var(--ex-ink);
  min-height: 40px; border: 1px solid var(--ex-ink); background: var(--ex-paper-glass); padding: 10px 20px; border-radius: 32px; }
.ex-layer button:hover { color: var(--ex-soft); border-color: var(--ex-soft); }
.ex-layer button:focus-visible { outline: 3px solid var(--ex-focus); outline-offset: 3px; }
.ex-layer .ex-primary, .ex-preview .ex-open, .ex-guide .ex-start, .ex-tools .ex-resume { background: var(--ex-ink) !important; border-color: var(--ex-ink) !important; color: #fff !important; }
.ex-layer .ex-primary:hover, .ex-preview .ex-open:hover, .ex-guide .ex-start:hover, .ex-tools .ex-resume:hover { background: #3a3a3a !important; border-color: #3a3a3a !important; }
.ex-layer > * { pointer-events: auto; }
.ex-markers { position: absolute; inset: 0; pointer-events: none !important; isolation: isolate; }
.ex-marker { position: absolute; transform: translate(-50%, -50%) scale(var(--s, 1)); z-index: var(--o, 1); pointer-events: auto;
  display: flex; align-items: center; gap: 6px; min-height: 30px !important; padding: 4px 12px 4px 4px !important; font: 700 11px/14px "Plus Jakarta Sans", Arial, sans-serif !important;
  background: var(--ex-paper-glass) !important; border: 1px solid var(--ex-rule) !important; border-radius: 32px !important; box-shadow: 0 4px 16px #14141424; }
.ex-marker::before { content: ""; width: 18px; height: 18px; border-radius: 50%; background: var(--ex-ink); box-shadow: inset 0 0 0 5px var(--ex-paper); border: 1px solid var(--ex-ink); }
.ex-marker.selected { border: 2px solid var(--ex-ink) !important; background: #fff !important; }
body.ex-captured .ex-marker { pointer-events: none; }
.ex-target { position: absolute; top: 50%; left: 50%; width: 9px; height: 9px; border: 1px solid #fff; background: #22222288; border-radius: 50%;
  transform: translate(-50%, -50%); pointer-events: none !important; box-shadow: 0 0 0 1px #2222227a; transition: width .16s ease, height .16s ease; }
.ex-target.selectable { width: 17px; height: 17px; background: var(--ex-paper); border: 4px solid var(--ex-ink); }
/* In-view card: slides in from its edge like the museum's feature cards. */
.ex-preview { position: absolute; right: 32px; top: 28%; width: 300px; background: var(--ex-paper-glass); border: 1px solid var(--ex-rule); padding: 24px;
  box-shadow: 0 24px 60px #14141429; border-radius: 24px; backdrop-filter: blur(8px); }
.ex-preview:not([hidden]) { animation: ex-card-in .32s cubic-bezier(.2, .7, .2, 1) both; }
@keyframes ex-card-in { from { opacity: 0; transform: translateX(16px); } }
.ex-eyebrow { margin: 0 0 12px; font-size: 12px; line-height: 15px; letter-spacing: .32px; font-weight: 400; text-transform: uppercase; color: var(--ex-soft); }
.ex-preview h2 { font: 700 26px/32px "Plus Jakarta Sans", Arial, sans-serif; letter-spacing: .16px; margin: 0 0 6px; }
.ex-preview .ex-artist { font-size: 14px; line-height: 18px; color: var(--ex-ink); margin: 0 0 10px; }
.ex-preview .ex-summary { font-size: 14px; line-height: 20px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; margin: 0 0 16px; color: var(--ex-soft); }
.ex-preview .ex-open { display: inline-flex; align-items: center; min-height: 44px; margin: 0 0 12px; padding: 12px 24px; font-size: 16px; line-height: 20px; }
.ex-preview small { display: block; font-size: 12px; line-height: 15px; letter-spacing: .32px; color: var(--ex-soft); }
/* Orientation guide: a paper card that rises in. */
.ex-guide { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); width: min(440px, calc(100vw - 32px));
  max-height: calc(100dvh - 40px); overflow: auto; padding: 28px 32px 32px; background: var(--ex-paper-glass); border: 1px solid var(--ex-rule); border-radius: 24px;
  box-shadow: 0 24px 90px #14141440; backdrop-filter: blur(10px); }
.ex-guide:not([hidden]) { animation: ex-guide-in .4s cubic-bezier(.2, .7, .2, 1) both; }
@keyframes ex-guide-in { from { opacity: 0; transform: translate(-50%, calc(-50% + 14px)); } }
.ex-guide h2 { margin: 0; font: 700 clamp(26px, 4vw, 37px)/1.2 "Plus Jakarta Sans", Arial, sans-serif; letter-spacing: 0; }
.ex-guide h2:focus { outline: none; }
.ex-guide dl { margin: 18px 0 20px; }
.ex-guide dl > div { display: grid; grid-template-columns: 80px 1fr; gap: 12px; padding: 12px 0; border-top: 1px solid var(--ex-rule); }
.ex-guide dt { font-weight: 700; font-size: 12px; line-height: 18px; letter-spacing: .32px; text-transform: uppercase; }
.ex-guide dd { margin: 0; line-height: 20px; }
.ex-guide kbd { display: inline-block; min-width: 22px; padding: 1px 5px; border: 1px solid #b9bdb1; border-bottom-width: 2px; border-radius: 6px; background: #fff;
  text-align: center; font: 700 11px/16px "Plus Jakarta Sans", Arial, sans-serif; }
.ex-guide .ex-start { display: inline-flex; min-height: 48px; align-items: center; gap: 10px; padding: 12px 24px; font-size: 18px; line-height: 22px; }
.ex-touch { display: none; }
.ex-tools { position: absolute; left: 24px; bottom: 24px; display: flex; gap: 8px; flex-wrap: wrap; max-width: calc(100vw - 48px); }
.ex-tools button { box-shadow: 0 4px 16px #14141424; backdrop-filter: blur(6px); }
.ex-compass { position: absolute; left: 50%; bottom: 18px; width: min(560px, calc(100vw - 32px)); height: 46px; transform: translateX(-50%);
  pointer-events: none !important; color: #fbfaf6; text-shadow: 0 0 3px #0009; }
.ex-compass-line { position: absolute; left: 0; right: 0; top: 22px; height: 1px; background: linear-gradient(90deg, transparent, #fbfaf6b0 12%, #fbfaf6b0 88%, transparent); }
.ex-compass-tick { position: absolute; top: 18px; width: 1px; height: 9px; background: #fbfaf680; }
.ex-compass-tick.major { top: 15px; height: 15px; background: #fbfaf6c0; }
.ex-compass-centre { position: absolute; left: 50%; top: 12px; width: 0; height: 0; border: 5px solid transparent; border-top-color: #fbfaf6; transform: translateX(-50%); }
.ex-compass-item { position: absolute; top: 22px; display: grid; justify-items: center; transform: translate(-50%, -50%) scale(var(--s, 1)); transform-origin: 50% 50%; }
.ex-compass-dot { width: 10px; height: 10px; border-radius: 50%; border: 1.5px solid #fbfaf6; background: #222222cc; box-shadow: 0 0 4px #0008; }
.ex-compass-item.pinned { opacity: .55; }
.ex-compass-item.pinned .ex-compass-dot { border-radius: 2px; }
.ex-compass-item.centred .ex-compass-dot { background: #fbfaf6; }
.ex-compass-label { position: absolute; top: 14px; white-space: nowrap; font: 700 10px/12px "Plus Jakarta Sans", Arial, sans-serif; letter-spacing: .32px; transform: scale(calc(1 / var(--s, 1))); transform-origin: 50% 0; }
.ex-hint { position: absolute; left: 50%; bottom: 72px; transform: translateX(-50%); padding: 6px 14px; border-radius: 32px; font-size: 12px; line-height: 15px;
  background: var(--ex-paper-glass); color: var(--ex-ink); pointer-events: none !important; white-space: nowrap; }
.ex-focus { position: absolute; transform: translate(-50%, -50%); padding: 0 !important; border: 0 !important; background: none !important;
  display: grid; justify-items: center; gap: 8px; pointer-events: auto; }
body.ex-captured .ex-focus { pointer-events: none; }
.ex-focus-ring { width: var(--ring, 64px); height: var(--ring, 64px); border-radius: 50%; border: 3px solid #fbfaf6; box-shadow: 0 0 0 2px #222222, inset 0 0 0 2px #222222;
  background: radial-gradient(circle, #222222 0 5px, transparent 6px); }
.ex-focus-label { padding: 6px 14px; border-radius: 32px; background: var(--ex-paper-glass); border: 1px solid var(--ex-rule); font: 700 12px/15px "Plus Jakarta Sans", Arial, sans-serif; white-space: nowrap; }
@media (prefers-reduced-motion: no-preference) { .ex-focus-ring { animation: ex-pulse 1.6s ease-in-out infinite; } }
@keyframes ex-pulse { 50% { transform: scale(1.08); } }
.ex-debug { position: absolute; left: 16px; top: 16px; width: 300px; padding: 12px 14px; background: #10130fe6; color: #e8eee2; border-radius: 4px; font-size: 11px; }
.ex-debug .ex-eyebrow { color: #a6c28e; margin-bottom: 8px; }
.ex-debug label { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; margin: 6px 0; }
.ex-debug input { grid-column: 1 / -1; width: 100%; }
.ex-debug pre { margin: 8px 0; font: 10px/1.45 monospace; white-space: pre; overflow: hidden; }
.ex-debug-note { margin: 0; color: #b9c4b0; line-height: 1.4; }
.ex-debug .ex-edit { display: flex; flex-wrap: wrap; gap: 4px; margin: 8px 0 6px; }
.ex-debug .ex-edit button { padding: 4px 8px; font-size: 11px; background: #2a3127; color: #e8eee2; border-color: #4d5a46; }
.ex-debug .ex-edit button[aria-pressed="true"] { background: #a6c28e; color: #10130f; border-color: #a6c28e; }
.ex-debug .ex-edit-status { margin: 0 0 6px; color: #e8d08e; min-height: 1.4em; }
@media (pointer: coarse) { .ex-touch { display: block; } .ex-keyboard { display: none; } }
@media (max-width: 700px) {
  .ex-preview { left: 16px; right: 16px; top: auto; bottom: 150px; width: auto; padding: 16px 20px; border-radius: 16px; }
  .ex-preview:not([hidden]) { animation-name: ex-card-up; }
  .ex-preview .ex-eyebrow, .ex-preview small { display: none; }
  .ex-preview h2 { font-size: 20px; line-height: 26px; margin-bottom: 4px; }
  .ex-preview .ex-summary { -webkit-line-clamp: 2; font-size: 13px; line-height: 18px; margin-bottom: 12px; }
  .ex-preview .ex-open { min-height: 40px; padding: 8px 16px; font-size: 14px; margin: 0; }
  .ex-guide { padding: 24px; }
  .ex-guide .ex-start { width: 100%; justify-content: space-between; padding: 8px 16px; font-size: 16px; }
  .ex-tools { left: 16px; bottom: 16px; gap: 6px; }
  .ex-tools button { min-height: 36px; padding: 8px 14px; font-size: 12px; }
  .ex-marker { font-size: 10px !important; }
  .ex-hint { display: none; }
  .ex-compass { bottom: 64px; }
}
@keyframes ex-card-up { from { opacity: 0; transform: translateY(12px); } }
@media (prefers-reduced-motion: reduce) { .ex-layer * { transition: none !important; animation: none !important; } }
`;

function injectCss(): void {
  if (document.getElementById("ex-layer-css")) return;
  const s = document.createElement("style");
  s.id = "ex-layer-css";
  s.textContent = CSS;
  document.head.append(s);
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(className: string, text: string, onClick: () => void): HTMLButtonElement {
  const b = el("button", className, text);
  b.type = "button";
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    onClick();
  });
  return b;
}

const coarse = () => window.matchMedia?.("(pointer: coarse)").matches === true;

export class ExhibitLayer {
  private works: WalkWork[] = [];
  private state: NavigationState = "paused";
  private preview: string | null = null;
  private targeted: string | null = null;
  private dragOnly = false;
  private wasLocked = false;
  private tracker = createPreviewTracker({ dwellMs: LAYER_TUNING.dwellMs, departureMs: LAYER_TUNING.departureMs });
  private readonly root = el("div", "ex-layer");
  private readonly markers = el("div", "ex-markers");
  private readonly target = el("span", "ex-target");
  private readonly card = el("aside", "ex-preview");
  private readonly cardTitle = el("h2");
  private readonly cardArtist = el("p", "ex-artist");
  private readonly cardSummary = el("p", "ex-summary");
  private readonly cardHint = el("small");
  private readonly guide = el("aside", "ex-guide");
  private readonly guideTitle = el("h2", "", "Explore the 3D tour");
  private readonly tools = el("nav", "ex-tools");
  private readonly resumeButton: HTMLButtonElement;
  private readonly pauseButton: HTMLButtonElement;
  private readonly hint = el("div", "ex-hint");
  // The compass strip: heading ticks, and each artwork's bearing, sized by distance.
  private readonly compass = el("div", "ex-compass");
  private readonly compassTicks = el("div");
  private readonly compassIcons = new Map<string, { root: HTMLElement; label: HTMLElement }>();
  private readonly markerById = new Map<string, HTMLButtonElement>();
  private readonly abort = new AbortController();
  private readonly v = new THREE.Vector3();
  private readonly ray = new THREE.Raycaster();
  private down: { x: number; y: number } | null = null;
  private readonly mpu: number;
  readonly tuning: { focusRange: number; lookAngleDeg: number; markerRange: number; dwellMs: number; departureMs: number } = { ...LAYER_TUNING };
  private focused: string | null = null;
  private readonly focusWidget = el("button", "ex-focus");
  private readonly debugGroup = new THREE.Group();
  private readonly debugSpheres = new Map<string, THREE.LineSegments>();
  private readonly debugPanel = el("aside", "ex-debug");
  private readonly debugReadout = el("pre");
  // Collider editing (debug mode): the gizmo, which collider it holds, and the panel's controls.
  private gizmo: TransformControls | null = null;
  private editing = false;
  private editMode: GizmoMode = "translate";
  private selected: string | null = null;
  private gizmoUsed = false;
  private readonly fitted = new Map<string, WalkWork>();
  private readonly pending = new Map<string, WorkEdit>();
  private readonly editButtons = new Map<string, HTMLButtonElement>();
  private readonly editStatus = el("p", "ex-edit-status");

  constructor(private readonly o: ExhibitLayerOptions) {
    injectCss();
    this.mpu = o.metresPerUnit && o.metresPerUnit > 0 ? o.metresPerUnit : 1;
    o.canvas.tabIndex = 0;
    o.canvas.setAttribute("aria-label", "Exhibition room. Click to explore, then use W A S D or the arrow keys to move and the mouse to look.");

    this.card.setAttribute("aria-live", "polite");
    this.card.setAttribute("aria-label", "Artwork in view");
    this.card.append(el("p", "ex-eyebrow", "IN VIEW"), this.cardTitle, this.cardArtist, this.cardSummary,
      button("ex-open", "View artwork ↗", () => this.preview && this.open(this.preview)), this.cardHint);
    this.card.hidden = true;

    this.guide.setAttribute("role", "dialog");
    this.guide.setAttribute("aria-label", "Explore the 3D tour");
    this.guideTitle.tabIndex = -1;
    const dl = el("dl");
    dl.innerHTML =
      '<div><dt>Move</dt><dd class="ex-keyboard"><kbd>W</kbd> <kbd>A</kbd> <kbd>S</kbd> <kbd>D</kbd> or the arrow keys. Hold <kbd>Shift</kbd> to go faster.</dd>' +
      '<dd class="ex-touch">Drag on the left side of the screen.</dd></div>' +
      '<div><dt>Look</dt><dd class="ex-keyboard">Move the mouse. <kbd>Esc</kbd> pauses.</dd><dd class="ex-touch">Drag on the right side of the screen.</dd></div>' +
      '<div><dt>Find art</dt><dd>Look at an artwork, or select its marker, to open it.</dd></div>';
    this.guide.append(this.guideTitle, dl, button("ex-start", "Start exploring ↗", () => this.resume(this.dragOnly)));
    this.guide.hidden = true;

    this.resumeButton = button("ex-resume", "Resume exploring →", () => this.resume(false));
    this.pauseButton = button("ex-pause", "Pause", () => this.pause(true));
    this.tools.setAttribute("aria-label", "Walk controls");
    this.tools.append(
      this.resumeButton,
      button("ex-drag", "Use drag-to-look", () => this.resume(true)),
      button("ex-reset", "Reset view", () => {
        this.tracker.reset();
        this.setPreview(null);
        o.onReset();
      }),
      this.pauseButton,
    );

    this.focusWidget.type = "button";
    this.focusWidget.hidden = true;
    this.focusWidget.innerHTML = '<span class="ex-focus-ring" aria-hidden="true"></span><span class="ex-focus-label"></span>';
    this.focusWidget.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.focused) this.open(this.focused);
    });
    this.compass.setAttribute("aria-hidden", "true");
    this.compass.append(el("div", "ex-compass-line"), this.compassTicks, el("div", "ex-compass-centre"));
    this.root.append(this.markers, this.focusWidget, this.target, this.card, this.guide, this.tools, this.hint, this.compass);
    if (o.debug) this.buildDebug();
    this.editing = !!this.gizmo;
    o.ui.append(this.root);

    const opts = { signal: this.abort.signal };
    document.addEventListener("pointerlockchange", () => this.onLockChange(), opts);
    // Capture phase: decide before the walk input sees the click.
    o.canvas.addEventListener("pointerdown", (e) => (this.down = { x: e.clientX, y: e.clientY }), { ...opts, capture: true });
    o.canvas.addEventListener("click", (e) => this.onCanvasClick(e), opts);
    window.addEventListener("keydown", (e) => this.onKey(e), opts);
    this.sync();
  }

  get navigation(): NavigationState {
    return this.state;
  }

  get inView(): string | null {
    return this.preview;
  }

  get guideOpen(): boolean {
    return !this.guide.hidden;
  }

  get diagnostics() {
    return { navigation: this.state, preview: this.preview, targeted: this.targeted, guide: this.guideOpen, works: this.works.map((w) => w.id) };
  }

  setWorks(works: WalkWork[]): void {
    this.works = works;
    this.fitted.clear();
    for (const w of works) {
      const { fitted, ...rest } = w;
      this.fitted.set(w.id, structuredClone(fitted ? { ...rest, ...fitted } : rest));
    }
    this.select(null);
    this.markers.replaceChildren();
    this.markerById.clear();
    for (const w of works) {
      const b = button("ex-marker", "Click to view", () => this.open(w.id));
      b.setAttribute("aria-label", `View ${w.title}`);
      b.dataset.work = w.id;
      b.hidden = true;
      this.markers.append(b);
      this.markerById.set(w.id, b);
    }
    for (const c of this.compassIcons.values()) c.root.remove();
    this.compassIcons.clear();
    for (const w of works) {
      const root = el("div", "ex-compass-item"), label = el("span", "ex-compass-label");
      root.append(el("span", "ex-compass-dot"), label);
      root.hidden = true;
      this.compass.append(root);
      this.compassIcons.set(w.id, { root, label });
    }
    if (this.preview && !works.some((w) => w.id === this.preview)) this.setPreview(null);
    if (this.o.debug) this.syncDebugSpheres();
  }

  /** The first-visit guide; walking starts from its button. */
  showGuide(): void {
    this.pause(false);
    this.guide.hidden = false;
    this.sync();
    this.guideTitle.focus({ preventScroll: true });
  }

  /** Show an artwork's in-view card (arriving at it, or back from its full card). */
  setPreview(id: string | null): void {
    const next = id && this.works.some((w) => w.id === id) ? id : null;
    if (next === this.preview) return;
    this.preview = next;
    this.tracker.reset(next);
    this.renderCard();
    this.o.onChange?.();
  }

  pause(focus = false): void {
    if (document.pointerLockElement === this.o.canvas) document.exitPointerLock();
    this.wasLocked = false;
    this.o.setSuspended(true);
    const changed = this.state !== "paused";
    this.state = "paused";
    this.sync();
    if (focus) this.resumeButton.focus({ preventScroll: true });
    if (changed) this.o.onChange?.();
  }

  resume(dragOnly = false): void {
    this.guide.hidden = true;
    // The debug view: drag to look and fly, so the mouse stays free for the gizmo.
    this.dragOnly = dragOnly || coarse() || this.editing;
    if (this.editing) this.o.setFlying?.(true);
    this.o.allowPointerLock(!this.dragOnly);
    this.o.setSuspended(false);
    const changed = this.state !== "explore";
    this.state = "explore";
    if (!this.dragOnly && this.o.canvas.requestPointerLock) {
      try {
        const p = this.o.canvas.requestPointerLock() as unknown as Promise<void> | undefined;
        p?.catch?.(() => this.sync());
      } catch {
        /* Drag to look still works. */
      }
    }
    this.o.canvas.focus({ preventScroll: true });
    this.sync();
    if (changed) this.o.onChange?.();
  }

  /** Escape from the walk: true when it only paused (the host leaves the walk otherwise). */
  escape(): boolean {
    if (this.state === "explore") {
      this.pause(true);
      return true;
    }
    return false;
  }

  /** Per frame: markers, crosshair and the in-view card follow the camera. */
  update(now: number): void {
    const cam = this.o.camera;
    const eye: Vec3 = [cam.position.x, cam.position.y, cam.position.z];
    cam.getWorldDirection(this.v);
    const dir: Vec3 = [this.v.x, this.v.y, this.v.z];
    const exploring = this.state === "explore";

    const t = this.tuning, range = t.focusRange / this.mpu;
    if (exploring) {
      // One focused artwork drives the dot, the card, the centre widget and click / Enter.
      const raw = pickWork(eye, dir, this.works, range) ?? previewCandidate(eye, dir, this.works, (t.lookAngleDeg * Math.PI) / 180, range);
      this.focused = this.tracker.update(raw, now);
      this.targeted = this.focused;
      if (this.focused !== this.preview) {
        this.preview = this.focused;
        this.renderCard();
        this.o.onChange?.();
      }
    } else {
      this.targeted = null;
      this.focused = null;
    }
    this.target.classList.toggle("selectable", !!this.targeted);

    const w = this.o.canvas.clientWidth;
    const h = this.o.canvas.clientHeight;
    cam.updateMatrixWorld();
    for (const work of this.works) {
      const b = this.markerById.get(work.id);
      if (!b) continue;
      const camSpace = this.v.set(...work.anchor).applyMatrix4(cam.matrixWorldInverse);
      const lookAngle = Math.atan2(Math.hypot(camSpace.x, camSpace.y), -camSpace.z);
      const p = this.v.set(...work.anchor).project(cam);
      // The focused artwork shows its centre widget instead of its marker.
      const visible = work.id !== this.focused && camSpace.z < 0 && p.z < 1 && Math.abs(p.x) < 0.95 && Math.abs(p.y) < 0.88 && surfaceDistance(eye, work) <= t.markerRange / this.mpu && this.guide.hidden;
      b.hidden = !visible;
      if (!visible) continue;
      const s = widgetScale(lookAngle);
      b.style.left = `${((p.x + 1) / 2) * w}px`;
      b.style.top = `${((1 - p.y) / 2) * h}px`;
      b.style.setProperty("--s", s.toFixed(3));
      b.style.setProperty("--o", String(Math.round(s * 100)));
      b.classList.toggle("selected", work.id === this.targeted || work.id === this.preview);
    }
    this.placeFocusWidget(eye, w, h);
    this.updateCompass(eye, dir, exploring);
    if (this.o.debug) this.updateDebug(eye, dir);
  }

  /** The compass strip follows the view: ticks every 15°, artworks by bearing, pinned to the edge when behind. */
  private updateCompass(eye: Vec3, dir: Vec3, exploring: boolean): void {
    this.compass.hidden = !exploring || !this.guide.hidden;
    if (this.compass.hidden) return;
    const pct = (x: number) => `${((x + 1) / 2) * 100}%`;
    const ticks = compassTicks(dir);
    while (this.compassTicks.children.length < ticks.length) this.compassTicks.append(el("div", "ex-compass-tick"));
    [...this.compassTicks.children].forEach((t, i) => {
      const tick = ticks[i], e = t as HTMLElement;
      e.hidden = !tick;
      if (!tick) return;
      e.style.left = pct(tick.x);
      e.classList.toggle("major", tick.major);
    });
    const items = compassItems(eye, dir, this.works, this.mpu);
    const shown = new Set(items.map((i) => i.id));
    for (const [id, c] of this.compassIcons) if (!shown.has(id)) c.root.hidden = true;
    for (const item of items) {
      const c = this.compassIcons.get(item.id);
      if (!c) continue;
      const work = this.works.find((x) => x.id === item.id);
      c.root.hidden = false;
      c.root.style.left = pct(item.x);
      c.root.style.setProperty("--s", item.scale.toFixed(3));
      c.root.classList.toggle("pinned", item.pinned);
      const centred = item.centred || item.id === this.focused;
      c.root.classList.toggle("centred", centred);
      c.label.textContent = centred ? `${work?.title ?? item.id} · ${Math.round(item.distance)} m` : "";
      this.compass.append(c.root); // nearer icons last, so on top
    }
  }

  /** The world-anchored widget at the focused artwork's centre: a ring sized by distance, and its title. */
  private placeFocusWidget(eye: Vec3, w: number, h: number): void {
    const work = this.focused ? this.works.find((x) => x.id === this.focused) : undefined;
    const cam = this.o.camera;
    if (!work) {
      this.focusWidget.hidden = true;
      return;
    }
    const camSpace = this.v.set(...work.center).applyMatrix4(cam.matrixWorldInverse);
    const p = this.v.set(...work.center).project(cam);
    if (camSpace.z >= 0 || p.z >= 1) {
      this.focusWidget.hidden = true;
      return;
    }
    const distance = Math.max(1e-6, Math.hypot(work.center[0] - eye[0], work.center[1] - eye[1], work.center[2] - eye[2]));
    // A ring a fifth of the artwork's sphere across, kept between 44 and 120 px.
    const px = ((work.radius * 0.4) / (distance * Math.tan(THREE.MathUtils.degToRad(cam.fov) / 2))) * (h / 2);
    this.focusWidget.hidden = false;
    this.focusWidget.style.left = `${Math.min(w - 24, Math.max(24, ((p.x + 1) / 2) * w))}px`;
    this.focusWidget.style.top = `${Math.min(h - 24, Math.max(24, ((1 - p.y) / 2) * h))}px`;
    this.focusWidget.style.setProperty("--ring", `${Math.round(Math.min(120, Math.max(44, px)))}px`);
    this.focusWidget.setAttribute("aria-label", `View ${work.title}`);
    (this.focusWidget.querySelector(".ex-focus-label") as HTMLElement).textContent = `${work.title} · click to view`;
  }

  private buildDebug(): void {
    this.debugGroup.name = "exhibit-debug";
    this.o.scene?.add(this.debugGroup);
    const row = (label: string, min: number, max: number, step: number, value: number, unit: string, set: (v: number) => void) => {
      const wrap = el("label");
      const out = el("output", "", `${value}${unit}`);
      const input = el("input");
      Object.assign(input, { type: "range", min: String(min), max: String(max), step: String(step), value: String(value) });
      input.addEventListener("input", () => {
        const v = Number(input.value);
        out.textContent = `${v}${unit}`;
        set(v);
      });
      wrap.append(el("span", "", label), out, input);
      return wrap;
    };
    const t = this.tuning;
    this.debugPanel.append(el("p", "ex-eyebrow", "WALK DEBUG"));
    if (this.o.setEyeHeight && this.o.eyeHeight !== undefined)
      this.debugPanel.append(row("Eye height", 0.8, 3.5, 0.05, this.o.eyeHeight, " m", (v) => this.o.setEyeHeight?.(v)));
    this.debugPanel.append(
      row("Focus range", 1, 30, 0.5, t.focusRange, " m", (v) => (t.focusRange = v)),
      row("Look angle", 0, 20, 0.5, t.lookAngleDeg, "°", (v) => (t.lookAngleDeg = v)),
      row("Marker range", 5, 80, 1, t.markerRange, " m", (v) => (t.markerRange = v)),
      row("Card delay", 0, 600, 10, t.dwellMs, " ms", (v) => {
        t.dwellMs = v;
        this.tracker = createPreviewTracker({ dwellMs: t.dwellMs, departureMs: t.departureMs });
      }),
      this.buildEditControls(),
      this.editStatus,
      this.debugReadout,
      el("p", "ex-debug-note", "Orange: artwork boxes and wall planes (look and pick; they don't block walking). Red: marker anchors. Green: focused. Blue: selected for editing. Colours on the floor and walls: collision mesh. Shift+N toggles the collision mesh."),
    );
    this.root.append(this.debugPanel);
    this.buildGizmo();
    this.syncDebugSpheres();
  }

  private syncDebugSpheres(): void {
    for (const l of this.debugSpheres.values()) {
      l.geometry.dispose();
      (l.material as THREE.Material).dispose();
    }
    this.debugGroup.clear();
    this.debugSpheres.clear();
    for (const w of this.works) {
      // The artwork's box, or its wall plane (no depth), as used for looking and clicking.
      const lines = new THREE.LineSegments(undefined, new THREE.LineBasicMaterial({ color: 0xffa040, transparent: true, opacity: 0.8, depthTest: false }));
      if (w.box) {
        const [hx, hy, hz] = w.box.half;
        const box = new THREE.BoxGeometry(hx * 2, hy * 2, Math.max(hz * 2, 1e-4));
        lines.geometry = new THREE.EdgesGeometry(box);
        box.dispose();
        const [a, b, c] = w.box.axes.map((v) => new THREE.Vector3(...v));
        lines.quaternion.setFromRotationMatrix(new THREE.Matrix4().makeBasis(a, b, c));
      } else {
        const sphere = new THREE.SphereGeometry(w.radius, 16, 10);
        lines.geometry = new THREE.WireframeGeometry(sphere);
        sphere.dispose();
      }
      lines.position.set(...w.center);
      lines.renderOrder = 1001;
      const anchor = new THREE.Mesh(new THREE.OctahedronGeometry(w.radius * 0.06), new THREE.MeshBasicMaterial({ color: 0xff3060, depthTest: false }));
      // Children inherit the box's rotation: place the anchor in the box's own axes.
      anchor.position.set(w.anchor[0] - w.center[0], w.anchor[1] - w.center[1], w.anchor[2] - w.center[2]).applyQuaternion(lines.quaternion.clone().invert());
      anchor.renderOrder = 1002;
      lines.add(anchor);
      lines.userData = { base: structuredClone(w), anchorLocal: anchor.position.clone() };
      this.debugGroup.add(lines);
      this.debugSpheres.set(w.id, lines);
    }
    if (this.selected) this.select(this.selected);
  }

  // ------------------------------------------------------- collider editing

  private buildEditControls(): HTMLElement {
    const wrap = el("div", "ex-edit");
    const add = (key: string, text: string, onClick: () => void) => {
      const b = button("", text, onClick);
      this.editButtons.set(key, b);
      wrap.append(b);
    };
    add("save", "Save", () => this.save());
    add("translate", "Move (1)", () => this.setEditMode("translate"));
    add("rotate", "Turn (2)", () => this.setEditMode("rotate"));
    add("scale", "Size (3)", () => this.setEditMode("scale"));
    add("reset", "Reset to fitted", () => this.resetSelected());
    this.syncEditControls();
    return wrap;
  }

  private buildGizmo(): void {
    if (!this.o.scene) return;
    const g = new TransformControls(this.o.camera, this.o.canvas);
    g.setSpace("local");
    g.setTranslationSnap(null);
    g.addEventListener("dragging-changed", (e) => {
      const dragging = Boolean((e as { value?: unknown }).value);
      if (dragging) this.gizmoUsed = true;
      // Walking stops while a handle is dragged, so the drag doesn't also turn the view.
      this.o.setSuspended(dragging || this.state !== "explore");
    });
    g.addEventListener("objectChange", () => this.onGizmoChange());
    g.addEventListener("mouseUp", () => this.commitSelected());
    g.getHelper().visible = false;
    this.o.scene.add(g.getHelper());
    this.gizmo = g;
  }

  private setEditMode(mode: GizmoMode): void {
    this.editMode = mode;
    this.gizmo?.setMode(mode);
    this.applyGizmoAxes();
    this.syncEditControls();
  }

  private select(id: string | null): void {
    const g = this.gizmo;
    this.selected = id && this.debugSpheres.has(id) ? id : null;
    for (const [k, l] of this.debugSpheres) (l.material as THREE.LineBasicMaterial).color.setHex(k === this.selected ? 0x50a0ff : 0xffa040);
    if (!g) return;
    if (this.selected) {
      g.attach(this.debugSpheres.get(this.selected)!);
      g.getHelper().visible = true;
      this.applyGizmoAxes();
      const w = this.works.find((x) => x.id === this.selected);
      this.setEditStatus(`${w?.title ?? this.selected}${w?.mount === "wall" ? " (wall plane)" : ""}: drag the handles.`);
    } else {
      g.detach();
      g.getHelper().visible = false;
    }
    this.syncEditControls();
  }

  private applyGizmoAxes(): void {
    const g = this.gizmo, w = this.works.find((x) => x.id === this.selected);
    if (!g || !w) return;
    const show = gizmoAxes(this.editMode, w);
    g.showX = show.x;
    g.showY = show.y;
    g.showZ = show.z;
  }

  /** The gizmo moved the selected box: update the artwork so looking and clicking follow it at once. */
  private onGizmoChange(): void {
    const l = this.selected ? this.debugSpheres.get(this.selected) : undefined;
    if (!l) return;
    if (this.editMode === "rotate") l.quaternion.copy(uprightQuaternion(l.quaternion));
    const { base, anchorLocal } = l.userData as { base: WalkWork; anchorLocal: THREE.Vector3 };
    const next = workFromObject(base, l, anchorLocal);
    const i = this.works.findIndex((w) => w.id === next.id);
    if (i >= 0) this.works[i] = next;
  }

  /** A handle drag ended: keep the edit until Save. */
  private commitSelected(): void {
    const w = this.works.find((x) => x.id === this.selected);
    if (!w) return;
    this.pending.set(w.id, editOf(w));
    this.setEditStatus(this.unsavedText());
    this.syncEditControls();
  }

  private unsavedText(): string {
    const n = this.pending.size;
    return n ? `${n} unsaved change${n === 1 ? "" : "s"} · Save to keep ${n === 1 ? "it" : "them"}.` : "No unsaved changes.";
  }

  private resetSelected(): void {
    const id = this.selected, fitted = id ? this.fitted.get(id) : undefined;
    if (!id || !fitted) return;
    const i = this.works.findIndex((w) => w.id === id);
    if (i >= 0) this.works[i] = structuredClone(fitted);
    this.syncDebugSpheres();
    this.pending.set(id, { id, reset: true });
    this.setEditStatus(this.unsavedText());
    this.syncEditControls();
  }

  /** Save: send every edited collider to the host, one after another. */
  private async save(): Promise<void> {
    if (!this.pending.size) {
      this.setEditStatus("No unsaved changes.");
      return;
    }
    if (!this.o.onEditWork) {
      this.setEditStatus("Nothing can save here: the changes last for this visit only.");
      return;
    }
    const edits = [...this.pending.values()];
    this.setEditStatus(`Saving ${edits.length}…`);
    let last = "";
    for (const edit of edits) {
      try {
        const text = await this.o.onEditWork(edit);
        if (this.pending.get(edit.id) === edit) this.pending.delete(edit.id);
        if (typeof text === "string") last = text;
      } catch (err) {
        this.setEditStatus(`Not saved: ${err instanceof Error ? err.message : String(err)}`);
        this.syncEditControls();
        return;
      }
    }
    // Over postMessage the host's status arrives separately (editStatus); otherwise show the last answer.
    this.setEditStatus(last || (this.pending.size ? this.unsavedText() : "Sent for saving…"));
    this.syncEditControls();
  }

  /** Save status from the host. */
  setEditStatus(text: string): void {
    this.editStatus.textContent = text;
  }

  private syncEditControls(): void {
    for (const [k, b] of this.editButtons) {
      if (k === "save") {
        b.textContent = this.pending.size ? `Save (${this.pending.size})` : "Save";
        b.setAttribute("aria-pressed", "false");
      } else if (k === "reset") b.hidden = !this.editing || !this.selected;
      else {
        b.hidden = !this.editing;
        b.setAttribute("aria-pressed", String(k === this.editMode));
      }
    }
  }

  private updateDebug(eye: Vec3, dir: Vec3): void {
    for (const [id, l] of this.debugSpheres)
      (l.material as THREE.LineBasicMaterial).color.setHex(id === this.selected ? 0x50a0ff : id === this.focused ? 0x40e080 : 0xffa040);
    const m = this.mpu;
    const lines = this.works
      .map((w) => ({ w, d: surfaceDistance(eye, w) * m, a: THREE.MathUtils.radToDeg(lookOffset(eye, dir, w)) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 6)
      .map(({ w, d, a }) => `${w.id === this.focused ? "▶" : " "} ${w.id.padEnd(22).slice(0, 22)} ${d.toFixed(1).padStart(5)} m ${a.toFixed(1).padStart(5)}°`);
    this.debugReadout.textContent = `${this.state} · eye ${(eye[1] * m).toFixed(2)} (exhibition units ×${m})\nfocused: ${this.focused ?? "none"}\n${lines.join("\n")}`;
  }

  dispose(): void {
    this.abort.abort();
    this.root.remove();
    for (const l of this.debugSpheres.values()) l.geometry.dispose();
    this.debugGroup.removeFromParent();
    if (this.gizmo) {
      this.gizmo.detach();
      this.gizmo.getHelper().removeFromParent();
      this.gizmo.dispose();
    }
  }

  // ------------------------------------------------------------- internals

  private open(id: string): void {
    this.pause(false);
    this.setPreview(id);
    this.o.onOpenWork(id);
  }

  private onLockChange(): void {
    const locked = document.pointerLockElement === this.o.canvas;
    // Esc released the mouse while walking: pause, like the old walk.
    if (!locked && this.wasLocked && this.state === "explore") this.pause(true);
    this.wasLocked = locked;
    this.sync();
  }

  private onCanvasClick(e: MouseEvent): void {
    const dragged = this.down ? Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) > 5 : false;
    this.down = null;
    if (!this.guide.hidden) return;
    if (this.editing) {
      // Editing: a click selects the box under the pointer (or clears the selection); a handle drag is not a click.
      const used = this.gizmoUsed;
      this.gizmoUsed = false;
      if (used || dragged) return;
      if (this.state === "paused") this.resume(true);
      const r = this.o.canvas.getBoundingClientRect();
      this.ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2), this.o.camera);
      const { origin: a, direction: d } = this.ray.ray;
      this.select(pickWork([a.x, a.y, a.z], [d.x, d.y, d.z], this.works, Infinity));
      return;
    }
    if (dragged) return;
    // The click that resumes walking only resumes, even over an artwork.
    if (this.state === "paused") {
      this.resume(this.dragOnly);
      return;
    }
    let id = this.targeted;
    if (document.pointerLockElement !== this.o.canvas) {
      const r = this.o.canvas.getBoundingClientRect();
      this.ray.setFromCamera(new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2), this.o.camera);
      const { origin: a, direction: d } = this.ray.ray;
      id = pickWork([a.x, a.y, a.z], [d.x, d.y, d.z], this.works, this.tuning.focusRange / this.mpu);
      // Tap-to-move: a tap that opens no artwork walks to the floor (or a wall) under it. An artwork
      // farther along the ray (beyond opening range) stops the walk in front of it instead of through it.
      if (!id) {
        const far = pickWork([a.x, a.y, a.z], [d.x, d.y, d.z], this.works, Infinity);
        const w = far ? this.works.find((x) => x.id === far) : undefined;
        const blockAt = w ? Math.max(0, (w.center[0] - a.x) * d.x + (w.center[1] - a.y) * d.y + (w.center[2] - a.z) * d.z - w.radius) : undefined;
        if (this.o.walkTo?.([a.x, a.y, a.z], [d.x, d.y, d.z], blockAt)) this.showTap(e.clientX, e.clientY);
      }
    }
    if (id) this.open(id);
  }

  /** A short ring where the visitor tapped to walk. */
  private showTap(x: number, y: number): void {
    const ring = document.createElement("div");
    ring.className = "ex-tap";
    ring.style.left = `${x}px`;
    ring.style.top = `${y}px`;
    document.body.append(ring);
    ring.addEventListener("animationend", () => ring.remove(), { once: true });
    setTimeout(() => ring.remove(), 1000);
  }

  private onKey(e: KeyboardEvent): void {
    const t = e.target;
    const typing = t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement;
    if (this.gizmo && !typing && !e.repeat) {
      const k = e.key.toLowerCase();
      if (this.editing && (k === "1" || k === "2" || k === "3")) return this.setEditMode((["translate", "rotate", "scale"] as const)[Number(k) - 1]);
    }
    if (this.editing) return;
    if (e.key !== "Enter" || this.state !== "explore" || !this.targeted) return;
    if (e.target !== this.o.canvas && e.target !== document.body) return;
    e.preventDefault();
    this.open(this.targeted);
  }

  private renderCard(): void {
    const work = this.works.find((w) => w.id === this.preview);
    this.card.hidden = !work;
    if (!work) return;
    this.cardTitle.textContent = work.title;
    this.cardArtist.textContent = work.artist || "Artist information pending";
    this.cardSummary.textContent = work.summary ?? "";
    this.cardHint.textContent =
      document.pointerLockElement === this.o.canvas ? "Click the work to open it. Esc releases the cursor to use this card." : "Open the full view, then return to this spot.";
  }

  private sync(): void {
    const exploring = this.state === "explore";
    const locked = document.pointerLockElement === this.o.canvas;
    document.body.classList.toggle("ex-captured", locked);
    document.body.dataset.navigation = this.state;
    this.target.hidden = !exploring;
    this.tools.hidden = exploring || !this.guide.hidden;
    this.pauseButton.hidden = true;
    // While exploring without the mouse captured, a Pause button replaces Esc for touch and drag users.
    if (exploring && !locked) {
      this.tools.hidden = false;
      for (const b of this.tools.querySelectorAll("button")) b.hidden = b !== this.pauseButton;
    } else for (const b of this.tools.querySelectorAll("button")) b.hidden = b === this.pauseButton;
    this.hint.textContent = this.editing
      ? "Debug · Drag to look · WASD fly, E up, Q down, Shift faster · Click a box, drag its handles · 1 move, 2 turn, 3 size · Save in the panel"
      : !exploring
      ? "Paused · Click the view to resume"
      : locked
        ? "Explore · Click a work to open it · Esc to pause"
        : coarse()
          ? "Explore · Left side moves · Right side looks"
          : "Explore · Drag to look · WASD or arrows to move · Shift to run";
    this.hint.hidden = !this.guide.hidden;
    this.renderCard();
  }
}
