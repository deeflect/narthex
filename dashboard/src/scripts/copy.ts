class NarthexCopy extends HTMLElement {
  connectedCallback() {
    this.querySelector("button")?.addEventListener("click", async () => {
      await navigator.clipboard.writeText(this.dataset.text ?? "");
      const said = this.querySelector(".said");
      this.toggleAttribute("data-copied", true);
      if (said) said.textContent = "Copied";
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => {
        this.removeAttribute("data-copied");
        if (said) said.textContent = "";
      }, 2000);
    });
  }
  private timer = 0;
}
if (!customElements.get("narthex-copy")) customElements.define("narthex-copy", NarthexCopy);
