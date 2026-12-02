/**
 * Debug panel for the fine-streaming pilot: P toggles it. Each control reads and writes a live
 * setting; nothing is saved (copy values into configs/oculus-fine.json to keep them).
 */
export type Control =
  | { kind: "range"; label: string; min: number; max: number; step: number; get: () => number; set: (v: number) => void; unit?: string }
  | { kind: "toggle"; label: string; get: () => boolean; set: (v: boolean) => void }
  | { kind: "button"; label: string; run: () => void }
  | { kind: "heading"; label: string };

export function attachDebugPanel(ui: HTMLElement, controls: Control[]): () => void {
  const panel = document.createElement("div");
  panel.className = "fine-debug";
  panel.style.cssText =
    "position:fixed;right:10px;top:10px;z-index:60;width:300px;max-height:calc(100vh - 20px);overflow:auto;" +
    "font:12px/1.35 ui-monospace,Consolas,monospace;color:#e6ecf5;background:rgba(6,12,28,.88);" +
    "border:1px solid rgba(110,160,255,.35);border-radius:6px;padding:8px 10px;display:none";
  const title = document.createElement("div");
  title.textContent = "Fine streaming  (P to close)";
  title.style.cssText = "font-weight:600;margin-bottom:6px;color:#9cc4ff";
  panel.appendChild(title);
  const refreshers: (() => void)[] = [];
  for (const c of controls) {
    const row = document.createElement("div");
    row.style.cssText = "margin:4px 0";
    if (c.kind === "heading") {
      row.textContent = c.label;
      row.style.cssText = "margin:10px 0 2px;color:#7fa6e6;border-top:1px solid rgba(110,160,255,.2);padding-top:6px";
    } else if (c.kind === "button") {
      const b = document.createElement("button");
      b.textContent = c.label;
      b.style.cssText = "font:inherit;color:#e6ecf5;background:#1d3a6e;border:1px solid #4f7fd0;border-radius:4px;padding:3px 10px;cursor:pointer";
      b.onclick = () => c.run();
      row.appendChild(b);
    } else if (c.kind === "toggle") {
      const label = document.createElement("label");
      label.style.cssText = "display:flex;gap:6px;align-items:center;cursor:pointer";
      const input = document.createElement("input");
      input.type = "checkbox";
      input.onchange = () => c.set(input.checked);
      label.append(input, document.createTextNode(c.label));
      row.appendChild(label);
      refreshers.push(() => (input.checked = c.get()));
    } else {
      const head = document.createElement("div");
      head.style.cssText = "display:flex;justify-content:space-between";
      const name = document.createElement("span");
      name.textContent = c.label;
      const val = document.createElement("span");
      head.append(name, val);
      const input = document.createElement("input");
      input.type = "range";
      input.min = String(c.min);
      input.max = String(c.max);
      input.step = String(c.step);
      input.style.cssText = "width:100%";
      const show = () => (val.textContent = `${+Number(input.value).toFixed(3)}${c.unit ?? ""}`);
      input.oninput = () => {
        c.set(Number(input.value));
        show();
      };
      row.append(head, input);
      refreshers.push(() => {
        input.value = String(c.get());
        show();
      });
    }
    panel.appendChild(row);
  }
  // Keep the walk from seeing keys typed or clicks made on the panel.
  for (const ev of ["keydown", "keyup", "pointerdown", "mousedown", "wheel"]) panel.addEventListener(ev, (e) => e.stopPropagation());
  ui.appendChild(panel);
  const onKey = (e: KeyboardEvent) => {
    if (e.code !== "KeyP" || e.repeat) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA")) return;
    const open = panel.style.display === "none";
    panel.style.display = open ? "block" : "none";
    if (open) {
      refreshers.forEach((r) => r());
      if (document.pointerLockElement) document.exitPointerLock();
    }
  };
  window.addEventListener("keydown", onKey);
  return () => {
    window.removeEventListener("keydown", onKey);
    panel.remove();
  };
}
