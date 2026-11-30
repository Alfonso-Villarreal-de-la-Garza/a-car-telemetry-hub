import test from "node:test";
import assert from "node:assert/strict";
import { LidarPoseHistory, LIDAR_POSE_HISTORY_SAMPLES } from "../public/lidar-pose-history.js";
import { LiveLidarMap, parseLidarMap, serializeLidarMap, validateLidarMap } from "../public/lidar-map.js";

const mount = { x_m: 0, y_m: 0, yaw_deg_ccw: 0, confirmed: true };
const pose = (seq, time, extra = {}) => ({ boot_id: 42, frame_seq: 1, seq, time_ms: time >>> 0, valid: 1,
  x_mm: 0, y_mm: 0, heading_mdeg: 0, wheel_diameter_um: 68000, track_um: 200000, ...extra });
const scan = (seq = 1, time = 1050, extra = {}) => ({ boot_id: 42, probe: 1, seq, time_ms: time >>> 0,
  duration_ms: 100, distances: [4000, ...Array(179).fill(0)], ...extra });
function modelAt(first = pose(1, 1000), mapMount = mount) {
  const model = new LiveLidarMap(); model.setPose(first, 0); model.create(first, { name: "Timed test", mount: mapMount }, 0); return model;
}
function history(first = pose(1, 1000), last = pose(2, 1100)) {
  const result = new LidarPoseHistory(); result.add(first, 0); result.add(last, 110); return result;
}

test("L2 uses bracketing P1 at the midpoint rather than the latest pose", () => {
  const model = modelAt();
  model.setPose(pose(2, 1100, { x_mm: 20, heading_mdeg: 1000 }), 110);
  const result = model.ingestScan(scan(), 120);
  assert.equal(result.kind, "integrated");
  const expectedAngle = -.5 * Math.PI / 180, point = model.snapshot(120).points[0];
  assert.ok(Math.abs(point.x - (.010 + Math.cos(expectedAngle))) < 1e-10);
  assert.ok(Math.abs(point.y - Math.sin(expectedAngle)) < 1e-10);
  assert.equal(result.timing.translation_mm, 20); assert.equal(result.timing.rotation_mdeg, 1000);
  assert.equal(result.bracket.before_ms, 1000); assert.equal(result.bracket.after_ms, 1100);
  assert.equal(model.snapshot(120).scanAgeMs, 50, "known half-revolution age is counted once");
});

test("one pending L2 waits for a future pose, retries on P1 and retains original age", () => {
  const model = modelAt();
  assert.equal(model.ingestScan(scan(), 120).kind, "pending");
  assert.equal(model.snapshot(130).map.scan_count, 0);
  assert.equal(model.ingestScan(scan(), 140).kind, "pending");
  const update = model.setPose(pose(2, 1100, { x_mm: 20 }), 150);
  assert.equal(update.mapping.kind, "integrated");
  assert.equal(model.snapshot(150).map.scan_count, 1);
  assert.equal(model.snapshot(150).scanAgeMs, 80);
  assert.equal(model.pendingScan, null);
});

test("a pending duplicate cannot extend expiry and an expired scan cannot be requeued", () => {
  const model = modelAt(); model.ingestScan(scan(), 120);
  model.ingestScan(scan(), 400);
  model.setPose(pose(2, 1100), 600);
  assert.equal(model.snapshot(600).map.scan_count, 0); assert.equal(model.pendingScan, null);
  assert.equal(model.ingestScan(scan(), 610).kind, "ignored");
  assert.equal(model.snapshot(610).map.scan_count, 0);
  const backwards = modelAt(); backwards.ingestScan(scan(), 120);
  backwards.snapshot(119);
  assert.equal(backwards.pendingScan, null, "backwards host time cannot keep a pending acquisition alive");
  assert.equal(backwards.ingestScan(scan(), 130).kind, "ignored");
});

test("pending storage replaces only with the latest new scan and retires older probes", () => {
  const model = modelAt(); model.ingestScan(scan(), 120);
  assert.equal(model.ingestScan(scan(2, 1100), 160).kind, "pending");
  assert.equal(model.pendingScan.scan.seq, 2);
  assert.equal(model.ingestScan(scan(), 170).kind, "ignored");
  assert.equal(model.ingestScan(scan(1, 1100, { probe: 2 }), 180).kind, "pending");
  assert.equal(model.ingestScan(scan(3, 1150), 190).kind, "ignored");
  model.setPose(pose(2, 1200), 210);
  assert.equal(model.snapshot(210).map.scan_count, 1);
  assert.equal(model.map.metadata.last_scan.probe, 2);
});

test("L2 never extrapolates and rejects gaps, stale poses and unknown return geometry", () => {
  const earlier = modelAt(pose(1, 1100));
  assert.match(earlier.ingestScan(scan(), 100).reason, /anterior/);
  const gapped = modelAt(); gapped.setPose(pose(2, 1400), 400);
  assert.match(gapped.ingestScan(scan(1, 1200), 410).reason, /250 ms/);
  const stale = modelAt(); stale.setPose(pose(2, 1100), 110);
  assert.match(stale.ingestScan(scan(), 700).reason, /recientes/);
  for (const distances of [Array(180).fill(0), Array(180).fill(50000)]) {
    const empty = modelAt(); empty.setPose(pose(2, 1100), 110);
    assert.match(empty.ingestScan(scan(1, 1050, { distances }), 120).reason, /retornos/);
    assert.equal(empty.snapshot(120).map.scan_count, 0);
  }
});

test("motion gates count travel within the scan, including out-and-back motion", () => {
  for (const end of [{ x_mm: 31 }, { heading_mdeg: 3001 }]) {
    const model = modelAt(); model.setPose(pose(2, 1100, end), 110);
    assert.match(model.ingestScan(scan(), 120).reason, /Movimiento excesivo/);
    assert.equal(model.snapshot(120).map.scan_count, 0);
  }
  const loop = modelAt(); loop.setPose(pose(2, 1050, { x_mm: 20 }), 60); loop.setPose(pose(3, 1100), 110);
  assert.match(loop.ingestScan(scan(), 120).reason, /Movimiento excesivo/);
  assert.equal(loop.snapshot(120).map.scan_count, 0);
});

test("range-aware distortion rejects far returns and mounting lever arms even below 3 degrees", () => {
  const make = (range, offset = 0) => {
    const model = modelAt(pose(1, 1000), { ...mount, x_m: offset });
    model.setPose(pose(2, 1100, { heading_mdeg: 2000 }), 110);
    return model.ingestScan(scan(1, 1050, { distances: [range, ...Array(179).fill(0)] }), 120);
  };
  assert.equal(make(4000).kind, "integrated", "one-metre feature within 50-mm estimated warp budget");
  assert.match(make(48000).reason, /Movimiento excesivo/, "12-metre feature exceeds warp budget");
  assert.match(make(4000, 2).reason, /Movimiento excesivo/, "sensor offset increases angular lever arm");
});

test("shortest-angle interpolation and interval bracketing survive STM32 time wrap", () => {
  const start = 0xfffffff0, end = (start + 100) >>> 0, middle = (start + 50) >>> 0;
  const h = history(pose(1, start, { heading_mdeg: 179000 }), pose(2, end, { heading_mdeg: -179000, x_mm: 20 }));
  const result = h.resolve(scan(1, middle), 120, { maximumRangeM: .5 });
  assert.equal(result.kind, "ready"); assert.equal(result.pose.heading_mdeg, -180000); assert.equal(result.pose.x_mm, 10);
  assert.equal(result.motion.rotation_mdeg, 2000); assert.equal(result.motion.start_ms, start); assert.equal(result.motion.end_ms, end);
});

test("history is bounded, duplicates do not renew source ages, and contradictory instants are discarded", () => {
  const h = new LidarPoseHistory();
  for (let i = 1; i <= 100; i++) h.add(pose(i, 1000 + i * 10), i * 10);
  assert.equal(h.samples.length, LIDAR_POSE_HISTORY_SAMPLES);
  const before = h.samples.at(-1).observedAt;
  assert.equal(h.add(pose(101, 2000), 2000).kind, "same");
  assert.equal(h.samples.at(-1).observedAt, before);
  assert.equal(h.resolve(scan(1, 1950), 2000, { maximumRangeM: 1 }).kind, "rejected");
  assert.equal(h.add(pose(102, 2000, { x_mm: 1 }), 2010).kind, "conflict");
  assert.equal(h.samples.length, 0);
});

test("invalid pose, source/reference changes, disconnect and reset discard pending temporal witnesses", () => {
  for (const change of [
    m => m.setPose(null, 130),
    m => m.setPose(pose(2, 1100, { frame_seq: 2 }), 130),
    m => m.setPose(pose(2, 1100, { track_um: 210000 }), 130),
    m => m.setPose(pose(2, 1100), 130, { source: "espnow" }),
    m => m.clearConnection(),
    m => m.resetView(null, 130),
  ]) {
    const model = modelAt(); model.ingestScan(scan(), 120); change(model);
    assert.equal(model.pendingScan, null); assert.equal(model.snapshot(140).map.scan_count, 0);
  }
  const model = modelAt(); model.ingestScan(scan(), 120);
  model.setPose(pose(2, 1100, { frame_seq: 2 }), 130);
  assert.equal(model.setPose(pose(3, 1200), 140).kind, "replay");
  assert.equal(model.poseHistory.samples.every(s => s.pose.frame_seq === 2), true);
  assert.equal(model.snapshot(140).state, "ready");
});

test("L2 timing identity and limits survive map export/import; old L1 maps remain compatible", () => {
  const model = modelAt();
  for (let i = 0; i < 3; i++) {
    if (i) model.setPose(pose(2 * i + 1, 1000 + 200 * i), 200 * i + 10);
    model.setPose(pose(2 * i + 2, 1100 + 200 * i), 200 * i + 110);
    assert.equal(model.ingestScan(scan(i + 1, 1050 + 200 * i), 200 * i + 120).kind, "integrated");
  }
  model.stop(); const exported = model.exportMap(), loaded = parseLidarMap(serializeLidarMap(exported));
  assert.equal(loaded.metadata.first_scan.duration_ms, 100); assert.equal(loaded.metadata.last_scan.duration_ms, 100);
  assert.equal(loaded.metadata.timing.timed_scan_count, 3); assert.equal(loaded.metadata.timing.maximum_estimated_warp_mm, 50);
  assert.equal(loaded.metadata.timing.compensation, "none_motion_gate");
  assert.equal(loaded.metadata.source, "L2_180_nearest_return_sectors_2deg");
  const missing = structuredClone(exported); delete missing.metadata.timing;
  assert.throws(() => validateLidarMap(missing), /metadatos/);
  const changed = structuredClone(exported); changed.metadata.timing.maximum_estimated_warp_mm = 100;
  assert.throws(() => validateLidarMap(changed), /temporales/);
  delete missing.metadata.first_scan.duration_ms; delete missing.metadata.last_scan.duration_ms;
  assert.equal(validateLidarMap(missing).metadata.source, "L1_180_nearest_return_sectors_2deg");
  assert.equal(Object.hasOwn(validateLidarMap(missing).metadata, "timing"), false);
});

test("legacy L1 integration explicitly states its static-reference timing limitation", () => {
  const model = modelAt(), legacy = scan(1, 1000); delete legacy.duration_ms;
  assert.equal(model.ingestScan(legacy, 0).kind, "integrated");
  assert.match(model.snapshot(0).status, /L1: tiempo de cierre; referencia estática/);
});
