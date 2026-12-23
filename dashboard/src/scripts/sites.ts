/** Sorts, filters and opens up the list of sites that is already on the page. */
class NarthexSites extends HTMLElement {
  connectedCallback() {
    const body = this.querySelector("tbody");
    const input = this.querySelector<HTMLInputElement>('input[type="search"]');
    const more = this.querySelector<HTMLButtonElement>("[data-more]");
    const none = this.querySelector<HTMLElement>("[data-none]");
    if (!body) return;
    const rows = [...body.rows];
    const heads = [...this.querySelectorAll<HTMLButtonElement>("[data-sort]")];
    const first = rows.filter((r) => !r.hidden).length;
    let open = false;

    const draw = () => {
      const text = input?.value.trim().toLowerCase() ?? "";
      const found = [...body.rows].filter((r) => r.dataset.host?.includes(text));
      for (const row of rows) row.hidden = true;
      for (const row of open || text ? found : found.slice(0, first)) row.hidden = false;
      if (more?.parentElement) more.parentElement.hidden = open || text !== "" || rows.length <= first;
      if (none) none.hidden = found.length > 0;
    };
    const sort = (head: HTMLButtonElement) => {
      const key = head.dataset.sort ?? "visits";
      const cell = head.closest("th");
      const names = key === "host";
      const now = cell?.getAttribute("aria-sort");
      const down = now === "none" ? !names : now === "ascending";
      for (const h of heads) h.closest("th")?.setAttribute("aria-sort", "none");
      cell?.setAttribute("aria-sort", down ? "descending" : "ascending");
      const by = (a: HTMLElement, b: HTMLElement) => {
        const one = a.dataset[key] ?? "";
        const two = b.dataset[key] ?? "";
        return names ? one.localeCompare(two) : Number(one) - Number(two);
      };
      for (const row of rows.sort((a, b) => (down ? by(b, a) : by(a, b)))) body.appendChild(row);
      draw();
    };
    for (const head of heads) head.addEventListener("click", () => sort(head));
    input?.addEventListener("input", draw);
    more?.addEventListener("click", () => {
      open = true;
      draw();
      rows
        .filter((r) => !r.hidden)
        [first]?.querySelector("a")
        ?.focus();
    });
  }
}
if (!customElements.get("narthex-sites")) customElements.define("narthex-sites", NarthexSites);
