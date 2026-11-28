import assert from "node:assert/strict";
import test from "node:test";
import { mountPidView, updatePidView, clearPidView } from "../public/pid.js";

test("PID rendering stays stable through normal radio ages, mutates only changed fields and preserves guarded gain drafts", async () => {
  const mutations = { text: 0, value: 0, attribute: 0, data: 0, validity: 0, property: 0 };
  class Element {
    constructor(dataset = {}) {
      this.dataset = new Proxy({ ...dataset }, { set(target, key, value) { mutations.data++; target[key] = value; return true; } });
      this.children = new Map(); this.handlers = new Map(); this.attributes = new Map(); this.value = "";
    }
    get textContent() { return this._textContent ?? ""; }
    set textContent(value) { mutations.text++; this._textContent = value; }
    get value() { return this._value ?? ""; }
    set value(value) { mutations.value++; this._value = value; }
    get disabled() { return this._disabled ?? false; }
    set disabled(value) { mutations.property++; this._disabled = value; }
    get title() { return this._title ?? ""; }
    set title(value) { mutations.property++; this._title = value; }
    querySelector(selector) {
      if (!this.children.has(selector)) this.children.set(selector, new Element());
      return this.children.get(selector);
    }
    querySelectorAll(selector) {
      const entries = selector === "[data-pid-gain]" ? ["kp", "ki", "kd"] :
        selector === "[data-pid-select]" ? ["lf", "rf", "lb", "rb"] :
        selector === "[data-pid-section]" ? ["pid", "autonomy", "heading"] :
        selector === "[data-pid-field]" ? ["kp", "ki", "kd", "reference", "ramped", "measured", "error", "duty", "valid"] : [];
      const key = selector.slice(1, -1);
      return entries.map(value => {
        const element = this.querySelector(`[${key}="${value}"]`);
        const field = key.replace(/^data-/, "").replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
        if (element.dataset[field] !== value) element.dataset[field] = value;
        return element;
      });
    }
    addEventListener(name, callback) { this.handlers.set(name, callback); }
    setAttribute(key, value) { mutations.attribute++; this.attributes.set(key, value); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    setCustomValidity(message) { mutations.validity++; this.validityMessage = message; }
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
    const activeStatus = root.querySelector("[data-pid-status]").textContent;
    const activeNotice = root.querySelector("[data-pid-gain-status]").textContent;
    for (const ageMs of [500, 700, 550, 800]) {
      updatePidView({ ...frame, time: 1000 + ageMs }, ageMs);
      view.setPresentationState({ held: false, ageMs });
      view.setRemoteState({ problem: ageMs >= 600 ? "Espera telemetría nueva de menos de 600 ms." : null, allowWait: ageMs >= 600 });
      assert.equal(root.querySelector("[data-pid-status]").textContent, activeStatus);
      assert.equal(root.querySelector("[data-pid-gain-status]").textContent, activeNotice);
      assert.equal(row.querySelector('[data-pid-field="valid"]').textContent, "Válida");
      assert.equal(apply.disabled, false, "an explicit configuration click may wait despite normal radio age");
    }
    const stableMutations = { ...mutations };
    for (let tick = 0; tick < 10; tick++) {
      view.setPresentationState({ held: false, ageMs: 800 });
      view.setRemoteState({ problem: "Espera telemetría nueva de menos de 600 ms.", allowWait: true });
    }
    assert.deepEqual(mutations, stableMutations, "repeated identical periodic renders perform no DOM writes");
    input.value = ".002"; input.handlers.get("input")();
    view.setPresentationState({ held: true, ageMs: 1500 });
    view.setRemoteState({ problem: "Espera telemetría nueva de menos de 600 ms.", allowWait: true });
    assert.equal(input.disabled, false, "local draft editing never depends on radio freshness");
    assert.equal(input.value, ".002"); assert.equal(apply.disabled, false);
    assert.match(apply.title, /lectura nueva.*1\.5 s/);
    assert.equal(row.dataset.state, "stale");
    assert.equal(row.querySelector('[data-pid-field="measured"]').textContent, "65");
    assert.equal(row.querySelector('[data-pid-field="valid"]').textContent, "Última válida");
    assert.match(root.querySelector("[data-pid-status]").textContent, /Última lectura.*edad 1 s/);
    const heldMutations = { ...mutations };
    view.setPresentationState({ held: true, ageMs: 1599 });
    assert.deepEqual(mutations, heldMutations, "age updates within one whole-second bucket do not rewrite labels");
    view.setPresentationState({ held: true, ageMs: 2000 });
    assert.equal(mutations.text, heldMutations.text + 1, "only the age text changes at the next whole second");
    view.setRemoteState({ problem: "Detén y desarma el carrito antes de cambiar esta configuración." });
    assert.equal(apply.disabled, true);
    await apply.handlers.get("click")(); assert.equal(writes.length, 0, "held data cannot bypass a disarmed/standstill guard");
    updatePidView({ ...frame, time: 1200 }, 200);
    view.setPresentationState({ held: false, ageMs: 0 });
    view.setRemoteState({ problem: null });
    assert.equal(input.value, ".002", "fresh telemetry cannot overwrite an edited draft");
    assert.equal(apply.disabled, false);
    clearPidView();
    assert.equal(row.querySelector('[data-pid-field="measured"]').textContent, "—");
    assert.equal(input.disabled, true); assert.equal(apply.disabled, true);
    view.setSectionStatus("heading", "Telemetría angular H1 recibida");
    root.querySelector('[data-pid-section="heading"]').handlers.get("click")();
    assert.equal(root.querySelector("[data-pid-title]").textContent, "Control de ángulo PID");
    assert.match(root.querySelector("[data-pid-explanation]").textContent, /Error angular.*radianes.*rad\/s/);
    assert.equal(root.querySelector("[data-pid-status]").textContent, "Telemetría angular H1 recibida");
    clearPidView();
    assert.equal(root.querySelector("[data-pid-status]").textContent, "Telemetría angular H1 recibida", "wheel PID expiry cannot overwrite the selected angular header");
    view.setSectionStatus("autonomy", "Telemetría de navegación N1 recibida");
    root.querySelector('[data-pid-section="autonomy"]').handlers.get("click")();
    assert.equal(root.querySelector("[data-pid-title]").textContent, "Navegación autónoma · 1 m");
    assert.match(root.querySelector("[data-pid-explanation]").textContent, /objetivo 1 m/);
    assert.equal(root.querySelector("[data-pid-status]").textContent, "Telemetría de navegación N1 recibida");
    root.querySelector('[data-pid-section="pid"]').handlers.get("click")();
    assert.equal(root.querySelector("[data-pid-title]").textContent, "Control de velocidad PID");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  }
});
