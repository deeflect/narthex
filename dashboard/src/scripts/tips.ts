import type { Tip } from "../lib/format";

/**
 * One hover card per chart. Marks carry `data-tip`. Pointer, tap and arrow keys all reach them,
 * and the whole chart is a single stop for Tab.
 */
class NarthexTips extends HTMLElement {
  private card = document.createElement("div");
  private marks: HTMLElement[] = [];

  connectedCallback() {
    this.marks = [...this.querySelectorAll<HTMLElement>("[data-tip]")];
    if (!this.marks.length) return;
    this.card.className = "tip";
    this.card.setAttribute("aria-hidden", "true");
    this.appendChild(this.card);
    for (const mark of this.marks) mark.tabIndex = -1;
    this.marks[0].tabIndex = 0;
    this.addEventListener("pointermove", (e) => this.show(this.at(e.target)));
    this.addEventListener("pointerdown", (e) => this.show(this.at(e.target)));
    this.addEventListener("pointerleave", () => this.show(this.at(document.activeElement)));
    this.addEventListener("focusin", (e) => this.show(this.at(e.target)));
    this.addEventListener("focusout", () => this.show(null));
    this.addEventListener("keydown", (e) => this.move(e));
  }
  private at(target: EventTarget | null) {
    const mark = target instanceof Element ? target.closest<HTMLElement>("[data-tip]") : null;
    return mark && this.contains(mark) ? mark : null;
  }
  private move(event: KeyboardEvent) {
    const now = this.at(event.target);
    if (!now) return;
    if (event.key === "Escape") return this.show(null);
    const row = Number(this.dataset.row) || this.marks.length;
    const step = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: row, ArrowUp: -row }[event.key];
    const next = step === undefined ? undefined : this.marks[this.marks.indexOf(now) + step];
    if (!next) return;
    event.preventDefault();
    now.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  }
  private show(mark: HTMLElement | null) {
    for (const m of this.querySelectorAll("[data-on]")) if (m !== mark) m.removeAttribute("data-on");
    this.card.toggleAttribute("data-shown", !!mark);
    if (!mark || mark.hasAttribute("data-on")) return;
    mark.setAttribute("data-on", "");
    const tip = JSON.parse(mark.dataset.tip ?? "{}") as Tip;
    this.card.replaceChildren(
      line("tip-title", tip.title),
      ...tip.rows.map((row) => {
        const label = line("small", row.label);
        if (row.key) {
          const swatch = line("swatch", "");
          swatch.dataset.key = row.key;
          label.insertBefore(swatch, label.firstChild);
        }
        const out = document.createElement("div");
        out.className = "tip-row";
        out.appendChild(label);
        out.appendChild(line("mono", row.value));
        return out;
      }),
    );
    // Beside the mark, on whichever side has room, so it never covers what it describes.
    const box = this.getBoundingClientRect();
    const spot = mark.getBoundingClientRect();
    const left = spot.left - box.left;
    const width = this.card.offsetWidth;
    const fits = left - width - 12 >= 0;
    const x = fits ? left - width - 12 : Math.min(left + spot.width + 12, box.width - width);
    const y = Math.max(0, Math.min(spot.top - box.top, box.height - this.card.offsetHeight));
    this.card.style.translate = `${Math.max(0, x)}px ${y}px`;
  }
}
function line(name: string, text: string) {
  const el = document.createElement("span");
  el.className = name;
  el.textContent = text;
  return el;
}
if (!customElements.get("narthex-tips")) customElements.define("narthex-tips", NarthexTips);
