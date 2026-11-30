import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { startEspNowTelemetry } from "../public/espnow.js";
import { parseControlFrame } from "../public/telemetry.js";
import { parseDiagnosticFrame } from "../public/diagnostics.js";
import { ImuTracker } from "../public/imu.js";
import { NavigationRecorder } from "../public/navigation.js";
import { PursuitRun, parsePathFrame } from "../public/pursuit-ui.js";
import { parseAutonomyFrame } from "../public/autonomy-ui.js";
import { RemoteCommandClient, REMOTE_OP, remoteWire } from "../public/remote-control.js";
import { RouteSnapshotTracker, routeSnapshotChecksum } from "../public/route-viewer.js";

const golden = name => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").trimEnd().split(/\r?\n/)[0];
const n1 = (changes = {}) => remoteWire(`N1,${Object.values({ boot: 91, frame: 1, sequence: 10, time: 1000,
  state: 1, reason: 0, flags: 31, x: 1500, y: -2000, heading: 90000, goal: 1000,
  progress: 0, lateral: 0, headingError: 0, left: 8425, right: -8425, remaining: 1000, ...changes }).join(",")}`).trim();
const q1 = (changes = {}) => remoteWire(`Q1,${Object.values({ boot: 91, frame: 1, sequence: 10, time: 1000,
  mode: 2, token: 4, count: 3, segment: 0, x: 0, y: 0, curvature: 0, progress: 0,
  remaining: 1000, goal: 1000, checksum: 1234, owner: 2, phase: 1, home: 0, ...changes }).join(",")}`).trim();

// The pre-existing valid ESP-NOW cohort and portable firmware wire fixtures
// are split here as an input contract. No production family formatter is used.
function completeFixture() {
  const route = { boot_id: 91, frame_seq: 1, car_session: 42, revision: 4, seq: 10, time_ms: 1000,
    count: 32, home_heading_mdeg: 0, flags: 1, age_ms: 30,
    points_mm: Array.from({ length: 32 }, (_, i) => [i * 20, i % 2 ? 100 : 0]) };
  route.checksum32 = routeSnapshotChecksum(route);
  return { schema: 1, session: 42, sequence: 7, age_ms: 100,
    lines: ["t=1234 LF=-1132 A/B=1/0 err=0 | RF=1132 A/B=0/1 err=0 | LB=0 A/B=0/1 err=0 | RB=0 A/B=0/0 err=0",
      "control state=0 faults=0 drivers=0 valid=15 rpm_milli=0,0,0,0 duty_milli=0,0,0,0 cpr_milli=1132100,1132100,1132100,1132100 sign=-1,1,-1,1",
      "pid t=1234 ref_milli=0,0,0,0 ramp_milli=0,0,0,0 kp_bits=0,0,0,0 ki_bits=0,0,0,0 kd_bits=0,0,0,0"],
    manual: { connected: true, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 12 },
    boot: { esp_session: 42, esp_version: 34, stm_boot_id: 91 },
    navigation: { pose: golden("navigation_wire.txt"), pose_age_ms: 100, events: [], dropped: 0,
      autonomy: { wire: n1(), age_ms: 20 } },
    path: { wire: q1(), age_ms: 30 }, imu: { wire: golden("imu_wire.txt"), age_ms: 100 },
    remote_ack: { wire: remoteWire("A1,7,1,1,0,91,0").trim(), age_ms: 10 }, route,
    diagnostic: { ...parseDiagnosticFrame(golden("diagnostic_wire.txt")), age_ms: 100 },
    network: { mode: "espnow", connected: 1, ip: "0.0.0.0", stations: 0 } };
}
function families(value = completeFixture()) {
  const base = { schema: value.schema, session: value.session, sequence: value.sequence, age_ms: value.age_ms, boot: value.boot };
  return {
    core: { ...base, radio_family: "core", lines: value.lines, manual: value.manual },
    navigation: { ...base, radio_family: "navigation", navigation: value.navigation, path: value.path, imu: value.imu, remote_ack: value.remote_ack },
    route: { ...base, radio_family: "route", route: value.route },
    status: { ...base, radio_family: "status", diagnostic: value.diagnostic, network: value.network },
  };
}

function harness(t) {
  let now = 0, timerId = 0, publication = 0;
  const timers = new Map(), intervals = new Map(), writes = [];
  const seen = { core: [], contexts: [], manual: [], navigation: [], imu: [], autonomy: [], path: [], route: [],
    diagnostic: [], network: [], ack: [], waiting: [], resets: 0 };
  const timer = (fn, ms) => { const id = ++timerId; timers.set(id, { fn, at: now + ms }); return id; };
  const remote = new RemoteCommandClient({ clientSession: 7, clock: () => now, write: async wire => { writes.push(wire); },
    setTimeoutImpl: timer, clearTimeoutImpl: id => timers.delete(id) });
  const run = new PursuitRun(remote, { clock: () => now, token: () => 99,
    setTimeoutImpl: timer, clearTimeoutImpl: id => timers.delete(id),
    setIntervalImpl(fn, ms) { const id = ++timerId; intervals.set(id, { fn, ms }); return id; },
    clearIntervalImpl: id => intervals.delete(id) });
  const navigation = new NavigationRecorder(), imu = new ImuTracker();
  const route = new RouteSnapshotTracker({ clock: () => now });
  const bridge = startEspNowTelemetry({ clock: () => now, setTimeoutImpl: timer, clearTimeoutImpl: id => timers.delete(id),
    onSnapshot(...args) { seen.core.push(args); }, onWaiting(value) { seen.waiting.push(value); },
    onRemoteContext(value, timing) {
      seen.contexts.push([value, timing]);
      remote.setContext({ source: "espnow", connected: true, carSession: value.session, bootId: value.boot?.stm_boot_id,
        telemetrySequence: value.sequence, receivedAt: timing.receivedAt, ageMs: timing.ageMs,
        control: parseControlFrame(value.lines[1]), manual: value.manual });
    },
    onManual(...args) { seen.manual.push(args); },
    onNavigation(value, deliveryAgeMs) { seen.navigation.push(navigation.acceptNavigation(value, now, { source: "espnow", deliveryAgeMs })); },
    onImu(value, deliveryAgeMs) { seen.imu.push(imu.acceptEnvelope(value, now, { source: "espnow", deliveryAgeMs })); },
    onAutonomy(wire, ageMs) { seen.autonomy.push({ wire, ageMs, accepted: run.acceptNavigation(wire, ageMs) }); },
    onPath(wire, ageMs) { seen.path.push({ wire, ageMs, accepted: run.acceptPath(wire, ageMs) }); },
    onRoute(value, ageMs, options) { seen.route.push(value ? route.accept(value, ageMs, options) : route.disconnect()); },
    onDiagnostic(...args) { seen.diagnostic.push(args); }, onNetwork(value) { seen.network.push(value); },
    onRemoteAck(wire, ageMs) { seen.ack.push({ wire, ageMs }); remote.acceptAck(wire, ageMs); },
    onReset() { seen.resets++; remote.setContext(null); run.disconnect(); navigation.disconnect(); imu.disconnect(); route.disconnect(); },
  });
  const encode = (value, changes = {}) => JSON.stringify({ bridge: "espnow", receiver_session: 99,
    publication_sequence: ++publication, transport_age_ms: 50, snapshot: value, ...changes });
  t.after(() => { bridge.stop(); run.disconnect(); });
  return { bridge, remote, run, navigation, imu, route, seen, writes, intervals, encode,
    accept(value, changes) { return bridge.acceptLine(encode(value, changes)); },
    advance(to) {
      assert.ok(to >= now);
      for (;;) {
        const pending = [...timers].filter(([, value]) => value.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
        if (!pending) break;
        now = pending[1].at; timers.delete(pending[0]); pending[1].fn();
      }
      now = to;
    },
  };
}

test("four independent family publications preserve real core, navigation, route and status contracts", t => {
  const h = harness(t), f = families();
  assert.equal(h.accept(f.core).kind, "fresh");
  assert.equal(h.accept(f.navigation).kind, "waiting");
  assert.equal(h.accept(f.route).kind, "waiting");
  assert.equal(h.accept(f.status).kind, "waiting");
  assert.equal(h.seen.core.length, 1); assert.equal(h.seen.contexts.length, 1); assert.equal(h.seen.manual.length, 1);
  assert.equal(h.remote.problem({ disarmed: true }), null);
  assert.equal(h.navigation.currentPose(0).x_mm, 1500); assert.equal(h.imu.view(0).valid, true);
  assert.equal(h.route.route.count, 32); assert.equal(h.route.view().ageMs, 80);
  assert.equal(h.seen.diagnostic.length, 1); assert.equal(h.seen.network.length, 1);
  assert.equal(h.seen.diagnostic[0][2], 50); assert.equal(h.seen.ack[0].ageMs, 60);
  assert.equal(h.run.fresh(), true); assert.equal(h.run.path.owner, 2);
  assert.deepEqual(h.seen.autonomy.map(v => v.ageMs), [70]); assert.deepEqual(h.seen.path.map(v => v.ageMs), [80]);
  assert.equal(h.remote.ownsHeartbeat(), false); assert.equal(h.intervals.size, 0); assert.deepEqual(h.writes, []);
});

test("auxiliary publications do not clear or extend the core deadline or its 600 ms command context", async t => {
  const h = harness(t), f = families(); h.accept(f.core);
  const context = h.remote.context;
  assert.equal(context.ageMs, 150); assert.equal(h.seen.core[0][2].expiresAt, 850);
  for (const [at, family] of [[200, f.navigation], [400, f.route], [600, f.status], [800, f.navigation]]) {
    h.advance(at); h.accept(family);
    assert.equal(h.remote.context, context); assert.equal(h.seen.contexts.length, 1); assert.equal(h.seen.core.length, 1);
    assert.equal(h.seen.waiting.length, 0, "missing core fields are not a disconnection while the prior core is fresh");
  }
  assert.equal(h.remote.problem(), "Espera telemetría nueva de menos de 600 ms.");
  await assert.rejects(h.remote.request(REMOTE_OP.PID, { gains: { kp: .002, ki: .003, kd: 0 } }), /menos de 600 ms/);
  assert.deepEqual(h.writes, []);
  h.advance(850); h.accept(f.status);
  assert.match(h.seen.waiting.at(-1), /sin datos recientes/);
  assert.equal(h.seen.core[0][2].expiresAt, 850);
  h.advance(900); h.accept({ ...f.core, sequence: 8, age_ms: 20 });
  assert.equal(h.seen.contexts.length, 2); assert.equal(h.remote.problem({ disarmed: true }), null);
});

test("navigation and route received before core remain observations and cannot authorize a GUI command", async t => {
  const h = harness(t), f = families();
  h.accept(f.navigation); h.accept(f.route); h.accept(f.status);
  assert.equal(h.imu.view(0).valid, true); assert.equal(h.route.route.count, 32);
  assert.equal(h.remote.context, null); assert.equal(h.seen.contexts.length, 0); assert.equal(h.run.fresh(), false);
  assert.equal(h.seen.autonomy[0].accepted, false); assert.equal(h.seen.path[0].accepted, false);
  await assert.rejects(h.remote.request(REMOTE_OP.PID, { gains: { kp: .002, ki: .003, kd: 0 } }), /receptor ESP-NOW/);
  assert.deepEqual(h.writes, []); assert.equal(h.remote.ownsHeartbeat(), false);
  h.accept(f.core); h.accept(f.navigation);
  assert.equal(h.run.fresh(), true, "a later core identity allows observation of a genuinely fresh matching pair");
});

test("family replay cannot refresh sensor residence or redispatch callbacks", t => {
  const h = harness(t), f = families(); h.accept(f.core);
  const navWire = h.encode(f.navigation); h.bridge.acceptLine(navWire);
  const imuExpiry = h.imu.expiresAt, poseExpiry = h.navigation.expiresAt;
  const navReceivedAt = h.run.navReceivedAt, pathReceivedAt = h.run.pathReceivedAt;
  h.advance(300); assert.equal(h.bridge.acceptLine(navWire).kind, "waiting");
  assert.equal(h.seen.navigation.length, 1); assert.equal(h.seen.imu.length, 1);
  assert.equal(h.imu.expiresAt, imuExpiry); assert.equal(h.navigation.expiresAt, poseExpiry);
  assert.equal(h.run.navReceivedAt, navReceivedAt); assert.equal(h.run.pathReceivedAt, pathReceivedAt);
  h.advance(400); h.accept(f.navigation); // New publication, same sensor sequences.
  assert.equal(h.imu.expiresAt, imuExpiry); assert.equal(h.navigation.expiresAt, poseExpiry);
  assert.equal(h.run.navReceivedAt, navReceivedAt); assert.equal(h.run.pathReceivedAt, pathReceivedAt);
  assert.equal(h.imu.view(400).valid, false); assert.equal(h.navigation.currentPose(400), null);
});

test("actual N1/Q1 consumers require matching source sequence and time across navigation families", t => {
  const h = harness(t), f = families(); h.accept(f.core); h.accept(f.navigation);
  assert.ok(parseAutonomyFrame(f.navigation.navigation.autonomy.wire)); assert.ok(parsePathFrame(f.navigation.path.wire));
  h.advance(100);
  h.accept({ ...f.navigation, navigation: { ...f.navigation.navigation, autonomy: { wire: n1({ sequence: 11, time: 1010 }), age_ms: 20 } } });
  assert.equal(h.run.fresh(), false, "an old Q1 cannot pair with a newer N1");
  const acceptedNavTime = h.run.navReceivedAt;
  h.advance(150);
  h.accept({ ...f.navigation, navigation: { ...f.navigation.navigation, autonomy: { wire: n1({ sequence: 11, time: 1010 }), age_ms: 0 } },
    path: { wire: q1({ sequence: 11, time: 1010 }), age_ms: 30 } });
  assert.equal(h.run.fresh(), true); assert.equal(h.run.navReceivedAt, acceptedNavTime, "duplicate N1 cannot renew its source age");
  h.advance(200);
  h.accept({ ...f.navigation, navigation: { ...f.navigation.navigation, autonomy: { wire: n1({ sequence: 12, time: 1020 }), age_ms: 20 } },
    path: { wire: q1({ sequence: 12, time: 1019 }), age_ms: 30 } });
  assert.equal(h.run.fresh(), false, "equal sequence with different STM32 time still fails coherence");
  assert.deepEqual(h.writes, []); assert.equal(h.remote.ownsHeartbeat(), false);
});

test("malformed family payloads cannot create or renew a command context", async t => {
  const h = harness(t), f = families(); h.accept(f.core); const context = h.remote.context;
  h.accept(f.route); const stored = h.route.route;
  const malformedCore = [
    { ...f.core, sequence: 8, lines: f.core.lines.slice(0, 2) },
    { ...f.core, sequence: 8, manual: undefined },
    { ...f.core, sequence: 8, lines: [f.core.lines[0], f.core.lines[1], f.core.lines[2].replace("t=1234", "t=1235")] },
    { ...f.core, sequence: 8, age_ms: 1000 },
  ];
  for (const value of malformedCore) h.accept(value);
  h.advance(450);
  h.accept({ ...f.navigation, navigation: { ...f.navigation.navigation, autonomy: { wire: n1().replace(/.$/, "Z"), age_ms: 0 } },
    path: { wire: q1().replace(/.$/, "Z"), age_ms: 0 }, remote_ack: { wire: "bad", age_ms: 0 } });
  h.accept({ ...f.route, route: { ...f.route.route, checksum32: (f.route.route.checksum32 ^ 1) >>> 0 } });
  assert.equal(h.remote.context, context); assert.equal(h.seen.contexts.length, 1); assert.equal(h.route.route, stored);
  assert.equal(h.run.navigation, null); assert.equal(h.run.path, null);
  await assert.rejects(h.remote.request(REMOTE_OP.PID, { gains: { kp: .002, ki: .003, kd: 0 } }), /menos de 600 ms/);
  assert.deepEqual(h.writes, []);
});

test("sender or receiver reset on an auxiliary family revokes prior identity until a new core arrives", t => {
  const h = harness(t), f = families(); h.accept(f.core); h.accept(f.navigation);
  h.advance(200); h.accept(f.status, { receiver_session: 100 });
  assert.equal(h.seen.resets, 1); assert.equal(h.remote.context, null); assert.equal(h.run.navigation, null);
  assert.equal(h.accept({ ...f.core, sequence: 8 }, { receiver_session: 99 }).kind, "replay");
  h.accept({ ...f.core, sequence: 8 }, { receiver_session: 100 }); assert.equal(h.remote.context.telemetrySequence, 8);
  h.accept({ ...f.status, session: 43, boot: { ...f.status.boot, esp_session: 43 } }, { receiver_session: 100 });
  assert.equal(h.seen.resets, 2); assert.equal(h.remote.context, null);
  assert.equal(h.accept({ ...f.core, sequence: 99 }, { receiver_session: 100 }).kind, "replay");
  h.accept({ ...f.core, session: 43, sequence: 0, boot: { ...f.core.boot, esp_session: 43 } }, { receiver_session: 100 });
  assert.equal(h.remote.context.carSession, 43); assert.equal(h.remote.context.telemetrySequence, 0);
  assert.equal(h.remote.ownsHeartbeat(), false); assert.deepEqual(h.writes, []);
});

test("stale navigation ages remain stale even inside a new auxiliary publication", t => {
  const h = harness(t), f = families(); h.accept(f.core);
  h.advance(100);
  h.accept({ ...f.navigation, navigation: { ...f.navigation.navigation, pose_age_ms: 600, autonomy: { wire: n1(), age_ms: 600 } },
    imu: { ...f.navigation.imu, age_ms: 600 }, path: { wire: q1(), age_ms: 600 } });
  assert.equal(h.imu.view(100).valid, false); assert.equal(h.navigation.currentPose(100), null);
  assert.equal(h.run.navigation, null); assert.equal(h.run.path, null);
  assert.equal(h.remote.context.receivedAt, 0); assert.equal(h.remote.context.ageMs, 150);
  assert.equal(h.seen.contexts.length, 1); assert.equal(h.remote.ownsHeartbeat(), false);
});
