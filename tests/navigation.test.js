import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { parsePoseFrame, parseCaptureFrame, NavigationRecorder, POSE_MAX_AGE_MS, RECORDING_MAX_AGE_MS } from "../public/navigation.js";

const pose = (overrides = {}) => ({ boot_id: 91, frame_seq: 1, seq: 10, time_ms: 1000, valid: 1,
  x_mm: 1500, y_mm: -2000, heading_mdeg: 90000, wheel_diameter_um: 68000, track_um: 200000, ...overrides });
const capture = (overrides = {}) => ({ session: 71, seq: 1, pressed_ms: 2000, accepted: 1, reason: 0,
  boot_id: 91, frame_seq: 1, pose_seq: 10, pose_ms: 1000, x_mm: 1500, y_mm: -2000,
  heading_mdeg: 90000, pose_age_ms: 20, ...overrides });
const poseFields = p => ["P1", p.boot_id, p.frame_seq, p.seq, p.time_ms, p.valid, p.x_mm, p.y_mm, p.heading_mdeg, p.wheel_diameter_um, p.track_um];
const captureFields = e => ["W1", e.session, e.seq, e.pressed_ms, e.accepted, e.reason, e.boot_id, e.frame_seq, e.pose_seq, e.pose_ms, e.x_mm, e.y_mm, e.heading_mdeg, e.pose_age_ms];
const golden = readFileSync(new URL("./fixtures/navigation_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
function wire(fields) {
  const payload = fields.join(","); let crc = 0xffff;
  for (const byte of Buffer.from(payload, "ascii")) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return `@${payload}*${crc.toString(16).padStart(4, "0")}\r\n`;
}

test("P1 and W1 strict CRC wire decoding preserves frozen pose and configured geometry", () => {
  assert.deepEqual(parsePoseFrame(wire(poseFields(pose()))), pose());
  assert.deepEqual(parseCaptureFrame(wire(captureFields(capture()))), capture());
  for (const [line, parse] of [[wire(poseFields(pose())), parsePoseFrame], [wire(captureFields(capture())), parseCaptureFrame]]) {
    assert.equal(parse(line.replace("91", "92")), null);
    assert.equal(parse(line.slice(0, -6)), null);
    assert.equal(parse(line + "bad"), null);
    assert.equal(parse(line + "\n@P1,0*0000"), null);
  }
});

test("actual production C formatter fixtures decode identically at coordinate and integer boundaries", () => {
  assert.equal(golden.length, 6);
  assert.deepEqual(parsePoseFrame(golden[0]), pose());
  assert.deepEqual(parseCaptureFrame(golden[1]), capture());
  const rejected = parseCaptureFrame(golden[2]);
  assert.equal(rejected.accepted, 0); assert.equal(rejected.reason, 2);
  assert.equal(rejected.x_mm, 0); assert.equal(rejected.pose_age_ms, 999);
  const limits = parsePoseFrame(golden[3]);
  assert.equal(limits.boot_id, 0xffffffff); assert.equal(limits.time_ms, 0xffffffff);
  assert.equal(limits.x_mm, -1000000000); assert.equal(limits.y_mm, 1000000000);
  assert.equal(limits.heading_mdeg, -180000);
  const captureLimits = parseCaptureFrame(golden[4]);
  assert.equal(captureLimits.session, 0xffffffff); assert.equal(captureLimits.pose_age_ms, 150);
  assert.equal(captureLimits.heading_mdeg, 180000);
  const unavailable = parsePoseFrame(golden[5]);
  assert.equal(unavailable.valid, 0); assert.equal(unavailable.boot_id, 0);
  assert.equal(unavailable.wheel_diameter_um, 0);
});

test("wire domains reject negative unsigned values, bad geometry and invalid accepted events", () => {
  const badPose = poseFields(pose()); badPose[1] = "-0";
  assert.equal(parsePoseFrame(wire(badPose)), null);
  for (const change of [{ valid: 2 }, { boot_id: 0 }, { frame_seq: 0 }, { x_mm: 1000000001 },
    { heading_mdeg: 180001 }, { wheel_diameter_um: 0 }, { track_um: 3000001 }]) {
    assert.equal(parsePoseFrame(wire(poseFields(pose(change)))), null);
  }
  for (const change of [{ session: 0 }, { accepted: 2 }, { reason: 1 }, { pose_age_ms: 151 },
    { boot_id: 0 }, { frame_seq: 0 }, { x_mm: -1000000001 }]) {
    assert.equal(parseCaptureFrame(wire(captureFields(capture(change)))), null);
  }
  assert.ok(parseCaptureFrame(wire(captureFields(capture({ pose_age_ms: 150 })))));
  const long = poseFields(pose()); long[1] = "0".repeat(192) + "91";
  assert.equal(parsePoseFrame(wire(long)), null);
  assert.ok(parseCaptureFrame(wire(captureFields(capture({ accepted: 0, reason: 2, x_mm: 0, y_mm: 0, heading_mdeg: 0, pose_age_ms: 999 })))));
  assert.equal(parseCaptureFrame(wire(captureFields(capture({ accepted: 0, reason: 2 })))), null);
});

test("pose freshness includes source age and duplicate frames never renew the deadline", () => {
  const state = new NavigationRecorder();
  assert.equal(state.acceptPose(pose(), 100, 400).kind, "fresh");
  assert.equal(state.fresh(199), true);
  assert.equal(state.acceptPose(pose(), 180, 0).kind, "same");
  assert.equal(state.fresh(200), false);
  assert.equal(state.enable(200), true, "recording may arm from a bounded held pose without granting live-pose freshness");
  state.acceptPose(pose({ seq: 11, time_ms: 1010 }), 210, 0);
  assert.equal(state.enable(210), true);
  assert.equal(state.tick(210 + POSE_MAX_AGE_MS), false);
  assert.equal(state.fresh(210 + POSE_MAX_AGE_MS), false);
  assert.equal(state.tick(210 + RECORDING_MAX_AGE_MS), true);
  assert.equal(state.recording, false);
});

test("recording defaults off, ignores retained events and captures the event's frozen coordinates", () => {
  const state = new NavigationRecorder();
  state.acceptPose(pose(), 0);
  assert.equal(state.acceptCapture(capture(), 0).kind, "baseline");
  assert.equal(state.enable(5), true);
  state.acceptPose(pose({ seq: 12, time_ms: 1020, x_mm: 9000 }), 10);
  const result = state.acceptCapture(capture({ seq: 2, pose_seq: 11, pose_ms: 1010, x_mm: 1700 }), 20);
  assert.equal(result.kind, "point");
  assert.deepEqual(result.point, { x: 1.7, y: -2 });
  assert.equal(state.acceptCapture(capture({ seq: 2, x_mm: 1700 }), 21).kind, "replay");
  assert.equal(state.pose.x_mm, 9000);
});

test("the recording barrier rejects delayed equal or older pose samples and needs both fields strictly newer", () => {
  const state = new NavigationRecorder();
  state.acceptPose(pose(), 0); state.enable(0);
  assert.equal(state.acceptCapture(capture({ pose_seq: 9, pose_ms: 990 }), 1).kind, "late");
  assert.equal(state.acceptCapture(capture({ seq: 2, pose_seq: 10, pose_ms: 1000 }), 2).kind, "late");
  assert.equal(state.acceptCapture(capture({ seq: 3, pose_seq: 11, pose_ms: 1000 }), 3).kind, "late");
  assert.equal(state.acceptCapture(capture({ seq: 4, pose_seq: 10, pose_ms: 1010 }), 4).kind, "late");
  assert.equal(state.recording, true);
  assert.equal(state.acceptCapture(capture({ seq: 5, pose_seq: 11, pose_ms: 1010 }), 5).kind, "point");
  assert.equal(state.acceptCapture(capture({ seq: 2, pose_seq: 10, pose_ms: 1000 }), 6).kind, "replay");
});

test("session, origin, source and disconnection changes revoke capture without automatic reenabling", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0); state.acceptCapture(capture(), 0); state.enable(0);
  assert.equal(state.acceptCapture(capture({ session: 72 }), 10).kind, "session");
  assert.equal(state.recording, false);
  assert.equal(state.acceptCapture(capture({ session: 71, seq: 99 }), 11).kind, "replay");
  state.enable(12);
  assert.equal(state.acceptPose(pose({ frame_seq: 2, seq: 1, time_ms: 10 }), 15).kind, "frame");
  assert.equal(state.recording, false);
  assert.equal(state.acceptPose(pose({ seq: 200 }), 16).kind, "replay");
  state.enable(17);
  assert.equal(state.acceptPose(pose({ frame_seq: 2, seq: 2, time_ms: 20 }), 20, 0, "wifi").kind, "source");
  assert.equal(state.recording, false); state.enable(21);
  assert.equal(state.disconnect(), true);
  assert.equal(state.fresh(22), false);
  state.acceptPose(pose({ frame_seq: 2, seq: 3, time_ms: 30 }), 25, 0, "wifi");
  assert.equal(state.fresh(25), true); assert.equal(state.recording, false);
});

test("invalid or expired current pose blocks accepted capture and unknown startup frames can recover", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0); state.enable(0);
  assert.equal(state.acceptCapture(capture(), 5000).kind, "stale");
  state.acceptPose(pose({ seq: 11, time_ms: 1010, valid: 0 }), 5001);
  assert.equal(state.enable(5001), false);
  state.acceptPose(pose({ valid: 0, boot_id: 0, frame_seq: 0, wheel_diameter_um: 0, track_um: 0 }), 5002);
  assert.equal(state.fresh(5002), false);
  state.acceptPose(pose({ seq: 12, time_ms: 1020 }), 5003);
  assert.equal(state.fresh(5003), true);
  assert.equal(state.enable(5003), true);
});

test("rejected X events explain the reason and never produce route coordinates", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0); state.enable(0);
  const result = state.acceptCapture(capture({ accepted: 0, reason: 2, x_mm: 0, y_mm: 0, heading_mdeg: 0, pose_age_ms: 900 }), 1);
  assert.equal(result.kind, "rejected"); assert.match(result.message, /vencida/);
  assert.equal(result.point, undefined);
});

test("combined batches validate age and distinguish consumed history eviction from lost events", () => {
  const state = new NavigationRecorder();
  const batch = { pose: wire(poseFields(pose())), pose_age_ms: 50, events: [wire(captureFields(capture()))], dropped: 0 };
  state.acceptNavigation(batch, 0); assert.equal(state.enable(0), true);
  const later = { ...batch, pose: wire(poseFields(pose({ seq: 11, time_ms: 1010 }))) };
  let result = state.acceptNavigation({ ...later, events: [wire(captureFields(capture({ seq: 2, pose_seq: 11, pose_ms: 1010 })))] }, 100);
  assert.equal(result.events[0].kind, "point");
  assert.equal(state.acceptCapture(capture({ seq: 2 }), 101).kind, "replay");
  result = state.acceptNavigation({ ...later, dropped: 1, events: [wire(captureFields(capture({ seq: 3, pose_seq: 11, pose_ms: 1010 })))] }, 120);
  assert.equal(result.pausedForDrop, false); assert.equal(result.events[0].kind, "point");
  result = state.acceptNavigation({ ...batch, dropped: 2, events: [wire(captureFields(capture({ seq: 6 })))] }, 125);
  assert.equal(result.pausedForDrop, true); assert.equal(result.events[0].kind, "gap");
  state.enable(130);
  state.acceptNavigation({ pose: "bad", pose_age_ms: 0, events: [wire(captureFields(capture({ seq: 7 })))] }, 140);
  assert.equal(state.recording, true, "an isolated malformed P1 does not revoke the bounded recording switch");
  assert.equal(state.acceptNavigation({ pose: null, events: [], dropped: 1 }, 150).pose.kind, "disconnected");
});

test("more than eight continuously received X events keep recording through history eviction", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0); state.enable(0);
  for (let seq = 1; seq <= 20; seq++) {
    const result = state.acceptNavigation({ pose: pose({ seq: 10 + seq, time_ms: 1000 + seq }), pose_age_ms: 0,
      events: [capture({ seq, pose_seq: 10 + seq, pose_ms: 1000 + seq })], dropped: Math.max(0, seq - 8) }, seq, { source: "usb" });
    assert.equal(result.events[0].kind, "point");
    assert.equal(state.recording, true);
  }
  assert.equal(state.acceptCapture(capture({ seq: 23, pose_seq: 30, pose_ms: 1020 }), 25).kind, "gap");
  assert.equal(state.recording, false);
});

test("sequence and time rollover remain monotonic and event memory stays bounded", () => {
  const state = new NavigationRecorder();
  state.acceptPose(pose({ seq: 0xffffffff, time_ms: 0xfffffff0 }), 0); state.enable(0);
  assert.equal(state.acceptPose(pose({ seq: 0, time_ms: 0 }), 10).kind, "fresh");
  assert.equal(state.acceptCapture(capture({ seq: 0xffffffff, pose_seq: 0, pose_ms: 0 }), 20).kind, "point");
  assert.equal(state.acceptCapture(capture({ seq: 0, pose_seq: 0, pose_ms: 0 }), 21).kind, "point");
  state.pause();
  for (let index = 1; index < 300; index++) state.acceptCapture(capture({ seq: index }), 25);
  assert.equal(state.seen.length, 128);
  assert.equal(state.acceptCapture(capture({ seq: 1 }), 26).kind, "replay");
});

test("USB drop counters do not invalidate pose freshness and only new losses pause capture", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0); state.enable(0);
  assert.equal(state.acceptDrops(0).pausedForDrop, false);
  assert.equal(state.fresh(100), true); assert.equal(state.recording, true);
  assert.equal(state.acceptDrops(1).pausedForDrop, true);
  assert.equal(state.fresh(100), true); assert.equal(state.recording, false);
  state.enable(101);
  assert.equal(state.acceptDrops(1).pausedForDrop, false);
  assert.equal(state.recording, true);
  assert.equal(state.acceptDrops(-1).kind, "invalid");
  assert.equal(state.fresh(101), true);
});

test("500–800 ms radio delivery can arm and keep observational recording while live pose stays expired", () => {
  for (const age of [500, 650, 800]) {
    const state = new NavigationRecorder(), options = { source: "espnow", deliveryAgeMs: age - 150 };
    state.acceptNavigation({ pose: pose(), pose_age_ms: 150, events: [], dropped: 0 }, 0, options);
    assert.equal(state.fresh(0), false); assert.equal(state.currentPose(0), null);
    assert.deepEqual(state.currentRecordingPose(0), pose()); assert.equal(state.enable(0), true);
    const result = state.acceptNavigation({ pose: pose({ seq: 11, time_ms: 1150 }), pose_age_ms: 150,
      events: [wire(captureFields(capture({ pose_seq: 11, pose_ms: 1150, pose_age_ms: 150 })))], dropped: 0 }, 150, options);
    assert.equal(result.pose.kind, "stale"); assert.equal(result.events[0].kind, "point");
    assert.equal(state.recording, true); assert.equal(state.fresh(150), false);
    assert.equal(state.tick(900), false); assert.equal(state.recording, true);
  }
});

test("recording expires at five source-aged seconds and neither duplicate nor delayed recovery resumes it", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0, 800, "espnow"); state.enable(0);
  assert.equal(state.tick(4199), false); assert.equal(state.tick(4200), true);
  assert.equal(state.acceptPose(pose(), 4201, 0, "espnow").kind, "stale");
  assert.equal(state.enable(4201), false); assert.equal(state.recording, false);
  state.acceptPose(pose({ seq: 11, time_ms: 1150 }), 4202, 800, "espnow");
  assert.equal(state.recordingLive(4202), true); assert.equal(state.recording, false);
  assert.equal(state.acceptCapture(capture({ pose_seq: 11, pose_ms: 1150 }), 4202).kind, "baseline");
  assert.equal(state.enable(4203), true);
  assert.equal(state.acceptCapture(capture({ seq: 2, pose_seq: 11, pose_ms: 1150 }), 4203).kind, "late");
});

test("old deferred event history cannot become a new point merely because current P1 is recent", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0); state.enable(0);
  state.acceptPose(pose({ seq: 100, time_ms: 10000 }), 10, 800);
  const result = state.acceptCapture(capture({ pose_seq: 11, pose_ms: 1010 }), 20);
  assert.equal(result.kind, "stale"); assert.equal(state.recording, false);
  assert.equal(state.acceptCapture(capture(), 21).kind, "replay");
  const delivery = new NavigationRecorder(); delivery.acceptPose(pose(), 0); delivery.enable(0);
  assert.equal(delivery.acceptCapture(capture({ pose_seq: 11, pose_ms: 1010 }), 10, 5000).kind, "stale");
  assert.equal(delivery.recording, false);
});

test("increasing W1 event sequences cannot insert waypoints in decreasing source-pose order", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0); state.enable(0);
  state.acceptPose(pose({ seq: 15, time_ms: 1500 }), 10, 800);
  assert.equal(state.acceptCapture(capture({ pose_seq: 13, pose_ms: 1300 }), 20).kind, "point");
  assert.equal(state.acceptCapture(capture({ seq: 2, pose_seq: 12, pose_ms: 1200 }), 21).kind, "late");
  assert.equal(state.acceptCapture(capture({ seq: 3, pose_seq: 14, pose_ms: 1400 }), 22).kind, "point");
  assert.equal(state.recording, true);
});

test("isolated corrupt P1 does not renew or stop recording, while valid invalid-pose/geometry reports pause it", () => {
  const state = new NavigationRecorder(); state.acceptPose(pose(), 0, 800); state.enable(0);
  assert.equal(state.acceptNavigation({ pose: "bad CRC", pose_age_ms: 0, events: [] }, 3000, { source: "usb" }).pose.kind, "invalid");
  assert.equal(state.recording, true); assert.equal(state.tick(4200), true);
  state.acceptPose(pose({ seq: 11, time_ms: 1150 }), 4300, 800); state.enable(4300);
  state.acceptPose(pose({ seq: 12, time_ms: 1300, valid: 0 }), 4400, 800);
  assert.equal(state.recording, false); assert.equal(state.enable(4400), false);
  state.acceptPose(pose({ seq: 13, time_ms: 1450 }), 4500, 800); state.enable(4500);
  state.acceptPose(pose({ seq: 14, time_ms: 1600, wheel_diameter_um: 70000 }), 4600, 800);
  assert.equal(state.recording, false);
});
