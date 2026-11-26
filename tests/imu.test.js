import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ImuTracker, parseImuFrame, validateImuRecord } from "../public/imu.js";

const sample = (changes = {}) => ({ boot_id: 91, origin_seq: 1, seq: 10, time_ms: 1000, age_ms: 15,
  flags: 31, calibration: 2, fault: 0, yaw_mdeg: 90000, rate_mdps: 12500, ...changes });
const fields = value => ["I1", ...["boot_id", "origin_seq", "seq", "time_ms", "age_ms", "flags", "calibration", "fault", "yaw_mdeg", "rate_mdps"].map(key => value[key])];
function wire(value) {
  const payload = fields(value).join(","); let crc = 0xffff;
  for (const byte of Buffer.from(payload, "ascii")) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return `@${payload}*${crc.toString(16).padStart(4, "0")}\n`;
}

test("I1 decodes production C formatter goldens including faults, calibration and integer boundaries", () => {
  const golden = readFileSync(new URL("./fixtures/imu_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
  assert.equal(golden.length, 8);
  assert.deepEqual(parseImuFrame(golden[0]), sample());
  assert.equal(parseImuFrame(golden[1]).yaw_mdeg, -90000);
  assert.equal(parseImuFrame(golden[2]).flags, 0);
  assert.equal(parseImuFrame(golden[3]).calibration, 1);
  assert.equal(parseImuFrame(golden[4]).fault, 2);
  const limit = parseImuFrame(golden[5]);
  assert.equal(limit.seq, 0xffffffff); assert.equal(limit.time_ms, 0xffffffff);
  assert.equal(limit.yaw_mdeg, -180000); assert.equal(limit.rate_mdps, -500000);
  assert.equal(parseImuFrame(golden[6]).yaw_mdeg, 180000);
  assert.equal(parseImuFrame(golden[7]).age_ms, 0xffffffff);
});

test("I1 rejects CRC, numeric-domain, validity contradictions, oversized or injected frames", () => {
  const line = wire(sample());
  assert.equal(parseImuFrame(line.replace("90000", "80000")), null);
  assert.equal(parseImuFrame(line + "@I1,bad*0000"), null);
  assert.equal(parseImuFrame("x".repeat(128)), null);
  for (const change of [{ flags: 32 }, { flags: 16 }, { calibration: 4 }, { fault: 7 }, { boot_id: 0 },
    { origin_seq: 0 }, { age_ms: 31 }, { fault: 2 }, { calibration: 1 }, { time_ms: -1 },
    { yaw_mdeg: 180001 }, { rate_mdps: -500001 }, { seq: 0x100000000 }]) {
    assert.equal(parseImuFrame(wire(sample(change))), null);
  }
  assert.equal(validateImuRecord(sample({ age_ms: "15" })), null);
  const unsignedNegativeZero = line.replace("I1,91", "I1,-0");
  assert.equal(parseImuFrame(unsignedNegativeZero), null);
  assert.ok(parseImuFrame(wire(sample({ flags: 15, calibration: 1, yaw_mdeg: 0 }))));
});

test("relative heading preserves right, left, valid zero and both opposite-angle signs", () => {
  const tracker = new ImuTracker();
  for (const [index, angle] of [90, -90, 0, 180, -180].entries()) {
    tracker.accept(sample({ seq: 10 + index, time_ms: 1000 + index * 10, yaw_mdeg: angle * 1000 }), index);
    assert.equal(tracker.view(index).valid, true);
    assert.equal(tracker.view(index).headingError, angle);
  }
});

test("sample age, ESP residence, HTTP delivery and local elapsed share one absolute expiry", () => {
  const tracker = new ImuTracker();
  tracker.acceptEnvelope({ wire: wire(sample()), age_ms: 100 }, 200, { deliveryAgeMs: 50 });
  assert.equal(tracker.expiresAt, 535); // 200+500-15-100-50.
  assert.equal(tracker.view(534).valid, true);
  assert.equal(tracker.view(535).headingError, null);
  tracker.acceptEnvelope({ wire: wire(sample()), age_ms: 0 }, 500, { deliveryAgeMs: 0 });
  assert.equal(tracker.expiresAt, 535);
  assert.equal(tracker.view(536).valid, false);
  assert.match(tracker.view(536).status, /recientes/);
});

test("duplicates cannot revive or change a record, and replay cannot undo a reset origin", () => {
  const tracker = new ImuTracker();
  tracker.accept(sample(), 0);
  assert.equal(tracker.accept(sample({ flags: 0, yaw_mdeg: 0 }), 10).kind, "invalid");
  assert.equal(tracker.view(10).headingError, 90);
  assert.equal(tracker.accept(sample({ seq: 9 }), 20).kind, "replay");
  assert.equal(tracker.accept(sample({ origin_seq: 2, seq: 1, time_ms: 1010, yaw_mdeg: 0 }), 30).kind, "origin");
  assert.equal(tracker.view(30).headingError, 0);
  assert.equal(tracker.accept(sample({ seq: 99 }), 40).kind, "replay");
  tracker.accept(sample({ boot_id: 92, origin_seq: 1, seq: 1, time_ms: 1 }), 50);
  assert.equal(tracker.accept(sample({ origin_seq: 2, seq: 100 }), 60).kind, "replay");
  tracker.disconnect();
  assert.equal(tracker.view(61).headingError, null);
  assert.equal(tracker.authoritative, false);
});

test("invalid source status, calibration, missing reference and faults never display placeholder zero", () => {
  for (const change of [{ flags: 7, calibration: 1 }, { flags: 11, fault: 2 },
    { flags: 15, age_ms: 31 }, { flags: 15, origin_seq: 0 }, { flags: 0, boot_id: 0, origin_seq: 0 },
    { flags: 15, calibration: 3 }]) {
    const tracker = new ImuTracker(); tracker.accept(sample(), 0);
    tracker.accept(sample({ seq: 11, time_ms: 1010, yaw_mdeg: 0, ...change }), 20);
    assert.equal(tracker.view(20).valid, false);
    assert.equal(tracker.view(20).headingError, null);
    assert.equal(tracker.authoritative, true);
  }
  const tracker = new ImuTracker();
  tracker.accept(sample({ flags: 0, boot_id: 0, origin_seq: 0, yaw_mdeg: 0 }), 0);
  tracker.accept(sample(), 10);
  assert.equal(tracker.view(10).valid, true);
});

test("IMU sequence, sample time and origin wrap without confusing stale records for resets", () => {
  const tracker = new ImuTracker();
  tracker.accept(sample({ origin_seq: 0xffffffff, seq: 0xffffffff, time_ms: 0xfffffff0 }), 0);
  assert.equal(tracker.accept(sample({ origin_seq: 0xffffffff, seq: 0, time_ms: 0 }), 10).kind, "sample");
  assert.equal(tracker.accept(sample({ origin_seq: 1, seq: 1, time_ms: 10 }), 20).kind, "origin");
  assert.equal(tracker.view(20).valid, true);
  assert.equal(tracker.accept(sample({ origin_seq: 0xffffffff, seq: 99, time_ms: 999 }), 30).kind, "replay");
});

test("local heading zero uses raw yaw, wraps signed angles and never renews a source deadline", () => {
  const tracker = new ImuTracker(); tracker.accept(sample({ yaw_mdeg: 170000 }), 0);
  const raw = { ...tracker.record }, expiry = tracker.expiresAt;
  assert.equal(tracker.zeroReference(100), true);
  assert.equal(tracker.view(100).headingError, 0);
  assert.deepEqual(tracker.record, raw); assert.equal(tracker.expiresAt, expiry);
  tracker.accept(sample({ seq: 11, time_ms: 1010, yaw_mdeg: -170000 }), 110);
  assert.equal(tracker.view(110).headingError, 20);
  assert.equal(tracker.zeroReference(120), true);
  tracker.accept(sample({ seq: 12, time_ms: 1020, yaw_mdeg: 175000 }), 130);
  assert.equal(tracker.view(130).headingError, -15);
  const deadline = tracker.expiresAt;
  tracker.accept(sample({ seq: 12, time_ms: 1020, yaw_mdeg: 175000 }), 300);
  assert.equal(tracker.expiresAt, deadline);
  assert.equal(tracker.zeroReference(deadline), false);
  assert.equal(tracker.view(deadline).headingError, null);
});

test("local zero survives transient invalidity but clears for a new origin, boot, source or disconnect", () => {
  const tracker = new ImuTracker(); tracker.accept(sample(), 0); tracker.zeroReference(0);
  tracker.acceptEnvelope(null, 10);
  assert.equal(tracker.view(10).headingError, null);
  tracker.accept(sample({ seq: 11, time_ms: 1010, yaw_mdeg: 100000 }), 20);
  assert.equal(tracker.view(20).headingError, 10);
  tracker.accept(sample({ origin_seq: 2, seq: 12, time_ms: 1020, yaw_mdeg: 5000 }), 30);
  assert.equal(tracker.view(30).headingError, 5);
  tracker.zeroReference(30);
  tracker.accept(sample({ boot_id: 92, origin_seq: 1, seq: 1, time_ms: 1, yaw_mdeg: 15000 }), 40);
  assert.equal(tracker.view(40).headingError, 15);
  tracker.zeroReference(40);
  tracker.accept(sample({ boot_id: 92, origin_seq: 1, seq: 2, time_ms: 2, yaw_mdeg: 20000 }), 50, 0, "wifi");
  assert.equal(tracker.view(50).headingError, 20);
  tracker.zeroReference(50); tracker.disconnect();
  assert.equal(tracker.reference, null); assert.equal(tracker.view(51).headingError, null);
});

test("heading presentation preserves calibrated angles and honest age while expired tracker gates stay closed", () => {
  const tracker = new ImuTracker(); tracker.accept(sample(), 0, 100);
  const deadline = tracker.expiresAt;
  assert.deepEqual(tracker.headingPresentation(deadline), { headingError: 90, age_ms: 500 });
  assert.equal(tracker.view(deadline).valid, false); assert.equal(tracker.view(deadline).headingError, null);
  assert.equal(tracker.canZeroReference(deadline), false); assert.equal(tracker.zeroReference(deadline), false);
  tracker.accept(sample(), 400, 100);
  assert.equal(tracker.expiresAt, deadline);
  assert.equal(tracker.headingPresentation(600).age_ms, 715);
  tracker.accept(sample({ seq: 11, time_ms: 1100, yaw_mdeg: -45000 }), 700, 800);
  assert.equal(tracker.view(700).valid, false);
  assert.deepEqual(tracker.headingPresentation(700), { headingError: -45, age_ms: 815 });
});

test("heading presentation never promotes an uncalibrated, invalid, missing-reference or disconnected record", () => {
  for (const changes of [{ flags: 7, calibration: 0 }, { flags: 7, calibration: 1 },
    { flags: 15, fault: 2 }, { flags: 15, origin_seq: 0 }, { flags: 0, boot_id: 0, origin_seq: 0 }]) {
    const tracker = new ImuTracker(); tracker.accept(sample(changes), 0);
    assert.equal(tracker.headingPresentation(1000), null);
  }
  const tracker = new ImuTracker(); tracker.accept(sample(), 0); tracker.zeroReference(0);
  assert.equal(tracker.headingPresentation(500).headingError, 0);
  tracker.disconnect(); assert.equal(tracker.headingPresentation(500), null);
});

test("displayed IMU zero accepts a 600 ms reading without changing raw values or fresh-only gates", () => {
  const tracker = new ImuTracker(); tracker.accept(sample(), 0, 0, "espnow");
  const raw = structuredClone(tracker.record), expiry = tracker.expiresAt;
  assert.equal(tracker.fresh(600), false);
  assert.equal(tracker.canZeroReference(600), false);
  assert.equal(tracker.zeroReference(600), false);
  const plan = tracker.prepareDisplayedReferenceZero(600);
  assert.equal(plan.ok, true); assert.equal(plan.ageMs, 615);
  assert.equal(plan.source, "espnow"); assert.equal(plan.expiresAt, expiry);
  assert.deepEqual(plan.record, raw); assert.equal(plan.ready(), true);
  plan.record.yaw_mdeg = -123000; // Returned metadata is a copy, not the raw sample.
  assert.equal(plan.commit(), true); assert.equal(plan.ready(), false);
  assert.equal(plan.commit(), false);
  assert.equal(tracker.headingPresentation(600).headingError, 0);
  assert.equal(tracker.view(600).valid, false); assert.equal(tracker.view(600).headingError, null);
  assert.equal(tracker.canZeroReference(600), false);
  assert.deepEqual(tracker.record, raw); assert.equal(tracker.expiresAt, expiry);
  tracker.accept(sample(), 700, 0, "espnow");
  assert.equal(tracker.expiresAt, expiry);
  assert.equal(tracker.headingPresentation(700).age_ms, 715);
  assert.equal(tracker.prepareDisplayedReferenceZero(4984).ok, true);
  assert.equal(tracker.prepareDisplayedReferenceZero(4985).ok, false);
  tracker.accept(sample(), 5100, 0, "espnow");
  assert.equal(tracker.expiresAt, expiry);
  assert.equal(tracker.prepareDisplayedReferenceZero(5100).ok, false);
});

test("displayed IMU zero uses raw yaw for repeated zeros and rollback restores the prior reference", () => {
  const tracker = new ImuTracker(); tracker.accept(sample({ yaw_mdeg: 170000 }), 0);
  const initial = tracker.prepareDisplayedReferenceZero(600);
  assert.equal(initial.commit(), true);
  assert.equal(tracker.prepareDisplayedReferenceZero(650).commit(), true);
  tracker.accept(sample({ seq: 11, time_ms: 1100, yaw_mdeg: -170000 }), 700);
  assert.equal(tracker.headingPresentation(1300).headingError, 20);
  const raw = structuredClone(tracker.record), expiry = tracker.expiresAt;
  const next = tracker.prepareDisplayedReferenceZero(1300);
  assert.equal(next.commit(), true);
  assert.equal(tracker.headingPresentation(1300).headingError, 0);
  next.rollback(); next.rollback();
  assert.equal(tracker.headingPresentation(1300).headingError, 20);
  assert.deepEqual(tracker.record, raw); assert.equal(tracker.expiresAt, expiry);
  assert.equal(tracker.prepareDisplayedReferenceZero(1350).commit(), true);
  tracker.accept(sample({ seq: 12, time_ms: 1200, yaw_mdeg: -150000 }), 1400);
  assert.equal(tracker.headingPresentation(2000).headingError, 20);
});

test("displayed IMU zero rejects invalid, future and expired readings or bounds without mutation", () => {
  const tracker = new ImuTracker(); tracker.accept(sample(), 1000);
  const raw = structuredClone(tracker.record), expiry = tracker.expiresAt;
  for (const now of [NaN, Infinity, -Infinity, 984, 5985, 10000]) {
    assert.equal(tracker.prepareDisplayedReferenceZero(now).ok, false);
  }
  for (const bound of [NaN, Infinity, -1, 0, 5001, 15]) {
    assert.equal(tracker.prepareDisplayedReferenceZero(1000, bound).ok, false);
  }
  assert.equal(tracker.reference, null);
  assert.deepEqual(tracker.record, raw); assert.equal(tracker.expiresAt, expiry);
  for (const changes of [{ flags: 7, calibration: 0 }, { flags: 7, calibration: 1 },
    { flags: 15, fault: 2 }, { flags: 15, origin_seq: 0 }, { flags: 0, boot_id: 0, origin_seq: 0 }]) {
    const invalid = new ImuTracker(); invalid.accept(sample(changes), 0);
    assert.equal(invalid.prepareDisplayedReferenceZero(600).ok, false);
    assert.equal(invalid.reference, null);
  }
  const absent = new ImuTracker();
  assert.equal(absent.prepareDisplayedReferenceZero(0).ok, false);
  tracker.disconnect(); assert.equal(tracker.prepareDisplayedReferenceZero(1600).ok, false);
});

test("a displayed IMU zero plan cannot commit after its record, source or deadline changes", () => {
  for (const mutate of [
    tracker => tracker.accept(sample({ seq: 11, time_ms: 1100 }), 700),
    tracker => tracker.accept(sample(), 700, 0, "wifi"),
    tracker => tracker.accept(sample(), 700, 1000),
    tracker => tracker.disconnect(),
  ]) {
    const tracker = new ImuTracker(); tracker.accept(sample(), 0);
    const plan = tracker.prepareDisplayedReferenceZero(600);
    assert.equal(plan.ok, true); mutate(tracker);
    const raw = structuredClone(tracker.record), expiry = tracker.expiresAt, reference = tracker.reference;
    assert.equal(plan.ready(), false); assert.equal(plan.commit(), false);
    plan.rollback();
    assert.equal(tracker.reference, reference);
    assert.deepEqual(tracker.record, raw); assert.equal(tracker.expiresAt, expiry);
  }
});
