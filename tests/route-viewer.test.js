import assert from "node:assert/strict";
import test from "node:test";
import { mountRouteViewer, RouteSnapshotTracker, validateRouteSnapshot, routeSnapshotChecksum, parseRouteFeedback } from "../public/route-viewer.js";
import { remoteWire } from "../public/remote-control.js";

const route = (changes = {}) => {
  const value = { boot_id: 91, frame_seq: 1, car_session: 42, revision: 3, seq: 10, time_ms: 1000, count: 3,
    home_heading_mdeg: 15000, flags: 1, points_mm: [[0, 0], [500, 0], [500, 500]], age_ms: 100, ...changes };
  return { ...value, checksum32: routeSnapshotChecksum(value) };
};
const pose = (changes = {}) => ({ boot_id: 91, frame_seq: 1, seq: 10, time_ms: 1000, valid: 1,
  x_mm: 500, y_mm: 500, heading_mdeg: 90000, wheel_diameter_um: 68000, track_um: 200000, ...changes });
const feedback = (request = 20, accepted = 1, reason = 0) => remoteWire(`W1,42,${request},1100,${accepted},${reason},91,1,11,1100,0,0,0,20`);
function harness() {
  const ids = new Map(); let now = 0;
  class Node {
    constructor(tag) { this.tag = tag; }
    children = []; textContent = ""; attributes = {}; handlers = new Map(); dataset = {}; style = {}; classList = { add() {} };
    setAttribute(key, value) { this.attributes[key] = String(value); if (key === "id") ids.set(value, this); }
    getAttribute(key) { return this.attributes[key]; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = [...children]; }
    addEventListener(type, fn) { this.handlers.set(type, fn); }
    removeEventListener(type) { this.handlers.delete(type); }
    emit(type, event = {}) { this.handlers.get(type)?.({ preventDefault() {}, button: 0, pointerId: 1, clientX: 400, clientY: 200, ...event }); }
    getBoundingClientRect() { return { left: 0, top: 0, width: 800, height: 380 }; }
    setPointerCapture() {} hasPointerCapture() { return false; }
  }
  const document = { createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag) };
  const root = new Node("div"); root.ownerDocument = document;
  const viewer = mountRouteViewer(root, { clock: () => now, setIntervalImpl: () => 1, clearIntervalImpl() {} });
  const all = (node = root) => [node, ...node.children.flatMap(all)];
  return { root, viewer, get: id => ids.get(id), all, now(value) { now = value; viewer.render(); } };
}

test("complete route snapshots validate FNV words, count, identity and home without local editor schema", () => {
  const source = route(); assert.deepEqual(validateRouteSnapshot(source), source);
  assert.notEqual(validateRouteSnapshot(source).points_mm, source.points_mm);
  for (const changes of [{ count: 33 }, { boot_id: 0 }, { revision: 0 }, { flags: 0 }, { home_heading_mdeg: 180001 },
    { points_mm: [[0, 0]] }, { points_mm: [[0, 0], [500, 0], [500, 3001]] }, { age_ms: -1 }]) assert.equal(validateRouteSnapshot(route(changes)), null);
  const corrupt = route(); corrupt.points_mm[1][0]++; assert.equal(validateRouteSnapshot(corrupt), null);
  const empty = route({ count: 0, flags: 0, home_heading_mdeg: 0, points_mm: [] }); assert.deepEqual(validateRouteSnapshot(empty), empty);
  const negative = route({ points_mm: [[-3000, 0], [0, -500], [3000, 1000]], home_heading_mdeg: -180000 });
  let expected = 0x811c9dc5;
  for (const word of [91, 1, 42, 3, 3, -180000, 1, -3000, 0, 0, -500, 3000, 1000]) {
    const bytes = new DataView(new ArrayBuffer(4)); bytes.setUint32(0, word >>> 0, true);
    for (let index = 0; index < 4; index++) expected = Math.imul(expected ^ bytes.getUint8(index), 0x01000193) >>> 0;
  }
  assert.equal(negative.checksum32, expected);
  assert.equal(route({ boot_id: 1, frame_seq: 2, car_session: 3, revision: 4, count: 2, home_heading_mdeg: -90000,
    points_mm: [[-100, 0], [0, 200]], seq: 10, time_ms: 20 }).checksum32, 2719205062, "portable firmware fixture");
});

test("late connection receives all32 authoritative points without replaying capture history", () => {
  const h = harness();
  try {
    const complete = route({ count: 32, points_mm: Array.from({ length: 32 }, (_, index) => [index * 30, index % 2 ? 100 : 0]) });
    assert.equal(h.viewer.acceptRoute(complete, 300, { carSession: 42 }), true);
    assert.equal(h.viewer.getRouteSnapshot().count, 32); assert.match(h.get("route-summary").textContent, /32 puntos/);
    assert.equal(h.all().filter(node => node.tag === "circle").length, 32, "closing edge adds no virtual waypoint");
    assert.equal(h.all().filter(node => node.getAttribute("aria-label")?.includes("Cierre automático virtual")).length, 1);
    assert.equal(h.all().some(node => node.tag === "input" || node.tag === "select"), false);
    assert.deepEqual(h.all().filter(node => node.tag === "button").map(node => node.textContent), ["Ajustar vista", "+", "−"]);
  } finally { h.viewer.destroy(); }
});

test("capture feedback accepts noncontiguous command IDs and never creates route points", () => {
  const h = harness();
  try {
    assert.equal(parseRouteFeedback(feedback(20)).accepted, 1);
    for (const reason of [4, 5, 6, 7]) assert.equal(parseRouteFeedback(feedback(21, 0, reason)).reason, reason);
    h.viewer.acceptCapture(feedback(20)); h.viewer.acceptCapture(feedback(45, 0, 5));
    assert.equal(h.viewer.getRouteSnapshot(), null);
    assert.match(h.get("route-feedback").textContent, /duplicado/);
    h.viewer.acceptRoute(route()); h.viewer.acceptCapture(feedback(100));
    assert.equal(h.viewer.getRouteSnapshot().count, 3); assert.match(h.get("route-feedback").textContent, /3 puntos guardados/);
    h.viewer.acceptCapture(feedback(100, 0, 4)); assert.doesNotMatch(h.get("route-feedback").textContent, /llena/);
  } finally { h.viewer.destroy(); }
});

test("route remains visible indefinitely after stale telemetry, incomplete snapshots and disconnect", () => {
  const h = harness();
  try {
    const source = route(); h.viewer.acceptRoute(source); h.viewer.acceptPose(pose()); h.now(60000);
    assert.deepEqual(h.viewer.getRouteSnapshot(), source); assert.match(h.get("route-summary").textContent, /última ruta recibida/);
    assert.match(h.get("route-pose").textContent, /última posición/);
    assert.equal(h.viewer.getPosePresentation(), null, "odometry retains its five-second expiry");
    h.viewer.acceptRoute(null); h.viewer.onSourceDisconnect();
    assert.deepEqual(h.viewer.getRouteSnapshot(), source);
    assert.equal(h.all().filter(node => node.tag === "circle").length, 3);
  } finally { h.viewer.destroy(); }
});

test("replays and invalid snapshots cannot alter or renew the previous route, while new revisions can clear it", () => {
  let now = 0; const tracker = new RouteSnapshotTracker({ clock: () => now }); const source = route();
  assert.equal(tracker.accept(source, 300, { carSession: 42 }), true); assert.equal(tracker.view().ageMs, 400);
  now = 1000; assert.equal(tracker.accept(source), false); assert.equal(tracker.view().ageMs, 1400);
  assert.equal(tracker.accept(route({ seq: 11, time_ms: 1100, points_mm: [[0, 0], [500, 0], [400, 500]] })), false);
  assert.equal(tracker.accept(route({ seq: 11, revision: 2, time_ms: 1100 })), false);
  assert.equal(tracker.accept(route({ seq: 11, time_ms: 1100, car_session: 43, revision: 2 })), false);
  assert.equal(tracker.accept(route({ seq: 11, time_ms: 1100 })), true, "a rejected foreign session did not retire the valid sender");
  assert.equal(tracker.accept(route({ seq: 12, time_ms: 1200, revision: 4, count: 0, flags: 0, home_heading_mdeg: 0, points_mm: [] })), true);
  assert.equal(tracker.view().route.count, 0);
});

test("ESP reconnection can rehydrate unchanged STM RAM revision with a new session checksum", () => {
  const tracker = new RouteSnapshotTracker({ clock: () => 0 }); tracker.accept(route()); tracker.disconnect();
  const reconnect = route({ car_session: 99, seq: 1, time_ms: 1 });
  assert.equal(tracker.accept(reconnect, 0, { carSession: 99 }), true); assert.equal(tracker.route.revision, 3);
  assert.equal(tracker.accept(route({ seq: 1000, time_ms: 10000 })), false);
  assert.equal(tracker.accept(route({ car_session: 100, seq: 2, time_ms: 2 }), 0, { carSession: 99 }), false);
});

test("zoom and dragging transform the camera only, without editing points or touching local route storage", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route()); const before = h.viewer.getRouteSnapshot(), map = h.get("route-map");
    map.emit("wheel", { deltaY: -100 }); map.emit("pointerdown"); map.emit("pointermove", { clientX: 470, clientY: 220 }); map.emit("pointerup");
    assert.deepEqual(h.viewer.getRouteSnapshot(), before);
    h.all().find(node => node.textContent === "Ajustar vista").emit("click"); assert.deepEqual(h.viewer.getRouteSnapshot(), before);
  } finally { h.viewer.destroy(); }
});

test("legacy local route storage is neither read nor overwritten by the Xbox-only viewer", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage"); let reads = 0, writes = 0;
  const backup = '{"version":1,"routes":[{"name":"Six recovered points"}]}';
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem() { reads++; return backup; }, setItem() { writes++; } } });
  const h = harness();
  try {
    h.viewer.acceptPose(pose()); h.viewer.acceptCapture(feedback());
    assert.equal(h.viewer.getRouteSnapshot(), null, "local library and W1 cannot become authoritative STM routes");
    h.viewer.acceptRoute(route()); assert.equal(reads, 0); assert.equal(writes, 0);
  } finally { h.viewer.destroy(); if (original) Object.defineProperty(globalThis, "localStorage", original); else delete globalThis.localStorage; }
});

test("visual Reset remains atomic and never changes authoritative points or raw P1 pose", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route()); const before = h.viewer.getRouteSnapshot(); h.viewer.acceptPose(pose());
    h.now(600); assert.equal(h.viewer.getCurrentRawPose(), null); assert.equal(h.viewer.getPosePresentation().fresh, false);
    const plan = h.viewer.prepareDisplayedReferenceZero(); assert.equal(plan.ok, true); assert.equal(plan.commit().ok, true); plan.render();
    assert.match(h.get("route-pose").textContent, /X 0.000 m · Y 0.000 m · 0.0°/);
    assert.deepEqual(h.viewer.getRouteSnapshot(), before); assert.deepEqual(h.viewer.getDisplayedReferenceSample().pose, pose());
    plan.rollback(); h.viewer.render(); assert.match(h.get("route-pose").textContent, /X 0.500 m/);
    const changing = h.viewer.prepareDisplayedReferenceZero(); h.viewer.acceptPose(pose({ seq: 11, time_ms: 1150 }));
    assert.equal(changing.ready(), false); assert.equal(changing.commit().ok, false);
  } finally { h.viewer.destroy(); }
});

test("robot from a different boot/frame is labelled separately and is never placed on an old route", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route()); h.viewer.acceptPose(pose({ boot_id: 92, frame_seq: 2 }));
    assert.match(h.get("route-pose").textContent, /referencia distinta/);
    assert.equal(h.all().filter(node => node.getAttribute("aria-label") === "Robot: última posición estimada").length, 0);
  } finally { h.viewer.destroy(); }
});
