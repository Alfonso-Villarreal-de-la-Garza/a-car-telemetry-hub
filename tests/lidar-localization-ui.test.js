import assert from 'node:assert/strict';
import test from 'node:test';
import { mountMappingView } from '../public/mapping-ui.js';

// Exercise the real mapping view and scan matcher with a small DOM/canvas
// surface. There is no transport, vehicle, external browser or simulated P1.
function harness(initialMap = null) {
  const elements = new Map(), data = new Map(); let now = 0;
  const context = new Proxy({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }) }, {
    get(target, key) { return key in target ? target[key] : () => {}; },
  });
  class Element {
    children = []; attributes = {}; dataset = {}; style = {}; value = ''; textContent = '';
    disabled = false; hidden = false; handlers = new Map(); classList = { add() {} }; captures = new Set();
    set id(value) { this._id = value; elements.set(value, this); } get id() { return this._id; }
    setAttribute(key, value) { this.attributes[key] = String(value); if (key === 'id') this.id = value; if (key === 'value') this.value = String(value); }
    getAttribute(key) { return this.attributes[key]; }
    append(...children) { for (const child of children) { child.parentNode = this; this.children.push(child); } }
    replaceChildren(...children) { this.children = []; this.append(...children); }
    addEventListener(name, callback) { this.handlers.set(name, callback); }
    removeEventListener(name) { this.handlers.delete(name); }
    emit(name, event = {}) { return this.handlers.get(name)?.({ preventDefault() {}, target: this, ...event }); }
    click() { if (!this.disabled) return this.emit('click'); }
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this); }
    getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 600 }; }
    getContext() { return context; }
    focus() {} showModal() {} close() {} checkValidity() { return true; }
    setPointerCapture(id) { this.captures.add(id); }
    hasPointerCapture(id) { return this.captures.has(id); }
    releasePointerCapture(id) { this.captures.delete(id); }
  }
  const document = { createElement: () => new Element(), createTextNode: text => ({ textContent: text }), getElementById: id => elements.get(id), body: new Element() };
  const container = new Element(); container.ownerDocument = document;
  const saved = [globalThis.addEventListener, globalThis.removeEventListener];
  globalThis.addEventListener = () => {}; globalThis.removeEventListener = () => {};
  if (initialMap) data.set('acar.lidar-map.last.v1', JSON.stringify(initialMap));
  const storage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) };
  const view = mountMappingView(container, { storage, clock: () => now });
  return { view, data, get: id => elements.get(id), time(value) { now = value; },
    destroy() { view.destroy(); [globalThis.addEventListener, globalThis.removeEventListener] = saved; } };
}

function scan(seq = 1, { x = 0, y = 0, boot = 71 } = {}) {
  const distances = Array.from({ length: 180 }, (_, i) => {
    const angle = -(2 * i + 1) * Math.PI / 180, dx = Math.cos(angle), dy = Math.sin(angle);
    const hits = [(3 - x) / dx, (-3 - x) / dx, (2 - y) / dy, (-2 - y) / dy].filter(t => t > 0);
    return Math.round(Math.min(...hits) * 4000);
  });
  return { boot_id: boot, probe: 1, seq, time_ms: seq * 200, distances };
}
const pose = (seq = 1, changes = {}) => ({ boot_id: 71, frame_seq: 1, seq, time_ms: seq * 200, valid: 1,
  x_mm: 0, y_mm: 0, heading_mdeg: 0, wheel_diameter_um: 68000, track_um: 200000, ...changes });
const near = (actual, expected, tolerance = .025) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} vs ${expected}`);

function asymmetricMap() {
  const cells = Array(62500).fill(-1);
  for (let row = 0; row < 250; row++) for (let col = 0; col < 250; col++) {
    const x = -12.5 + (col + .5) * .1, y = -12.5 + (row + .5) * .1;
    if (x < -3 || x > 3 || y < -2.5 || y > 2.5) continue;
    cells[row * 250 + col] = Math.abs(x + 3) < .1 || Math.abs(x - 3) < .1 || Math.abs(y + 2.5) < .1 || Math.abs(y - 2.5) < .1 ||
      (x >= -1.9 && x <= -1.2 && y >= .4 && y <= 1.25) || (x >= .75 && x <= .85 && y >= -2.4 && y <= -.6) ? 100 : 0;
  }
  return { schema: 'acar.lidar-map/v1', id: 'ui-asymmetric', name: 'Asymmetric UI fixture', origin: pose(),
    mount: { x_m: 0, y_m: 0, yaw_deg_ccw: 0, confirmed: true },
    frame: { id: 'map_local', x_positive: 'forward_at_creation', y_positive: 'left_at_creation', yaw_positive: 'counterclockwise' },
    grid: { width: 250, height: 250, resolution_m: .1, origin_m: [-12.5, -12.5], row_order: 'x_fastest_y_increasing', data: cells },
    metadata: { created_ms: 0, scan_count: 3, first_scan: { boot_id: 71, probe: 1, seq: 1, time_ms: 200 }, last_scan: { boot_id: 71, probe: 1, seq: 3, time_ms: 600 } } };
}
function mapScan(map, seq, { x = 1.4, y = .55, yaw = 37 * Math.PI / 180 } = {}) {
  const distances = Array.from({ length: 180 }, (_, index) => {
    const angle = yaw - (2 * index + 1) * Math.PI / 180, dx = Math.cos(angle), dy = Math.sin(angle);
    for (let radius = .05; radius < 12; radius += .015) {
      const col = Math.floor((x + dx * radius + 12.5) / .1), row = Math.floor((y + dy * radius + 12.5) / .1);
      if (col < 0 || col >= 250 || row < 0 || row >= 250) return 0;
      if (map.grid.data[row * 250 + col] === 100) return Math.round(radius * 4000);
    }
    return 0;
  });
  return { boot_id: 99, probe: 1, seq, time_ms: seq * 200, distances };
}

test('LiDAR displacement is shown without wheel pose and remains independent of later P1', () => {
  const h = harness();
  try {
    h.view.acceptScan(scan(), 0);
    assert.equal(h.get('map-x').textContent, '—');
    assert.equal(h.get('map-lidar-position').dataset.state, 'reference');
    assert.equal(h.get('map-lidar-quality').textContent, '', 'Reference self-fit must not imply measured accuracy');
    assert.equal(h.get('map-lidar-reference').disabled, false);
    h.time(200); h.view.acceptScan(scan(2, { x: .2, y: -.1 }), 200);
    const before = h.view.getLidarEstimate(200);
    near(before.pose.x_m, .2); near(before.pose.y_m, -.1);
    assert.match(h.get('map-lidar-dx').textContent, /0\.2\d m/);
    assert.equal(h.get('map-x').textContent, '—');
    assert.equal(h.get('map-global-x').textContent, '—');
    h.view.setPose(pose(1, { x_mm: 18000, y_mm: -9000, heading_mdeg: 120000 }), 200);
    assert.deepEqual(h.view.getLidarEstimate(200), before);
    h.view.pauseScanInput();
    assert.deepEqual(h.view.getLidarEstimate(200), before, 'Periodic identity pause cannot clear independent LiDAR tracking');
    h.time(400); h.view.acceptScan(scan(3, { x: .25, y: -.1 }), 400);
    near(h.view.getLidarEstimate(400).pose.x_m, .25);
  } finally { h.destroy(); }
});

test('L2 view counts midpoint half-duration once and duplicates cannot refresh that age', () => {
  const h = harness();
  try {
    const timed = { ...scan(), duration_ms: 100 };
    h.time(100); h.view.acceptScan(timed, 100, { ageMs: 20 });
    assert.equal(h.view.getLidarEstimate(100).ageMs, 70);
    assert.equal(h.get('map-lidar-position').dataset.ageMs, '70');
    h.time(200); h.view.acceptScan(timed, 200, { ageMs: 20 });
    assert.equal(h.view.getLidarEstimate(200).ageMs, 170);
    assert.equal(h.get('map-x').textContent, '—', 'No P1 pose is invented from the scan midpoint');
  } finally { h.destroy(); }
});

test('duplicate scans cannot renew five-second hold and rejected reset is reported', () => {
  const h = harness();
  try {
    const initial = scan(); h.view.acceptScan(initial, 0);
    h.time(4900); h.view.acceptScan(initial, 4900);
    assert.notEqual(h.get('map-lidar-dx').textContent, '—');
    assert.equal(h.get('map-lidar-position').dataset.ageMs, '4900');
    assert.equal(h.get('map-lidar-reference').disabled, true);
    assert.equal(h.view.resetLidarReference(), null);
    assert.equal(h.get('map-status').dataset.state, 'error');
    assert.match(h.get('map-status').textContent, /escaneo|referencia/i);
    h.time(5000); h.view.render();
    assert.equal(h.get('map-lidar-dx').textContent, '—');
    assert.equal(h.get('map-lidar-dy').textContent, '—');
    assert.equal(h.get('map-lidar-position').dataset.x, '');
    h.time(5100); h.view.acceptScan(scan(2), 5100);
    assert.equal(h.get('map-lidar-dx').textContent, '—', 'Tracking gap must not silently create a new zero');
    assert.equal(h.view.resetLidarReference(), true);
    assert.equal(h.get('map-lidar-position').dataset.state, 'reference');
    near(Number(h.get('map-lidar-position').dataset.x), 0);
    assert.match(h.get('map-status').textContent, /Desplazamiento Δ LiDAR en cero/);
  } finally { h.destroy(); }
});

test('explicit disconnect requires a fresh manual reference and never displays a fake zero', () => {
  const h = harness();
  try {
    h.view.acceptScan(scan(), 0); h.view.disconnect();
    assert.equal(h.get('map-lidar-dx').textContent, '—');
    assert.equal(h.view.getLidarEstimate().reference, null);
    h.time(200); h.view.acceptScan(scan(2), 200);
    assert.equal(h.get('map-lidar-dx').textContent, '—');
    assert.equal(h.get('map-global-x').textContent, '—');
    h.get('map-lidar-reference').click();
    near(Number(h.get('map-lidar-position').dataset.x), 0);
  } finally { h.destroy(); }
});

test('relative LiDAR zero never creates a trusted global location or changes wheel/map state', () => {
  const h = harness();
  try {
    h.view.setPose(pose(), 0); h.view.acceptScan(scan(), 0);
    h.get('map-mount-confirm').checked = true; h.get('map-mount-confirm').emit('change');
    h.get('map-setup-start').click();
    for (let seq = 2; seq <= 4; seq++) {
      h.time((seq - 1) * 200); h.view.setPose(pose(seq), (seq - 1) * 200); h.view.acceptScan(scan(seq), (seq - 1) * 200);
    }
    h.get('map-finish').click();
    const count = h.get('map-canvas').dataset.scanCount;
    assert.equal(h.view.resetLidarReference(), true);
    assert.equal(h.get('map-global-x').textContent, '—');
    const wheelBefore = [h.get('map-x').textContent, h.get('map-y').textContent];
    h.time(800); h.view.acceptScan(scan(5, { x: .2 }), 800);
    near(Number(h.get('map-lidar-position').dataset.x), .2);
    assert.deepEqual([h.get('map-x').textContent, h.get('map-y').textContent], wheelBefore);
    assert.equal(h.get('map-canvas').dataset.scanCount, count);
    h.view.setPose(pose(5, { x_mm: 4000 }), 800);
    near(Number(h.get('map-lidar-position').dataset.x), .2, .025);
    h.view.resetView();
    near(Number(h.get('map-lidar-position').dataset.x), .2, .025);
    assert.equal(h.get('map-canvas').dataset.scanCount, count);
    h.view.setPose(pose(6, { frame_seq: 2 }), 800);
    assert.equal(h.get('map-global-x').textContent, '—', 'A P1 frame cannot establish a global map location');
  } finally { h.destroy(); }
});

test('an incomplete map pauses without finalizing or reaching the localizer when P1 becomes invalid', () => {
  const h = harness();
  try {
    h.view.setPose(pose(), 0); h.view.acceptScan(scan(), 0);
    h.get('map-mount-confirm').checked = true; h.get('map-mount-confirm').emit('change'); h.get('map-setup-start').click();
    assert.equal(h.get('map-finish').disabled, true);
    h.get('map-finish').click(); assert.equal(h.get('map-canvas').dataset.state, 'building');
    h.time(200); h.view.setPose(pose(2), 200); h.view.acceptScan(scan(2), 200);
    assert.equal(h.get('map-canvas').dataset.scanCount, '1'); assert.equal(h.get('map-finish').disabled, true);
    h.time(210); h.view.setPose(pose(3, { valid: 0 }), 210);
    assert.equal(h.get('map-canvas').dataset.state, 'building');
    h.time(400); assert.doesNotThrow(() => h.view.acceptScan(scan(3), 400));
    assert.equal(h.get('map-save').disabled, true); assert.equal(h.get('map-global-x').textContent, '—');
    assert.equal(h.get('map-finish').disabled, true);
    assert.equal(h.get('map-canvas').dataset.scanCount, '1');
  } finally { h.destroy(); }
});

test('IMU/P1 recovery reference accepts new L2 witnesses without reviving a pre-reset cloud', () => {
  const h = harness();
  try {
    const timed = (seq, time) => ({ ...scan(seq), time_ms: time, duration_ms: 100 });
    h.view.setPose(pose(1, { valid: 0 }), 0); h.view.acceptScan(timed(1, 200), 0);
    assert.equal(h.get('map-setup-start').disabled, true);
    h.time(100); h.view.setPose(pose(2, { frame_seq: 2, time_ms: 400 }), 100); h.view.acceptScan(timed(2, 400), 100);
    h.get('map-mount-confirm').checked = true; h.get('map-mount-confirm').emit('change'); h.get('map-setup-start').click();
    assert.equal(h.get('map-canvas').dataset.scanCount, '0');
    h.time(200); h.view.acceptScan(timed(3, 450), 200);
    assert.equal(h.get('map-canvas').dataset.scanCount, '0', 'Future P1 is required at the end of the turn');
    h.time(240); h.view.setPose(pose(3, { frame_seq: 2, time_ms: 500 }), 240);
    assert.equal(h.get('map-canvas').dataset.scanCount, '1');
    h.time(250); h.view.setPose(pose(99, { frame_seq: 1, time_ms: 600 }), 250);
    assert.equal(h.get('map-canvas').dataset.scanCount, '1', 'Old reference cannot restore old timing witnesses');
  } finally { h.destroy(); }
});

test('map setup opens without live data while its final create action remains strictly gated', () => {
  const h = harness();
  try {
    assert.equal(h.get('map-create').disabled, false);
    h.get('map-create').click();
    assert.equal(h.get('map-setup-start').disabled, true);
    assert.match(h.get('map-setup-note').textContent, /confirma el montaje/);
    assert.match(h.get('map-setup-note').textContent, /posición de ruedas reciente/);
    h.get('map-mount-confirm').checked = true; h.get('map-mount-confirm').emit('change');
    assert.equal(h.get('map-setup-start').disabled, true);
    assert.doesNotMatch(h.get('map-setup-note').textContent, /confirma el montaje/);
    h.view.setPose(pose(), 0);
    assert.equal(h.get('map-setup-start').disabled, false);
    h.time(500); h.view.render();
    assert.equal(h.get('map-setup-start').disabled, true);
  } finally { h.destroy(); }
});

test('preparing a map needs fresh P1 but no coincident cloud; only three later valid clouds permit finishing', () => {
  const h = harness();
  try {
    h.view.setPose(pose(), 0);
    h.get('map-mount-confirm').checked = true; h.get('map-mount-confirm').emit('change');
    assert.equal(h.get('map-setup-start').disabled, false);
    h.get('map-setup-start').click();
    assert.equal(h.get('map-canvas').dataset.state, 'building');
    assert.equal(h.get('map-canvas').dataset.scanCount, '0');
    assert.equal(h.get('map-finish').disabled, true); assert.equal(h.get('map-save').disabled, true);
    assert.match(h.get('map-status').textContent, /Grabación preparada; esperando nubes válidas/);
    for (let seq = 2; seq <= 4; seq++) {
      const now = (seq - 1) * 200; h.time(now); h.view.setPose(pose(seq), now);
      h.view.acceptScan(scan(seq - 1), now, { ageMs: 500 });
      assert.equal(h.get('map-canvas').dataset.scanCount, String(seq - 2), 'A stale cloud cannot fill the prepared map');
      h.view.acceptScan(scan(seq), now);
      assert.equal(h.get('map-canvas').dataset.scanCount, String(seq - 1));
      assert.equal(h.get('map-finish').disabled, seq < 4);
    }
    h.get('map-finish').click();
    assert.equal(h.get('map-canvas').dataset.state, 'ready');
    assert.equal(h.get('map-save').disabled, false);
  } finally { h.destroy(); }
  const stale = harness();
  try {
    stale.view.setPose(pose(), 0); stale.time(500);
    stale.get('map-mount-confirm').checked = true; stale.get('map-mount-confirm').emit('change');
    assert.equal(stale.get('map-setup-start').disabled, true);
    stale.get('map-setup-start').emit('click');
    assert.equal(stale.get('map-canvas').dataset.state, 'empty');
    assert.equal(stale.get('map-status').dataset.state, 'error');
  } finally { stale.destroy(); }
});

test('a blocked browser Worker reports unavailable instead of claiming that a search is running', async () => {
  const priorWindow = globalThis.window, priorWorker = globalThis.Worker;
  globalThis.window = {}; globalThis.Worker = class { constructor() { throw Error('Worker blocked'); } };
  const h = harness(asymmetricMap());
  try {
    h.get('map-load').click(); h.get('map-load-local').click(); await Promise.resolve(); h.view.render();
    assert.equal(h.get('map-global-state').textContent, 'Cálculo no disponible');
    assert.equal(h.get('map-relocalize').disabled, true); assert.equal(h.get('map-global-x').textContent, '—');
  } finally {
    h.destroy(); if (priorWindow === undefined) delete globalThis.window; else globalThis.window = priorWindow;
    if (priorWorker === undefined) delete globalThis.Worker; else globalThis.Worker = priorWorker;
  }
});

test('a loaded map localizes from independent raw scans without P1 or manual initial alignment', () => {
  const map = asymmetricMap(), original = JSON.stringify(map), h = harness(map);
  try {
    h.get('map-load').click(); h.get('map-load-local').click();
    assert.equal(h.get('map-global-position').dataset.mapId, map.id);
    assert.equal(h.get('map-global-x').textContent, '—');
    assert.equal(h.get('map-x').textContent, '—');
    for (let seq = 1; seq <= 3; seq++) {
      const now = seq * 200; h.time(now); h.view.acceptScan(mapScan(map, seq), now);
      if (seq < 3) assert.equal(h.get('map-global-x').textContent, '—', 'Consensus must precede a trusted location');
    }
    const located = h.view.getMapLocalization(600);
    assert.equal(located.state, 'tracking', located.reason);
    near(located.sensorPose.x_m, 1.4, .13); near(located.sensorPose.y_m, .55, .13);
    near(located.sensorPose.yaw_deg_ccw, 37, 3);
    assert.equal(h.get('map-canvas').dataset.localized, 'true');
    assert.equal(h.get('map-canvas').dataset.livePointCount, '180');
    assert.equal(h.get('map-global-position').dataset.frame, 'sensor');
    assert.match(h.get('map-global-position').title, /provisional hasta medirlo/);
    assert.equal(h.get('map-x').textContent, '—');
    const globalBefore = [h.get('map-global-x').textContent, h.get('map-global-y').textContent, h.get('map-global-yaw').textContent];
    h.view.setPose(pose(20, { x_mm: 8000, y_mm: -6000, heading_mdeg: -80000 }), 600);
    h.view.resetView(); h.view.resetLidarReference();
    assert.deepEqual([h.get('map-global-x').textContent, h.get('map-global-y').textContent, h.get('map-global-yaw').textContent], globalBefore);
    assert.deepEqual(h.view.getMapLocalization(600), located, 'Wheel or raw-delta zeros cannot move a global location');
    assert.equal(h.get('map-canvas').dataset.scanCount, '3');
    assert.equal(JSON.stringify(map), original);
    h.time(5500); h.view.acceptScan(mapScan(map, 3), 5500);
    assert.notEqual(h.get('map-global-x').textContent, '—');
    assert.match(h.get('map-global-state').textContent, /Última ubicación/);
    h.time(5600); h.view.render();
    assert.equal(h.get('map-global-x').textContent, '—');
    assert.equal(h.get('map-canvas').dataset.localized, 'false');
    h.get('map-relocalize').click();
    assert.equal(h.get('map-global-x').textContent, '—');
    assert.equal(h.get('map-global-state').textContent, 'Localizando');
    assert.equal(JSON.stringify(map), original);
  } finally { h.destroy(); }
});

test('replacing map content under the same id and scan count invalidates the old global confidence', () => {
  const map = asymmetricMap(), h = harness(map);
  try {
    h.get('map-load').click(); h.get('map-load-local').click();
    for (let seq = 1; seq <= 3; seq++) { h.time(seq * 200); h.view.acceptScan(mapScan(map, seq), seq * 200); }
    assert.equal(h.view.getMapLocalization(600).state, 'tracking');
    const replacement = structuredClone(map); replacement.mount.x_m = .2;
    h.data.set('acar.lidar-map.last.v1', JSON.stringify(replacement));
    h.get('map-load').click(); h.get('map-load-local').click();
    assert.equal(h.get('map-global-position').dataset.mapId, map.id);
    assert.equal(h.get('map-global-x').textContent, '—');
    assert.equal(h.get('map-canvas').dataset.localized, 'false');
    assert.equal(h.get('map-canvas').dataset.livePointCount, '0');
    assert.equal(h.view.getMapLocalization(600).quality, null);
  } finally { h.destroy(); }
});
