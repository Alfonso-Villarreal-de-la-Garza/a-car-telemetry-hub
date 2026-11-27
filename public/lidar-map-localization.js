// Global localization in a frozen occupancy grid. No P1, IMU, map.origin guess,
// new scan-origin zero, map modification, or SLAM is involved.
const FRESH = 500, HOLD = 5000, CONFIRM = 3;
const uint32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const newer = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const turnDistance = (a, b) => Math.abs(wrap(a - b));
const RAD = Math.PI / 180;
const clockNow = () => globalThis.performance?.now?.() ?? Date.now();
const validScan = s => Boolean(s && ['boot_id', 'probe', 'seq'].every(k => uint32(s[k]) && s[k] > 0) && uint32(s.time_ms) &&
  Array.isArray(s.distances) && s.distances.length === 180 && s.distances.every(r => Number.isInteger(r) && r >= 0 && r <= 65535));
function cloud(scan) {
  const result = scan.distances.flatMap((range, bin) => {
    const r = range / 4000, a = (2 * bin + 1) * RAD;
    return r >= .2 && r <= 12 ? [{ x: r * Math.cos(a), y: -r * Math.sin(a), r, bin }] : [];
  });
  for (let i = 0; i < result.length; i++) {
    const p = result[i], before = result[(i + result.length - 1) % result.length], after = result[(i + 1) % result.length];
    p.sigma = endpointSigma(p);
    if ((p.bin - before.bin + 180) % 180 > 3 || (after.bin - p.bin + 180) % 180 > 3) continue;
    const limit = Math.min(.8, Math.max(.25, p.r * .15));
    if (Math.hypot(p.x - before.x, p.y - before.y) > limit || Math.hypot(p.x - after.x, p.y - after.y) > limit) continue;
    const tx = after.x - before.x, ty = after.y - before.y, length = Math.hypot(tx, ty);
    if (length > .01) { p.nx = -ty / length; p.ny = tx / length; }
  }
  return result;
}
function geometry(points) {
  const valid = points.filter(p => Number.isFinite(p.nx)), h = Array.from({ length: 3 }, () => [0, 0, 0]);
  const lever = Math.max(.5, Math.sqrt(valid.reduce((sum, p) => sum + p.r * p.r, 0) / Math.max(1, valid.length)));
  for (const p of valid) {
    const row = [p.nx, p.ny, (-p.nx * p.y + p.ny * p.x) / lever];
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) h[i][j] += row[i] * row[j];
  }
  for (let iteration = 0; iteration < 18; iteration++) {
    let p = 0, q = 1;
    for (const [i, j] of [[0, 2], [1, 2]]) if (Math.abs(h[i][j]) > Math.abs(h[p][q])) { p = i; q = j; }
    if (Math.abs(h[p][q]) < 1e-12) break;
    const angle = .5 * Math.atan2(2 * h[p][q], h[q][q] - h[p][p]), c = Math.cos(angle), s = Math.sin(angle);
    const pp = h[p][p], qq = h[q][q], pq = h[p][q];
    h[p][p] = c * c * pp - 2 * s * c * pq + s * s * qq;
    h[q][q] = s * s * pp + 2 * s * c * pq + c * c * qq; h[p][q] = h[q][p] = 0;
    for (let k = 0; k < 3; k++) if (k !== p && k !== q) {
      const kp = h[k][p], kq = h[k][q];
      h[k][p] = h[p][k] = c * kp - s * kq; h[k][q] = h[q][k] = s * kp + c * kq;
    }
  }
  const eigen = [h[0][0], h[1][1], h[2][2]].sort((a, b) => a - b);
  return { ratio: eigen[2] > 0 ? Math.max(0, eigen[0] / eigen[2]) : 0, minimum: eigen[0] / Math.max(1, valid.length), count: valid.length };
}
function sampled(points, maximum) {
  if (points.length <= maximum) return points;
  return Array.from({ length: maximum }, (_, i) => points[Math.floor(i * points.length / maximum)]);
}
function validateMap(value) {
  const g = value?.grid, mount = value?.mount;
  if (!value || typeof value.id !== 'string' || !value.id || value.id.length > 100 ||
      !g || g.width !== 250 || g.height !== 250 || g.resolution_m !== .1 || !Array.isArray(g.origin_m) || g.origin_m.length !== 2 ||
      !g.origin_m.every(Number.isFinite) || !g.data || g.data.length !== 62500 || !Array.from(g.data).every(n => [-1, 0, 100].includes(n)) ||
      !mount || !['x_m', 'y_m', 'yaw_deg_ccw'].every(k => Number.isFinite(mount[k])) || Math.abs(mount.x_m) > 2 || Math.abs(mount.y_m) > 2 || Math.abs(mount.yaw_deg_ccw) > 180)
    throw new Error('Se necesita un mapa fijo A-CAR válido con cuadrícula y montaje.');
  return { id: value.id, width: 250, height: 250, resolution: .1, origin: [...g.origin_m],
    cells: Int8Array.from(g.data), mount: { x_m: mount.x_m, y_m: mount.y_m, yaw_deg_ccw: mount.yaw_deg_ccw } };
}
function prepare(value) {
  const map = validateMap(value), { width: w, height: h, cells } = map;
  const field = new Float32Array(cells.length).fill(1e4), buckets = new Map();
  let occupied = 0, free = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (cells[i] === 100) { field[i] = 0; occupied++; }
    else if (cells[i] === 0) {
      free++;
      const bx = Math.floor(x / 3), by = Math.floor(y / 3), key = by * 84 + bx;
      const distance = (x - (bx * 3 + 1)) ** 2 + (y - (by * 3 + 1)) ** 2;
      if (!buckets.has(key) || distance < buckets.get(key).distance) buckets.set(key, { x: map.origin[0] + (x + .5) * .1, y: map.origin[1] + (y + .5) * .1, distance });
    }
  }
  // Bounded 8-neighbour chamfer field. Unknown cells remain unknown in all
  // coverage/ray checks; this distance field alone never defines free space.
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (x) field[i] = Math.min(field[i], field[i - 1] + .1);
    if (y) field[i] = Math.min(field[i], field[i - w] + .1);
    if (x && y) field[i] = Math.min(field[i], field[i - w - 1] + Math.SQRT2 * .1);
    if (x + 1 < w && y) field[i] = Math.min(field[i], field[i - w + 1] + Math.SQRT2 * .1);
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (x + 1 < w) field[i] = Math.min(field[i], field[i + 1] + .1);
    if (y + 1 < h) field[i] = Math.min(field[i], field[i + w] + .1);
    if (x + 1 < w && y + 1 < h) field[i] = Math.min(field[i], field[i + w + 1] + Math.SQRT2 * .1);
    if (x && y + 1 < h) field[i] = Math.min(field[i], field[i + w - 1] + Math.SQRT2 * .1);
  }
  return { ...map, field, candidates: [...buckets.values()], occupied, free };
}
function indexAt(map, x, y) {
  const col = Math.floor((x - map.origin[0]) * 10), row = Math.floor((y - map.origin[1]) * 10);
  return col >= 0 && col < 250 && row >= 0 && row < 250 ? row * 250 + col : -1;
}
const coarseLikelihood = Array.from({ length: 301 }, (_, i) => Math.exp(-.5 * ((i / 100) / .4) ** 2));
// Grid quantization and the unknown angle within a 2-degree bin both affect
// endpoint uncertainty. Nearby features need a sharper likelihood than distant
// returns; a fixed broad kernel hides distinctive small-scene geometry.
const endpointSigma = p => Math.min(.2, Math.max(.065, Math.hypot(.045, .012 * p.r)));
function endpointScore(map, raw, pose, sigma = .4) {
  if (map.cells[indexAt(map, pose.x, pose.y)] !== 0) return -1;
  const c = Math.cos(pose.a), s = Math.sin(pose.a); let score = 0;
  for (const p of raw) {
    const i = indexAt(map, pose.x + c * p.x - s * p.y, pose.y + s * p.x + c * p.y);
    if (i < 0) continue;
    const d = map.field[i];
    score += sigma === .4 ? coarseLikelihood[Math.min(300, Math.round(d * 100))] : Math.exp(-.5 * (d / p.sigma) ** 2);
  }
  return score / raw.length;
}
function distinct(a, b, metres = .55, radians = 22 * RAD) {
  return Math.hypot(a.x - b.x, a.y - b.y) >= metres || turnDistance(a.a, b.a) >= radians;
}
function keepMode(modes, candidate, maximum = 40) {
  if (modes.length >= maximum && candidate.score <= modes.at(-1).score) return;
  const same = modes.findIndex(mode => !distinct(mode, candidate));
  if (same >= 0) { if (modes[same].score >= candidate.score) return; modes.splice(same, 1); }
  modes.push(candidate); modes.sort((a, b) => b.score - a.score); if (modes.length > maximum) modes.length = maximum;
}
function refine(map, raw, initial) {
  let best = { ...initial };
  for (const [step, angle] of [[.18, 6 * RAD], [.08, 2.5 * RAD], [.03, .8 * RAD]]) {
    for (let repeat = 0; repeat < 2; repeat++) {
      const base = best;
      for (const dx of [-step, 0, step]) for (const dy of [-step, 0, step]) for (const da of [-angle, 0, angle]) {
        const candidate = { x: base.x + dx, y: base.y + dy, a: wrap(base.a + da) };
        candidate.score = endpointScore(map, raw, candidate, .16);
        if (candidate.score > best.score || best.sigma !== .16) best = { ...candidate, sigma: .16 };
      }
    }
  }
  return best;
}
function traceRay(map, pose, dx, dy, range) {
  const ux = dx / range, uy = dy / range, start = .15, end = range - .22;
  let col = Math.floor((pose.x + ux * start - map.origin[0]) * 10), row = Math.floor((pose.y + uy * start - map.origin[1]) * 10);
  const sx = Math.sign(ux), sy = Math.sign(uy), tx = Math.abs(ux) > 1e-12 ? .1 / Math.abs(ux) : Infinity, ty = Math.abs(uy) > 1e-12 ? .1 / Math.abs(uy) : Infinity;
  let nextX = sx ? (map.origin[0] + (col + (sx > 0 ? 1 : 0)) * .1 - pose.x) / ux : Infinity;
  let nextY = sy ? (map.origin[1] + (row + (sy > 0 ? 1 : 0)) * .1 - pose.y) / uy : Infinity;
  let free = 0, occupied = 0, unknown = 0, freeLength = 0, occupiedLength = 0, run = 0, longest = 0, along = start;
  // Exact cell chord lengths distinguish a quantized corner graze from a ray
  // passing through a one-cell wall. Unknown space never becomes free space.
  for (let steps = 0; along < end && steps < 500; steps++) {
    const exit = Math.min(end, nextX, nextY), length = Math.max(0, exit - along);
    const value = col >= 0 && col < 250 && row >= 0 && row < 250 ? map.cells[row * 250 + col] : -1;
    if (value === 0) { free++; freeLength += length; run = 0; }
    else if (value === 100) { occupied++; occupiedLength += length; run += length; longest = Math.max(longest, run); }
    else { unknown++; run = 0; }
    const crossX = nextX <= exit + 1e-10, crossY = nextY <= exit + 1e-10;
    if (crossX) { col += sx; nextX += tx; } if (crossY) { row += sy; nextY += ty; }
    if (!crossX && !crossY) break; along = exit;
  }
  return { free, occupied, unknown, freeLength, occupiedLength, blocked: longest >= .075 };
}
function evaluate(map, raw, pose) {
  const c = Math.cos(pose.a), s = Math.sin(pose.a);
  let matched = 0, knownEnds = 0, likelihood = 0, squares = 0, free = 0, blocked = 0, unknown = 0, blockedRays = 0;
  let freeLength = 0, blockedLength = 0;
  const support = [], external = [], quadrants = new Set();
  for (const p of raw) {
    const dx = c * p.x - s * p.y, dy = s * p.x + c * p.y, i = indexAt(map, pose.x + dx, pose.y + dy);
    const distance = i < 0 ? 100 : map.field[i];
    if (i >= 0 && map.cells[i] !== -1) knownEnds++;
    if (distance <= .21) {
      matched++; squares += distance ** 2; support.push(p);
      if (p.r >= 1.1) { external.push(p); quadrants.add(Math.floor(p.bin / 45)); }
    }
    likelihood += Math.exp(-.5 * (distance / p.sigma) ** 2);
    const ray = traceRay(map, pose, dx, dy, p.r);
    free += ray.free; blocked += ray.occupied; unknown += ray.unknown;
    freeLength += ray.freeLength; blockedLength += ray.occupiedLength;
    if (ray.blocked) blockedRays++;
  }
  const rayTotal = free + blocked + unknown, coverage = (knownEnds + free + blocked) / Math.max(1, raw.length + rayTotal);
  const freeConsistency = freeLength / Math.max(1e-9, freeLength + blockedLength), fit = matched / raw.length;
  const score = .65 * likelihood / raw.length + .2 * coverage + .15 * freeConsistency - .6 * blocked / Math.max(1, free + blocked);
  const quality = { score, coverage, free_consistency: freeConsistency, endpoint_fit: fit,
    rmse_m: matched ? Math.sqrt(squares / matched) : null, matched, rays_known: free + blocked, blocked_cells: blocked,
    blocked_ray_fraction: blockedRays / raw.length, occupied_ray_length_m: blockedLength,
    external_matches: external.length, external_quadrants: quadrants.size };
  const observable = geometry(support);
  quality.observability_ratio = observable.ratio; quality.observable_points = observable.count;
  return { ...pose, score, quality, eligible: fit >= .62 && coverage >= .25 && freeConsistency >= .96 && blockedRays / raw.length <= .08 &&
    observable.count >= 20 && observable.ratio >= .025 && observable.minimum >= .005 &&
    free >= 25 && quality.rmse_m !== null && quality.rmse_m <= .135 };
}
function search(map, raw, previous = null) {
  const coarse = sampled(raw, 28), fine = sampled(raw, 70), modes = [];
  if (previous) {
    for (const dx of [-.24, -.12, 0, .12, .24]) for (const dy of [-.24, -.12, 0, .12, .24]) for (const da of [-10, -5, 0, 5, 10]) {
      const p = { x: previous.x + dx, y: previous.y + dy, a: wrap(previous.a + da * RAD) };
      p.score = endpointScore(map, coarse, p); if (p.score >= .18) keepMode(modes, p, 8);
    }
  } else {
    // At most 84² free-cell buckets ×24 headings ×28 endpoints (~4.75M).
    for (const position of map.candidates) for (let angle = 0; angle < 360; angle += 15) {
      const p = { x: position.x, y: position.y, a: angle * RAD };
      p.score = endpointScore(map, coarse, p); if (p.score >= .18) keepMode(modes, p);
    }
  }
  const finalists = [];
  for (const mode of modes.slice(0, previous ? 8 : 28)) {
    const candidate = evaluate(map, fine, refine(map, fine, mode));
    const same = finalists.findIndex(other => !distinct(other, candidate, .4, 18 * RAD));
    if (same >= 0) { if (finalists[same].score < candidate.score) finalists[same] = candidate; }
    else finalists.push(candidate);
  }
  finalists.sort((a, b) => b.score - a.score);
  const best = finalists[0], alternative = finalists.find(other => best && distinct(best, other, .6, 25 * RAD));
  if (!best) return { kind: 'lost', reason: 'No hay correspondencia suficiente con el mapa.' };
  const margin = alternative ? best.score - alternative.score : best.score;
  const quality = { ...best.quality, margin, hypotheses: finalists.length, confirmations: 0 };
  if (!best.eligible || best.score < .7) return { kind: 'lost', reason: 'La nube no coincide suficientemente con espacio conocido y libre del mapa.', quality };
  if (!previous && margin < .055) return { kind: 'ambiguous', reason: 'Hay varias ubicaciones compatibles; faltan rasgos únicos del entorno.', quality };
  return { kind: 'candidate', candidate: best, quality };
}

export class LidarMapLocalizer {
  constructor() { this.map = null; this.retiredBoots = []; this.source = null; this.last = null; this.clockAnchor = null; this.requestRelocalization(); }
  setMap(value, now = 0) {
    const prepared = value === null ? null : prepare(value);
    // Loading another target map must not make an already seen raw scan new.
    this.map = prepared; this.requestRelocalization();
    this.reason = prepared ? 'Mapa fijo cargado. Buscando la ubicación del LiDAR sin usar encoders.' : 'Sin mapa fijo.';
    return { kind: prepared ? 'map' : 'cleared' };
  }
  requestRelocalization() {
    this.pose = null; this.poseAt = null; this.poseScan = null; this.poseQuality = null; this.quality = null; this.consensus = null;
    this.state = this.map ? 'searching' : 'notlocalized'; this.reason = this.map ? 'Buscando posición y orientación dentro del mapa.' : 'Sin mapa fijo.';
  }
  clearConnection() { this.last = null; this.source = null; this.clockAnchor = null; this.consensus = null; this.pose = null; this.poseAt = null; this.poseScan = null; this.poseQuality = null; this.quality = null; this.state = this.map ? 'lost' : 'notlocalized'; this.reason = 'Sin escaneos recientes para localizar el LiDAR.'; }
  acceptScan(scan, now, { ageMs = 0, source = 'usb' } = {}) {
    if (!validScan(scan) || !Number.isFinite(now) || now < 0 || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= FRESH || !['usb', 'wifi', 'espnow'].includes(source)) return { kind: 'invalid' };
    if (this.retiredBoots.includes(scan.boot_id)) return { kind: 'replay' };
    if (this.last && this.last.boot_id === scan.boot_id && (!newer(scan.time_ms, this.last.time_ms) ||
      (scan.probe === this.last.probe ? !newer(scan.seq, this.last.seq) : !newer(scan.probe, this.last.probe)))) return { kind: 'replay' };
    const changedBoot = this.last && this.last.boot_id !== scan.boot_id, changedSource = this.source && this.source !== source;
    const observedAt = now - ageMs;
    if (observedAt < 0) return { kind: 'invalid' };
    if (this.clockAnchor && !changedBoot && !changedSource) {
      const sourceElapsed = (scan.time_ms - this.clockAnchor.time_ms) >>> 0, hostElapsed = observedAt - this.clockAnchor.observedAt;
      if (hostElapsed < 0 || Math.abs(sourceElapsed - hostElapsed) > 500) return { kind: 'invalid', reason: 'Los tiempos del escaneo y de recepción no son coherentes; no se renueva la posición.' };
    }
    if (changedBoot || changedSource) {
      if (changedBoot) { this.retiredBoots.push(this.last.boot_id); if (this.retiredBoots.length > 8) this.retiredBoots.shift(); }
      this.requestRelocalization();
    }
    if (!this.clockAnchor || changedBoot || changedSource) this.clockAnchor = { time_ms: scan.time_ms, observedAt };
    this.last = { boot_id: scan.boot_id, probe: scan.probe, seq: scan.seq, time_ms: scan.time_ms }; this.source = source;
    if (!this.map || this.map.occupied < 12 || this.map.free < 25) { this.state = 'notlocalized'; this.reason = 'El mapa no contiene suficiente espacio conocido y obstáculos.'; return { kind: this.state }; }
    // Any in-range fixed-scene feature can constrain pose. Range and angular
    // quadrant alone do not determine whether the SE(2) geometry is observable.
    const raw = cloud(scan);
    if (raw.length < 35) { this.state = 'lost'; this.reason = 'Pocos retornos LiDAR para localizarse dentro del mapa.'; this.consensus = null; return { kind: this.state }; }
    const started = clockNow();
    const canTrack = this.pose && this.poseAt !== null && observedAt - this.poseAt < 1500;
    let result = search(this.map, raw, canTrack ? this.pose : null);
    if (canTrack && (result.kind !== 'candidate' || Math.hypot(result.candidate.x - this.pose.x, result.candidate.y - this.pose.y) > .5 ||
      turnDistance(result.candidate.a, this.pose.a) > 15 * RAD)) result = search(this.map, raw);
    this.quality = result.quality ? { ...result.quality, search_ms: clockNow() - started } : null;
    if (result.kind !== 'candidate') { this.state = result.kind; this.reason = result.reason; this.consensus = null; return { kind: this.state }; }
    const candidate = result.candidate;
    if (canTrack && Math.hypot(candidate.x - this.pose.x, candidate.y - this.pose.y) <= .5 && turnDistance(candidate.a, this.pose.a) <= 15 * RAD) {
      this.pose = { x: candidate.x, y: candidate.y, a: candidate.a }; this.poseAt = observedAt; this.poseScan = { ...this.last }; this.state = 'tracking';
      this.quality.confirmations = CONFIRM; this.poseQuality = { ...this.quality }; this.reason = 'Posición global estimada por correspondencia LiDAR con el mapa fijo.'; return { kind: 'tracking' };
    }
    if (!this.consensus || distinct(this.consensus.pose, candidate, .25, 8 * RAD) || observedAt - this.consensus.started > 2000) {
      this.consensus = { pose: candidate, count: 1, started: observedAt, firstTime: scan.time_ms };
    } else { this.consensus.count++; this.consensus.pose = candidate; }
    this.quality.confirmations = this.consensus.count;
    if (this.consensus.count < CONFIRM || observedAt - this.consensus.started < 250 || ((scan.time_ms - this.consensus.firstTime) >>> 0) < 250) {
      this.state = 'searching'; this.reason = 'Hipótesis encontrada; esperando tres escaneos nuevos y coherentes antes de mostrar posición.'; return { kind: 'searching' };
    }
    this.pose = { x: candidate.x, y: candidate.y, a: candidate.a }; this.poseAt = observedAt; this.poseScan = { ...this.last }; this.state = 'tracking';
    this.poseQuality = { ...this.quality };
    this.reason = 'Posición global estimada por correspondencia LiDAR con el mapa fijo.'; return { kind: 'tracking' };
  }
  view(now) {
    const age = this.poseAt === null || !Number.isFinite(now) ? null : now - this.poseAt;
    const visible = this.pose && age !== null && age >= 0 && age < HOLD;
    const fresh = Boolean(visible && age < FRESH && this.state === 'tracking');
    const sensor = visible ? { x_m: this.pose.x, y_m: this.pose.y, yaw_deg_ccw: wrap(this.pose.a) / RAD } : null;
    let robot = null;
    if (sensor && this.map) {
      const yaw = wrap(this.pose.a - this.map.mount.yaw_deg_ccw * RAD), c = Math.cos(yaw), s = Math.sin(yaw);
      robot = { x_m: sensor.x_m - c * this.map.mount.x_m + s * this.map.mount.y_m,
        y_m: sensor.y_m - s * this.map.mount.x_m - c * this.map.mount.y_m, yaw_deg_ccw: yaw / RAD };
    }
    return { state: this.state === 'tracking' && !fresh ? 'stale' : this.state, reason: this.reason,
      pose: sensor, sensorPose: sensor ? { ...sensor } : null, robotPose: robot,
      scan: visible && this.poseScan ? { ...this.poseScan } : null,
      quality: visible && this.poseQuality ? { ...this.poseQuality } : this.quality ? { ...this.quality } : null,
      searchQuality: this.quality ? { ...this.quality } : null, observedAt: visible ? this.poseAt : null,
      ageMs: visible ? age : null, fresh, held: Boolean(visible && !fresh),
      mapId: this.map?.id || null, source: this.source, mappedSource: 'lidar-map', canRelocalize: Boolean(this.map) };
  }
  snapshot(now) { return this.view(now); }
}
