class NarthexCopy extends HTMLElement {
  connectedCallback() {
    const { signal } = (this.live = new AbortController());
    const click = async () => {
      const said = this.querySelector(".said");
      const turn = ++this.seq;
      let copied = true;
      try {
        await navigator.clipboard.writeText(this.dataset.text ?? "");
      } catch {
        copied = false;
      }
      // A later click or removal has taken over.
      if (signal.aborted || turn !== this.seq) return;
      this.toggleAttribute("data-copied", copied);
      this.toggleAttribute("data-failed", !copied);
      if (said) said.textContent = copied ? "Copied" : "Copy failed";
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.reset(), 2000);
    };
    this.querySelector("button")?.addEventListener("click", () => void click(), { signal });
  }
  disconnectedCallback() {
    this.live?.abort();
    clearTimeout(this.timer);
    this.reset();
  }
  private reset() {
    this.removeAttribute("data-copied");
    this.removeAttribute("data-failed");
    const said = this.querySelector(".said");
    if (said) said.textContent = "";
  }
  private live?: AbortController;
  private seq = 0;
  private timer = 0;
}
if (!customElements.get("narthex-copy")) customElements.define("narthex-copy", NarthexCopy);
