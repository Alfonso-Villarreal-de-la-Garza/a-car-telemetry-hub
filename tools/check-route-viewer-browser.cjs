// Isolated browser QA for the current Xbox-only route viewer. No MCU or radio.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { chromium } = require(process.env.ACAR_PLAYWRIGHT_MODULE || 'playwright');

const publicRoot = path.resolve(__dirname, '../public');
const output = process.argv[2] ? path.resolve(process.argv[2])
  : path.resolve(__dirname, '../../build/xbox-route/long-routes-final-verification/gui-browser');
fs.mkdirSync(output, { recursive: true });
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const sourceHashes = () => Object.fromEntries(fs.readdirSync(publicRoot).filter(name => /\.(html|js|css)$/.test(name)).sort()
  .map(name => [name, sha(fs.readFileSync(path.join(publicRoot, name)))]));
const receipt = { passed: false, hardware_access: false, data_source: 'Synthetic CRC/FNV fixtures in an isolated loopback test server. No physical device, user browser or production file is used for injection.',
  started_utc: new Date().toISOString(), script_sha256: sha(fs.readFileSync(__filename)), public_files_sha256: sourceHashes(), checks: [], screenshots: [], page_errors: [], blocked_external_requests: [] };
const save = () => fs.writeFileSync(path.join(output, 'results.json'), JSON.stringify(receipt, null, 2) + '\n');
function check(name, detail = {}) { receipt.checks.push({ name, passed: true, ...detail }); save(); }

const hook = `
// TEST SERVER ONLY: this suffix is never written into a production asset.
globalThis.__routeViewerBrowserQA = (() => {
  const viewer = waypointEditor;
  const bridge = startEspNowTelemetry({
    onRemoteContext(snapshot, timing) { viewer.acceptStatus({bootId:snapshot.boot.stm_boot_id,carSession:snapshot.session,
      manual:snapshot.manual,control:parseControlFrame(snapshot.lines[1]),firmwareVersion:snapshot.boot.esp_version}, timing.ageMs); },
    onNavigation(value, age) { viewer.acceptNavigation(value,{source:'espnow-test',deliveryAgeMs:age}); },
    onRoute(value, age, options) { viewer.acceptRoute(value,age,options); },
    onAutonomy(wire,age) { viewer.acceptAutonomy(wire,age); }, onPath(wire,age) { viewer.acceptPath(wire,age); }
  });
  return { receive: line => bridge.acceptLine(line), view: () => viewer.getViewport(), route: () => viewer.getRouteSnapshot() };
})();
`;
receipt.test_server_app_suffix_sha256 = sha(hook);
const headers = Object.fromEntries(fs.readFileSync(path.join(publicRoot, '_headers'), 'utf8').split(/\r?\n/)
  .map(line => /^\s+([^:]+):\s*(.+)$/.exec(line)).filter(Boolean).map(m => [m[1], m[2]]));
const server = http.createServer((request, response) => {
  const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
  const name = pathname === '/' ? 'index.html' : pathname.slice(1), target = path.resolve(publicRoot, name);
  if (request.method !== 'GET' || !target.startsWith(publicRoot + path.sep) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
    response.writeHead(404, headers); response.end(); return;
  }
  const type = name.endsWith('.js') ? 'text/javascript' : name.endsWith('.html') ? 'text/html' : 'application/octet-stream';
  response.writeHead(200, { ...headers, 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
  const bytes = fs.readFileSync(target);
  response.end(name === 'app.js' ? Buffer.concat([bytes, Buffer.from(hook)]) : bytes);
});
function wire(tag, fields) {
  const payload = [tag, ...fields].join(','); let crc = 0xffff;
  for (const byte of Buffer.from(payload)) { crc ^= byte << 8; for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff; }
  return `@${payload}*${crc.toString(16).padStart(4, '0')}`;
}
function routeChecksum(route) {
  let hash = 0x811c9dc5;
  for (const word of [91, 1, 42, route.revision, route.count, 0, route.flags, ...route.points_mm.flat()])
    for (let shift = 0; shift < 32; shift += 8) hash = Math.imul(hash ^ (word >>> shift & 255), 0x01000193) >>> 0;
  return hash;
}
let sequence = 0;
function envelope({ points = [[0, 0]], revision = 1, x = 10000, version = 32, event = null, result = 24 } = {}) {
  const seq = ++sequence, time = 1000 + seq * 50;
  const route = { boot_id: 91, frame_seq: 1, car_session: 42, revision, seq, time_ms: time, count: points.length,
    home_heading_mdeg: 0, flags: points.length ? 1 : 0, points_mm: points, age_ms: 0 };
  route.checksum32 = routeChecksum(route);
  const counts = `t=${time} LF=0 A/B=0/0 err=0 | RF=0 A/B=0/0 err=0 | LB=0 A/B=0/0 err=0 | RB=0 A/B=0/0 err=0`;
  const control = 'control state=0 faults=0 drivers=0 valid=15 rpm_milli=0,0,0,0 duty_milli=0,0,0,0 cpr_milli=1132100,1132100,1132100,1132100 sign=1,1,1,1';
  const pid = `pid t=${time} ref_milli=0,0,0,0 ramp_milli=0,0,0,0 kp_bits=990057071,990057071,990057071,990057071 ki_bits=1002740646,1002740646,1002740646,1002740646 kd_bits=0,0,0,0`;
  return JSON.stringify({ bridge: 'espnow', receiver_session: 707, publication_sequence: seq, transport_age_ms: 0,
    snapshot: { schema: 1, session: 42, sequence: seq, age_ms: 0, lines: [counts, control, pid],
      boot: { esp_version: version, esp_session: 42, esp_reset_reason: 1, stm_boot_id: 91 },
      manual: { connected: 1, ble_guard: 1, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 0, pad: [0, 0, 16, 4, 80, result, 0, seq] },
      navigation: { pose: wire('P1', [91, 1, seq, time, 1, x, 0, 0, 68000, 200000]), pose_age_ms: 0, events: event ? [event] : [],
        autonomy: { wire: wire('N1', [91, 1, seq, time, 0, 0, 63, x, 0, 0, 100000, 0, 0, 0, 0, 0, 100000]), age_ms: 0 } },
      imu: { wire: wire('I1', [91, 1, seq, time, 0, 31, 2, 0, 0, 0]), age_ms: 0 },
      path: { wire: wire('Q1', [91, 1, seq, time, 2, 17, points.length, 0, 100000, 0, 0, 0, 100000, 100000, 0, 0, 0, 0]), age_ms: 0 }, route } });
}
function rejection(request, reason) { return wire('W1', [42, request, 1100, 0, reason, 91, 1, 10, 1100, 0, 0, 0, 0]); }
async function inject(page, value) {
  const result = await page.evaluate(line => globalThis.__routeViewerBrowserQA.receive(line), envelope(value));
  assert.equal(result.kind, 'fresh', `Synthetic envelope must enter the production bridge: ${JSON.stringify(result)}`);
}
async function mapInside(page, expectedPoints, robotX) {
  return page.evaluate(async ({ expectedPoints, robotX }) => {
    const map = await import('/map-viewport.js'), { XBOX_ROUTE_MAP_LIMITS } = await import('/xbox-route-limits.js');
    const node = document.querySelector('#route-map'), bounds = node.getBoundingClientRect(), size = { width: bounds.width, height: bounds.height };
    const view = globalThis.__routeViewerBrowserQA.view(), plot = map.mapPlotGeometry(size.width, size.height);
    const projections = [...expectedPoints, [robotX, 0]].map(([x, y]) => {
      const pixel = map.mapViewToScreen({ x: x / 1000, y: y / 1000 }, view, size, XBOX_ROUTE_MAP_LIMITS);
      return { pixel, inside: pixel.x >= plot.left - 1 && pixel.x <= plot.left + plot.size + 1 && pixel.y >= plot.top - 1 && pixel.y <= plot.top + plot.size + 1 };
    });
    return { view, plot, projections };
  }, { expectedPoints, robotX });
}
async function noScroll(page, width, height) {
  const metrics = await page.evaluate(() => {
    const measure = selector => { const n = document.querySelector(selector), b = n.getBoundingClientRect(), s = getComputedStyle(n);
      return { selector, clientWidth: n.clientWidth, clientHeight: n.clientHeight, scrollWidth: n.scrollWidth, scrollHeight: n.scrollHeight,
        x: b.x, y: b.y, width: b.width, height: b.height, overflowX: s.overflowX, overflowY: s.overflowY }; };
    return { viewport: { width: innerWidth, height: innerHeight }, document: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight },
      panels: ['#waypoint-editor', '#route-map', '#waypoint-editor .route-viewer-footer'].map(measure) };
  });
  assert(metrics.document.width <= width && metrics.document.height <= height, `Document overflow: ${JSON.stringify(metrics)}`);
  for (const p of metrics.panels) {
    assert(p.scrollWidth <= p.clientWidth + 1 && p.scrollHeight <= p.clientHeight + 1, `Panel overflow: ${JSON.stringify(p)}`);
    assert(p.x >= -1 && p.y >= -1 && p.x + p.width <= width + 1 && p.y + p.height <= height + 1, `Panel outside viewport: ${JSON.stringify(p)}`);
  }
  check('desktop-and-viewer-no-scroll', { width, height, metrics });
}

(async () => {
  let browser;
  try {
    save(); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    browser = await chromium.launch({ headless: true, ...(process.env.ACAR_CHROME_BINARY ? { executablePath: process.env.ACAR_CHROME_BINARY } : {}) });
    receipt.browser_version = browser.version();
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
    page.on('pageerror', error => receipt.page_errors.push(error.message));
    await page.route('**/*', request => {
      if (request.request().url().startsWith(origin + '/')) return request.continue();
      receipt.blocked_external_requests.push(request.request().url()); return request.abort();
    });
    await page.addInitScript(() => {
      globalThis.__qaHardwareCalls = 0;
      Object.defineProperty(navigator, 'serial', { configurable: true, value: { getPorts: async () => [], requestPort: async () => { globalThis.__qaHardwareCalls++; throw Error('Hardware prohibited in QA'); } } });
      Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: { requestDevice: async () => { globalThis.__qaHardwareCalls++; throw Error('Hardware prohibited in QA'); } } });
    });
    await page.goto(origin); await page.waitForFunction(() => Boolean(globalThis.__routeViewerBrowserQA));
    await page.locator('#lidar-tab').click(); await page.locator('#waypoint-view-tab').click();
    await page.locator('#route-map').waitFor({ state: 'visible' });
    const buttons = await page.locator('#waypoint-editor button').allTextContents();
    assert.deepEqual(buttons, ['Ajustar vista', '+', '−']); assert.equal(await page.locator('#waypoint-editor input, #waypoint-editor select').count(), 0);
    check('current-readonly-viewer-no-edit-or-run-controls', { buttons });

    await inject(page, { version: 30 }); assert.match(await page.locator('#route-firmware').innerText(), /Firmware pendiente/);
    await inject(page, { version: 31 }); assert.match(await page.locator('#route-firmware').innerText(), /perfil rápido pendiente/);
    await inject(page, {}); assert.match(await page.locator('#route-summary').innerText(), /1\/32/);
    assert.match(await page.locator('#route-firmware').innerText(), /0\.25 m\/s y 90 RPM/);
    assert.match(await page.locator('#route-readiness').innerText(), /2 puntos.*1\/32/);
    check('firmware-version-and-one-point-LB-observation');
    await inject(page, { event: rejection(100, 8), x: 150000 });
    assert.match(await page.locator('#route-feedback').innerText(), /X rechazado.*±100 m.*1\/32/);
    await inject(page, { event: rejection(101, 9) });
    const messages = [];
    for (let n = 0; n < 12; n++) { messages.push(await page.locator('#route-feedback').innerText()); await page.waitForTimeout(450); }
    assert(messages.every(text => /X rechazado.*200 m.*1\/32/.test(text)), 'Capture rejection/count must never disappear between source updates');
    check('X8-X9-persist-with-confirmed-count-no-jitter-wipe', { observations: messages.length, duration_ms: 5400, messages: [...new Set(messages)] });
    await inject(page, { revision: 2, points: [], event: rejection(101, 9) });
    assert.doesNotMatch(await page.locator('#route-feedback').innerText(), /X rechazado/);
    assert.doesNotMatch(await page.locator('#route-readiness').innerText(), /Último LB/);
    check('confirmed-clear-retires-repeated-X-and-LB-feedback');
    await inject(page, { revision: 3, points: [[0, 0], [10000, 0]], x: 10000, result: 26 });
    assert.match(await page.locator('#route-summary').innerText(), /2\/32/); assert.equal(await page.locator('#route-map circle').count(), 2);
    check('ten-metre-second-point-authoritative-snapshot');

    for (const [width, height] of [[1440, 900], [1280, 720]]) {
      await page.setViewportSize({ width, height });
      await inject(page, { revision: 4, points: [[0, 0]], x: 100000, result: 24 });
      await page.locator('#route-fit').click();
      const distant = await mapInside(page, [[0, 0]], 100000); assert(distant.projections.every(p => p.inside)); assert(distant.view.radius > 25);
      check('fit-includes-fresh-robot100m-from-single-saved-origin', { width, height, ...distant });
      await inject(page, { revision: 5, points: [[0, 0], [10000, 0], [100000, 0]], x: 75000, result: 26 });
      await page.locator('#route-fit').click();
      const large = await mapInside(page, [[0, 0], [10000, 0], [100000, 0]], 75000); assert(large.projections.every(p => p.inside));
      assert.equal(await page.locator('#route-map circle').count(), 3); await noScroll(page, width, height);
      const image = `route-viewer-${width}x${height}.png`; await page.screenshot({ path: path.join(output, image), fullPage: false });
      receipt.screenshots.push({ path: path.join(output, image), sha256: sha(fs.readFileSync(path.join(output, image))), width, height });
      check('hundred-metre-route-all-points-and-robot-inside-plot', { width, height, ...large });
    }
    assert.equal(await page.evaluate(() => globalThis.__qaHardwareCalls), 0); assert.deepEqual(receipt.page_errors, []);
    receipt.public_source_unchanged = JSON.stringify(sourceHashes()) === JSON.stringify(receipt.public_files_sha256); assert(receipt.public_source_unchanged);
    receipt.aggregate_public_source_sha256 = sha(JSON.stringify(receipt.public_files_sha256));
    receipt.passed = true; receipt.finished_utc = new Date().toISOString(); save();
    console.log(JSON.stringify({ passed: true, checks: receipt.checks.length, results: path.join(output, 'results.json'), screenshots: receipt.screenshots.map(x => x.path), source_sha256: receipt.aggregate_public_source_sha256 }, null, 2));
  } catch (error) { receipt.error = error.stack || String(error); receipt.finished_utc = new Date().toISOString(); save(); console.error(receipt.error); process.exitCode = 1; }
  finally { if (browser) await browser.close(); await new Promise(resolve => server.close(resolve)); }
})();
