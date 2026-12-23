class NarthexMenu extends HTMLElement {
  connectedCallback() {
    const input = this.querySelector("input");
    const none = this.querySelector<HTMLElement>(".none");
    const rows = [...this.querySelectorAll<HTMLElement>("[data-host]")];
    if (!input) return;
    const visible = () => [...this.querySelectorAll<HTMLElement>("li:not([hidden]) a")];
    const filter = () => {
      const text = input.value.trim().toLowerCase();
      for (const row of rows) row.hidden = !row.dataset.host?.includes(text);
      if (none) none.hidden = rows.some((row) => !row.hidden);
    };
    input.addEventListener("input", filter);
    this.querySelector("[popover]")?.addEventListener("toggle", (e) => {
      if ((e as ToggleEvent).newState !== "closed") return;
      input.value = "";
      filter();
    });
    this.addEventListener("keydown", (e) => {
      const list = visible();
      const at = list.indexOf(document.activeElement as HTMLElement);
      if (e.key === "ArrowDown") list[Math.min(at + 1, list.length - 1)]?.focus();
      else if (e.key === "ArrowUp") (at > 0 ? list[at - 1] : input).focus();
      // Enter in the field opens the first match.
      else if (e.key === "Enter" && e.target === input) list.find((a) => a.closest("[data-host]"))?.click();
      else return;
      e.preventDefault();
    });
  }
}
if (!customElements.get("narthex-menu")) customElements.define("narthex-menu", NarthexMenu);
