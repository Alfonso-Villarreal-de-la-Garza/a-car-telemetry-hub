import test from "node:test";
import assert from "node:assert/strict";
import { EspNowLidarReceiver, parseEspNowLidarEnvelope, parseLidarStatus, WirelessLidarControl } from "../public/espnow-lidar.js";
import { LidarTracker } from "../public/lidar.js";
import { LiveLidarMap } from "../public/lidar-map.js";
import { RemoteCommandClient, REMOTE_OP, encodeRemoteCommand, parseRemoteAck, remoteWire } from "../public/remote-control.js";

const pose = (seq, time, extra = {}) => ({ boot_id: 91, frame_seq: 1, seq, time_ms: time, valid: 1,
  x_mm: 0, y_mm: 0, heading_mdeg: 0, wheel_diameter_um: 68000, track_um: 200000, ...extra });
const poseWire = p => remoteWire(`P1,${[p.boot_id, p.frame_seq, p.seq, p.time_ms, p.valid, p.x_mm, p.y_mm,
  p.heading_mdeg, p.wheel_diameter_um, p.track_um].join(",")}`).trim();
const l2 = (part, extra = {}) => {
  const p = { boot: 91, probe: 1, seq: 1, time: 1550, duration: 100, ...extra };
  return remoteWire(`L2,${p.boot},${p.probe},${p.seq},${p.time},${p.duration},${part},3,${part * 60},60,${"0FA0".repeat(60)}`).trim();
};
const status = (extra = {}) => ({ boot_id: 91, seq: 1, time_ms: 1600, flags: 1, probe: 0, token: 0, errors: 0, dropped: 0, ...extra });
const statusWire = value => remoteWire(`L4,${Object.values(value).join(",")}`).trim();
const scanPayload = () => ({ kind: "scan", parts: [0, 1, 2].map(part => l2(part)), age_ms: 20,
  poses: [pose(10, 1500), pose(11, 1550), pose(12, 1600)].map((p, index) => ({ wire: poseWire(p), age_ms: 120 - index * 50 })) });
const statusPayload = () => ({ kind: "status", wire: statusWire(status()), age_ms: 20 });
const envelope = (payload = scanPayload(), extra = {}) => JSON.stringify({ bridge: "espnow-lidar", receiver_session: 99,
  car_session: 42, publication_sequence: 1, transport_age_ms: 100, lidar: payload, ...extra });
const context = (extra = {}) => ({ source: "espnow", connected: true, carSession: 42, bootId: 91,
  telemetrySequence: 7, receivedAt: 0, ageMs: 0, ...extra });

test("LiDAR radio envelopes validate complete CRC-coherent clouds and original witness ages", () => {
  const value = parseEspNowLidarEnvelope(envelope());
  assert.equal(value.totalAgeMs, 120);
  assert.deepEqual(value.poses.map(p => p.ageMs), [220, 170, 120]);
  assert.deepEqual(value.parts.map(p => p.part), [0, 1, 2]);
  assert.deepEqual(parseLidarStatus(statusPayload().wire), status());
  assert.equal(parseEspNowLidarEnvelope(envelope(statusPayload())).status.flags, 1);
  const broken = [
    envelope(scanPayload(), { bridge: "espnow" }), envelope(scanPayload(), { receiver_session: 0 }),
    envelope(scanPayload(), { car_session: 0 }), envelope(scanPayload(), { publication_sequence: -1 }),
    envelope(scanPayload(), { transport_age_ms: 1001 }), envelope(scanPayload(), { extra: true }),
    envelope({ ...scanPayload(), parts: [l2(0), l2(1, { seq: 2 }), l2(2)] }),
    envelope({ ...scanPayload(), parts: [l2(0), l2(1), l2(2).replace(/.$/, "Z")] }),
    envelope({ ...scanPayload(), poses: scanPayload().poses.slice(1) }),
    envelope({ ...scanPayload(), poses: scanPayload().poses.map((p, i) => i ? p : { ...p, age_ms: -1 }) }),
    envelope({ ...scanPayload(), poses: scanPayload().poses.map((p, i) => i ? p : { ...p, wire: poseWire(pose(10, 1500, { boot_id: 92 })) }) }),
    envelope({ kind: "status", wire: statusWire(status({ flags: 16 })), age_ms: 0 }),
    envelope() + "\n", "x".repeat(2401), "{}",
  ];
  for (const line of broken) assert.equal(parseEspNowLidarEnvelope(line), null);
});

test("raw-only clouds retain their points while invalid P1 witnesses cannot authorize mapping", () => {
  const payload = scanPayload();
  payload.poses = [0, 1, 2].map(() => ({ wire: poseWire(pose(0, 0, { frame_seq: 0, valid: 0,
    wheel_diameter_um: 0, track_um: 0 })), age_ms: 0xffffffff }));
  const value = parseEspNowLidarEnvelope(envelope(payload));
  assert.ok(value); assert.equal(value.poses.every(p => p.pose.valid === 0), true);
  const h = radioHarness(); h.receiver.setContext(context());
  assert.equal(h.receiver.acceptLine(envelope(payload)).kind, "scan");
  assert.equal(h.scans.length, 1); assert.equal(h.scans[0].scan.distances.length, 180);
  const mixed = scanPayload(); mixed.poses[0] = payload.poses[0];
  assert.equal(parseEspNowLidarEnvelope(envelope(mixed)), null);
});

function radioHarness() {
  let now = 1000;
  const scans = [], statuses = [], resets = [], tracker = new LidarTracker();
  const receiver = new EspNowLidarReceiver({ clock: () => now, onReset: () => { resets.push(now); tracker.disconnect(); },
    onStatus: (...args) => statuses.push(args), onScan(parts, witnesses, ageMs) {
      for (const part of parts) {
        const result = tracker.accept(part, now, { ageMs });
        if (result.kind === "scan") scans.push({ scan: result.scan, witnesses, ageMs: now - tracker.receivedAt });
      }
    } });
  return { receiver, scans, statuses, resets, tracker, at: value => { now = value; } };
}

test("LiDAR has an independent sequence domain and never renews the bound core context", () => {
  const h = radioHarness(), core = context();
  assert.equal(h.receiver.acceptLine(envelope()).kind, "unbound");
  h.receiver.setContext(core);
  assert.equal(h.receiver.acceptLine(envelope()).kind, "scan");
  assert.equal(core.telemetrySequence, 7); assert.equal(core.receivedAt, 0);
  assert.equal(h.scans[0].ageMs, 120);
  h.at(1100); assert.equal(h.receiver.acceptLine(envelope()).kind, "same");
  assert.equal(h.scans.length, 1); assert.equal(h.tracker.view(1100).ageMs, 220);
  assert.equal(h.receiver.acceptLine(envelope(statusPayload(), { publication_sequence: 2 })).kind, "status");
  assert.equal(h.statuses.length, 1); assert.equal(core.receivedAt, 0);
  assert.equal(h.receiver.acceptLine(envelope(scanPayload(), { publication_sequence: 1 })).kind, "replay");
  const mutated = statusPayload(); mutated.age_ms = 21;
  assert.equal(h.receiver.acceptLine(envelope(mutated, { publication_sequence: 2 })).kind, "invalid");
});

test("LiDAR refuses mismatched car/boot, retired receivers and stale acquisition without clearing fresh points", () => {
  const h = radioHarness(); h.receiver.setContext(context()); h.receiver.acceptLine(envelope());
  assert.equal(h.receiver.acceptLine(envelope(scanPayload(), { car_session: 43, publication_sequence: 2 })).kind, "unbound");
  assert.equal(h.receiver.acceptLine(envelope({ ...scanPayload(), parts: [0, 1, 2].map(part => l2(part, { boot: 92 })) },
    { publication_sequence: 2 })).kind, "invalid");
  const old = scanPayload(); old.age_ms = 350;
  assert.equal(h.receiver.acceptLine(envelope(old, { publication_sequence: 2 })).kind, "stale");
  assert.equal(h.scans.length, 1);
  assert.equal(h.receiver.acceptLine(envelope(statusPayload(), { receiver_session: 100, publication_sequence: 1 })).kind, "status");
  assert.equal(h.resets.length, 1); assert.equal(h.tracker.view(1000).scan, null);
  assert.equal(h.receiver.acceptLine(envelope(statusPayload(), { receiver_session: 99, publication_sequence: 3 })).kind, "replay");
});

function controlHarness() {
  let now = 0, timerNumber = 0;
  const timers = new Map(), writes = [];
  const client = new RemoteCommandClient({ clientSession: 7, clock: () => now,
    write: async (wire, command) => { writes.push({ wire, ...command }); },
    setTimeoutImpl(fn, ms) { const id = ++timerNumber; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeoutImpl: id => timers.delete(id) });
  const lidar = new WirelessLidarControl(client, { clock: () => now, token: () => 123,
    setTimeoutImpl(fn, ms) { const id = ++timerNumber; timers.set(id, { fn, at: now + ms }); return id; },
    clearTimeoutImpl: id => timers.delete(id) });
  const control = { state: 0, faults: 0, valid: 15,
    readings: Object.fromEntries(["lf", "rf", "lb", "rb"].map(wheel => [wheel, { rpm: 0, dutyMilli: 0 }])) };
  function core(extra = {}) { client.setContext(context({ receivedAt: now, telemetrySequence: client.context ? client.context.telemetrySequence + 1 : 1, control, ...extra })); }
  core(); lidar.acceptStatus(status());
  return { client, lidar, timers, writes, core,
    at(value) { now = value; },
    async due() {
      for (;;) {
        const due = [...timers].filter(([, entry]) => entry.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]); due[1].fn(); await Promise.resolve();
      }
      await Promise.resolve();
    },
    ack(command = writes.at(-1)) { return client.acceptAck(remoteWire(`A1,7,${command.request},${command.op},0,91,123`), 0); },
  };
}

test("C1 sensor intents require tokens, retain bounded ACK parsing and reject unknown operations", () => {
  const base = { clientSession: 7, request: 1, carSession: 42, bootId: 91, telemetrySequence: 1 };
  assert.ok(encodeRemoteCommand({ ...base, op: 14, a: 123 }));
  assert.ok(encodeRemoteCommand({ ...base, op: 15 }));
  assert.ok(encodeRemoteCommand({ ...base, op: 16, a: 123 }));
  for (const extra of [{ op: 14 }, { op: 16 }, { op: 15, a: 1 }, { op: 14, a: 123, b: 1 }, { op: 17 }])
    assert.throws(() => encodeRemoteCommand({ ...base, ...extra }));
  assert.equal(parseRemoteAck(remoteWire("A1,7,1,16,0,91,123")).op, 16);
  assert.equal(parseRemoteAck(remoteWire("A1,7,1,17,0,91,123")), null);
});

test("sensor start is ACK-bound and quiet; renewal during manual movement never owns the motor lease", async () => {
  const h = controlHarness(); assert.equal(h.lidar.canStart(), true);
  const starting = h.lidar.start(); assert.equal(h.lidar.owner, null);
  assert.equal(h.writes.at(-1).op, REMOTE_OP.LIDAR_START); h.ack(); await starting;
  assert.equal(h.lidar.owner.token, 123); assert.equal(h.client.ownsHeartbeat(), false);
  h.at(800); h.lidar.acceptStatus(status({ seq: 2, time_ms: 1700, flags: 13, probe: 1, token: 123 }));
  h.at(1000); h.core({ control: { state: 2, faults: 0, valid: 15 } }); await h.due();
  assert.deepEqual(h.writes.map(value => value.op), [14, 16]);
  assert.equal(h.client.heartbeatBinding, null); assert.equal(h.client.pending.size, 0);
  const moving = controlHarness(); moving.core({ control: { state: 2, faults: 0, valid: 15 } });
  assert.equal(moving.lidar.canStart(), false); await assert.rejects(moving.lidar.start(), /desarma/);
  assert.deepEqual(moving.writes, []);
});

test("expired LiDAR status cancels sensor renewal and later status never restarts it", async () => {
  const h = controlHarness(), start = h.lidar.start(); h.ack(); await start;
  h.at(1000); await h.due();
  assert.equal(h.lidar.owner, null); assert.deepEqual(h.writes.map(value => value.op), [14]);
  h.core(); h.lidar.acceptStatus(status({ seq: 2, time_ms: 1800, flags: 13, probe: 1, token: 123 }));
  h.at(2000); await h.due(); assert.deepEqual(h.writes.map(value => value.op), [14]);
  assert.equal(h.client.heartbeatBinding, null);
});

test("START waits for a new core at exactly 600 ms and sends one sensor request", async () => {
  const h = controlHarness(); h.at(600);
  assert.equal(h.lidar.canStart(), true);
  const starting = h.lidar.start();
  assert.equal(h.writes.length, 0); assert.equal(h.lidar.owner, null);
  await assert.rejects(h.lidar.start());
  h.at(620); h.core(); await h.due();
  assert.deepEqual(h.writes.map(value => value.op), [14]);
  assert.equal(h.writes[0].telemetrySequence, h.client.context.telemetrySequence);
  h.ack(); await starting;
  assert.equal(h.lidar.owner.token, 123); assert.equal(h.client.heartbeatBinding, null);
});

test("RENEW uses fresh owned LiDAR status while the core is stale without authorizing motors", async () => {
  const h = controlHarness(), starting = h.lidar.start(); h.ack(); await starting;
  const owner = h.lidar.owner;
  h.at(800); h.lidar.acceptStatus(status({ seq: 2, time_ms: 1700, flags: 13, probe: 1, token: 123 }));
  h.at(1000); await h.due();
  assert.deepEqual(h.writes.map(value => value.op), [14, 16]);
  assert.equal(h.lidar.owner, owner); assert.equal(h.client.heartbeatBinding, null);
  assert.equal(h.client.context.receivedAt, 0);
  await assert.rejects(h.client.request(REMOTE_OP.START), /600 ms/);
  assert.deepEqual(h.writes.map(value => value.op), [14, 16]);
});

test("RENEW waits for a new L4 without re-aging the expired status or the core", async () => {
  const h = controlHarness(), starting = h.lidar.start(); h.ack(); await starting;
  h.lidar.acceptStatus(status({ seq: 2, time_ms: 1700, flags: 13, probe: 1, token: 123 }));
  const owner = h.lidar.owner;
  h.at(1000); await h.due();
  assert.equal(h.lidar.owner, owner); assert.deepEqual(h.writes.map(value => value.op), [14]);
  h.at(1200); h.lidar.acceptStatus(status({ seq: 3, time_ms: 1900, flags: 13, probe: 1, token: 123 }));
  await h.due();
  assert.equal(h.lidar.owner, owner); assert.equal(h.client.context.receivedAt, 0);
  assert.deepEqual(h.writes.map(value => value.op), [14, 16]);
});

test("RENEW L4 wait expires at 500 ms and cannot restart from a later status", async () => {
  const h = controlHarness(), starting = h.lidar.start(); h.ack(); await starting;
  h.lidar.acceptStatus(status({ seq: 2, time_ms: 1700, flags: 13, probe: 1, token: 123 }));
  h.at(1000); await h.due();
  h.at(1500); h.lidar.acceptStatus(status({ seq: 3, time_ms: 1900, flags: 13, probe: 1, token: 123 }));
  await h.due();
  assert.equal(h.lidar.owner, null); assert.deepEqual(h.writes.map(value => value.op), [14]);
  h.at(2000); h.core(); await h.due();
  assert.deepEqual(h.writes.map(value => value.op), [14]);
});

test("sensor STOP and renewal coexist with PID readback and preserve an existing motor lease", async () => {
  const h = controlHarness(), start = h.lidar.start(); h.ack(); await start;
  const pid = h.client.request(REMOTE_OP.PID, { gains: { kp: .002, ki: .003, kd: 0 } }); pid.catch(() => {});
  h.client.heartbeatBinding = { carSession: 42, bootId: 91, request: 99, op: REMOTE_OP.START };
  const motorLease = h.client.heartbeatBinding;
  h.at(800); h.lidar.acceptStatus(status({ seq: 2, time_ms: 1700, flags: 13, probe: 1, token: 123 }));
  h.at(1000); h.core(); await h.due();
  assert.equal(h.writes.at(-1).op, REMOTE_OP.LIDAR_RENEW); assert.equal(h.client.pending.size, 1);
  h.lidar.acceptStatus(status({ seq: 3, time_ms: 1800, flags: 13, probe: 1, token: 123 }));
  const stopping = h.lidar.stop(); assert.equal(h.writes.at(-1).op, REMOTE_OP.LIDAR_STOP);
  h.ack(); await stopping;
  assert.equal(h.client.heartbeatBinding, motorLease); assert.equal(h.client.pending.size, 1);
  assert.equal(h.lidar.owner, null); h.client.cancel(); await assert.rejects(pid);
});

test("source changes or a hidden page revoke the sensor lease without affecting motor authorization", async () => {
  const h = controlHarness(), start = h.lidar.start(); h.ack(); await start;
  h.core({ bootId: 92 }); h.at(1000); await h.due();
  assert.equal(h.lidar.owner, null); assert.deepEqual(h.writes.map(value => value.op), [14]);
  const hidden = controlHarness(), next = hidden.lidar.start(); hidden.ack(); await next;
  hidden.lidar.setHidden(true); assert.equal(hidden.writes.at(-1).op, 15);
  hidden.ack(); await Promise.resolve(); await Promise.resolve();
  assert.equal(hidden.lidar.owner, null); assert.equal(hidden.client.heartbeatBinding, null);
  assert.equal(hidden.lidar.canStart(), false);
});

const mount = { x_m: 0, y_m: 0, yaw_deg_ccw: 0, confirmed: true };
function mappingHarness(latest = pose(1, 1000)) {
  const model = new LiveLidarMap(); model.setPose(latest, 0, { source: "espnow" }); model.create(latest, { mount }, 0);
  const value = parseEspNowLidarEnvelope(envelope()), tracker = new LidarTracker(); let scan;
  for (const part of value.lidar.parts) { const result = tracker.accept(part, 600, { ageMs: value.totalAgeMs }); if (result.scan) scan = result.scan; }
  return { model, scan, options: { source: "espnow", ageMs: value.totalAgeMs, poseWitnesses: value.poses } };
}

test("atomic fresh P1 witnesses map an aged scan without refreshing the latest displayed pose", () => {
  const h = mappingHarness(), deadline = h.model.poseFreshUntil, oldPose = structuredClone(h.model.poseRecord);
  h.options.poseWitnesses[1].pose.x_mm = 10; h.options.poseWitnesses[2].pose.x_mm = 20;
  assert.equal(h.model.poseFresh(600), false);
  const result = h.model.ingestScan(h.scan, 600, h.options);
  assert.equal(result.kind, "integrated"); assert.equal(result.timing.translation_mm, 20);
  assert.deepEqual(h.model.poseRecord, oldPose); assert.equal(h.model.poseFreshUntil, deadline);
  assert.equal(h.model.poseFresh(600), false); assert.equal(h.model.snapshot(600).scanAgeMs, 170);
  assert.equal(h.model.snapshot(600).map.scan_count, 1);
  assert.notEqual(h.model.ingestScan(h.scan, 650, { ...h.options, ageMs: 0 }).kind, "integrated");
  assert.equal(h.model.snapshot(650).map.scan_count, 1);
  assert.equal(h.model.snapshot(650).scanAgeMs, 220);
});

test("atomic scan witnesses cannot override an explicit invalid-pose pause", () => {
  const h = mappingHarness(); h.model.setPose(null, 100, { source: "espnow" });
  assert.equal(h.model.snapshot(100).state, "building");
  assert.equal(h.model.ingestScan(h.scan, 600, h.options).kind, "rejected");
  assert.equal(h.model.snapshot(600).map.scan_count, 0);
  h.model.setPose(pose(30, 1700), 610, { source: "espnow" });
  assert.equal(h.model.ingestScan(h.scan, 610, h.options).kind, "integrated");
  assert.equal(h.model.snapshot(610).map.scan_count, 1);
});

test("historical packet witnesses never roll back a newer navigation P1", () => {
  const h = mappingHarness(pose(20, 1700, { x_mm: 200 })), latest = structuredClone(h.model.poseRecord);
  assert.equal(h.model.ingestScan(h.scan, 300, h.options).kind, "integrated");
  assert.deepEqual(h.model.poseRecord, latest); assert.equal(h.model.poseHistory.samples.length, 1);
  assert.equal(h.model.poseHistory.samples[0].pose.seq, 20);
});

test("historical before-start witnesses may exceed 500 ms without relaxing cloud or latest-pose freshness", () => {
  for (const endAge of [300, 400, 449]) {
    const h = mappingHarness(); h.options.ageMs = endAge;
    h.options.poseWitnesses.forEach((entry, index) => { entry.ageMs = endAge + 100 - index * 50; });
    assert.equal(h.model.ingestScan(h.scan, 1000, h.options).kind, "integrated");
    assert.equal(h.model.poseFreshUntil, 500);
    assert.equal(h.model.snapshot(1000).scanAgeMs, endAge + 50);
  }
  const expired = mappingHarness(); expired.options.ageMs = 450;
  expired.options.poseWitnesses.forEach((entry, index) => { entry.ageMs = 550 - index * 50; });
  assert.equal(expired.model.ingestScan(expired.scan, 1000, expired.options).kind, "rejected");
  const contradictory = mappingHarness(); contradictory.options.poseWitnesses[0].ageMs += 51;
  assert.equal(contradictory.model.ingestScan(contradictory.scan, 1000, contradictory.options).kind, "rejected");
  const latestStale = mappingHarness(); latestStale.options.ageMs = 400;
  latestStale.options.poseWitnesses.forEach(entry => { entry.ageMs = 500; });
  assert.equal(latestStale.model.ingestScan(latestStale.scan, 1000, latestStale.options).kind, "rejected");
});

test("wireless mapping keeps original age, reference, interpolation and motion limits", () => {
  const changes = [
    h => { h.options.poseWitnesses[0].ageMs = 500; },
    h => { h.options.poseWitnesses[1].pose.valid = 0; },
    h => { h.options.poseWitnesses[1].pose.frame_seq = 2; },
    h => { h.options.poseWitnesses[1].pose.track_um = 210000; },
    h => { h.options.poseWitnesses[0].pose.time_ms = 1000; },
    h => { h.options.poseWitnesses[2].pose.time_ms = 1590; },
    h => { h.options.poseWitnesses[1].pose.x_mm = 31; },
    h => { h.options.poseWitnesses[1].pose.heading_mdeg = 3001; },
    h => { h.options.ageMs = 450; },
    h => { h.options.source = "usb"; },
  ];
  for (const change of changes) {
    const h = mappingHarness(); change(h);
    assert.equal(h.model.ingestScan(h.scan, 600, h.options).kind, "rejected");
    assert.equal(h.model.snapshot(600).map.scan_count, 0);
    assert.equal(h.model.poseFreshUntil, 500);
  }
  const reset = mappingHarness(); reset.model.clearConnection();
  assert.notEqual(reset.model.ingestScan(reset.scan, 600, reset.options).kind, "integrated");
});
