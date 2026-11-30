import assert from "node:assert/strict";
import test from "node:test";
import { mountRouteViewer, RouteSnapshotTracker, validateRouteSnapshot, routeSnapshotChecksum, parseRouteFeedback, routeStartObservation } from "../public/route-viewer.js";
import { remoteWire } from "../public/remote-control.js";
import { mapViewToScreen, mapPlotGeometry } from "../public/map-viewport.js";
import { XBOX_ROUTE_MAP_LIMITS } from "../public/xbox-route-limits.js";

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
    { points_mm: [[0, 0]] }, { points_mm: [[0, 0], [500, 0], [500, 100001]] }, { age_ms: -1 }]) assert.equal(validateRouteSnapshot(route(changes)), null);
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
    assert.equal(h.all().filter(node => node.getAttribute("aria-label")?.includes("Traslado y cierre del circuito")).length, 1);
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
    assert.equal(h.viewer.getRouteSnapshot().count, 3); assert.match(h.get("route-feedback").textContent, /Confirmados 3\/32 puntos/);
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


const observedStatus = (changes = {}) => ({ bootId: 91, carSession: 42, firmwareVersion: 31,
  manual: { connected: 1, ble_guard: 1, faults: 0, ack_age: 0, pad: [0, 0, 16, 0, 0, 0, 0, 0] },
  control: { state: 0, faults: 0, valid: 15 }, ...changes });
const navWire = (sequence = 10, changes = {}) => {
  const value = { boot: 91, frame: 1, seq: sequence, time: 1000, state: 0, reason: 0, flags: 63,
    x: 500, y: 0, heading: 0, goal: 0, progress: 0, lateral: 0, headingError: 0, left: 0, right: 0, remaining: 0, ...changes };
  return remoteWire(`N1,${Object.values(value).join(',')}`);
};

test("100m coordinate boundaries and200m taught polylines are shown without truncation", () => {
  const full = route({ points_mm: [[0, 0], [50000, 0], [100000, 0]] });
  assert.deepEqual(validateRouteSnapshot(full), full);
  assert.ok(validateRouteSnapshot(route({ points_mm: [[0, 0], [100000, 0], [0, 0]] })), '200m closed taught path');
  assert.equal(validateRouteSnapshot(route({ points_mm: [[0, 0], [100001, 0], [0, 0]] })), null);
  assert.equal(validateRouteSnapshot(route({ points_mm: [[0, 0], [100000, 100000], [0, 0]] })), null, '282m taught path');
  const h = harness();
  try { h.viewer.acceptRoute(full); assert.equal(h.all().filter(n => n.tag === 'circle').length, 3); assert.match(h.get('route-summary').textContent, /3\/32 puntos/); }
  finally { h.viewer.destroy(); }
});

test("X range/length rejections persist without incrementing confirmed count or reviving after clear", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route({ count: 1, points_mm: [[0, 0]] }));
    h.viewer.acceptCapture(feedback(30, 0, 8));
    assert.match(h.get('route-feedback').textContent, /X rechazado.*±100 m.*1\/32/);
    h.now(12000); assert.match(h.get('route-feedback').textContent, /±100 m/);
    h.viewer.acceptCapture(feedback(31, 0, 9)); assert.match(h.get('route-feedback').textContent, /200 m/);
    h.viewer.acceptRoute(route({ count: 0, points_mm: [], home_heading_mdeg: 0, flags: 0, revision: 4, seq: 11, time_ms: 1200 }));
    assert.equal(h.viewer.acceptCapture(feedback(31, 0, 9)).kind, 'ignored'); assert.doesNotMatch(h.get('route-feedback').textContent, /X rechazado/);
    h.viewer.acceptCapture(feedback(32)); assert.match(h.get('route-feedback').textContent, /X aceptado.*0\/32/);
    assert.equal(h.viewer.getRouteSnapshot().count, 0, 'W1 cannot optimistically add a point');
    h.viewer.acceptRoute(route({ count: 1, points_mm: [[0, 0]], revision: 5, seq: 12, time_ms: 1300 }));
    assert.match(h.get('route-feedback').textContent, /1\/32/);
    h.viewer.acceptRoute(route({ frame_seq: 2, revision: 1, seq: 1, time_ms: 1400, count: 0, points_mm: [], flags: 0, home_heading_mdeg: 0 }));
    assert.equal(h.viewer.acceptCapture(feedback(40, 0, 8)).kind, 'ignored'); assert.doesNotMatch(h.get('route-feedback').textContent, /±100 m/);
  } finally { h.viewer.destroy(); }
});

test("LB advisories use observable count, closure, last-point distance and fresh sensors without requiring RB", () => {
  const two = route({ count: 2, points_mm: [[0, 0], [500, 0]] }), good = { route: two, routeFresh: true, pose: pose({ y_mm: 0 }), status: observedStatus(), navigation: { state: 0, reason: 0, flags: 63 } };
  assert.match(routeStartObservation(good), /sin bloqueos visibles/);
  assert.match(routeStartObservation({ ...good, route: route({ count: 1, points_mm: [[0, 0]] }) }), /2 puntos.*1\/32/);
  assert.match(routeStartObservation({ ...good, pose: pose({ x_mm: 10000, y_mm: 0 }) }), /9.50 m.*0.15 m/);
  assert.match(routeStartObservation({ ...good, route: route({ points_mm: [[-100000, 0], [0, 0], [100000, 0]] }) }), /cierre directo supera 100 m/);
  assert.match(routeStartObservation({ ...good, routeFresh: false }), /retenidos/);
  assert.match(routeStartObservation({ ...good, pose: null }), /posición reciente/);
  assert.match(routeStartObservation({ ...good, navigation: { state: 4, reason: 6, flags: 63 } }), /Supervisión de motores/);
  assert.match(routeStartObservation({ ...good, navigation: { state: 4, reason: 7, flags: 63 } }), /recuperación del permiso vencido/);
  assert.match(routeStartObservation({ ...good, navigation: { state: 0, flags: 3 } }), /IMU/);
  const moved = observedStatus(); moved.manual.pad[2] = 0;
  assert.match(routeStartObservation({ ...good, status: moved }), /centra la palanca/);
  for (const button of [1, 2]) { const status = observedStatus(); status.manual.pad[0] = button; assert.match(routeStartObservation({ ...good, status }), /Menu\/View/); }
  assert.match(routeStartObservation({ ...good, status: observedStatus({ firmwareVersion: 30 }) }), /firmware pendiente/);
});

test("observational LB text holds five seconds through radio jitter without granting an action", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route({ count: 2, points_mm: [[0, 0], [500, 0]], age_ms: 0 }));
    h.viewer.acceptPose(pose({ y_mm: 0 })); h.viewer.acceptStatus(observedStatus()); h.viewer.acceptAutonomy(navWire());
    const notice = h.get('route-readiness').textContent; assert.match(notice, /Última observación.*sin bloqueos/);
    for (const now of [500, 600, 800, 1200, 3000, 4999]) { h.now(now); assert.equal(h.get('route-readiness').textContent, notice); }
    h.now(5000); assert.match(h.get('route-readiness').textContent, /confirmando condiciones.*no autorizan/);
    assert.match(h.get('route-summary').textContent, /2\/32/);
    h.viewer.onSourceDisconnect(); assert.match(h.get('route-readiness').textContent, /confirmando condiciones/);
    assert.deepEqual(h.all().filter(n => n.tag === 'button').map(n => n.textContent), ['Ajustar vista', '+', '−']);
  } finally { h.viewer.destroy(); }
});

test("264 RPM running observations stay visible for five seconds and add no movement action", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route({ count: 2, points_mm: [[0, 0], [500, 0]], age_ms: 0 }));
    h.viewer.acceptStatus(observedStatus({ firmwareVersion: 34 }));
    assert.equal(h.viewer.acceptAutonomy(navWire(10, { state: 1, left: 264000, right: -264000 })), true);
    const notice = h.get('route-readiness').textContent;assert.match(notice, /Recorrido Xbox en curso/);
    assert.equal(h.viewer.acceptAutonomy(navWire(11, { state: 1, left: 264001 })), false);
    for (const now of [500, 600, 1200, 3000, 4999]) { h.now(now);assert.equal(h.get('route-readiness').textContent, notice); }
    h.now(5000);assert.match(h.get('route-readiness').textContent, /confirmando condiciones.*no autorizan/);
    assert.deepEqual(h.all().filter(n => n.tag === 'button').map(n => n.textContent), ['Ajustar vista', '+', '−']);
  } finally { h.viewer.destroy(); }
});

test("clear and a new X retire old LB rejection without replaying repeated pad or W1", () => {
  const h = harness(), rejected = observedStatus(); rejected.manual.pad = [0, 0, 16, 4, 80, 24, 0, 10];
  try {
    h.viewer.acceptRoute(route({ count: 1, points_mm: [[0, 0]], age_ms: 0 })); h.viewer.acceptStatus(rejected);
    assert.match(h.get('route-readiness').textContent, /Último LB:.*dos puntos/);
    h.viewer.acceptCapture(feedback(30, 0, 8));
    h.viewer.acceptRoute(route({ count: 0, points_mm: [], home_heading_mdeg: 0, flags: 0, revision: 4, seq: 11, time_ms: 1200, age_ms: 0 }));
    h.viewer.acceptStatus(rejected); assert.doesNotMatch(h.get('route-readiness').textContent, /Último LB/);
    h.viewer.acceptNavigation({ pose: pose(), pose_age_ms: 0, events: [feedback(30, 0, 8)] });
    assert.doesNotMatch(h.get('route-feedback').textContent, /X rechazado/);
    h.viewer.acceptNavigation({ pose: pose({ seq: 11, time_ms: 1300 }), pose_age_ms: 0, events: [feedback(31)] });
    h.viewer.acceptRoute(route({ count: 2, points_mm: [[0, 0], [500, 500]], revision: 6, seq: 12, time_ms: 1400, age_ms: 0 }));
    h.viewer.acceptStatus(rejected); h.viewer.acceptAutonomy(navWire(11));
    assert.doesNotMatch(h.get('route-readiness').textContent, /se necesitan al menos 2|Último LB/);
  } finally { h.viewer.destroy(); }
});

test("waypoint camera fit includes a distant fresh robot, supports100m routes and ignores stale robot", () => {
  const h = harness(), fit = () => h.all().find(n => n.textContent === 'Ajustar vista').emit('click');
  try {
    h.viewer.acceptRoute(route({ count: 1, points_mm: [[0, 0]] })); h.viewer.acceptPose(pose({ x_mm: 65000, y_mm: 0 })); fit();
    const view = h.viewer.getViewport(), geometry = mapPlotGeometry(800, 380); assert.ok(view.radius > 25);
    for (const p of [{ x: 0, y: 0 }, { x: 65, y: 0 }]) { const pixel = mapViewToScreen(p, view, { width: 800, height: 380 }, XBOX_ROUTE_MAP_LIMITS); assert.ok(pixel.y >= geometry.top && pixel.y <= geometry.top + geometry.size); }
    h.now(600); fit(); assert.equal(h.viewer.getViewport().radius, .5, 'stale robot cannot affect fit');
    h.viewer.acceptRoute(route({ count: 2, points_mm: [[-50000, 0], [50000, 0]], revision: 4, seq: 11, time_ms: 1500 })); fit(); assert.ok(h.viewer.getViewport().radius >= 57.49);
    assert.ok(h.all().filter(n => n.tag === 'line').length < 100, 'large-scale grid stays bounded');
  } finally { h.viewer.destroy(); }
});

test("missing or old ESP version shows a firmware warning and never claims expanded capacity active", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route()); assert.match(h.get('route-firmware').textContent, /Firmware pendiente/);
    h.viewer.acceptStatus(observedStatus({ firmwareVersion: 30 })); assert.match(h.get('route-firmware').textContent, /pendiente/); assert.doesNotMatch(h.get('route-summary').textContent, /\/200/);
    h.viewer.acceptStatus(observedStatus()); assert.match(h.get('route-firmware').textContent, /31\+/); assert.match(h.get('route-summary').textContent, /\/200/);
    assert.match(h.get('route-firmware').textContent, /circuito completo pendiente/);
    h.viewer.acceptStatus(observedStatus({ firmwareVersion: 32 }));
    assert.match(h.get('route-firmware').textContent, /ESP32 32 · regreso directo/);
    h.viewer.acceptStatus(observedStatus({ firmwareVersion: 33 }));
    assert.match(h.get('route-firmware').textContent, /33\+/);
    assert.match(h.get('route-firmware').textContent, /requiere STM32 de circuito compatible/);
    assert.match(h.get('route-firmware').textContent, /traslado, vuelta completa/);
    assert.match(h.get('route-firmware').textContent, /0\.25 m\/s/);
    h.viewer.acceptStatus(observedStatus({ firmwareVersion: 34 }));
    assert.match(h.get('route-firmware').textContent, /34\+.*STM32 compatible con 264 RPM/);
    assert.match(h.get('route-firmware').textContent, /crucero 0\.94 m\/s \(80%\)/);
  } finally { h.viewer.destroy(); }
});

test("four taught points keep authoritative count while arrows describe the complete ordered circuit", () => {
  const h = harness();
  try {
    h.viewer.acceptRoute(route({ count: 4, points_mm: [[0, 0], [1000, 0], [1000, 1000], [0, 1000]] }));
    assert.equal(h.viewer.getRouteSnapshot().count, 4);
    assert.equal(h.all().filter(n => n.tag === 'circle').length, 4, 'closing edge does not synthesize a fifth capture');
    const arrows = h.all().map(n => n.getAttribute('aria-label')).filter(label => label?.startsWith('Sentido del circuito:'));
    assert.deepEqual(arrows, ['Sentido del circuito: 1 → 2', 'Sentido del circuito: 2 → 3', 'Sentido del circuito: 3 → 4', 'Sentido del circuito: 4 → 1']);
    assert.ok(h.all().some(n => /LB: ir al inicio y recorrer el circuito/.test(n.textContent)));
    assert.equal(h.all().some(n => n.tag === 'text' && /Traslado:.*Circuito:/.test(n.textContent)), false, 'SVG legend must not obscure checkpoints');
    assert.deepEqual(h.all().filter(n => n.tag === 'button').map(n => n.textContent), ['Ajustar vista', '+', '−']);
  } finally { h.viewer.destroy(); }
});

test("mission display separates entry transfer from the ordered circuit and accepts full400m totals", () => {
  const h = harness();
  const wire = (phase, segment, progressMm, remainingMm) => remoteWire(`Q1,91,1,12,1200,2,3,4,${segment},0,0,0,${progressMm},${remainingMm},0,123,2,${phase},15000`);
  try {
    h.viewer.acceptRoute(route({ count: 4, points_mm: [[0, 0], [1000, 0], [1000, 1000], [0, 1000]] }));
    h.viewer.acceptPath(wire(3, 3, 1000, 399000));
    assert.match(h.get('route-feedback').textContent, /Traslado al primer punto · 1\.00 m recorridos · 399\.00 m restantes/);
    assert.doesNotMatch(h.get('route-feedback').textContent, /tramo 4\/4/);
    h.viewer.acceptPath(wire(1, 2, 250000, 150000));
    assert.match(h.get('route-feedback').textContent, /Siguiendo circuito · tramo 3\/4 · 250\.00 m recorridos/);
    h.viewer.acceptPath(wire(4, 3, 400000, 0));
    assert.match(h.get('route-feedback').textContent, /Recuperando ángulo inicial/);
  } finally { h.viewer.destroy(); }
});
