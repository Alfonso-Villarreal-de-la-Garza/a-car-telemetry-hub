import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ESP_NOW_MAX_LINE_BYTES, ESP_NOW_SERIAL_LINE_BYTES, parseEspNowEnvelope, startEspNowTelemetry } from "../public/espnow.js";
import { lineReader } from "../public/telemetry.js";
import { ImuTracker } from "../public/imu.js";
import { NavigationRecorder } from "../public/navigation.js";
import { parseDiagnosticFrame } from "../public/diagnostics.js";
import { remoteWire } from "../public/remote-control.js";
import { RouteSnapshotTracker, routeSnapshotChecksum } from "../public/route-viewer.js";

const fixture = name => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").trimEnd().split(/\r?\n/);
const diagnostic = { ...parseDiagnosticFrame(fixture("diagnostic_wire.txt")[0]), age_ms: 100 };
const snapshot = (changes = {}) => ({ schema: 1, session: 42, sequence: 7, age_ms: 100,
  lines: ["t=1234 LF=-1132 A/B=1/0 err=0 | RF=1132 A/B=0/1 err=0 | LB=0 A/B=0/1 err=0 | RB=0 A/B=0/0 err=0",
    "control state=0 faults=0 drivers=0 valid=15 rpm_milli=0,0,0,0 duty_milli=0,0,0,0 cpr_milli=1132100,1132100,1132100,1132100 sign=-1,1,-1,1",
    "pid t=1234 ref_milli=0,0,0,0 ramp_milli=0,0,0,0 kp_bits=0,0,0,0 ki_bits=0,0,0,0 kd_bits=0,0,0,0"],
  manual: { connected: false, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 12 },
  diagnostic, boot: { esp_session: 42, stm_boot_id: 91 },
  imu: { wire: fixture("imu_wire.txt")[0], age_ms: 100 },
  navigation: { pose: fixture("navigation_wire.txt")[0], pose_age_ms: 100, events: [], dropped: 0 },
  ...changes });
const wire = (value = snapshot(), changes = {}) => JSON.stringify({ bridge: "espnow", receiver_session: 99, publication_sequence: value.sequence, transport_age_ms: 50, snapshot: value, ...changes });

function harness() {
  let now = 0, next = 0;
  const timers = new Map(), seen = { snapshots: [], diagnostics: [], navigation: [], imu: [], waiting: [], resets: 0, transport: [] };
  const imu = new ImuTracker(), navigation = new NavigationRecorder();
  const bridge = startEspNowTelemetry({ clock: () => now,
    setTimeoutImpl(callback, delay) { const id = ++next; timers.set(id, { callback, at: now + delay }); return id; },
    clearTimeoutImpl(id) { timers.delete(id); },
    onSnapshot(...args) { seen.snapshots.push(args); }, onWaiting(value) { seen.waiting.push(value); },
    onDiagnostic(...args) { seen.diagnostics.push(args); },
    onNavigation(value, deliveryAgeMs) { seen.navigation.push(deliveryAgeMs); navigation.acceptNavigation(value, now, { source: "espnow", deliveryAgeMs }); },
    onImu(value, deliveryAgeMs) { seen.imu.push(deliveryAgeMs); imu.acceptEnvelope(value, now, { source: "espnow", deliveryAgeMs }); },
    onReset() { seen.resets++; }, onTransport(value) { seen.transport.push(value); },
  });
  return { bridge, seen, imu, navigation, advance(to) {
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at; timers.delete(next[0]); next[1].callback();
    }
    now = to;
  } };
}

test("ESP-NOW envelope strictly validates bounds, receiver identity, age and existing Wi-Fi schema", () => {
  assert.equal(parseEspNowEnvelope(wire()).receiverSession, 99);
  for (const changes of [{ bridge: "wifi" }, { receiver_session: 0 }, { receiver_session: -1 },
    { receiver_session: 0x100000000 }, { publication_sequence: -1 }, { publication_sequence: 0x100000000 },
    { transport_age_ms: -1 }, { transport_age_ms: 1001 },
    { transport_age_ms: 1.5 }, { transport_age_ms: "1" }, { extra: 1 }, { snapshot: { schema: 1 } }])
    assert.equal(parseEspNowEnvelope(wire(snapshot(), changes)), null);
  assert.ok(parseEspNowEnvelope(wire(snapshot(), { transport_age_ms: 1000 })));
  assert.ok(parseEspNowEnvelope(wire(snapshot({ lines: ["bad"] })))); // Wheels validate independently.
  for (const value of [null, "{}", "{bad", "[]", wire() + "\n", "x".repeat(4353)])
    assert.equal(parseEspNowEnvelope(value), null);
  const prefix = wire();
  assert.ok(parseEspNowEnvelope(prefix + " ".repeat(ESP_NOW_MAX_LINE_BYTES - prefix.length)));
  assert.equal(parseEspNowEnvelope(prefix + " ".repeat(ESP_NOW_MAX_LINE_BYTES - prefix.length + 1)), null);
  assert.equal(parseEspNowEnvelope(wire(snapshot({ padding: "é".repeat(1800) }))), null);
});

test("full route snapshots arrive atomically with independent age and are not replayed from duplicate publications", () => {
  let now = 0; const tracker = new RouteSnapshotTracker({ clock: () => now }), seen = [];
  const route = { boot_id: 91, frame_seq: 1, car_session: 42, revision: 4, seq: 10, time_ms: 1234, count: 32,
    home_heading_mdeg: 0, flags: 1, age_ms: 150, points_mm: Array.from({ length: 32 }, (_, i) => [i * 20, 0]) };
  route.checksum32 = routeSnapshotChecksum(route);
  const bridge = startEspNowTelemetry({ clock: () => now, setTimeoutImpl: () => 1, clearTimeoutImpl() {},
    onRoute(value, age, options) { seen.push([value, age, options]); if (value) tracker.accept(value, age, options); else tracker.disconnect(); } });
  const value = wire(snapshot({ route }), { transport_age_ms: 300 }); bridge.acceptLine(value);
  assert.equal(seen.length, 1); assert.equal(seen[0][1], 300); assert.deepEqual(seen[0][2], { carSession: 42 });
  assert.equal(tracker.view().ageMs, 450); assert.equal(tracker.route.count, 32);
  now = 400; bridge.acceptLine(value); assert.equal(seen.length, 1); assert.equal(tracker.view().ageMs, 850);
  bridge.acceptLine(wire(snapshot({ sequence: 8, route: null }), { transport_age_ms: 300 }));
  assert.equal(seen.length, 2); assert.equal(tracker.view().route.count, 32); assert.equal(tracker.view().held, true); bridge.stop();
});

test("fragmented USB JSON is bounded independently from default 512-byte firmware lines", () => {
  const records = [], serial = lineReader(line => records.push(line), { maxLineBytes: ESP_NOW_SERIAL_LINE_BYTES });
  const line = wire(); assert.ok(line.length > 512);
  for (let offset = 0; offset < line.length; offset += 7) serial(line.slice(offset, offset + 7));
  assert.equal(records.length, 0);
  serial("\r"); serial("\n");
  assert.equal(parseEspNowEnvelope(records[0]).snapshot.sequence, 7);
  serial("x".repeat(4609)); serial("more\n" + line + "\n");
  assert.equal(records.length, 2);
  const legacy = [], raw = lineReader(value => legacy.push(value));
  raw(line + "\nlegacy\n"); assert.deepEqual(legacy, ["legacy"]);
  const utf8 = [], bounded = lineReader(value => utf8.push(value), { maxLineBytes: 4 });
  bounded("éé\nééé\nok\n"); assert.deepEqual(utf8, ["éé", "ok"]);
});

test("receiver residence contributes to wheel, navigation, IMU and diagnostic freshness", () => {
  const h = harness();
  assert.equal(h.bridge.acceptLine(wire()).kind, "fresh");
  const [value, reset, timing] = h.seen.snapshots[0];
  assert.equal(value.manual.connected, false); assert.equal(reset, false);
  assert.equal(timing.ageMs, 150); assert.equal(timing.expiresAt, 850);
  assert.equal(h.seen.diagnostics[0][2], 50);
  assert.deepEqual(h.seen.navigation, [50]); assert.deepEqual(h.seen.imu, [50]);
  assert.equal(h.imu.source, "espnow"); assert.equal(h.imu.expiresAt, 335);
  assert.equal(h.navigation.expiresAt, 350);
  assert.equal(h.imu.view(334).valid, true); assert.equal(h.imu.view(335).valid, false);
  h.advance(850); // Watchdog polls every 100 ms; local expiry is exact in trackers.
  assert.equal(h.seen.waiting.length, 0);
  h.advance(900); assert.match(h.seen.waiting.at(-1), /ESP-NOW.*sin datos recientes/);
  h.bridge.stop();
});

test("ESP-NOW remote context precedes bounded ACK/N1 callbacks, whose ages and sequences cannot be renewed by replay", () => {
  let now = 100;
  const seen = [];
  const bridge = startEspNowTelemetry({ clock: () => now, setTimeoutImpl: () => 1, clearTimeoutImpl() {},
    onRemoteContext(value, timing) { seen.push(["context", value.session, value.boot.stm_boot_id, timing.ageMs, timing.receivedAt]); },
    onRemoteAck(value, age) { seen.push(["ack", value, age]); }, onAutonomy(value, age) { seen.push(["autonomy", value, age]); },
    onPath(value, age) { seen.push(["path", value, age]); } });
  const ack = remoteWire("A1,7,1,1,0,91,0").trim(), autonomy = remoteWire("N1,91,1,1,1000,0,0,63,0,0,0,1000,0,0,0,0,0,1000").trim();
  const path = remoteWire("Q1,91,1,1,1000,0,0,0,0,0,0,0,0,0,0,0,0,0,0").trim();
  const value = snapshot({ remote_ack: { wire: ack, age_ms: 10 }, navigation: { autonomy: { wire: autonomy, age_ms: 20 } }, path: { wire: path, age_ms: 30 } });
  assert.equal(bridge.acceptLine(wire(value)).kind, "fresh");
  assert.deepEqual(seen, [["context",42,91,150,100],["ack",ack,60],["autonomy",autonomy,70],["path",path,80]]);
  now = 300; assert.equal(bridge.acceptLine(wire(value)).kind, "same"); assert.equal(seen.length, 4);
  bridge.acceptLine(wire(snapshot({ sequence: 8, remote_ack: { wire: "x".repeat(161), age_ms: 0 }, navigation: { autonomy: { wire: autonomy, age_ms: -1 } } })));
  assert.equal(seen.length, 5); assert.equal(seen.at(-1)[0], "context");
  bridge.acceptLine(wire(snapshot({ sequence: 9, age_ms: 1000, remote_ack: null, navigation: { autonomy: null } })));
  assert.equal(seen.length, 5, "expired wheel snapshot cannot become a command context"); bridge.stop();
});

test("duplicate, malformed, old and stale packets cannot renew any callbacks or deadlines", () => {
  const h = harness(); h.bridge.acceptLine(wire());
  const expiry = h.imu.expiresAt;
  h.advance(300);
  assert.equal(h.bridge.acceptLine(wire()).kind, "same");
  assert.equal(h.bridge.acceptLine(wire(snapshot({ sequence: 6 }))).kind, "replay");
  assert.equal(h.bridge.acceptLine("garbage").kind, "invalid");
  assert.equal(h.imu.expiresAt, expiry);
  assert.equal(h.seen.snapshots.length, 1); assert.equal(h.seen.imu.length, 1);
  assert.equal(h.seen.diagnostics.length, 1); assert.equal(h.seen.navigation.length, 1);
  h.advance(900); assert.ok(h.seen.waiting.length);
  assert.equal(h.bridge.acceptLine(wire()).kind, "waiting");
  assert.equal(h.seen.snapshots.length, 1);
  assert.equal(h.bridge.acceptLine(wire(snapshot({ sequence: 8, age_ms: 1000 }))).kind, "waiting");
  assert.equal(h.seen.snapshots.length, 1);
  h.bridge.stop();
});

test("receiver reboot retires old USB sessions without reviving a duplicate radio snapshot", () => {
  const h = harness(); h.bridge.acceptLine(wire()); h.advance(800);
  assert.equal(h.bridge.acceptLine(wire(snapshot(), { receiver_session: 100 })).kind, "same");
  assert.equal(h.seen.resets, 1); assert.equal(h.seen.snapshots.length, 1);
  h.advance(900); assert.ok(h.seen.waiting.length);
  assert.equal(h.bridge.acceptLine(wire(snapshot({ sequence: 8 }), { receiver_session: 99 })).kind, "replay");
  assert.equal(h.bridge.acceptLine(wire(snapshot({ sequence: 8 }), { receiver_session: 100 })).kind, "fresh");
  assert.equal(h.seen.snapshots.at(-1)[1], true);
  assert.equal(h.bridge.acceptLine(wire(snapshot({ session: 43, sequence: 0 }), { receiver_session: 100 })).kind, "fresh");
  assert.equal(h.bridge.acceptLine(wire(snapshot({ sequence: 99 }), { receiver_session: 100 })).kind, "replay");
  h.bridge.stop(); h.advance(5000);
  assert.equal(h.bridge.acceptLine(wire()).kind, "stopped");
});

test("new radio publications update independent IMU while repeated wheel sequences keep their deadline", () => {
  const h = harness(); h.bridge.acceptLine(wire(snapshot(), { publication_sequence: 0xffffffff }));
  h.advance(200);
  const advanced = snapshot({ imu: { wire: fixture("imu_wire.txt")[1], age_ms: 20 } });
  assert.equal(h.bridge.acceptLine(wire(advanced, { publication_sequence: 0 })).kind, "same");
  assert.equal(h.seen.snapshots.length, 1);
  assert.equal(h.seen.imu.length, 2); assert.equal(h.imu.view(200).headingError, -90);
  assert.equal(h.imu.expiresAt, 630);
  assert.equal(h.bridge.acceptLine(wire(advanced, { publication_sequence: 0xffffffff })).kind, "replay");
  h.advance(900); assert.ok(h.seen.waiting.length);
  h.bridge.stop();
});

test("a reused publication identity cannot replace its snapshot or advance wheel data", () => {
  const h = harness(); h.bridge.acceptLine(wire()); h.advance(800);
  assert.equal(h.bridge.acceptLine(wire(snapshot({ sequence: 8, age_ms: 0 }), { publication_sequence: 7 })).kind, "invalid");
  assert.equal(h.seen.snapshots.length, 1); assert.equal(h.seen.imu.length, 1);
  h.advance(900); assert.ok(h.seen.waiting.length);
  h.bridge.stop();
});

test("waiting-for-STM snapshots carry independent IMU, navigation and diagnostics without wheel freshness", () => {
  const h = harness(), full = snapshot();
  const waiting = { schema: 1, session: 42, sequence: 0, age_ms: 0, waiting_for_stm32: true,
    imu: full.imu, navigation: full.navigation, diagnostic: full.diagnostic, boot: full.boot };
  assert.ok(parseEspNowEnvelope(wire(waiting)));
  assert.equal(h.bridge.acceptLine(wire(waiting)).kind, "waiting");
  assert.equal(h.seen.snapshots.length, 0);
  assert.equal(h.seen.diagnostics.length, 1); assert.equal(h.imu.view(0).valid, true);
  assert.equal(h.navigation.fresh(0), true); assert.ok(h.seen.waiting.length);
  h.advance(335); assert.equal(h.imu.view(335).valid, false);
  assert.equal(h.bridge.acceptLine(wire(waiting)).kind, "waiting");
  assert.equal(h.seen.imu.length, 1);
  h.bridge.stop();
});
