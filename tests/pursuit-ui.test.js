import test from "node:test";
import assert from "node:assert/strict";
import { createRoute, validateRoute, serializeRoute, parseRoute } from "../public/routes.js";
import { REMOTE_OP, RemoteCommandClient, decodeRemoteWire, encodeRemoteCommand, remoteWire } from "../public/remote-control.js";
import { PursuitRun, parsePathFrame, pathChecksum, preparePath, pathStartGeometryProblem } from "../public/pursuit-ui.js";

const route = (overrides = {}) => ({ ...createRoute("Prueba ida y vuelta"), frame: { id: "local-map", units: "m", origin: "start",
  pose_origin: { boot_id: 42, frame_seq: 1 }, home_heading_deg: 0 }, points: [{ x: 0, y: 0 }, { x: 1, y: 0 }], ...overrides });
const command = (op, args = {}) => ({ clientSession: 7, request: 1, carSession: 12, bootId: 42, telemetrySequence: 1, op, ...args });
const q1 = (changes = {}) => remoteWire(`Q1,${Object.values({ bootId: 42, frameSequence: 1, sequence: 1, timeMs: 1000, mode: 0,
  token: 0, count: 0, segment: 0, targetXmm: 0, targetYmm: 0, curvatureMilli: 0, progressMm: 0, remainingMm: 0, goalDistanceMm: 0,
  checksum: 0, owner: 0, phase: 0, homeHeadingMdeg: 0, ...changes }).join(",")}`);
const n1 = (changes = {}) => remoteWire(`N1,${Object.values({ bootId: 42, frameSequence: 1, sequence: 1, timeMs: 1000, state: 0,
  reason: 0, flags: 31, xMm: 0, yMm: 0, headingMdeg: 0, goalMm: 1000, progressMm: 0, lateralMm: 0, headingErrorMdeg: 0,
  leftRpmMilli: 0, rightRpmMilli: 0, remainingMm: 1000, ...changes }).join(",")}`);

function harness() {
  const clock = { now: 0 }, timers = new Map(), intervals = new Map(), writes = []; let next = 1, sequence = 0;
  const h = { clock, timers, intervals, writes, ack: true, readback: true, token: 0, checksum: 0, count: 0, homeHeadingMdeg: 0 };
  const timer = (fn, ms) => { const id = next++; timers.set(id, { fn, due: clock.now + ms }); return id; };
  const context = overrides => ({ source: "espnow", connected: true, carSession: 12, bootId: 42, telemetrySequence: sequence,
    receivedAt: clock.now, ageMs: 0, control: { state: 0, faults: 0, valid: 15,
      readings: Object.fromEntries(["lf", "rf", "lb", "rb"].map(wheel => [wheel, { rpm: 0, dutyMilli: 0 }])) }, ...overrides });
  const remote = new RemoteCommandClient({ clientSession: 7, clock: () => clock.now, setTimeoutImpl: timer, clearTimeoutImpl: id => timers.delete(id),
    write: async wire => {
      const fields = decodeRemoteWire(wire, "C1", 10); writes.push({ op: fields[5], a: fields[7], b: fields[8], c: fields[9], wire });
      const [, request, , , , op, , a, b, c] = fields;
      if (h.rejectOp === op) throw new Error("USB desconectado");
      h.beforeApply?.(op);
      if (h.ack) queueMicrotask(() => remote.acceptAck(remoteWire(`A1,7,${request},${op},0,42,0`)));
      if (op === REMOTE_OP.PATH_BEGIN) { h.count = a; h.token = b; }
      if (op === REMOTE_OP.PATH_HOME) h.homeHeadingMdeg = a - 180000;
      if (op === REMOTE_OP.PATH_COMMIT) {
        h.checksum = c;
        if (h.readback) queueMicrotask(() => h.publish({}, { token: h.token, count: h.count, checksum: h.checksum, homeHeadingMdeg: h.homeHeadingMdeg }));
      }
      if (op === REMOTE_OP.PATH_INVALIDATE) {
        h.token = 0; h.count = 0; h.checksum = 0;
        if (h.readback) queueMicrotask(() => h.publish({}, { token: 0, count: 0, checksum: 0 }));
      }
    } });
  remote.setContext(context());
  const run = new PursuitRun(remote, { clock: () => clock.now, token: () => 99, setTimeoutImpl: timer, clearTimeoutImpl: id => timers.delete(id),
    setIntervalImpl: (fn, ms) => { assert.equal(ms, 100); const id = next++; intervals.set(id, fn); return id; }, clearIntervalImpl: id => intervals.delete(id) });
  Object.assign(h, { remote, run });
  h.publish = (navigation = {}, path = {}) => {
    sequence++; remote.setContext(context());
    const common = { sequence, timeMs: 1000 + sequence * 10 };
    run.acceptNavigation(n1({ ...common, ...navigation }));
    run.acceptPath(q1({ ...common, token: h.token, count: h.count, checksum: h.checksum, homeHeadingMdeg: h.homeHeadingMdeg, ...path }));
  };
  h.advance = now => { clock.now = now; for (const [id, pending] of [...timers]) if (pending.due <= now) { timers.delete(id); pending.fn(); } };
  h.publish(); run.setRoute(route());
  return h;
}
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

test("route HOME metadata survives JSON and immutable editor operations and rejects nonfinite angles", () => {
  const input = route(); input.frame.home_heading_deg = -73.125;
  assert.equal(parseRoute(serializeRoute(input)).frame.home_heading_deg, -73.125);
  assert.notEqual(validateRoute(input).frame, input.frame);
  for (const bad of [NaN, Infinity, "0", 180.001, -180.001])
    assert.throws(() => validateRoute(route({ frame: { ...input.frame, home_heading_deg: bad } })), /orientación/);
});

test("FNV uses signed little-endian home/point words and the MCU fixture", () => {
  const p = preparePath(route({ frame: { ...route().frame, pose_origin: { boot_id: 42, frame_seq: 1 } } }), { token: 99 });
  assert.equal(p.checksum, 1383491156);
  assert.notEqual(pathChecksum({ ...p, homeHeadingMdeg: 1 }), p.checksum);
  assert.notEqual(pathChecksum({ ...p, points: [{ x: -1, y: 0 }, { x: 1000, y: 0 }] }), p.checksum);
});

test("actual uploaded geometry is bounded without truncation and round-trip duration is checked", () => {
  const p = preparePath(route(), { token: 99 }); assert.equal(p.points.length, 2); assert.equal(p.lengthMm, 1000);
  for (const invalid of [route({ points: Array.from({ length: 33 }, (_, i) => ({ x: i * .01, y: 0 })) }),
    route({ points: [{ x: 0, y: 0 }, { x: 3.001, y: 0 }] }), route({ points: [{ x: 0, y: 0 }, { x: .059, y: 0 }] }),
    route({ points: [{ x: 0, y: 0 }, { x: .0004, y: 0 }, { x: 1, y: 0 }] }),
    route({ frame: { ...route().frame, home_heading_deg: undefined } }), route({ frame: { ...route().frame, pose_origin: undefined } })])
    assert.throws(() => preparePath(invalid));
  assert.throws(() => preparePath(route({ points: [{ x: -2, y: 0 }, { x: 2, y: 0 }] }), { speed: .02 }), /180 segundos/);
  assert.throws(() => preparePath(route(), { speed: .25 }), /velocidad/i, 'legacy GUI upload does not select the Xbox fast policy');
  const closed = preparePath(route({ points: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }, { x: 0, y: 0 }] }), { speed: .03 });
  assert.equal(closed.returnRequired, false); assert.equal(closed.totalLengthMm, 4000);
  assert.equal(pathStartGeometryProblem(p, { xMm: 151, yMm: 0, headingMdeg: 0 })?.includes("primer punto"), true);
  assert.match(pathStartGeometryProblem(p, { xMm: 0, yMm: 0, headingMdeg: 61000 }), /60°/);
});

test("Q1 validates exact 18-field contract, CRC, signed coordinates, phases, and owner", () => {
  assert.equal(parsePathFrame(q1({ targetXmm: -3000, homeHeadingMdeg: -180000, phase: 7, owner: 2 })).phase, 7);
  for (const changes of [{ bootId: 0 }, { frameSequence: 0 }, { count: 33 }, { phase: 8 }, { owner: 3 }, { targetYmm: 100001 },
    { progressMm: 400001 }, { goalDistanceMm: 400001 }, { checksum: 4294967296 }, { homeHeadingMdeg: 180001 }]) assert.equal(parsePathFrame(q1(changes)), null);
  assert.equal(parsePathFrame(q1().replace(/.$/m, "Z")), null);
  assert.equal(parsePathFrame(remoteWire("Q1,42,1,1,1000,0,0,0,0,0,0,0,0,0,0,0,0")), null);
});

test("C1 supports route transaction operations and rejects out-of-range payloads", () => {
  for (const [op, args] of [[7, { a: 2, b: 99, c: 1 }], [8, { a: 3000, b: 3000, c: 0 }], [9, { a: 80, b: 200, c: 99 }],
    [10, { a: 99, b: 2, c: 1383491156 }], [11, { a: 99, b: 1 }], [12, { a: 180000, b: 99 }], [13, {}]])
    assert.equal(decodeRemoteWire(encodeRemoteCommand(command(op, args)), "C1", 10)[5], op);
  for (const [op, args] of [[7, { a: 33, b: 99, c: 1 }], [8, { a: 6001 }], [9, { a: 121, b: 200, c: 99 }], [9, { a: 250, b: 200, c: 99 }],
    [11, { a: 99, b: 1, c: 1 }], [12, { a: 360001, b: 99 }], [13, { a: 1 }]]) assert.throws(() => encodeRemoteCommand(command(op, args)));
});

test("preparation sends sequential ACKed stages with HOME and verifies checksum before enabling START", async () => {
  const h = harness(); assert.equal(h.run.prepareProblem(), null);
  const p = await h.run.prepare();
  assert.deepEqual(h.writes.map(w => w.op), [13, 7, 8, 8, 9, 12, 10]);
  assert.equal(h.writes[5].a, 180000); assert.equal(p.checksum, 1383491156);
  assert.equal(h.run.startProblem(), null); assert.equal(h.remote.heartbeatBinding, null); assert.equal(h.intervals.size, 0);
  assert.equal(h.writes.some(w => w.op === 11 || w.op === 4 || w.op === 6), false);
});

test("missing ACK or Q1 readback leaves route unprepared and never starts motion", async () => {
  const h = harness(); h.ack = false;
  const missingAck = h.run.prepare(); await settle(); h.advance(2500);
  await assert.rejects(missingAck, /confirmación/); assert.equal(h.run.prepared, null); assert.deepEqual(h.writes.map(w => w.op), [13]);
  const j = harness(); j.readback = false;
  const noReadback = j.run.prepare(); await new Promise(resolve => setImmediate(resolve)); j.advance(2500);
  await assert.rejects(noReadback, /Q1/); assert.equal(j.run.prepared, null); assert.equal(j.writes.some(w => w.op === 11), false);
  assert.deepEqual(j.writes.map(w => w.op), [13], "an old Q1 token zero cannot satisfy the invalidation readback barrier");
});

test("reprepare retires a concurrently Xbox-started old route before BEGIN, even if the new upload fails", async () => {
  const h = harness(); await h.run.prepare();
  h.writes.length = 0; let raced = false;
  h.beforeApply = op => {
    if (op === REMOTE_OP.PATH_INVALIDATE && !raced) {
      raced = true; h.publish({ state: 1, flags: 23 }, { mode: 2, owner: 2, phase: 1 });
    }
    if (op === REMOTE_OP.PATH_BEGIN) {
      assert.equal(h.run.path.token, 0); assert.equal(h.run.navigation.state, 0);
    }
  };
  h.rejectOp = REMOTE_OP.PATH_POINT;
  await assert.rejects(h.run.prepare(), /USB desconectado/);
  assert.equal(raced, true); assert.deepEqual(h.writes.map(w => w.op), [13, 7, 8]);
  assert.equal(h.run.prepared, null); assert.equal(h.run.path.token, 0);
  assert.equal(h.writes.some(w => [3, 6, 11].includes(w.op)), false);
});

test("editing after GUI reload invalidates a remote committed route even without local prepared state", async () => {
  for (const settings of [false, true]) {
    const h = harness(); h.token = 77; h.count = 2; h.checksum = 123; h.publish();
    assert.equal(h.run.prepared, null); assert.equal(h.run.hasRemoteRoute(), true);
    if (settings) h.run.setSettings(.09, .2);
    else h.run.setRoute(route({ points: [{ x: 0, y: 0 }, { x: .6, y: 0 }] }));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(h.writes.map(w => w.op), [13]); assert.equal(h.run.path.token, 0);
    assert.equal(h.run.prepared, null);
  }
});

test("a stale edit retains invalidation until fresh identity triggers ACK and later Q1 token zero", async () => {
  const h = harness(); h.token = 77; h.count = 2; h.checksum = 123; h.publish();
  h.advance(600);
  h.run.setRoute(route({ points: [{ x: 0, y: 0 }, { x: .7, y: 0 }] }));
  assert.equal(h.run.prepared, null); assert.equal(h.run.invalidationPending, true); assert.equal(h.writes.length, 0);
  h.run.syncContext(); h.run.syncContext(); assert.equal(h.writes.length, 0, "no stale command or repeated stale request");
  h.readback = false; h.publish(); h.run.syncContext(); await settle();
  assert.deepEqual(h.writes.map(w => w.op), [13]); assert.equal(h.run.invalidationPending, true, "ACK alone does not confirm withdrawal");
  assert.ok(h.run.prepareProblem()); assert.ok(h.run.startProblem());
  h.publish({}, { token: 0, count: 0, checksum: 0 }); await settle();
  assert.equal(h.run.invalidationPending, false); assert.equal(h.run.invalidating, false); assert.equal(h.run.path.token, 0);
  h.run.syncContext(); await settle(); assert.equal(h.writes.length, 1);
  assert.equal(h.writes.some(w => [3, 6, 7, 11].includes(w.op)), false, "recovering telemetry only retires the edited route");
});

test("epoch mismatch, stale pairs and RB missing cannot queue a start", async () => {
  const h = harness(); await h.run.prepare();
  h.publish({ frameSequence: 2 }, { frameSequence: 2 });
  await assert.rejects(h.run.start(), /Prepara|referencia|otro arranque/); assert.equal(h.writes.some(w => w.op === 11), false);
  const j = harness(); await j.run.prepare(); j.advance(600);
  await assert.rejects(j.run.start(), /600 ms/); assert.equal(j.remote.waitingConfiguration, null);
  const k = harness(); await k.run.prepare(); k.publish({ flags: 15 });
  await assert.rejects(k.run.start(), /RB/); assert.equal(k.writes.some(w => w.op === 11), false);
});

test("GUI owns only its PATH_START lease, supervises at 100 ms and STOPs on stale telemetry", async () => {
  const h = harness(); await h.run.prepare(); await h.run.start();
  assert.equal(h.run.ownsLease(), true); assert.equal(h.intervals.size, 1);
  h.publish({ state: 1, flags: 23 }, { mode: 2, owner: 1, phase: 1 });
  await h.run.heartbeat(); assert.equal(h.writes.at(-1).op, 4);
  h.advance(600); await h.run.heartbeat(); assert.equal(h.writes.at(-1).op, 3);
  assert.equal(h.run.active, false); assert.equal(h.remote.heartbeatBinding, null);
});

test("foreign Xbox owner is observed without heartbeat adoption and remains active when GUI hides", async () => {
  const h = harness(); await h.run.prepare(); const before = h.writes.length;
  h.publish({ state: 1, flags: 23 }, { mode: 2, owner: 2, phase: 1 });
  assert.equal(h.run.editorLocked(), true); h.run.setHidden(true); await h.run.heartbeat();
  assert.equal(h.run.active, false); assert.equal(h.remote.heartbeatBinding, null); assert.equal(h.writes.length, before);
  await h.run.stop(); assert.equal(h.writes.at(-1).op, 3, "explicit GUI Stop is allowed for an Xbox-owned run");
});

test("route edits clear local preparation and require ACK plus Q1 invalidation; no implicit STOP or ZERO", async () => {
  const h = harness(); await h.run.prepare();
  h.run.setRoute(route({ points: [{ x: 0, y: 0 }, { x: .5, y: .2 }] })); await settle();
  assert.equal(h.run.prepared, null); assert.equal(h.writes.at(-1).op, 13); assert.equal(h.run.path.token, 0);
  assert.equal(h.writes.some(w => [3, 6, 11].includes(w.op)), false);
});

test("INVALIDATE can retire a route during motion or invalid feedback, but cannot use a stale identity", async () => {
  const h = harness(); await h.run.prepare();
  h.remote.setContext({ ...h.remote.context, telemetrySequence: 100, control: { state: 2, faults: 4, valid: 0 } });
  await h.remote.request(REMOTE_OP.PATH_INVALIDATE); assert.equal(h.writes.at(-1).op, 13);
  h.advance(600); await assert.rejects(h.remote.request(REMOTE_OP.PATH_INVALIDATE), /600 ms/);
});

test("GUI lease stops on hidden tab, while COMPLETE requires final alignment phase", async () => {
  const h = harness(); await h.run.prepare(); await h.run.start();
  h.publish({ state: 1, flags: 23 }, { mode: 2, owner: 1, phase: 3, progressMm: 1500, remainingMm: 500 });
  h.publish({ state: 2 }, { mode: 2, owner: 0, phase: 5, progressMm: 2000, remainingMm: 0 });
  assert.equal(h.run.active, false); assert.match(h.run.notice, /completadas/); assert.equal(h.intervals.size, 0);
  const j = harness(); await j.run.prepare(); await j.run.start(); j.run.setHidden(true); await settle();
  assert.equal(j.writes.at(-1).op, 3); assert.equal(j.run.active, false);
});

test("duplicate Q1 never renews freshness and presentation holds five seconds", () => {
  const h = harness(); h.advance(500); assert.equal(h.run.acceptPath(q1()), false);
  h.advance(600); assert.equal(h.run.fresh(), false); assert.equal(h.run.presentation().held, true);
  h.advance(4999); assert.ok(h.run.presentation()); h.advance(5000); assert.equal(h.run.presentation(), null);
});

test("lost START ACK still sends STOP and a source disconnect clears prepared state", async () => {
  const h = harness(); await h.run.prepare(); h.rejectOp = REMOTE_OP.PATH_START;
  await assert.rejects(h.run.start(), /USB desconectado/); assert.equal(h.writes.at(-1).op, 3);
  assert.equal(h.run.active, false);
  const j = harness(); await j.run.prepare(); j.run.disconnect();
  assert.equal(j.run.prepared, null); assert.equal(j.run.navigation, null); assert.equal(j.run.path, null);
});


test("Q1 production parser accepts100m targets and400m mission metrics without widening legacy bench preparation", () => {
  const value = parsePathFrame(q1({targetXmm:100000,targetYmm:-100000,progressMm:400000,remainingMm:400000,goalDistanceMm:400000}));
  assert.equal(value.targetXmm,100000); assert.equal(value.progressMm,400000);
  for (const changes of [{targetXmm:100001},{targetYmm:-100001},{progressMm:400001},{remainingMm:400001},{goalDistanceMm:400001}]) assert.equal(parsePathFrame(q1(changes)),null);
});
