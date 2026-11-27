import assert from 'node:assert/strict';
import test from 'node:test';
import { LidarOdometry } from '../public/lidar-odometry.js';

const makeScan = (seq = 1, { x = 0, y = 0, yaw = 0, noise = 0, angularNoiseDeg = 0, outliers = false, room = 'rectangle', boot = 71, probe = 1, time = seq * 200 } = {}) => {
  const ranges = Array.from({ length: 180 }, (_, index) => {
    const a = yaw - (2 * index + 1 + angularNoiseDeg * Math.sin(index * 1.417 + seq)) * Math.PI / 180, dx = Math.cos(a), dy = Math.sin(a);
    let hits = [];
    if (room === 'circle') return 12000;
    if (room === 'wall') hits = [(3 - x) / dx].filter(t => t > 0);
    else if (room === 'corridor') hits = [(2 - y) / dy, (-2 - y) / dy].filter(t => t > 0);
    else hits = [(3 - x) / dx, (-3 - x) / dx, (2 - y) / dy, (-2 - y) / dy].filter(t => t > 0);
    let r = Math.min(...hits);
    if (r > 12) return 0;
    if (outliers && index % 13 === 0) r = 9;
    if (outliers && index % 17 === 0) return 0;
    return Math.round((r + noise * Math.sin(index * 1.71)) * 4000);
  });
  return { boot_id: boot, probe, seq, time_ms: time >>> 0, distances: ranges };
};
const near = (actual, expected, tolerance) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} vs ${expected} ± ${tolerance}`);

test('initial suitable raw scan establishes zero; identical static observations do not drift', () => {
  const model = new LidarOdometry(), initial = makeScan();
  assert.equal(model.acceptScan(initial, 0).kind, 'reference');
  const reference = model.view(0).reference;
  initial.distances.fill(0);
  for (let seq = 2; seq < 10; seq++) assert.equal(model.acceptScan(makeScan(seq), (seq - 1) * 200).kind, 'tracking');
  const view = model.view(1600);
  near(view.pose.x_m, 0, 1e-8); near(view.pose.y_m, 0, 1e-8); near(view.pose.yaw_deg_ccw, 0, 1e-8);
  assert.deepEqual(view.reference, reference);
  assert.equal(view.fresh, true);
});

test('fixed-reference SE2 separates known translation from simultaneous rotation', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(), 0);
  const result = model.acceptScan(makeScan(2, { x: .22, y: -.11, yaw: 6 * Math.PI / 180 }), 200);
  assert.equal(result.kind, 'tracking', result.reason);
  const { pose, quality } = model.view(200);
  near(pose.x_m, .22, .025); near(pose.y_m, -.11, .025); near(pose.yaw_deg_ccw, 6, .6);
  assert(quality.inlier_ratio > .6); assert(quality.observability_ratio > .025);
});

test('rotation about the sensor does not masquerade as displacement', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(), 0);
  assert.equal(model.acceptScan(makeScan(2, { yaw: -.1 }), 200).kind, 'tracking');
  const pose = model.view(200).pose;
  near(pose.x_m, 0, .02); near(pose.y_m, 0, .02); near(pose.yaw_deg_ccw, -.1 * 180 / Math.PI, .5);
});

test('noise and missing/outlier sectors preserve a bounded local estimate', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(), 0);
  const result = model.acceptScan(makeScan(2, { x: -.17, y: .13, yaw: -.07, noise: .025, outliers: true }), 200);
  assert.equal(result.kind, 'tracking', result.reason);
  const pose = model.view(200).pose;
  near(pose.x_m, -.17, .045); near(pose.y_m, .13, .045); near(pose.yaw_deg_ccw, -.07 * 180 / Math.PI, .9);
});

test('within-sector angular uncertainty is tolerated without claiming sub-bin accuracy', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(1, { angularNoiseDeg: 1, noise: .01 }), 0);
  const result = model.acceptScan(makeScan(2, { x: .2, y: -.1, yaw: .06, angularNoiseDeg: 1, noise: .01, outliers: true }), 200);
  assert.equal(result.kind, 'tracking', result.reason);
  const view = model.view(200);
  near(view.pose.x_m, .2, .05); near(view.pose.y_m, -.1, .05); near(view.pose.yaw_deg_ccw, .06 * 180 / Math.PI, 1);
  assert(view.quality.rmse_m > .002, 'Sector uncertainty should remain visible in the residual');
});

test('motion sweep accepts accurate local fits or explicitly rejects instead of forcing misleading poses', () => {
  let accepted = 0, rejected = 0;
  for (const x of [-.8, -.4, 0, .4, .8]) for (const y of [-.3, 0, .3]) for (const degrees of [-12, 0, 12]) {
    const model = new LidarOdometry(); model.acceptScan(makeScan(), 0);
    const result = model.acceptScan(makeScan(2, { x, y, yaw: degrees * Math.PI / 180 }), 200);
    if (result.kind === 'tracking') {
      accepted++;
      const view = model.view(200);
      assert(Math.hypot(view.pose.x_m - x, view.pose.y_m - y) < .06, JSON.stringify({ x, y, degrees, view }));
      near(view.pose.yaw_deg_ccw, degrees, 1);
      assert(Math.hypot(view.pose.x_m, view.pose.y_m) <= .5);
    } else { rejected++; assert.equal(model.view(200).fresh, false); }
  }
  assert(accepted > 5); assert(rejected > 5);
});

test('single wall, parallel corridor and circular yaw symmetry cannot establish an observable reference', () => {
  for (const room of ['wall', 'corridor', 'circle']) {
    const model = new LidarOdometry(), scan = makeScan(1, { room });
    assert.equal(model.acceptScan(scan, 0).kind, 'rejected', room);
    assert.equal(model.view(0).pose, null, room);
    assert.equal(model.view(0).reference, null, room);
  }
});

test('failed overlap never replaces reference or renews the last reliable pose', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(), 0);
  const initial = model.view(0), sparse = makeScan(2);
  sparse.distances = sparse.distances.map((value, index) => index < 8 ? value : 0);
  assert.equal(model.acceptScan(sparse, 200).kind, 'rejected');
  const held = model.view(600);
  assert.equal(held.state, 'lost'); assert.equal(held.fresh, false); assert.equal(held.held, true);
  assert.equal(held.ageMs, 600); assert.deepEqual(held.reference, initial.reference);
  assert.equal(model.view(5000).pose, null);
});

test('duplicate, replayed or expired source observations cannot refresh pose or reference eligibility', () => {
  const model = new LidarOdometry(), scan = makeScan(); model.acceptScan(scan, 0);
  assert.equal(model.acceptScan(scan, 400).kind, 'replay');
  assert.equal(model.view(500).fresh, false); assert.equal(model.view(500).canResetReference, false);
  assert.equal(model.acceptScan(makeScan(2), 1000, { ageMs: 700 }).kind, 'invalid');
  assert.equal(model.view(1000).ageMs, 1000);
  assert.equal(model.resetReference(null, 1000).kind, 'rejected');
  model.acceptScan(makeScan(2), 1100);
  assert.equal(model.resetReference(makeScan(1), 1101).kind, 'rejected');
});

test('a long tracking gap requires an explicit new reference instead of silently zeroing', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(), 0);
  const original = model.view(0).reference;
  assert.equal(model.acceptScan(makeScan(2, { time: 3000 }), 2800).kind, 'lost');
  assert.deepEqual(model.view(2800).reference, original);
  assert.equal(model.view(2800).fresh, false); assert.equal(model.view(2800).canResetReference, true);
  assert.equal(model.resetReference(null, 2800).kind, 'reference');
  assert.equal(model.view(2800).pose.x_m, 0);
});

test('new boot and source clear the old pose and require explicit zero; retired boots cannot revive', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(), 0);
  assert.equal(model.acceptScan(makeScan(1, { boot: 72, time: 100 }), 200).kind, 'unreferenced');
  assert.equal(model.view(200).pose, null); assert.equal(model.view(200).reference, null);
  assert.equal(model.acceptScan(makeScan(2), 300).kind, 'replay');
  assert.equal(model.resetReference(makeScan(2), 300).kind, 'rejected');
  assert.equal(model.resetReference(null, 300).kind, 'reference');
  assert.equal(model.acceptScan(makeScan(2, { boot: 72, time: 300 }), 400, { source: 'wifi' }).kind, 'unreferenced');
  assert.equal(model.view(400).pose, null); assert.equal(model.view(400).reference, null);
  assert.equal(model.resetReference(null, 400, { source: 'wifi' }).kind, 'reference');
});

test('timestamps can wrap, newer probes can continue, and excessive pose steps are rejected', () => {
  const model = new LidarOdometry(); model.acceptScan(makeScan(1, { time: 0xffffff80 }), 0);
  assert.equal(model.acceptScan(makeScan(2, { time: 72 }), 200).kind, 'tracking');
  assert.equal(model.acceptScan(makeScan(1, { probe: 2, time: 272 }), 400).kind, 'tracking');
  const result = model.acceptScan(makeScan(2, { probe: 2, time: 472, x: .8 }), 600);
  assert.notEqual(result.kind, 'tracking', JSON.stringify(model.view(600)));
  assert.equal(model.view(600).fresh, false);
  near(model.view(600).pose.x_m, 0, .001);
});
