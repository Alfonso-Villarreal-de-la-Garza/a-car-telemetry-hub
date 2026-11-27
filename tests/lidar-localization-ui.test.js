import assert from 'node:assert/strict';
import test from 'node:test';
import { mountMappingView } from '../public/mapping-ui.js';

// Exercise the real mapping view and scan matcher with a small DOM/canvas
// surface. There is no transport, vehicle, external browser or simulated P1.
function harness() {
  const elements = new Map(); let now = 0;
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
  const view = mountMappingView(container, { storage: null, clock: () => now });
  return { view, get: id => elements.get(id), time(value) { now = value; },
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
    assert.equal(h.get('map-lidar-position').dataset.registered, 'false');
    h.view.setPose(pose(1, { x_mm: 18000, y_mm: -9000, heading_mdeg: 120000 }), 200);
    assert.deepEqual(h.view.getLidarEstimate(200), before);
    h.view.pauseScanInput();
    assert.deepEqual(h.view.getLidarEstimate(200), before, 'Periodic identity pause cannot clear independent LiDAR tracking');
    h.time(400); h.view.acceptScan(scan(3, { x: .25, y: -.1 }), 400);
    near(h.view.getLidarEstimate(400).pose.x_m, .25);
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
    assert.match(h.get('map-status').textContent, /Referencia LiDAR nueva/);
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
    assert.equal(h.get('map-lidar-position').dataset.registered, 'false');
    h.get('map-lidar-reference').click();
    near(Number(h.get('map-lidar-position').dataset.x), 0);
  } finally { h.destroy(); }
});

test('registered purple LiDAR position uses a frozen map anchor without changing wheel pose or map grid', () => {
  const h = harness();
  try {
    h.view.setPose(pose(), 0); h.view.acceptScan(scan(), 0);
    h.get('map-mount-confirm').checked = true; h.get('map-mount-confirm').emit('change');
    h.get('map-setup-start').click();
    h.time(200); h.view.setPose(pose(2), 200); h.view.acceptScan(scan(2), 200);
    h.get('map-finish').click();
    const count = h.get('map-canvas').dataset.scanCount;
    assert.equal(h.view.resetLidarReference(), true);
    assert.equal(h.get('map-lidar-position').dataset.registered, 'true');
    const wheelBefore = [h.get('map-x').textContent, h.get('map-y').textContent];
    h.time(400); h.view.acceptScan(scan(3, { x: .2 }), 400);
    near(Number(h.get('map-lidar-position').dataset.mapX), .2);
    assert.deepEqual([h.get('map-x').textContent, h.get('map-y').textContent], wheelBefore);
    assert.equal(h.get('map-canvas').dataset.scanCount, count);
    h.view.setPose(pose(3, { x_mm: 4000 }), 400);
    near(Number(h.get('map-lidar-position').dataset.mapX), .2, .025);
    h.view.resetView();
    near(Number(h.get('map-lidar-position').dataset.mapX), .2, .025);
    assert.equal(h.get('map-canvas').dataset.scanCount, count);
    h.view.setPose(pose(4, { frame_seq: 2 }), 400);
    assert.equal(h.get('map-lidar-position').dataset.registered, 'false', 'Wheel reference changes must invalidate registration rather than silently reanchor');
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
    assert.match(h.get('map-setup-note').textContent, /nube reciente/);
    h.get('map-mount-confirm').checked = true; h.get('map-mount-confirm').emit('change');
    assert.equal(h.get('map-setup-start').disabled, true);
    assert.doesNotMatch(h.get('map-setup-note').textContent, /confirma el montaje/);
    h.view.setPose(pose(), 0);
    assert.equal(h.get('map-setup-start').disabled, true);
    h.view.acceptScan(scan(), 0);
    assert.equal(h.get('map-setup-start').disabled, false);
    h.time(500); h.view.render();
    assert.equal(h.get('map-setup-start').disabled, true);
  } finally { h.destroy(); }
});
