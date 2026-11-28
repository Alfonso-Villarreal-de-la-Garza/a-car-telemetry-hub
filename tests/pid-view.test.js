import assert from "node:assert/strict";
import test from "node:test";
import { mountPidView, updatePidView, clearPidView } from "../public/pid.js";

test("held PID measurements label their age and editable gain drafts can explicitly wait for fresh telemetry", async () => {
  class Element {
    constructor(dataset = {}) { this.dataset = dataset; this.children = new Map(); this.handlers = new Map(); this.value = ""; }
    querySelector(selector) {
      if (!this.children.has(selector)) this.children.set(selector, new Element());
      return this.children.get(selector);
    }
    querySelectorAll(selector) {
      const entries = selector === "[data-pid-gain]" ? ["kp", "ki", "kd"] :
        selector === "[data-pid-select]" ? ["lf", "rf", "lb", "rb"] :
        selector === "[data-pid-section]" ? ["pid", "autonomy"] :
        selector === "[data-pid-field]" ? ["kp", "ki", "kd", "reference", "ramped", "measured", "error", "duty", "valid"] : [];
      const key = selector.slice(1, -1);
      return entries.map(value => {
        const element = this.querySelector(`[${key}="${value}"]`);
        element.dataset[key.replace(/^data-/, "").replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = value;
        return element;
      });
    }
    addEventListener(name, callback) { this.handlers.set(name, callback); }
    setAttribute() {}
    setCustomValidity(message) { this.validityMessage = message; }
    getBoundingClientRect() { return { width: 0, height: 0 }; }
  }
  const previous = { document: globalThis.document, ResizeObserver: globalThis.ResizeObserver, requestAnimationFrame: globalThis.requestAnimationFrame };
  globalThis.document = { getElementById: () => ({}), createElement: () => new Element(), head: { append() {} } };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.requestAnimationFrame = () => 1;
  try {
    const root = new Element(); const writes = [];
    const view = mountPidView(root, { onApplyGains: async (...args) => writes.push(args) });
    const frame = { time: 1000, readings: Object.fromEntries(["lf", "rf", "lb", "rb"].map(wheel =>
      [wheel, { kp: .001, ki: 0, kd: 0, reference: 80, ramped: 70, measured: 65, valid: true, duty: .25 }])) };
    updatePidView(frame, 0); view.setRemoteState({ problem: null });
    const input = root.querySelector('[data-pid-gain="kp"]');
    const apply = root.querySelector("[data-pid-apply]");
    const row = root.querySelector('[data-pid-wheel="lf"]');
    assert.equal(input.disabled, false); assert.equal(apply.disabled, false);
    input.value = ".002"; input.handlers.get("input")();
    view.setPresentationState({ held: true, ageMs: 1200 });
    view.setRemoteState({ problem: "Espera telemetría nueva de menos de 600 ms.", allowWait: true });
    assert.equal(input.disabled, false, "local draft editing never depends on radio freshness");
    assert.equal(input.value, ".002"); assert.equal(apply.disabled, false);
    assert.match(apply.title, /lectura nueva.*1\.5 s/);
    assert.equal(row.dataset.state, "stale");
    assert.equal(row.querySelector('[data-pid-field="measured"]').textContent, "65");
    assert.equal(row.querySelector('[data-pid-field="valid"]').textContent, "Última válida");
    assert.match(root.querySelector("[data-pid-status]").textContent, /Última lectura.*1\.2 s/);
    view.setRemoteState({ problem: "Detén y desarma el carrito antes de cambiar esta configuración." });
    assert.equal(apply.disabled, true);
    await apply.handlers.get("click")(); assert.equal(writes.length, 0, "held data cannot bypass a disarmed/standstill guard");
    updatePidView({ ...frame, time: 1200 }, 200);
    view.setRemoteState({ problem: null });
    assert.equal(input.value, ".002", "fresh telemetry cannot overwrite an edited draft");
    assert.equal(apply.disabled, false);
    clearPidView();
    assert.equal(row.querySelector('[data-pid-field="measured"]').textContent, "—");
    assert.equal(input.disabled, true); assert.equal(apply.disabled, true);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});
