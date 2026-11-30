import assert from "node:assert/strict";
import test from "node:test";
import { LidarTracker, LidarCommandGate, parseLidarFrame } from "../public/lidar.js";

function wire(payload) {
  let crc = 0xffff;
  for (const character of payload) {
    crc ^= character.charCodeAt(0) << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return `@${payload}*${crc.toString(16).toUpperCase().padStart(4, "0")}`;
}
const frame = (part, { boot = 42, probe = 1, seq = 1, time = 1000, distances = Array(60).fill(4000) } = {}) =>
  wire(`L1,${boot},${probe},${seq},${time},${part},3,${part * 60},60,${distances.map(value => value.toString(16).toUpperCase().padStart(4, "0")).join("")}`);
const scan = (tracker, options = {}, now = 0) => [0, 1, 2].map(part => tracker.accept(frame(part, options), now + part * 10)).at(-1);
const timedFrame = (part, { duration = 100, time = 1000, seq = 1, probe = 1 } = {}) =>
  wire(`L2,42,${probe},${seq},${time},${duration},${part},3,${part * 60},60,${"0FA0".repeat(60)}`);

test("L1 verifies CRC, strict 180-bin partition geometry and uint16 distances", () => {
  const line = frame(2, { distances: [0, 65535, ...Array(58).fill(4000)] });
  const parsed = parseLidarFrame(line + "\r\n");
  assert.equal(parsed.part, 2); assert.deepEqual(parsed.distances.slice(0, 3), [0, 65535, 4000]);
  assert.equal(parseLidarFrame(line.replace("0FA0", "0FA1")), null);
  for (const payload of [
    "L1,0,1,1,1000,0,3,0,60," + "0000".repeat(60),
    "L1,42,0,1,1000,0,3,0,60," + "0000".repeat(60),
    "L1,42,1,0,1000,0,3,0,60," + "0000".repeat(60),
    "L1,4294967296,1,1,1000,0,3,0,60," + "0000".repeat(60),
    "L1,42,1,1,1000,1,3,0,60," + "0000".repeat(60),
    "L1,42,1,1,1000,0,2,0,60," + "0000".repeat(60),
    "L1,42,1,1,1000,0,3,0,59," + "0000".repeat(60),
    "L1,42,1,1,1000,0,3,0,60," + "0000".repeat(59),
    "L1,42,1,1,1000,0,3,0,60," + "abcd".repeat(60),
  ]) assert.equal(parseLidarFrame(wire(payload)), null, payload.slice(0, 45));
});

test("only three complete ordered parts publish a revolution atomically", () => {
  const tracker = new LidarTracker();
  assert.equal(tracker.accept(frame(1), 0).kind, "old");
  assert.equal(tracker.accept(frame(0), 10).kind, "pending");
  assert.equal(tracker.view(15).scan, null);
  assert.equal(tracker.accept(frame(1), 20).kind, "pending");
  assert.equal(tracker.view(25).scan, null);
  assert.equal(tracker.accept(frame(2), 30).kind, "scan");
  assert.equal(tracker.view(30).scan.distances.length, 180);
  assert.equal(tracker.view(30).ageMs, 20);
});

test("duplicate fragments and completed scans never extend assembly or five-second presentation", () => {
  const tracker = new LidarTracker();
  tracker.accept(frame(0), 0);
  assert.equal(tracker.accept(frame(0), 450).kind, "same");
  assert.equal(tracker.accept(frame(1), 500).kind, "old");
  assert.equal(tracker.accept(frame(0), 501).kind, "old");
  assert.equal(tracker.view(501).scan, null);
  assert.equal(scan(tracker, { seq: 2, time: 1200 }, 600).kind, "scan");
  assert.equal(tracker.accept(frame(0, { seq: 2, time: 1200 }), 4000).kind, "old");
  assert.equal(tracker.view(5599).scan.seq, 2);
  assert.equal(tracker.view(5600).scan, null);
  assert.equal(tracker.accept(frame(2, { seq: 2, time: 1200 }), 5601).kind, "old");
  assert.equal(tracker.view(5601).scan, null);
});

test("out-of-order, corrupted and conflicting metadata cannot form a mixed revolution", () => {
  const tracker = new LidarTracker();
  tracker.accept(frame(0), 0);
  assert.equal(tracker.accept(frame(2), 20).kind, "invalid");
  assert.equal(tracker.accept(frame(1), 30).kind, "old");
  tracker.accept(frame(0, { seq: 2, time: 1200 }), 200);
  assert.equal(tracker.accept(frame(1, { seq: 2, time: 1201 }), 210).kind, "invalid");
  assert.equal(tracker.accept(frame(2, { seq: 2, time: 1200 }), 220).kind, "old");
  tracker.accept(frame(0, { seq: 3, time: 1400 }), 400);
  assert.equal(tracker.accept(frame(0, { seq: 3, time: 1400, distances: Array(60).fill(5000) }), 401).kind, "invalid");
  assert.equal(tracker.view(450).scan, null);
  assert.equal(scan(tracker, { seq: 4, time: 1600 }, 600).kind, "scan");
  tracker.accept(frame(0, { seq: 5, time: 1800 }), 800);
  tracker.accept(frame(1, { seq: 5, time: 1800 }).replace("0FA0", "0FA1"), 810);
  assert.equal(tracker.view(820).scan.seq, 4);
});

test("new boot/probe clears old points and retired streams or backwards times never revive", () => {
  const tracker = new LidarTracker(); scan(tracker);
  assert.equal(scan(tracker, { seq: 2, time: 999 }, 100).kind, "old");
  tracker.accept(frame(0, { probe: 2, seq: 1, time: 10 }), 200);
  assert.equal(tracker.view(200).scan, null);
  assert.equal(scan(tracker, { probe: 1, seq: 3, time: 1400 }, 210).kind, "old");
  tracker.accept(frame(1, { probe: 2, time: 10 }), 220); tracker.accept(frame(2, { probe: 2, time: 10 }), 230);
  assert.equal(tracker.view(230).scan.probe, 2);
  tracker.accept(frame(0, { boot: 77, time: 20 }), 300);
  assert.equal(tracker.view(300).scan, null);
  assert.equal(scan(tracker, { boot: 42, probe: 3, time: 30 }, 310).kind, "old");
  tracker.accept(frame(1, { boot: 77, time: 20 }), 340); tracker.accept(frame(2, { boot: 77, time: 20 }), 350);
  assert.equal(tracker.view(350).scan.boot_id, 77);
  tracker.disconnect(); assert.equal(tracker.view(360).scan, null);
});

const identity = (time = 1000, changes = {}) => {
  const values = { profile: "LIDAR_C1_DIAGNOSTIC", target: "lidar-diagnostic", motor_mask: 15, encoder_mask: 15,
    output_enabled: 0, driver_fault_mask: 0, git_revision: "abc", git_dirty: 1, source_sha256: "a".repeat(64), ...changes };
  return `identity t=${time} ` + Object.entries(values).map(([key, value]) => `${key}=${value}`).join(" ");
};
const control = (time = 1000, changes = {}) => ({ time, state: 0, faults: 0, drivers: 0, valid: 15,
  readings: Object.fromEntries(["lf", "rf", "lb", "rb"].map(channel => [channel, { rpm: 0, dutyMilli: 0 }])), ...changes });

test("LiDAR commands require fresh complete diagnostic identity and zero-output coherent control", () => {
  const gate = new LidarCommandGate();
  assert.equal(gate.command("live", 0), null);
  assert.equal(gate.acceptIdentity(identity(), 0), true);
  assert.equal(gate.command("live", 0), null);
  gate.acceptControl(control(), 0);
  assert.equal(gate.command("live", 100), "LIDAR LIVE\n");
  assert.equal(gate.command("stop", 100), "LIDAR STOP\n");
  assert.equal(gate.command("ARM", 100), null);
  for (const changes of [{ state: 2 }, { faults: 1 }, { drivers: 1 }, { valid: 7 },
    { readings: { ...control().readings, rf: { rpm: 3, dutyMilli: 0 } } },
    { readings: { ...control().readings, lf: { rpm: 0, dutyMilli: 1 } } }]) {
    gate.acceptControl(control(1200, changes), 200);
    assert.equal(gate.ready(201), false);
    gate.acceptControl(control(1400), 300);
  }
  for (const changes of [{ target: "manual-imu" }, { profile: "4DRV8874_MANUAL_IMU" }, { output_enabled: 1 },
    { source_sha256: "0".repeat(64) }, { driver_fault_mask: 1 }, { source_sha256: "abc" }]) {
    gate.acceptIdentity(identity(1600, changes), 400);
    assert.equal(gate.command("live", 401), null);
  }
});

test("duplicate identity/control do not renew permission and disconnect or reboot require fresh conditions", () => {
  const gate = new LidarCommandGate(); gate.acceptIdentity(identity(), 0); gate.acceptControl(control(), 0);
  gate.acceptIdentity(identity(), 900); gate.acceptControl(control(), 900);
  assert.equal(gate.ready(999), true); assert.equal(gate.ready(1000), false);
  gate.acceptIdentity(identity(1200), 1100); gate.acceptControl(control(1200), 1100);
  assert.equal(gate.ready(1101), true);
  gate.acceptIdentity(identity(10), 1200);
  assert.equal(gate.ready(1200), false);
  gate.acceptControl(control(10), 1210); assert.equal(gate.ready(1210), true);
  gate.disconnect(); assert.equal(gate.command("stop", 1220), null);
});

test("normal or invalid identities revoke the control baseline and stale safe controls cannot revive it", () => {
  const gate = new LidarCommandGate(); gate.acceptIdentity(identity(), 0); gate.acceptControl(control(), 0);
  gate.acceptIdentity(identity(1100, { target: "manual-imu" }), 100);
  assert.equal(gate.ready(101), false);
  gate.acceptIdentity(identity(), 110); assert.equal(gate.ready(111), false);
  gate.acceptIdentity(identity(1200), 200); assert.equal(gate.ready(201), false);
  gate.acceptControl(control(), 210); assert.equal(gate.ready(211), false);
  gate.acceptControl(control(1200), 220); assert.equal(gate.ready(220), true);
  gate.acceptControl(control(1400, { state: 2 }), 300); assert.equal(gate.ready(300), false);
  gate.acceptControl(control(1200), 310); assert.equal(gate.ready(310), false);
  gate.acceptControl(control(1600), 320); assert.equal(gate.ready(320), true);
  gate.acceptIdentity(identity(10), 400); assert.equal(gate.ready(400), false);
  gate.acceptControl(control(10), 410); assert.equal(gate.ready(410), true);
});

test("L2 preserves the midpoint and bounded observed duration without changing L1 objects", () => {
  assert.equal(Object.hasOwn(parseLidarFrame(frame(0)), "duration_ms"), false);
  for (const duration of [1, 101, 1000]) assert.equal(parseLidarFrame(timedFrame(0, { duration })).duration_ms, duration);
  for (const duration of [0, -1, 1001, 4294967296]) assert.equal(parseLidarFrame(timedFrame(0, { duration })), null);
  const tracker = new LidarTracker();
  for (const part of [0, 1, 2]) tracker.accept(timedFrame(part, { duration: 101 }), part * 10);
  assert.equal(tracker.view(30).scan.duration_ms, 101);
  assert.equal(tracker.view(30).scan.time_ms, 1000);
  assert.equal(tracker.view(30).ageMs, 30, "observer age still starts at the first USB fragment");
  assert.equal(tracker.accept(timedFrame(0), 40).kind, "old");
  assert.equal(tracker.view(5000).scan, null);
});

test("different L2 durations or mixed L1/L2 fragments never assemble a scan", () => {
  for (const conflicting of [timedFrame(1, { duration: 101 }), frame(1)]) {
    const tracker = new LidarTracker(); tracker.accept(timedFrame(0), 0);
    assert.equal(tracker.accept(conflicting, 10).kind, "invalid");
    assert.equal(tracker.accept(timedFrame(2), 20).kind, "old");
    assert.equal(tracker.view(20).scan, null);
  }
});

test("explicit autonomous LiDAR profile can stop while moving but starts only disarmed and quiet", () => {
  const gate = new LidarCommandGate(), profile = { profile: "4DRV8874_AUTONOMOUS_LIDAR", target: "autonomous-lidar" };
  assert.equal(gate.acceptIdentity(identity(1000, profile), 0), true);
  assert.equal(gate.target, "autonomous-lidar");
  gate.acceptControl(control(), 0);
  assert.equal(gate.command("live", 0), "LIDAR LIVE\n");
  gate.acceptIdentity(identity(1100, { ...profile, output_enabled: 1 }), 100);
  gate.acceptControl(control(1100, { state: 2 }), 100);
  assert.equal(gate.ready(100), false); assert.equal(gate.canStop(100), true);
  assert.equal(gate.command("live", 100), null); assert.equal(gate.command("stop", 100), "LIDAR STOP\n");
  gate.acceptIdentity(identity(1200, { ...profile, driver_fault_mask: 3 }), 200);
  assert.equal(gate.command("stop", 200), "LIDAR STOP\n"); assert.equal(gate.command("live", 200), null);
  assert.equal(gate.canStop(1200), false);
  for (const bad of [{ ...profile, target: "autonomous-imu" }, { ...profile, profile: "4DRV8874_AUTONOMOUS_IMU" }, { ...profile, driver_fault_mask: 16 }]) {
    assert.equal(gate.acceptIdentity(identity(1400, bad), 1300), false);
    assert.equal(gate.command("stop", 1300), null);
  }
  assert.equal(gate.acceptIdentity(identity(1600), 1400), true); assert.equal(gate.target, "lidar-diagnostic");
  gate.disconnect(); assert.equal(gate.target, null);
});
