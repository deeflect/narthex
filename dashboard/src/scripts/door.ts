declare global {
  interface Window {
    __chortHoldReady?: () => () => void;
  }
}
/** Opens the door once per visit, when it comes into view. After that it is simply open. */
class NarthexDoor extends HTMLElement {
  connectedCallback() {
    if (sessionStorage.getItem("door") || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    this.classList.add("opening", "waiting");
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        seen.disconnect();
        this.open();
      },
      { threshold: 0.4 },
    );
    seen.observe(this);
  }
  private open() {
    sessionStorage.setItem("door", "open");
    const release = window.__chortHoldReady?.();
    this.classList.remove("waiting");
    void Promise.allSettled(this.getAnimations({ subtree: true }).map((a) => a.finished)).then(() => {
      this.classList.remove("opening");
      release?.();
    });
  }
}
if (!customElements.get("narthex-door")) customElements.define("narthex-door", NarthexDoor);
export {};
