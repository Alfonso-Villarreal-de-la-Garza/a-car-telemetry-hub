import test from 'node:test';
import assert from 'node:assert/strict';
import { LidarMapLocalizer } from '../public/lidar-map-localization.js';

const radians = value => value * Math.PI / 180;
const wrap = value => ((value + 180) % 360 + 360) % 360 - 180;
const inside = (x, y, left, right, bottom, top) => x >= left && x <= right && y >= bottom && y <= top;

// Synthetic geometry only: this is not a physical accuracy measurement.
function fixture(kind = 'asymmetric', mount = { x_m: 0, y_m: 0, yaw_deg_ccw: 0 }) {
  const room = (x, y, center = 0) => {
    if (!inside(x, y, center - 3, center + 3, -2.5, 2.5)) return -1;
    return Math.abs(x - (center - 3)) < .1 || Math.abs(x - (center + 3)) < .1 || Math.abs(y + 2.5) < .1 || Math.abs(y - 2.5) < .1 ? 100 : 0;
  };
  return { id: `test-${kind}`, mount, origin: { x_m: 9, y_m: -10, yaw_deg_ccw: -111 },
    grid: { width: 250, height: 250, resolution_m: .1, origin_m: [-12.5, -12.5], data: Array.from({ length: 62500 }, (_, i) => {
      const x = -12.5 + (i % 250 + .5) * .1, y = -12.5 + (Math.floor(i / 250) + .5) * .1;
      if (kind === 'nearby') {
        if (!inside(x, y, -.9, .9, -.7, .7)) return -1;
        return Math.abs(x) > .8 || Math.abs(y) > .6 || inside(x, y, -.65, -.35, .15, .35) || inside(x, y, .4, .5, -.6, -.2) ? 100 : 0;
      }
      if (kind === 'unknown') return Math.abs(x - 3) < .1 && Math.abs(y) < 2 ? 100 : -1;
      if (kind === 'corridor') return Math.abs(y) > 2 && Math.abs(y) < 2.1 ? 100 : Math.abs(y) < 2 ? 0 : -1;
      if (kind === 'repeated') return Math.max(room(x, y, -5), room(x, y, 5));
      let value = room(x, y);
      if (kind === 'asymmetric' && value === 0 && (inside(x, y, -1.9, -1.2, .4, 1.25) || inside(x, y, .75, .85, -2.4, -.6))) value = 100;
      return value;
    }) } };
}
function scan(map, pose, seq = 1, { jitter = false, outliers = false, boot = 71, time = seq * 200 } = {}) {
  const distances = Array.from({ length: 180 }, (_, bin) => {
    const beamError = jitter ? .65 * Math.sin(bin * 2.13 + seq) : 0;
    const angle = radians(pose.yaw_deg_ccw - (2 * bin + 1) + beamError), c = Math.cos(angle), s = Math.sin(angle);
    if (outliers && bin % 31 === 0) return 5900 + bin * 3;
    for (let d = .05; d < 12; d += .015) {
      const col = Math.floor((pose.x_m + c * d + 12.5) * 10), row = Math.floor((pose.y_m + s * d + 12.5) * 10);
      if (col < 0 || col >= 250 || row < 0 || row >= 250) return 0;
      if (map.grid.data[row * 250 + col] === 100) return Math.round((d + (jitter ? .008 * Math.sin(bin + seq) : 0)) * 4000);
    }
    return 0;
  });
  return { boot_id: boot, probe: 1, seq, time_ms: time >>> 0, distances };
}
const truth = { x_m: 1.4, y_m: .55, yaw_deg_ccw: 37 };
function acquire(model, map, pose = truth, options = {}) {
  const results = [];
  for (let seq = 1; seq <= 4; seq++) results.push(model.acceptScan(scan(map, pose, seq, options), (seq - 1) * 200));
  return { results, view: model.view(600) };
}
function closePose(actual, expected, distance = .15, angle = 3) {
  assert.ok(actual, 'a trusted pose should be present');
  assert.ok(Math.hypot(actual.x_m - expected.x_m, actual.y_m - expected.y_m) < distance, JSON.stringify({ actual, expected }));
  assert.ok(Math.abs(wrap(actual.yaw_deg_ccw - expected.yaw_deg_ccw)) < angle, JSON.stringify({ actual, expected }));
}

test('global unknown nonzero translation and yaw localize after three fresh scans, without map.origin', () => {
  const map = fixture(), original = JSON.stringify(map), model = new LidarMapLocalizer();
  model.setMap(map, 0);
  const first = model.acceptScan(scan(map, truth, 1), 0);
  assert.equal(first.kind, 'searching'); assert.equal(model.view(0).pose, null);
  model.acceptScan(scan(map, truth, 2), 200); assert.equal(model.view(200).pose, null);
  model.acceptScan(scan(map, truth, 3), 400);
  const view = model.view(400); assert.equal(view.state, 'tracking'); closePose(view.sensorPose, truth);
  assert.deepEqual(view.scan, { boot_id: 71, probe: 1, seq: 3, time_ms: 600 });
  assert.equal(view.quality.confirmations, 3); assert.equal(JSON.stringify(map), original);
  view.pose.x_m = 999; closePose(model.view(400).pose, truth);
});

test('nonzero LiDAR mount translation and yaw produce the robot pose in the same map frame', () => {
  const mount = { x_m: .15, y_m: -.08, yaw_deg_ccw: 90 }, robot = { x_m: 1.1, y_m: -.8, yaw_deg_ccw: 30 }, a = radians(robot.yaw_deg_ccw);
  const sensor = { x_m: robot.x_m + Math.cos(a) * mount.x_m - Math.sin(a) * mount.y_m,
    y_m: robot.y_m + Math.sin(a) * mount.x_m + Math.cos(a) * mount.y_m, yaw_deg_ccw: 120 };
  const map = fixture('asymmetric', mount), model = new LidarMapLocalizer(); model.setMap(map);
  const { view } = acquire(model, map, sensor); closePose(view.sensorPose, sensor); closePose(view.robotPose, robot);
});

test('within-sector angular uncertainty, centimetre noise and sparse outliers remain bounded', () => {
  const map = fixture(), model = new LidarMapLocalizer(); model.setMap(map);
  const { view } = acquire(model, map, truth, { jitter: true, outliers: true });
  closePose(view.pose, truth, .2, 4); assert.ok(view.quality.external_matches >= 20);
});

test('nearby fixed-scene features are sufficient when full SE2 geometry and unique map fit are observable', () => {
  const map = fixture('nearby'), pose = { x_m: .1, y_m: 0, yaw_deg_ccw: 32 }, model = new LidarMapLocalizer();
  model.setMap(map);
  const { view } = acquire(model, map, pose);
  closePose(view.pose, pose, .15, 8);
  assert.ok(view.quality.observability_ratio >= .025);
  assert.ok(view.quality.external_matches < 20, 'range beyond1.1m is not a requirement for observability');
});

test('symmetry and repeated rooms never invent a unique pose', () => {
  for (const [kind, pose] of [['symmetric', truth], ['repeated', { x_m: -4.4, y_m: .35, yaw_deg_ccw: -25 }]]) {
    const map = fixture(kind), model = new LidarMapLocalizer(); model.setMap(map);
    const { view } = acquire(model, map, pose); assert.equal(view.pose, null, kind);
    assert.ok(['ambiguous', 'lost'].includes(view.state), `${kind}: ${view.state}`);
  }
});

test('parallel-wall corridor and all-unknown space cannot establish a pose', () => {
  for (const kind of ['corridor', 'unknown']) {
    const map = fixture(kind), model = new LidarMapLocalizer(); model.setMap(map);
    assert.equal(acquire(model, map, { x_m: 2, y_m: .5, yaw_deg_ccw: 15 }).view.pose, null, kind);
  }
});

test('a one-cell opaque wall invalidates endpoints behind it', () => {
  const original = fixture(), map = structuredClone(original);
  for (let i = 0; i < 62500; i++) {
    const x = -12.5 + (i % 250 + .5) * .1, y = -12.5 + (Math.floor(i / 250) + .5) * .1;
    if (Math.abs(x - .2) < .055 && y > -2.4 && y < 2.4) map.grid.data[i] = 100;
  }
  const model = new LidarMapLocalizer(); model.setMap(map);
  assert.equal(acquire(model, original).view.pose, null);
});

test('tracking cannot refresh X using only parallel walls after an earlier good lock', () => {
  const map = fixture(), model = new LidarMapLocalizer(); model.setMap(map); acquire(model, map);
  const before = model.view(600);
  for (let seq = 5; seq <= 7; seq++) {
    const value = scan(map, truth, seq);
    value.distances = value.distances.map((q2, bin) => {
      const angle = radians(truth.yaw_deg_ccw - (2 * bin + 1)), y = truth.y_m + q2 / 4000 * Math.sin(angle);
      return Math.abs(Math.abs(y) - 2.4) < .14 ? q2 : 0;
    });
    assert.notEqual(model.acceptScan(value, (seq - 1) * 200).kind, 'tracking');
  }
  const after = model.view(1200); assert.equal(after.fresh, false); assert.equal(after.held, true);
  assert.deepEqual(after.scan, before.scan); assert.deepEqual(after.pose, before.pose);
});

test('duplicates, replay, old data and buffered quick confirmations do not renew freshness', () => {
  const map = fixture(), model = new LidarMapLocalizer(); model.setMap(map); acquire(model, map);
  const accepted = model.view(600);
  assert.equal(model.acceptScan(scan(map, truth, 4), 900).kind, 'replay');
  assert.equal(model.acceptScan(scan(map, truth, 3), 1100).kind, 'replay');
  assert.equal(model.acceptScan(scan(map, truth, 5), 1100, { ageMs: 500 }).kind, 'invalid');
  assert.equal(model.acceptScan(scan(map, truth, 5, { time: 5000 }), 800).kind, 'invalid', 'buffered source clock jump must not renew freshness');
  assert.deepEqual(model.view(1100).scan, accepted.scan); assert.equal(model.view(5600).pose, null);
  const buffered = new LidarMapLocalizer(); buffered.setMap(map);
  for (let seq = 1; seq <= 3; seq++) buffered.acceptScan(scan(map, truth, seq), seq);
  assert.equal(buffered.view(3).pose, null);
});

test('new boot/source and explicit relocalization clear pose and reacquire globally', () => {
  const map = fixture(), model = new LidarMapLocalizer(); model.setMap(map); acquire(model, map);
  model.requestRelocalization(); assert.equal(model.view(600).pose, null);
  model.acceptScan(scan(map, truth, 5), 800); assert.equal(model.view(800).pose, null);
  model.acceptScan(scan(map, truth, 1, { boot: 72 }), 1000); assert.equal(model.view(1000).pose, null);
  assert.equal(model.acceptScan(scan(map, truth, 6), 1100).kind, 'replay');
  model.acceptScan(scan(map, truth, 2, { boot: 72 }), 1200);
  model.acceptScan(scan(map, truth, 3, { boot: 72 }), 1400); closePose(model.view(1400).pose, truth);
  model.acceptScan(scan(map, truth, 4, { boot: 72 }), 1600, { source: 'espnow' }); assert.equal(model.view(1600).pose, null);
  model.clearConnection(); assert.equal(model.view(1800).scan, null);
});

test('map replacement invalidates hypotheses; missing or invalid maps cannot localize', () => {
  const map = fixture(), model = new LidarMapLocalizer(); assert.equal(model.view(0).state, 'notlocalized');
  assert.equal(model.acceptScan(scan(map, truth), 0).kind, 'notlocalized');
  model.setMap(map); acquire(model, map); model.setMap({ ...map, id: 'replacement' }, 600);
  assert.equal(model.view(600).pose, null); assert.equal(model.view(600).mapId, 'replacement');
  assert.equal(model.acceptScan(scan(map, truth, 4), 800).kind, 'replay', 'a new map cannot revive old evidence');
  assert.throws(() => model.setMap({ ...map, grid: { ...map.grid, data: [0] } }));
  assert.equal(model.view(600).mapId, 'replacement'); model.setMap(null); assert.equal(model.view(600).canRelocalize, false);
});

test('an unrelated scan or solely nearby vehicle returns cannot create a position', () => {
  const map = fixture(), model = new LidarMapLocalizer(); model.setMap(map);
  for (let seq = 1; seq <= 4; seq++) {
    const value = scan(map, truth, seq); value.distances = value.distances.map((_, i) => 1400 + Math.round(300 * Math.sin(i * .4)));
    model.acceptScan(value, (seq - 1) * 200);
  }
  assert.equal(model.view(600).pose, null);
});
