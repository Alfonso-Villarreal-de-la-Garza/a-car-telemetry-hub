import assert from "node:assert/strict";
import test from "node:test";
import { LiveLidarMap, lidarMapPointToView, parseLidarMap, serializeLidarMap, validateLidarMap, MAP_MAX_FILE_BYTES } from "../public/lidar-map.js";

const mount = { x_m: 0, y_m: 0, yaw_deg_ccw: 0, confirmed: true };
const pose = (seq = 1, extra = {}) => ({ boot_id: 42, frame_seq: 1, seq, time_ms: 1000 + (seq - 1) * 200,
  valid: 1, x_mm: 0, y_mm: 0, heading_mdeg: 0, wheel_diameter_um: 68000, track_um: 200000, ...extra });
const scan = (seq = 1, extra = {}) => ({ boot_id: 42, probe: 1, seq, time_ms: 1000 + (seq - 1) * 200,
  distances: [4000, ...Array(179).fill(0)], ...extra });
const setup = (origin = pose(), settings = {}) => {
  const model = new LiveLidarMap(); model.setPose(origin, 0); model.create(origin, { name: "Zona A", mount, ...settings }, 0); return model;
};
function build(model = setup(), { count = 3, start = 1, nowStart = 0, scanOptions = {}, poseOptions = {} } = {}) {
  for (let index = 0; index < count; index++) {
    const seq = start + index, now = nowStart + index * 200;
    model.setPose(pose(seq, poseOptions), now);
    assert.equal(model.ingestScan(scan(seq, scanOptions), now).kind, "integrated");
  }
  model.stop(); return model;
}
const indexFor = (grid, x, y) => Math.floor((y - grid.origin_m[1]) / grid.resolution_m) * grid.width + Math.floor((x - grid.origin_m[0]) / grid.resolution_m);

test("P1 X/Y start at the first observed pose; reset is a display translation and rotation", () => {
  const model = new LiveLidarMap();
  model.setPose(pose(1, { x_mm: 1000, y_mm: 2000, heading_mdeg: 90000 }), 0);
  assert.deepEqual(model.snapshot(0).displayPose, { x: 0, y: 0, heading_deg: 0 });
  model.setPose(pose(2, { x_mm: 1000, y_mm: 3000, heading_mdeg: 180000 }), 200);
  assert.equal(model.snapshot(200).displayPose.x, 1);
  assert.equal(model.snapshot(200).displayPose.y, 0);
  assert.equal(model.snapshot(200).displayPose.heading_deg, 90);
  model.resetView(null, 200);
  assert.deepEqual(model.snapshot(200).displayPose, { x: 0, y: 0, heading_deg: 0 });
  model.setPose(pose(3, { x_mm: 0, y_mm: 3000, heading_mdeg: 180000 }), 400);
  assert.equal(model.snapshot(400).displayPose.x, 1);
  assert.equal(model.snapshot(400).displayPose.y, 0);
});

test("zero returns leave all cells unknown; they do not count as useful scans", () => {
  const model = setup();
  assert.equal(model.ingestScan(scan(1, { distances: Array(180).fill(0) }), 0).kind, "rejected");
  const view = model.snapshot(0);
  assert.equal(view.map.scan_count, 0); assert.equal(new Set(view.map.grid.data).size, 1);
  assert.equal(view.map.grid.data[0], -1);
  assert.throws(() => model.exportMap(), /tres escaneos/);
});

test("creating a map preserves the X/Y zero established before creation", () => {
  const model = new LiveLidarMap();
  model.setPose(pose(1, { x_mm: 1000, y_mm: 2000 }), 0);
  model.setPose(pose(2, { x_mm: 2000, y_mm: 2000 }), 200);
  model.create(pose(2, { x_mm: 2000, y_mm: 2000 }), { mount }, 200);
  assert.deepEqual(model.snapshot(200).pose, { x: 0, y: 0, heading_deg: 0 });
  assert.deepEqual(model.snapshot(200).displayPose, { x: 1, y: 0, heading_deg: 0 });
  assert.deepEqual(model.snapshot(200).viewReference, { x: -1, y: 0, heading_deg: 0 });
});

test("a hit marks only its endpoint occupied, traversed ray free, and gaps unknown", () => {
  const model = build(), grid = model.snapshot(400).map.grid;
  const x = Math.cos(Math.PI / 180), y = -Math.sin(Math.PI / 180);
  assert.equal(grid.data[indexFor(grid, x, y)], 100);
  assert.equal(grid.data[indexFor(grid, .2, 0)], 0);
  assert.equal(grid.data[indexFor(grid, .5, .5)], -1);
});

test("LiDAR clockwise sectors map to base +X forward and −Y right", () => {
  const model = setup();
  const ranges = Array(180).fill(0); ranges[0] = 4000; ranges[45] = 4000;
  model.ingestScan(scan(1, { distances: ranges }), 0);
  const [forward, right] = model.snapshot(0).points;
  assert.ok(forward.x > .99 && forward.y < 0);
  assert.ok(Math.abs(right.x) < .02 && right.y < -.99);
});

test("mount offset/yaw apply before vehicle yaw and P1 +90 degrees turns forward to map +Y", () => {
  const model = setup(pose(), { mount: { x_m: .2, y_m: .1, yaw_deg_ccw: 90, confirmed: true } });
  model.setPose(pose(2, { x_mm: 1000, y_mm: 2000, heading_mdeg: 90000 }), 200);
  model.ingestScan(scan(2), 200);
  const point = model.snapshot(200).points[0], angle = Math.PI / 180;
  assert.ok(Math.abs(point.x - (1 - .1 - Math.cos(angle))) < 1e-9);
  assert.ok(Math.abs(point.y - (2 + .2 + Math.sin(angle))) < 1e-9);
});

test("build accepts only new complete coherent scans and does not count duplicates or old probes", () => {
  const model = setup();
  assert.equal(model.ingestScan(scan(1), 0).kind, "integrated");
  assert.equal(model.ingestScan(scan(1), 100).kind, "ignored");
  model.setPose(pose(2), 200);
  assert.equal(model.ingestScan(scan(2, { probe: 2 }), 200).kind, "integrated");
  assert.equal(model.ingestScan(scan(3, { probe: 1, time_ms: 1200 }), 200).kind, "ignored");
  model.setPose(pose(3), 400);
  assert.equal(model.ingestScan(scan(3, { probe: 2 }), 400).kind, "integrated");
  model.stop(); assert.equal(model.exportMap().metadata.scan_count, 3);
});

test("scan/pose source, STM time, transport age and pose age must all be coherent", () => {
  const cases = [
    [scan(1, { boot_id: 43 }), 0, {}, /referencias/],
    [scan(1, { time_ms: 1251 }), 0, {}, /250 ms/],
    [scan(1), 0, { source: "wifi" }, /referencias/],
    [scan(1), 0, { ageMs: 500 }, /recientes/],
    [scan(1), 500, {}, /recientes/],
  ];
  for (const [input, now, options, expected] of cases) {
    const model = setup(), before = [...model.snapshot(0).map.grid.data];
    const result = model.ingestScan(input, now, options);
    assert.equal(result.kind, "rejected"); assert.match(result.reason, expected);
    assert.deepEqual(model.snapshot(now).map.grid.data, before); assert.equal(model.snapshot(now).map.scan_count, 0);
  }
});

test("wraparound STM timestamps are compared with signed modular differences", () => {
  const model = setup(pose(1, { time_ms: 0xfffffff0 }));
  assert.equal(model.ingestScan(scan(1, { time_ms: 24 }), 0).kind, "integrated");
});

test("null or invalid P1 pauses a draft without renewing freshness and a new same-frame P1 resumes it", () => {
  for (const invalid of [null, pose(2, { valid: 0 })]) {
    const model = setup(); model.ingestScan(scan(1), 0);
    const grid = model.snapshot(0).map.grid;
    model.setPose(invalid, 100);
    assert.equal(model.snapshot(100).poseFresh, false);
    assert.equal(model.snapshot(100).state, "building");
    assert.equal(model.snapshot(100).map.scan_count, 1);
    assert.notEqual(model.ingestScan(scan(2), 100).kind, "integrated");
    assert.deepEqual(model.snapshot(100).map.grid, grid);
    assert.throws(() => model.create(pose(), { mount }, 100), /posición nueva/);
    model.setPose(pose(), 110);
    assert.equal(model.snapshot(110).poseFresh, false, "Repeating the old pose cannot release the pause");
    model.setPose(pose(3), 200, { ageMs: 500 });
    assert.notEqual(model.ingestScan(scan(3), 200).kind, "integrated", "A stale new P1 cannot resume the draft");
    model.setPose(pose(4), 300);
    assert.equal(model.ingestScan(scan(4), 300).kind, "integrated");
    assert.equal(model.snapshot(300).state, "building");
    assert.equal(model.snapshot(300).map.scan_count, 2);
  }
});

test("a paused draft cannot bridge disconnection or source, boot, frame and geometry changes", () => {
  for (const [next, options] of [[pose(3), { source: "wifi" }], [pose(3, { boot_id: 77 }), {}],
    [pose(3, { frame_seq: 2 }), {}], [pose(3, { track_um: 210000 }), {}]]) {
    const model = setup(); model.ingestScan(scan(1), 0); model.setPose(null, 100);
    model.setPose(next, 200, options);
    assert.equal(model.snapshot(200).state, "ready"); assert.equal(model.snapshot(200).aligned, false);
    assert.equal(model.ingestScan(scan(3, { boot_id: next.boot_id }), 200, options).kind, "ignored");
    assert.equal(model.snapshot(200).map.scan_count, 1);
  }
  const disconnected = setup(); disconnected.setPose(null, 100); disconnected.clearConnection();
  disconnected.setPose(pose(2), 200);
  assert.equal(disconnected.snapshot(200).state, "ready");
  assert.equal(disconnected.snapshot(200).aligned, false);
  assert.equal(disconnected.ingestScan(scan(2), 200).kind, "ignored");
  const source = setup(); source.setPose(null, 100, { source: "wifi" });
  assert.equal(source.snapshot(100).state, "ready", "An absent pose from another transport is not a transient pause");
});

test("duplicate P1, view reset and snapshots never renew freshness or five-second hold", () => {
  const model = build();
  model.setComparing(true, 400); model.setPose(pose(4), 600); model.ingestScan(scan(4), 600);
  const oldGrid = model.exportMap();
  model.setPose(pose(4), 4500, { ageMs: 3900 }); model.resetView(null, 4500);
  assert.equal(model.snapshot(4500).poseFresh, false); assert.equal(model.snapshot(4500).points.length, 1);
  assert.equal(model.snapshot(5600).points.length, 0); assert.equal(model.snapshot(5600).displayPose, null);
  assert.deepEqual(model.exportMap(), oldGrid);
  assert.throws(() => model.resetView(null, 5600), /cinco segundos/);
});

test("comparison is immutable and unknown points are separate from mismatches", () => {
  const model = build(), frozen = serializeLidarMap(model.exportMap());
  model.setComparing(true, 400); model.setPose(pose(4), 600);
  assert.equal(model.ingestScan(scan(4), 600).kind, "compared");
  assert.equal(model.snapshot(600).comparison.support_percent, 100);
  assert.equal(model.snapshot(600).points[0].classification, "match");
  model.setPose(pose(5, { x_mm: 2000, y_mm: 2000 }), 800); model.ingestScan(scan(5), 800);
  const comparison = model.snapshot(800).comparison;
  assert.equal(comparison.known, 0); assert.equal(comparison.coincidence_percent, null);
  assert.equal(comparison.overlap_sufficient, false); assert.equal(model.snapshot(800).points[0].classification, "unknown");
  assert.equal(serializeLidarMap(model.exportMap()), frozen);
});

test("loading same-frame map aligns automatically; new boot requires explicit physical-start alignment", () => {
  const saved = build().exportMap(), model = new LiveLidarMap();
  model.setPose(pose(5), 0); model.loadMap(saved, pose(5), 0);
  assert.equal(model.snapshot(0).aligned, true);
  model.setPose(pose(1, { boot_id: 77, x_mm: 3000, y_mm: 1000, heading_mdeg: 90000 }), 100);
  assert.equal(model.snapshot(100).aligned, false);
  assert.throws(() => model.setComparing(true, 100), /ubica/);
  model.alignAtStart(model.poseRecord, 100);
  assert.deepEqual(model.snapshot(100).pose, { x: 0, y: 0, heading_deg: 0 });
  model.setComparing(true, 100);
  assert.deepEqual(model.exportMap(), saved);
  assert.equal(model.setPose(pose(6), 200).kind, "replay");
  assert.equal(model.snapshot(200).aligned, true);
});

test("source/geometry/frame changes freeze mapping and require renewed alignment", () => {
  for (const [value, options] of [[pose(4), { source: "wifi" }], [pose(4, { track_um: 210000 }), {}], [pose(4, { frame_seq: 2 }), {}]]) {
    const model = build(); model.setComparing(true, 400); const frozen = model.exportMap();
    model.setPose(value, 600, options);
    assert.equal(model.snapshot(600).aligned, false); assert.equal(model.snapshot(600).state, "ready");
    assert.deepEqual(model.exportMap(), frozen);
  }
});

test("disconnect retains immutable map and clears live pose and scan", () => {
  const model = build(), frozen = model.exportMap();
  model.clearConnection(); const view = model.snapshot(1000);
  assert.equal(view.state, "ready"); assert.equal(view.pose, null); assert.equal(view.displayPose, null);
  assert.equal(view.aligned, false); assert.deepEqual(view.points, []); assert.deepEqual(model.exportMap(), frozen);
});

test("failed creation/import is atomic and strict format prevents sensor-only rehearsal confusion", () => {
  const model = build(), original = model.exportMap();
  for (const badMount of [{ ...mount, confirmed: false }, { ...mount, x_m: 3 }, { ...mount, yaw_deg_ccw: NaN }]) {
    assert.throws(() => model.create(pose(3), { mount: badMount }, 400)); assert.deepEqual(model.exportMap(), original);
  }
  for (const badMap of [{ ...original, schema: "acar.offline-lidar-test/v1" },
    { ...original, grid: { ...original.grid, width: 1000000 } },
    { ...original, grid: { ...original.grid, row_order: "y_down" } },
    { ...original, grid: { ...original.grid, data: [100] } },
    { ...original, mount: { ...mount, confirmed: false } },
    { ...original, frame: { ...original.frame, yaw_positive: "clockwise" } }]) {
    assert.throws(() => model.loadMap(badMap, pose(3), 400)); assert.deepEqual(model.exportMap(), original);
  }
  assert.throws(() => parseLidarMap("{")); assert.throws(() => parseLidarMap(" ".repeat(MAP_MAX_FILE_BYTES + 1)), /1 MB/);
  assert.deepEqual(parseLidarMap(serializeLidarMap(original)), validateLidarMap(original));
});

test("snapshot grid is a frozen copy and display transform cannot mutate canonical map", () => {
  const model = build(), snapshot = model.snapshot(400), frozen = model.exportMap();
  assert.throws(() => { snapshot.map.grid.data[0] = 100; }, TypeError);
  model.setPose(pose(4, { x_mm: 1000, y_mm: 2000, heading_mdeg: 90000 }), 600); model.resetView(null, 600);
  const reference = model.snapshot(600).viewReference;
  assert.deepEqual(lidarMapPointToView({ x: 1, y: 2 }, reference), { x: 0, y: 0 });
  assert.deepEqual(model.exportMap(), frozen);
});
