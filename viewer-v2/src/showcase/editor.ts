/**
 * Showcase path editor (`?showcase=1&edit=1`): fly through the splat, drop and move
 * waypoints from the current view, preview the run, and save the JSON.
 *
 * Fly: WASD / arrows to move, Q / E down / up, drag to look (Spark's fly controls).
 * Keys: Enter add a point after the selected one from the current view, U set the
 * selected point from the view, Delete remove it, [ / ] select previous / next,
 * G fly to the selected point, P preview from the selected point, Esc stop.
 *
 * The path is drawn in the scene: the curve (green), waypoints (white, selected
 * yellow), each look direction (orange), the good-quality zone at floor height
 * (red), and stretches of the curve outside the zone (red dots).
 */
import * as THREE from "three";
import { LineBasicNodeMaterial, MeshBasicNodeMaterial } from "three/webgpu";
import type { Viewer } from "../viewer";
import { insideZone, PathPlayer, serializePath, type ShowcasePath, type Vec3 } from "./path";

interface ShowcaseControls {
  readonly path: ShowcasePath;
  readonly player: PathPlayer;
  readonly clock: number;
  readonly state: string;
  play(atSeconds?: number): boolean;
  pause(): void;
  seek(u: number): void;
  release(): void;
  setPath(next: ShowcasePath): void;
  onState(fn: (s: string) => void): unknown;
}

const clone = (p: ShowcasePath): ShowcasePath => JSON.parse(JSON.stringify(p)) as ShowcasePath;

export class PathEditor {
  private path: ShowcasePath;
  private selected = 0;
  private dirty = false;
  private lookAheadM = 6;
  private readonly group = new THREE.Group();
  private readonly panel: HTMLElement;
  private readonly status: HTMLElement;
  private readonly list: HTMLOListElement;
  private readonly scrub: HTMLInputElement;
  private readonly draftKey: string;

  constructor(
    private readonly viewer: Viewer,
    ui: HTMLElement,
    private readonly show: ShowcaseControls,
    private readonly opts: { saveUrl: string | null; pathUrl: string },
  ) {
    this.path = clone(show.path);
    this.draftKey = `showcase-draft:${opts.pathUrl}`;
    this.group.name = "showcase-editor";
    viewer.scene.add(this.group);

    this.panel = document.createElement("div");
    this.panel.className = "sc-editor";
    this.panel.innerHTML = `
      <header><b class="sc-title"></b> <span class="sc-model"></span> <span class="sc-dirty" title="Unsaved changes"></span></header>
      <div class="sc-row">
        <button data-act="preview" title="P">▶ Preview from point</button>
        <button data-act="start">▶ From start</button>
        <button data-act="stop" title="Esc">■ Stop</button>
      </div>
      <input class="sc-scrub" type="range" min="0" max="1000" value="0" aria-label="Position along the path">
      <div class="sc-row">
        <button data-act="prev" title="[">◀</button>
        <button data-act="goto" title="G">Fly to point</button>
        <button data-act="next" title="]">▶</button>
      </div>
      <div class="sc-row">
        <button data-act="add" title="Enter">+ Add after (view)</button>
        <button data-act="set" title="U">Set from view</button>
        <button data-act="del" title="Delete">Delete</button>
      </div>
      <div class="sc-grid">
        <label>Speed m/s <input data-k="speed" type="number" step="0.05" min="0.05"></label>
        <label>Ease s <input data-k="ease" type="number" step="0.5" min="0"></label>
        <label>Hold start s <input data-k="holdStart" type="number" step="0.5" min="0"></label>
        <label>Hold end s <input data-k="holdEnd" type="number" step="0.5" min="0"></label>
        <label>FOV <input data-k="fov" type="number" step="1" min="20" max="110"></label>
        <label>Look ahead m <input data-k="lookAhead" type="number" step="0.5" min="0.5"></label>
        <label class="sc-check"><input data-k="closed" type="checkbox"> Closed loop</label>
      </div>
      <div class="sc-status"></div>
      <div class="sc-row">
        <button data-act="save">Save</button>
        <button data-act="copy">Copy JSON</button>
        <button data-act="download">Download</button>
        <button data-act="revert">Revert</button>
      </div>
      <ol class="sc-points"></ol>
      <p class="sc-help">Fly: WASD, Q/E down/up, drag to look. Enter add · U set · Del delete · [ ] select · G go · P preview · Esc stop</p>`;
    ui.append(this.panel);
    this.status = this.panel.querySelector(".sc-status")!;
    this.list = this.panel.querySelector(".sc-points")!;
    this.scrub = this.panel.querySelector(".sc-scrub")!;
    (this.panel.querySelector('[data-act="save"]') as HTMLButtonElement).disabled = !opts.saveUrl;
    if (!opts.saveUrl) (this.panel.querySelector('[data-act="save"]') as HTMLButtonElement).title = "Open the editor from the exhibition's local server (node scripts/serve.mjs) to save; or Download";

    this.panel.addEventListener("click", (e) => {
      const act = (e.target as HTMLElement).closest("[data-act]")?.getAttribute("data-act");
      if (act) this.action(act);
      const li = (e.target as HTMLElement).closest("li[data-i]");
      if (li) this.select(Number(li.getAttribute("data-i")), true);
    });
    this.panel.addEventListener("change", (e) => this.field(e.target as HTMLInputElement));
    this.scrub.addEventListener("input", () => {
      this.show.seek(Number(this.scrub.value) / 1000);
    });
    window.addEventListener("keydown", (e) => this.key(e));
    show.onState(() => this.refreshStatus());
    viewer.onFrame.push(() => {
      if (this.show.state === "playing") this.scrub.value = String(Math.round(this.show.player.uAtTime(this.show.clock) * 1000));
    });

    try {
      const draft = localStorage.getItem(this.draftKey);
      if (draft && draft !== serializePath(this.path)) this.flash("An unsaved draft from this browser exists: Revert restores the file, the draft is in localStorage key " + this.draftKey);
    } catch {
      /* storage unavailable */
    }
    this.syncFields();
    this.rebuild();
  }

  private get mpu(): number {
    return this.path.metresPerUnit;
  }

  private action(act: string): void {
    const n = this.path.points.length;
    switch (act) {
      case "preview":
        this.show.seek(this.show.player.uOfPoint(this.selected));
        this.show.play();
        break;
      case "start":
        this.show.play(0);
        break;
      case "stop":
        this.show.release();
        break;
      case "prev":
        this.select((this.selected - 1 + n) % n, true);
        break;
      case "next":
        this.select((this.selected + 1) % n, true);
        break;
      case "goto":
        this.select(this.selected, true);
        break;
      case "add":
        this.edit(() => {
          this.path.points.splice(this.selected + 1, 0, this.fromView());
          this.selected += 1;
        });
        break;
      case "set":
        this.edit(() => {
          const note = this.path.points[this.selected].note;
          this.path.points[this.selected] = { ...this.fromView(), ...(note && { note }) };
        });
        break;
      case "del":
        if (n <= 2) return this.flash("A path needs at least 2 points.");
        this.edit(() => {
          this.path.points.splice(this.selected, 1);
          this.selected = Math.min(this.selected, this.path.points.length - 1);
        });
        break;
      case "save":
        void this.save();
        break;
      case "copy":
        void navigator.clipboard?.writeText(serializePath(this.path)).then(
          () => this.flash("Copied the path JSON."),
          () => this.flash("Copy failed; use Download."),
        );
        break;
      case "download": {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(new Blob([serializePath(this.path)], { type: "application/json" }));
        a.download = `${this.path.id}.json`;
        a.click();
        URL.revokeObjectURL(a.href);
        break;
      }
      case "revert":
        if (this.dirty && !window.confirm("Drop the unsaved changes?")) return;
        this.path = clone(this.show.path);
        void fetch(this.opts.pathUrl, { cache: "no-store" })
          .then((r) => r.json())
          .then((raw) => import("./path").then(({ parsePath }) => parsePath(raw)))
          .then((p) => {
            this.path = p;
            this.dirty = false;
            this.selected = Math.min(this.selected, p.points.length - 1);
            this.apply();
            this.syncFields();
            this.flash("Reloaded the saved file.");
          })
          .catch((err) => this.flash(`Revert failed: ${(err as Error).message}`));
        break;
    }
  }

  private key(e: KeyboardEvent): void {
    const t = e.target as HTMLElement;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
    const map: Record<string, string> = { Enter: "add", u: "set", U: "set", Delete: "del", Backspace: "del", "[": "prev", "]": "next", g: "goto", G: "goto", p: "preview", P: "preview", Escape: "stop" };
    const act = map[e.key];
    if (!act) return;
    e.preventDefault();
    this.action(act);
  }

  private field(input: HTMLInputElement): void {
    const k = input.getAttribute("data-k");
    if (!k) return;
    if (k === "lookAhead") {
      this.lookAheadM = Math.max(0.5, Number(input.value) || 6);
      return;
    }
    this.edit(() => {
      if (k === "closed") this.path.closed = input.checked;
      else {
        const v = Number(input.value);
        if (Number.isFinite(v) && v >= 0) (this.path as unknown as Record<string, number>)[k] = k === "speed" ? Math.max(0.05, v) : v;
      }
    });
  }

  /** A waypoint at the camera, looking `lookAheadM` ahead. */
  private fromView(): { at: Vec3; look: Vec3 } {
    const cam = this.viewer.camera;
    const fwd = new THREE.Vector3(0, 0, -1).applyQuaternion(cam.quaternion);
    const look = cam.position.clone().addScaledVector(fwd, this.lookAheadM / this.mpu);
    return { at: cam.position.toArray() as Vec3, look: look.toArray() as Vec3 };
  }

  private select(i: number, fly: boolean): void {
    this.selected = Math.max(0, Math.min(this.path.points.length - 1, i));
    if (fly) {
      this.show.release();
      const p = this.path.points[this.selected];
      this.viewer.rig.setPose(new THREE.Vector3(...p.at), new THREE.Vector3(...p.look));
      this.scrub.value = String(Math.round(this.show.player.uOfPoint(this.selected) * 1000));
    }
    this.rebuild();
  }

  private edit(fn: () => void): void {
    fn();
    this.dirty = true;
    this.apply();
    try {
      localStorage.setItem(this.draftKey, serializePath(this.path));
    } catch {
      /* storage unavailable */
    }
  }

  private apply(): void {
    this.show.setPath(clone(this.path));
    this.rebuild();
  }

  private async save(): Promise<void> {
    if (!this.opts.saveUrl) return;
    this.flash("Saving…");
    try {
      const res = await fetch(this.opts.saveUrl, { method: "PUT", headers: { "content-type": "application/json" }, body: serializePath(this.path) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
      this.dirty = false;
      try {
        localStorage.removeItem(this.draftKey);
      } catch {
        /* storage unavailable */
      }
      this.flash(`Saved ${(body as { file?: string }).file ?? this.opts.saveUrl}.`);
    } catch (err) {
      this.flash(`Save failed: ${(err as Error).message}`);
    }
    this.refreshStatus();
  }

  private flash(text: string): void {
    this.refreshStatus(text);
  }

  private syncFields(): void {
    const set = (k: string, v: number | boolean) => {
      const el = this.panel.querySelector(`[data-k="${k}"]`) as HTMLInputElement | null;
      if (!el) return;
      if (typeof v === "boolean") el.checked = v;
      else el.value = String(v);
    };
    set("speed", this.path.speed);
    set("ease", this.path.ease);
    set("holdStart", this.path.holdStart);
    set("holdEnd", this.path.holdEnd);
    set("fov", this.path.fov);
    set("closed", this.path.closed);
    set("lookAhead", this.lookAheadM);
    (this.panel.querySelector(".sc-title") as HTMLElement).textContent = this.path.title;
    (this.panel.querySelector(".sc-model") as HTMLElement).textContent = this.path.model;
  }

  private refreshStatus(message?: string): void {
    const pl = this.show.player;
    const exits = this.exitCount;
    this.status.textContent =
      `Point ${this.selected + 1} of ${this.path.points.length} · ${pl.lengthM.toFixed(0)} m · ${pl.durationS.toFixed(0)} s · ` +
      (this.path.zone ? (exits ? `leaves the zone in ${exits} place${exits > 1 ? "s" : ""}` : "inside the zone") : "no zone") +
      ` · ${this.show.state}` +
      (message ? `\n${message}` : "");
    (this.panel.querySelector(".sc-dirty") as HTMLElement).textContent = this.dirty ? "● unsaved" : "";
    this.list.replaceChildren(
      ...this.path.points.map((p, i) => {
        const li = document.createElement("li");
        li.dataset.i = String(i);
        li.className = i === this.selected ? "sel" : "";
        const out = this.path.zone && !insideZone(this.path.zone, p.at[0], p.at[2]);
        li.textContent = `${p.at.map((v) => v.toFixed(2)).join(", ")}${out ? "  (outside zone)" : ""}${p.note ? ` · ${p.note}` : ""}`;
        return li;
      }),
    );
  }

  private exitCount = 0;

  /** Redraw the path overlay. */
  private rebuild(): void {
    for (const c of [...this.group.children]) {
      this.group.remove(c);
      c.traverse((o) => {
        const m = o as THREE.Mesh;
        m.geometry?.dispose();
        (m.material as THREE.Material | undefined)?.dispose?.();
      });
    }
    const gsl = !!this.viewer.gsl;
    const lineMat = (color: number) => (gsl ? new LineBasicNodeMaterial({ color, depthTest: false, transparent: true }) : new THREE.LineBasicMaterial({ color, depthTest: false, transparent: true }));
    const meshMat = (color: number) => (gsl ? new MeshBasicNodeMaterial({ color, depthTest: false, transparent: true }) : new THREE.MeshBasicMaterial({ color, depthTest: false, transparent: true }));
    const player = new PathPlayer(this.path);
    const samples = 600;
    const pts: THREE.Vector3[] = [];
    const outside: THREE.Vector3[] = [];
    const pose = { position: new THREE.Vector3(), target: new THREE.Vector3() };
    let runs = 0;
    let wasOut = false;
    for (let i = 0; i <= samples; i++) {
      player.poseAtU(i / samples, pose);
      pts.push(pose.position.clone());
      const out = !!this.path.zone && !insideZone(this.path.zone, pose.position.x, pose.position.z);
      if (out) outside.push(pose.position.clone());
      if (out && !wasOut) runs++;
      wasOut = out;
    }
    this.exitCount = runs;
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints(pts), lineMat(0x3dff6a));
    const looks: THREE.Vector3[] = [];
    const r = 0.25 / this.mpu;
    this.path.points.forEach((p, i) => {
      const m = new THREE.Mesh(new THREE.OctahedronGeometry(i === this.selected ? r * 1.6 : r), meshMat(i === this.selected ? 0xffd400 : 0xffffff));
      m.position.set(...p.at);
      this.group.add(m);
      looks.push(new THREE.Vector3(...p.at), new THREE.Vector3(...p.look));
    });
    const lookLines = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(looks), lineMat(0xff9a1f));
    this.group.add(line, lookLines);
    if (outside.length) {
      const dots = new THREE.InstancedMesh(new THREE.OctahedronGeometry(r * 0.6), meshMat(0xff3030), outside.length);
      const mat = new THREE.Matrix4();
      outside.forEach((v, i) => dots.setMatrixAt(i, mat.makeTranslation(v.x, v.y, v.z)));
      dots.instanceMatrix.needsUpdate = true;
      this.group.add(dots);
    }
    if (this.path.zone) {
      const y = this.path.floorY ?? Math.min(...this.path.points.map((p) => p.at[1])) - 1.5 / this.mpu;
      for (const ring of [this.path.zone.outer, ...this.path.zone.holes]) {
        const loop = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(ring.map(([x, z]) => new THREE.Vector3(x, y + 0.02 / this.mpu, z))), lineMat(0xff3030));
        this.group.add(loop);
      }
    }
    this.group.traverse((o) => {
      o.renderOrder = 10;
      o.frustumCulled = false;
    });
    this.refreshStatus();
  }
}
