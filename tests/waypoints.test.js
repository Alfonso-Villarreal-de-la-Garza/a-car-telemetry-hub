import assert from "node:assert/strict";
import test from "node:test";
import { worldToScreen, screenToWorld, fitViewport, createViewReference, rawToView,
  viewToRaw, rawHeadingToView, mountWaypointEditor, ROUTE_DRAFT_KEY, ROUTE_LIBRARY_KEY } from "../public/waypoints.js";
import { createRoute, serializeRoute, parseRoute } from "../public/routes.js";

const pose = (changes = {}) => ({ boot_id: 31, frame_seq: 2, seq: 10, time_ms: 1000,
  valid: 1, x_mm: 1000, y_mm: 2000, heading_mdeg: 90000,
  wheel_diameter_um: 68000, track_um: 200000, ...changes });
const near = (actual, expected) => {
  for (const key of Object.keys(expected)) assert.ok(Math.abs(actual[key] - expected[key]) < 1e-8, `${key}: ${actual[key]} != ${expected[key]}`);
};

// Run the actual editor using a small DOM/event surface, without a browser,
// transport, vehicle or mocked navigation/route algorithms.
function editorHarness(initial = null) {
  const elements = new Map(), data = new Map(); let now = 0;
  class Element {
    children = []; attributes = {}; dataset = {}; style = {}; value = ""; textContent = "";
    disabled = false; hidden = false; handlers = new Map(); classList = { add() {} }; captures = new Set();
    setAttribute(key, value) { this.attributes[key] = String(value); if (key === "id") elements.set(value, this); if (key === "value") this.value = String(value); }
    getAttribute(key) { return this.attributes[key]; }
    append(...children) { for (const child of children) { child.parentNode = this; child.removed = false; this.children.push(child); } }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    addEventListener(name, callback) { this.handlers.set(name, callback); }
    removeEventListener(name) { this.handlers.delete(name); }
    emit(name, event = {}) { return this.handlers.get(name)?.({ preventDefault() {}, target: this, ...event }); }
    click() { if (!this.disabled) return this.emit("click"); }
    remove() { this.removed = true; if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this); }
    getBoundingClientRect() { return { left: 0, top: 0, width: 600, height: 220 }; }
    closest(selector) { return selector === "[data-index]" && this.attributes["data-index"] !== undefined ? this : null; }
    focus() {}
    setPointerCapture(id) { this.captures.add(id); }
    hasPointerCapture(id) { return this.captures.has(id); }
    releasePointerCapture(id) { this.captures.delete(id); }
  }
  const document = { createElement: () => new Element(), createElementNS: () => new Element(), body: new Element() };
  const container = new Element(); container.ownerDocument = document;
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  if (initial) data.set(ROUTE_DRAFT_KEY, serializeRoute(initial, { allowDraft: true }));
  const savedListeners = [globalThis.addEventListener, globalThis.removeEventListener];
  globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {};
  const editor = mountWaypointEditor(container, { storage, clock: () => now });
  return { editor, data, get: id => elements.get(id), now(value) { now = value; },
    destroy() { editor.destroy(); [globalThis.addEventListener, globalThis.removeEventListener] = savedListeners; } };
}

test("metric map uses equal X/Y scale with positive Y upwards", () => {
  const size = { width: 600, height: 200 }, view = { x: 0, y: 0, span: 10 };
  assert.deepEqual(worldToScreen({ x: 0, y: 0 }, view, size), { x: 300, y: 100 });
  assert.deepEqual(worldToScreen({ x: 1, y: 1 }, view, size), { x: 360, y: 40 });
  assert.deepEqual(screenToWorld({ x: 360, y: 40 }, view, size), { x: 1, y: 1 });
});

test("point conversion round trips after pan, zoom and viewport resizing", () => {
  for (const size of [{ width: 600, height: 200 }, { width: 300, height: 700 }, { width: 1440, height: 90 }]) {
    for (const view of [{ x: 0, y: 0, span: .25 }, { x: -17, y: 92, span: 400 }, { x: 1000, y: -1000, span: 20000 }]) {
      for (const point of [{ x: -4, y: 8 }, { x: 0, y: 0 }, { x: 999, y: -992 }]) {
        const restored = screenToWorld(worldToScreen(point, view, size), view, size);
        assert.ok(Math.abs(restored.x - point.x) < 1e-8);
        assert.ok(Math.abs(restored.y - point.y) < 1e-8);
      }
    }
  }
});

test("fit includes every point and margin in wide and tall map panels", () => {
  const points = [{ x: -1000, y: -1000 }, { x: 1000, y: 1000 }, { x: 400, y: -700 }];
  const original = structuredClone(points);
  for (const size of [{ width: 680, height: 110 }, { width: 300, height: 700 }, { width: 1000, height: 1 }]) {
    const view = fitViewport(points, size);
    assert.ok(Number.isFinite(view.span) && view.span > 0);
    for (const point of points) {
      const displayed = worldToScreen(point, view, size);
      assert.ok(displayed.x > 0 && displayed.x < size.width);
      assert.ok(displayed.y > 0 && displayed.y < size.height);
    }
  }
  assert.deepEqual(points, original);
});

test("empty and single point routes keep usable bounded views", () => {
  assert.deepEqual(fitViewport([], { width: 600, height: 200 }), { x: 0, y: 0, span: 10 });
  const view = fitViewport([{ x: 17, y: -9 }], { width: 600, height: 200 });
  assert.deepEqual(view, { x: 17, y: -9, span: 2 });
});

test("view zero translates and rotates raw poses without changing their canonical data", () => {
  const raw = pose(), reference = createViewReference(raw);
  near(rawToView({ x: 1, y: 2 }, reference), { x: 0, y: 0 });
  near(rawToView({ x: 1, y: 3 }, reference), { x: 1, y: 0 });
  near(viewToRaw({ x: 2, y: -1 }, reference), { x: 2, y: 4 });
  assert.equal(rawHeadingToView(90, reference), 0);
  assert.equal(rawHeadingToView(-90, reference), -180);
  assert.deepEqual(raw, pose());
  for (const heading_mdeg of [-180000, -135000, -90000, 0, 45000, 90000, 180000]) {
    const frame = createViewReference(pose({ x_mm: -7000, y_mm: 4500, heading_mdeg }));
    for (const point of [{ x: -1000, y: 1000 }, { x: 1, y: 2 }, { x: 999, y: 400 }]) near(viewToRaw(rawToView(point, frame), frame), point);
  }
  const distant = createViewReference(pose({ x_mm: 1000000000, y_mm: -1000000000 }));
  const outsideView = rawToView({ x: 1000, y: -1000 }, distant);
  assert.ok(Math.abs(outsideView.x) > 1000 || Math.abs(outsideView.y) > 1000);
  near(viewToRaw(outsideView, distant), { x: 1000, y: -1000 });
  assert.throws(() => createViewReference(pose({ valid: 0 })), /posición válida/);
});

function boundRoute() {
  const route = createRoute(); route.frame.pose_origin = { boot_id: 31, frame_seq: 2 };
  route.points = [{ x: 1, y: 2 }, { x: 1, y: 3 }]; return route;
}

test("first Xbox checkpoint preserves its event heading for the return mission, independently of current P1", () => {
  const h = editorHarness();
  try {
    h.editor.acceptPose(pose({ x_mm: 0, y_mm: 0, heading_mdeg: 0 })); h.get("wp-record").click();
    h.editor.acceptPose(pose({ seq: 11, time_ms: 1100, x_mm: 0, y_mm: 0, heading_mdeg: 47000 }));
    h.editor.acceptCapture({ session: 7, seq: 1, pressed_ms: 1110, accepted: 1, reason: 0, boot_id: 31, frame_seq: 2,
      pose_seq: 11, pose_ms: 1100, x_mm: 0, y_mm: 0, heading_mdeg: 45000, pose_age_ms: 10 });
    assert.equal(h.editor.getRoute().frame.home_heading_deg, 45);
    h.editor.acceptPose(pose({ seq: 12, time_ms: 1200, x_mm: 1000, y_mm: 0, heading_mdeg: 90000 }));
    h.editor.acceptCapture({ session: 7, seq: 2, pressed_ms: 1210, accepted: 1, reason: 0, boot_id: 31, frame_seq: 2,
      pose_seq: 12, pose_ms: 1200, x_mm: 1000, y_mm: 0, heading_mdeg: 90000, pose_age_ms: 10 });
    assert.equal(h.editor.getRoute().frame.home_heading_deg, 45);
    h.get("wp-save").click(); assert.equal(parseRoute(h.data.get(ROUTE_DRAFT_KEY)).frame.home_heading_deg, 45);
  } finally { h.destroy(); }
});

test("autonomous route lock pauses Xbox capture and blocks editing without changing raw coordinates", () => {
  const h = editorHarness(boundRoute());
  try {
    h.editor.acceptPose(pose()); h.get("wp-record").click(); const before = h.editor.getRoute();
    h.editor.setPursuitState({ locked: true });
    assert.equal(h.get("wp-record").disabled, true); assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false");
    assert.equal(h.get("wp-clear").disabled, true);
    assert.throws(() => h.editor.captureHomeHeading(), /Detén/);
    h.get("wp-map").emit("pointerdown", { button: 0, clientX: 350, clientY: 150, pointerId: 1 });
    assert.deepEqual(h.editor.getRoute(), before);
    h.editor.setPursuitState({ locked: false }); assert.equal(h.get("wp-record").disabled, false);
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false", "unlock never resumes capture automatically");
  } finally { h.destroy(); }
});

test("old drawn routes require an explicit orientation capture at the first point", () => {
  const h = editorHarness(boundRoute());
  try {
    h.editor.acceptPose(pose()); assert.equal(h.editor.getRoute().frame.home_heading_deg, undefined);
    h.editor.captureHomeHeading(); assert.equal(h.editor.getRoute().frame.home_heading_deg, 90);
    h.editor.acceptPose(pose({ seq: 11, time_ms: 1100, x_mm: 1700, heading_mdeg: 0 }));
    assert.throws(() => h.editor.captureHomeHeading(), /primer punto/);
    assert.equal(h.editor.getRoute().frame.home_heading_deg, 90);
    assert.deepEqual(h.editor.getRoute().points, boundRoute().points);
  } finally { h.destroy(); }
});

test("held P1 keeps Grabar X stable and preserves rejection plus last saved point notices across radio updates", () => {
  const h = editorHarness();
  const event = overrides => ({ session: 7, seq: 1, pressed_ms: 1200, accepted: 0, reason: 2, boot_id: 0, frame_seq: 0,
    pose_seq: 0, pose_ms: 0, x_mm: 0, y_mm: 0, heading_mdeg: 0, pose_age_ms: 154, ...overrides });
  const feed = (sequence, time, events = []) => h.editor.acceptNavigation({ pose: pose({ seq: sequence, time_ms: time, x_mm: 0, y_mm: 0 }),
    pose_age_ms: 150, events, dropped: 0 }, { source: "espnow", deliveryAgeMs: 650 });
  try {
    feed(10, 1000); assert.equal(h.get("wp-record").disabled, false); h.get("wp-record").click();
    assert.equal(h.get("wp-record").textContent, "Grabando X"); assert.equal(h.editor.getCurrentRawPose(), null);
    h.now(150); feed(11, 1150, [event()]);
    const rejection = h.get("wp-status").textContent;
    assert.match(rejection, /vencida/); assert.match(rejection, /Repite X antes de mover/); assert.match(rejection, /Último punto guardado: 0/);
    h.now(300); feed(12, 1300);
    assert.equal(h.get("wp-status").textContent, rejection); assert.equal(h.get("wp-record").textContent, "Grabando X");
    assert.match(h.get("wp-pose").textContent, /grabación X activa/);
    h.now(450); feed(13, 1450, [event({ seq: 2, accepted: 1, reason: 0, boot_id: 31, frame_seq: 2, pose_seq: 13, pose_ms: 1450, pose_age_ms: 20, heading_mdeg: 12345 })]);
    assert.equal(h.editor.getRoute().points.length, 1); assert.equal(h.editor.getRoute().frame.home_heading_deg, 12.345);
    const saved = h.get("wp-status").textContent; assert.match(saved, /X guardó el punto 1/);
    h.now(600); feed(14, 1600); assert.equal(h.get("wp-status").textContent, saved);
    assert.equal(h.get("wp-record").disabled, false); h.get("wp-record").click();
    assert.equal(h.get("wp-record").textContent, "Grabar X"); assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false");
  } finally { h.destroy(); }
});

test("five-second-old or disconnected recording stays off after newer radio data arrives", () => {
  const h = editorHarness();
  try {
    h.editor.acceptPose(pose(), 800, { source: "espnow" }); h.get("wp-record").click();
    h.now(4200); h.editor.acceptPose(pose(), 0, { source: "espnow" });
    assert.equal(h.get("wp-record").disabled, true); assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false");
    h.editor.acceptPose(pose({ seq: 11, time_ms: 1150 }), 800, { source: "espnow" });
    assert.equal(h.get("wp-record").disabled, false); assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false");
    h.get("wp-record").click(); h.editor.onSourceDisconnect();
    h.editor.acceptPose(pose({ seq: 12, time_ms: 1300 }), 800, { source: "espnow" });
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false");
  } finally { h.destroy(); }
});

test("mounted zero is fresh-only, pauses X, preserves saved JSON and applies inverse edits", () => {
  const route = boundRoute(), h = editorHarness(route);
  try {
    assert.equal(h.editor.canZeroReference(), false);
    const before = JSON.stringify(h.editor.getRoute());
    assert.equal(h.editor.zeroReference().ok, false);
    assert.equal(JSON.stringify(h.editor.getRoute()), before);
    h.editor.acceptPose(pose());
    h.get("wp-save").click(); const saved = h.data.get(ROUTE_LIBRARY_KEY);
    h.get("wp-record").click();
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "true");
    assert.equal(h.editor.canZeroReference(), true);
    assert.equal(h.editor.zeroReference().ok, true);
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false");
    assert.match(h.get("wp-pose").textContent, /vista relativa · X 0 · Y 0 m · giro 0°/);
    assert.deepEqual(h.editor.getCurrentRawPose(), pose());
    assert.equal(JSON.stringify(h.editor.getRoute()), before);
    assert.equal(h.data.get(ROUTE_LIBRARY_KEY), saved);
    assert.deepEqual(parseRoute(serializeRoute(h.editor.getRoute())), route);
    assert.equal(h.get("wp-x").value, "1"); assert.equal(h.get("wp-y").value, "0");
    h.get("wp-x").value = "2"; h.get("wp-y").value = "0"; h.get("wp-apply").click();
    near(h.editor.getRoute().points[1], { x: 1, y: 4 });
    h.get("wp-map").emit("keydown", { key: "ArrowUp" });
    near(h.editor.getRoute().points[1], { x: .95, y: 4 });
    h.get("wp-undo").click(); near(h.editor.getRoute().points[1], { x: 1, y: 4 });
    assert.match(h.get("wp-pose").textContent, /vista relativa/);
    h.get("wp-map").emit("pointerdown", { button: 0, clientX: 300, clientY: 170, pointerId: 1 });
    near(h.editor.getRoute().points.at(-1), { x: 2, y: 2 });
    const canonical = JSON.stringify(h.editor.getRoute());
    h.get("wp-x").value = "1000000"; h.get("wp-y").value = "1000000"; h.get("wp-apply").click();
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
    assert.match(h.get("wp-status").textContent, /coordenadas/);
    h.now(500); assert.equal(h.editor.canZeroReference(), false);
    assert.equal(h.editor.zeroReference().ok, false);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
  } finally { h.destroy(); }
});

test("repeated view zeros use raw pose and Xbox captures keep raw positions through save/load/reload", () => {
  const h = editorHarness(boundRoute()); let persisted;
  try {
    h.editor.acceptPose(pose()); assert.equal(h.editor.zeroReference().ok, true);
    h.editor.acceptPose(pose({ seq: 11, time_ms: 1100, x_mm: 2000, y_mm: 3000, heading_mdeg: 180000 }));
    assert.equal(h.editor.zeroReference().ok, true);
    assert.match(h.get("wp-pose").textContent, /X 0 · Y 0 m · giro 0°/);
    h.get("wp-record").click();
    h.editor.acceptPose(pose({ seq: 12, time_ms: 1200, x_mm: 3000, y_mm: 4000, heading_mdeg: -90000 }));
    h.editor.acceptCapture({ session: 7, seq: 1, pressed_ms: 1300, accepted: 1, reason: 0,
      boot_id: 31, frame_seq: 2, pose_seq: 12, pose_ms: 1200, x_mm: 3000, y_mm: 4000, heading_mdeg: -90000, pose_age_ms: 10 });
    assert.deepEqual(h.editor.getRoute().points.at(-1), { x: 3, y: 4 });
    assert.match(h.get("wp-pose").textContent, /X -1 · Y -1 m · giro 90°/);
    h.get("wp-save").click(); persisted = h.data.get(ROUTE_DRAFT_KEY);
    h.get("wp-clear").click(); h.get("wp-routes").value = "Ruta 1"; h.get("wp-routes").emit("change"); h.get("wp-load").click();
    assert.deepEqual(h.editor.getRoute().points.at(-1), { x: 3, y: 4 });
    assert.match(h.get("wp-pose").textContent, /vista relativa/);
  } finally { h.destroy(); }
  const reloaded = editorHarness(parseRoute(persisted));
  try {
    reloaded.editor.acceptPose(pose());
    assert.match(reloaded.get("wp-pose").textContent, /Última posición P1 · X 1 · Y 2 m · giro 90°/);
    assert.deepEqual(reloaded.editor.getRoute().points.at(-1), { x: 3, y: 4 });
  } finally { reloaded.destroy(); }
});

test("source, geometry, frame and disconnect discard view zero without rebinding an old route", () => {
  const h = editorHarness(boundRoute());
  try {
    h.editor.acceptPose(pose()); h.editor.zeroReference();
    h.editor.acceptPose("bad P1");
    assert.match(h.get("wp-pose").textContent, /Sin actualización de posición/);
    assert.equal(h.editor.canZeroReference(), true);
    h.editor.acceptPose(pose({ seq: 11, time_ms: 1100 }), 0, { source: "wifi" });
    assert.match(h.get("wp-pose").textContent, /Última posición P1 · X 1 · Y 2/);
    h.editor.zeroReference();
    h.editor.acceptPose(pose({ seq: 12, time_ms: 1200, wheel_diameter_um: 70000 }), 0, { source: "wifi" });
    assert.match(h.get("wp-pose").textContent, /Última posición P1/);
    h.editor.zeroReference();
    h.editor.acceptPose(pose({ frame_seq: 3, seq: 13, time_ms: 1300 }), 0, { source: "wifi" });
    assert.match(h.get("wp-pose").textContent, /origen sin alinear/);
    const before = JSON.stringify(h.editor.getRoute());
    assert.equal(h.editor.canZeroReference(), false); assert.equal(h.editor.zeroReference().ok, false);
    assert.equal(JSON.stringify(h.editor.getRoute()), before);
    h.get("wp-align").click(); h.get("wp-align").click();
    assert.equal(h.editor.zeroReference().ok, true);
    h.editor.onSourceDisconnect();
    assert.equal(h.editor.getCurrentRawPose(), null);
    h.editor.acceptPose(pose({ frame_seq: 3, seq: 14, time_ms: 1400 }), 0, { source: "wifi" });
    assert.match(h.get("wp-pose").textContent, /Última posición P1/);
    assert.equal(h.editor.resetReference(), false);
    h.editor.zeroReference(); assert.equal(h.editor.resetReference(), true);
    assert.equal(h.get("wp-x").value, "1"); assert.equal(h.get("wp-y").value, "3");
    const beforeApply = h.editor.getRoute(); h.get("wp-apply").click();
    assert.deepEqual(h.editor.getRoute(), beforeApply);
  } finally { h.destroy(); }
});

test("zero cancels a partial drag and pending import without corrupting undo history", async () => {
  const h = editorHarness(boundRoute());
  try {
    h.editor.acceptPose(pose());
    const node = h.get("wp-map").children[2].children[1];
    h.get("wp-map").emit("pointerdown", { button: 0, target: node, clientX: 360, clientY: 0, pointerId: 4 });
    h.get("wp-map").emit("pointermove", { clientX: 420, clientY: 90, pointerId: 4 });
    assert.notDeepEqual(h.editor.getRoute(), boundRoute());
    assert.equal(h.editor.zeroReference().ok, true);
    assert.deepEqual(h.editor.getRoute(), boundRoute());
    assert.equal(h.get("wp-undo").disabled, true);
    let finish;
    h.get("wp-file").files = [{ size: 20, text: () => new Promise(resolve => { finish = resolve; }) }];
    const pending = h.get("wp-file").emit("change");
    h.editor.zeroReference(); finish(serializeRoute({ ...boundRoute(), name: "Imported" })); await pending;
    assert.equal(h.editor.getRoute().name, "Ruta 1");
  } finally { h.destroy(); }
});

test("absent and malformed P1 clear presentation without changing the canonical view reference", () => {
  const h = editorHarness(boundRoute());
  try {
    h.editor.acceptPose(pose()); h.editor.zeroReference();
    h.editor.acceptPose("invalid");
    assert.match(h.get("wp-pose").textContent, /Sin actualización de posición/);
    h.editor.acceptNavigation({ pose: null, events: [] });
    assert.match(h.get("wp-pose").textContent, /Sin actualización de posición/);
    h.editor.acceptPose(pose({ seq: 11, time_ms: 1100 }));
    assert.match(h.get("wp-pose").textContent, /vista relativa · X 0 · Y 0/);
    h.now(600); h.editor.acceptPose("invalid");
    assert.match(h.get("wp-pose").textContent, /Sin actualización de posición/);
    h.editor.acceptPose(pose({ seq: 12, time_ms: 1200 }));
    assert.match(h.get("wp-pose").textContent, /vista relativa · X 0 · Y 0/);
    h.editor.acceptNavigation({ pose: "malformed", pose_age_ms: 0, events: [] });
    h.editor.acceptPose(pose({ seq: 13, time_ms: 1300 }));
    assert.match(h.get("wp-pose").textContent, /vista relativa · X 0 · Y 0/);
    assert.deepEqual(h.editor.getRoute(), boundRoute());
  } finally { h.destroy(); }
});

test("expired live pose keeps bounded X recording while duplicates cannot renew pose or zero freshness", () => {
  const h = editorHarness(boundRoute());
  try {
    const canonical = JSON.stringify(h.editor.getRoute());
    h.editor.acceptPose(pose(), 400);
    h.get("wp-record").click();
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "true");
    h.now(100); h.editor.acceptPose(pose(), 0);
    assert.equal(h.editor.getCurrentRawPose(), null);
    assert.deepEqual(h.editor.getPosePresentation(), { pose: pose(), ageMs: 500, fresh: false });
    assert.equal(h.get("wp-car").getAttribute("opacity"), "1");
    assert.match(h.get("wp-pose").textContent, /Última posición P1.*edad <1 s/);
    assert.equal(h.get("wp-record").disabled, false);
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "true");
    assert.equal(h.editor.canZeroReference(), false); assert.equal(h.editor.zeroReference().ok, false);
    h.now(500); h.editor.acceptPose(pose(), 0);
    assert.equal(h.editor.getPosePresentation().ageMs, 900);
    h.editor.acceptCapture({ session: 7, seq: 1, pressed_ms: 1300, accepted: 1, reason: 0,
      boot_id: 31, frame_seq: 2, pose_seq: 11, pose_ms: 1100, x_mm: 3000, y_mm: 4000, heading_mdeg: 0, pose_age_ms: 10 });
    assert.deepEqual(h.editor.getRoute().points.slice(0, 2), JSON.parse(canonical).points);
    assert.deepEqual(h.editor.getRoute().points.at(-1), { x: 3, y: 4 });
    assert.match(h.get("wp-status").textContent, /X guardó el punto 3/);
    const copy = h.editor.getPosePresentation(); copy.pose.x_mm = 999;
    assert.equal(h.editor.getPosePresentation().pose.x_mm, 1000);
  } finally { h.destroy(); }
});

test("held map presentation clears on reset, disconnect, malformed, null and invalid P1", () => {
  const h = editorHarness(); let seq = 10;
  try {
    const feed = () => h.editor.acceptPose(pose({ seq: seq++, time_ms: seq * 100 }));
    feed(); h.now(600); h.editor.resetReference(); assert.equal(h.editor.getPosePresentation(), null);
    feed(); h.editor.clearPosePresentation(); assert.equal(h.editor.getPosePresentation(), null);
    h.editor.acceptPose(pose({ seq: seq - 1, time_ms: seq * 100 }));
    assert.equal(h.editor.getPosePresentation(), null); // Same sample cannot revive a session-cleared display.
    feed(); h.editor.acceptPose("bad CRC"); assert.equal(h.editor.getPosePresentation(), null);
    feed(); h.editor.acceptNavigation({ pose: null, events: [] }); assert.equal(h.editor.getPosePresentation(), null);
    feed(); h.editor.acceptPose(pose({ seq: seq++, time_ms: seq * 100, valid: 0 })); assert.equal(h.editor.getPosePresentation(), null);
    feed(); h.editor.onSourceDisconnect(); assert.equal(h.editor.getPosePresentation(), null);
    assert.equal(h.editor.getCurrentRawPose(), null);
  } finally { h.destroy(); }
});

test("new P1 frame, boot, geometry and source replace held coordinates without rebinding routes", () => {
  const h = editorHarness(boundRoute());
  try {
    const canonical = JSON.stringify(h.editor.getRoute());
    h.editor.acceptPose(pose()); h.now(600);
    for (const next of [pose({ frame_seq: 3, seq: 11, time_ms: 1100, x_mm: 3000 }),
      pose({ boot_id: 32, frame_seq: 1, seq: 12, time_ms: 1200, x_mm: 4000 }),
      pose({ boot_id: 32, frame_seq: 1, seq: 13, time_ms: 1300, x_mm: 5000, wheel_diameter_um: 70000 })]) {
      h.editor.acceptPose(next);
      assert.deepEqual(h.editor.getPosePresentation().pose, next);
      assert.equal(h.editor.getPosePresentation().fresh, true);
    }
    h.editor.acceptPose(pose({ boot_id: 32, frame_seq: 1, seq: 14, time_ms: 1400, x_mm: 6000 }), 0, { source: "espnow" });
    assert.equal(h.editor.getPosePresentation().pose.x_mm, 6000);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
  } finally { h.destroy(); }
});

test("map presentation holds five source-aged seconds with stable styling and cannot revive from duplicates", () => {
  const h = editorHarness(boundRoute());
  try {
    const canonical = JSON.stringify(h.editor.getRoute());
    h.editor.acceptPose(pose(), 400);
    const firstCaption = h.get("wp-pose").textContent;
    h.now(100); h.editor.acceptPose(pose(), 0);
    assert.equal(h.get("wp-pose").textContent, firstCaption);
    assert.equal(h.get("wp-car").getAttribute("opacity"), "1");
    assert.equal(h.editor.getCurrentRawPose(), null);
    assert.equal(h.editor.canZeroReference(), false);
    h.now(4599); h.editor.acceptPose(pose(), 0);
    assert.equal(h.editor.getPosePresentation().ageMs, 4999);
    assert.match(h.get("wp-pose").textContent, /edad 4 s/);
    h.now(4600); h.editor.acceptPose(pose(), 0);
    assert.equal(h.editor.getPosePresentation(), null);
    assert.equal(h.get("wp-car").removed, true);
    assert.match(h.get("wp-pose").textContent, /Sin actualización/);
    h.now(4700); h.editor.acceptPose(pose(), 0);
    assert.equal(h.editor.getPosePresentation(), null);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
  } finally { h.destroy(); }
});

test("displayed P1 zero accepts 600 ms data, pauses X and preserves raw pose, route and expiry", () => {
  const h = editorHarness(boundRoute());
  try {
    const raw = pose(), canonical = JSON.stringify(h.editor.getRoute());
    h.editor.acceptPose(raw); h.get("wp-save").click();
    const saved = h.data.get(ROUTE_LIBRARY_KEY);
    h.get("wp-record").click();
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "true");
    h.now(600);
    assert.equal(h.editor.getCurrentRawPose(), null);
    assert.equal(h.editor.canZeroReference(), false); assert.equal(h.editor.zeroReference().ok, false);
    const sample = h.editor.getDisplayedReferenceSample();
    assert.equal(sample.ageMs, 600); assert.equal(sample.expiresAt, 500); assert.equal(sample.source, "usb");
    assert.deepEqual(sample.pose, raw);
    sample.pose.x_mm = 999; assert.deepEqual(h.editor.getDisplayedReferenceSample().pose, raw);
    const plan = h.editor.prepareDisplayedReferenceZero();
    assert.equal(plan.ok, true); assert.equal(plan.ready(), true);
    const captionBeforeCommit = h.get("wp-pose").textContent, storageBeforeCommit = [...h.data];
    assert.equal(plan.commit().ok, true); assert.equal(plan.ready(), false); assert.equal(plan.commit().ok, false);
    assert.equal(h.get("wp-pose").textContent, captionBeforeCommit);
    assert.deepEqual([...h.data], storageBeforeCommit);
    plan.render();
    assert.match(h.get("wp-pose").textContent, /vista relativa · X 0 · Y 0 m · giro 0°/);
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "false");
    assert.equal(h.get("wp-record").disabled, false, "the held pose can enable observational recording again only by an explicit click");
    assert.equal(h.editor.getCurrentRawPose(), null); assert.equal(h.editor.canZeroReference(), false);
    assert.equal(h.editor.getDisplayedReferenceSample().expiresAt, sample.expiresAt);
    assert.deepEqual(h.editor.getDisplayedReferenceSample().pose, raw);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical); assert.equal(h.data.get(ROUTE_LIBRARY_KEY), saved);
    h.now(900); h.editor.acceptPose(raw);
    assert.equal(h.editor.getDisplayedReferenceSample().ageMs, 900);
    assert.equal(h.editor.getDisplayedReferenceSample().expiresAt, sample.expiresAt);
    h.now(5000); assert.equal(h.editor.prepareDisplayedReferenceZero().ok, false);
    h.editor.acceptPose(raw); assert.equal(h.editor.getDisplayedReferenceSample(), null);
    assert.equal(h.editor.prepareDisplayedReferenceZero().ok, false);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
  } finally { h.destroy(); }
});

test("repeated displayed map zeros use raw P1 rather than rebasing the route or its prior display", () => {
  const h = editorHarness(boundRoute());
  try {
    const canonical = JSON.stringify(h.editor.getRoute());
    h.editor.acceptPose(pose()); h.now(600);
    const first = h.editor.prepareDisplayedReferenceZero();
    assert.equal(first.commit().ok, true); first.render();
    h.now(700); assert.equal(h.editor.prepareDisplayedReferenceZero().commit().ok, true);
    const next = pose({ seq: 11, time_ms: 1100, x_mm: 2000, y_mm: 3000, heading_mdeg: 180000 });
    h.now(800); h.editor.acceptPose(next); h.now(1400);
    assert.match(h.get("wp-pose").textContent, /vista relativa/);
    const final = h.editor.prepareDisplayedReferenceZero();
    assert.equal(final.commit().ok, true); final.render();
    assert.match(h.get("wp-pose").textContent, /X 0 · Y 0 m · giro 0°/);
    assert.deepEqual(h.editor.getDisplayedReferenceSample().pose, next);
    assert.equal(h.editor.getDisplayedReferenceSample().expiresAt, 1300);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
  } finally { h.destroy(); }
});

test("rolling back a displayed map zero restores the view, route and active recording before publication", () => {
  const h = editorHarness(boundRoute());
  try {
    h.editor.acceptPose(pose()); h.get("wp-zoom-in").click(); h.get("wp-record").click(); h.now(100);
    const canonical = JSON.stringify(h.editor.getRoute()), caption = h.get("wp-pose").textContent;
    const transform = h.get("wp-car").getAttribute("transform"), storage = [...h.data];
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "true");
    const plan = h.editor.prepareDisplayedReferenceZero();
    assert.equal(plan.commit().ok, true);
    plan.rollback(); plan.rollback(); plan.render(); h.editor.resize();
    assert.equal(h.get("wp-record").getAttribute("aria-pressed"), "true");
    assert.equal(h.get("wp-record").disabled, false);
    assert.equal(h.get("wp-pose").textContent, caption);
    assert.equal(h.get("wp-car").getAttribute("transform"), transform);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical); assert.deepEqual([...h.data], storage);
    assert.deepEqual(h.editor.getCurrentRawPose(), pose());
    assert.equal(h.editor.getDisplayedReferenceSample().expiresAt, 500);
  } finally { h.destroy(); }
});

test("displayed map zero rejects absent, invalid, future, five-second-old and unaligned-route data without mutation", () => {
  const h = editorHarness(boundRoute());
  try {
    const canonical = JSON.stringify(h.editor.getRoute());
    assert.equal(h.editor.prepareDisplayedReferenceZero().ok, false);
    h.now(1000); h.editor.acceptPose(pose());
    for (const now of [NaN, Infinity, -Infinity, 999, 6000, 7000]) {
      assert.equal(h.editor.getDisplayedReferenceSample(now), null);
      assert.equal(h.editor.prepareDisplayedReferenceZero(now).ok, false);
    }
    assert.equal(h.editor.prepareDisplayedReferenceZero(5999).ok, true);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
    h.editor.acceptPose("bad P1"); assert.equal(h.editor.prepareDisplayedReferenceZero().ok, false);
    h.editor.acceptPose(pose({ seq: 11, time_ms: 1100, valid: 0 }));
    assert.equal(h.editor.prepareDisplayedReferenceZero().ok, false);
    h.editor.acceptPose(pose({ seq: 12, time_ms: 1200 })); h.editor.onSourceDisconnect();
    assert.equal(h.editor.prepareDisplayedReferenceZero().ok, false);
    assert.equal(JSON.stringify(h.editor.getRoute()), canonical);
  } finally { h.destroy(); }
  const route = boundRoute(); route.frame.pose_origin.boot_id = 99;
  const unaligned = editorHarness(route);
  try {
    unaligned.editor.acceptPose(pose()); unaligned.now(600);
    const before = JSON.stringify(unaligned.editor.getRoute()), caption = unaligned.get("wp-pose").textContent;
    const plan = unaligned.editor.prepareDisplayedReferenceZero();
    assert.equal(plan.ok, false); assert.match(plan.message, /Alinea/);
    assert.equal(JSON.stringify(unaligned.editor.getRoute()), before);
    assert.equal(unaligned.get("wp-pose").textContent, caption);
    assert.deepEqual(unaligned.editor.getDisplayedReferenceSample().pose, pose());
  } finally { unaligned.destroy(); }
});

test("a prepared displayed map zero cannot commit after sample, source, route or disconnect changes", () => {
  for (const mutate of [
    h => h.editor.acceptPose(pose({ seq: 11, time_ms: 1100 })),
    h => h.editor.acceptPose(pose(), 0, { source: "espnow" }),
    h => { h.get("wp-name").value = "Ruta modificada"; h.get("wp-name").emit("change"); },
    h => h.editor.onSourceDisconnect(),
  ]) {
    const h = editorHarness(boundRoute());
    try {
      h.editor.acceptPose(pose()); h.now(600);
      const plan = h.editor.prepareDisplayedReferenceZero(); assert.equal(plan.ok, true);
      mutate(h);
      const route = JSON.stringify(h.editor.getRoute()), caption = h.get("wp-pose").textContent;
      assert.equal(plan.ready(), false); assert.equal(plan.commit().ok, false);
      assert.equal(JSON.stringify(h.editor.getRoute()), route); assert.equal(h.get("wp-pose").textContent, caption);
    } finally { h.destroy(); }
  }
});
