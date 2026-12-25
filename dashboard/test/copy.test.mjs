import assert from "node:assert/strict";
import test from "node:test";

let Copy;
globalThis.HTMLElement = class {};
globalThis.window = globalThis;
globalThis.customElements = { get: () => undefined, define: (_, made) => (Copy = made) };
await import("../src/scripts/copy.ts");

function make(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: () => new Promise((done, fail) => writes.push({ done, fail })) } },
  });
  const button = new EventTarget(),
    said = { textContent: "" },
    marks = new Set();
  const el = Object.assign(new Copy(), {
    dataset: { text: "x" },
    querySelector: (q) => (q === "button" ? button : said),
    toggleAttribute: (name, on) => void (on ? marks.add(name) : marks.delete(name)),
    removeAttribute: (name) => void marks.delete(name),
  });
  el.connectedCallback();
  return { el, said, marks, writes, click: () => button.dispatchEvent(new Event("click")), settle: () => new Promise(setImmediate) };
}

test("the last click decides what the copy button says", async (t) => {
  const { said, marks, writes, click, settle } = make(t);
  click();
  click();
  writes[1].done();
  await settle();
  writes[0].fail();
  await settle();
  assert.equal(said.textContent, "Copied");
  assert.deepEqual([...marks], ["data-copied"]);
  t.mock.timers.tick(2000);
  assert.equal(said.textContent, "");
  assert.equal(marks.size, 0);
});

test("a removed copy button says nothing and listens once when it is back", async (t) => {
  const { el, said, marks, writes, click, settle } = make(t);
  click();
  el.disconnectedCallback();
  writes[0].done();
  await settle();
  assert.equal(said.textContent, "");
  assert.equal(marks.size, 0);
  el.connectedCallback();
  click();
  assert.equal(writes.length, 2);
  writes[1].done();
  await settle();
  assert.equal(said.textContent, "Copied");
  el.disconnectedCallback();
  assert.equal(said.textContent, "");
});
