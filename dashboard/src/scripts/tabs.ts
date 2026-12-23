class NarthexTabs extends HTMLElement {
  connectedCallback() {
    const tabs = [...this.querySelectorAll<HTMLElement>('[role="tab"]')];
    const pick = (tab: HTMLElement) => {
      for (const t of tabs) {
        const on = t === tab;
        t.setAttribute("aria-selected", String(on));
        t.tabIndex = on ? 0 : -1;
        const panel = document.getElementById(t.getAttribute("aria-controls") ?? "");
        if (panel) panel.hidden = !on;
      }
    };
    for (const tab of tabs) tab.addEventListener("click", () => pick(tab));
    this.addEventListener("keydown", (e) => {
      const at = tabs.indexOf(e.target as HTMLElement);
      const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: tabs.length - 1 }[e.key];
      if (at < 0 || to === undefined) return;
      e.preventDefault();
      const next = tabs[(to + tabs.length) % tabs.length];
      pick(next);
      next.focus();
    });
  }
}
if (!customElements.get("narthex-tabs")) customElements.define("narthex-tabs", NarthexTabs);
