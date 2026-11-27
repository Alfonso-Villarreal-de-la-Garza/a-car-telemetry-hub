// LiDAR-only local registration. The initial raw scan is fixed: no wheel pose,
// IMU, occupancy-grid edits, accumulated scan map, or absolute-accuracy claim.
const FRESH_MS = 500, HOLD_MS = 5000, MAX_GAP_MS = 2000;
const MIN_POINTS = 30, MIN_PAIRS = 24, MAX_STEP_M = .5, MAX_STEP_RAD = Math.PI / 12;
const uint32 = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const positive = n => uint32(n) && n > 0;
const newer = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
const delta32 = (a, b) => ((a - b + 0x80000000) >>> 0) - 0x80000000;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const identity = scan => Object.fromEntries(['boot_id', 'probe', 'seq', 'time_ms'].map(k => [k, scan[k]]));
const validScan = s => Boolean(s && ['boot_id', 'probe', 'seq'].every(k => positive(s[k])) && uint32(s.time_ms) &&
  Array.isArray(s.distances) && s.distances.length === 180 && s.distances.every(n => Number.isInteger(n) && n >= 0 && n <= 65535));
const validTime = (now, age) => Number.isFinite(now) && now >= 0 && Number.isFinite(age) && age >= 0;
const cloneScan = scan => ({ ...identity(scan), distances: [...scan.distances] });

function points(scan) {
  return scan.distances.flatMap((q2, bin) => {
    const r = q2 / 4000, a = (2 * bin + 1) * Math.PI / 180;
    return r >= .2 && r <= 12 ? [{ x: r * Math.cos(a), y: -r * Math.sin(a), bin }] : [];
  });
}
function normals(raw) {
  const result = [];
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i], a = raw[(i + raw.length - 1) % raw.length], b = raw[(i + 1) % raw.length];
    if (((p.bin - a.bin + 180) % 180) > 3 || ((b.bin - p.bin + 180) % 180) > 3) continue;
    const limit = Math.min(.8, Math.max(.25, Math.hypot(p.x, p.y) * .15));
    if (Math.hypot(a.x - p.x, a.y - p.y) > limit || Math.hypot(b.x - p.x, b.y - p.y) > limit) continue;
    const tx = b.x - a.x, ty = b.y - a.y, length = Math.hypot(tx, ty);
    if (length < .01) continue;
    result.push({ ...p, nx: -ty / length, ny: tx / length });
  }
  return result;
}
function eigenvalues(matrix) {
  const a = matrix.map(row => [...row]);
  for (let iteration = 0; iteration < 18; iteration++) {
    let p = 0, q = 1;
    for (const [i, j] of [[0, 2], [1, 2]]) if (Math.abs(a[i][j]) > Math.abs(a[p][q])) { p = i; q = j; }
    if (Math.abs(a[p][q]) < 1e-12) break;
    const angle = .5 * Math.atan2(2 * a[p][q], a[q][q] - a[p][p]), c = Math.cos(angle), s = Math.sin(angle);
    const app = a[p][p], aqq = a[q][q], apq = a[p][q];
    a[p][p] = c * c * app - 2 * s * c * apq + s * s * aqq;
    a[q][q] = s * s * app + 2 * s * c * apq + c * c * aqq;
    a[p][q] = a[q][p] = 0;
    for (let k = 0; k < 3; k++) if (k !== p && k !== q) {
      const akp = a[k][p], akq = a[k][q];
      a[k][p] = a[p][k] = c * akp - s * akq;
      a[k][q] = a[q][k] = s * akp + c * akq;
    }
  }
  return [a[0][0], a[1][1], a[2][2]].sort((a, b) => a - b);
}
function solve(h, b) {
  const a = h.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) if (Math.abs(a[row][col]) > Math.abs(a[pivot][col])) pivot = row;
    if (Math.abs(a[pivot][col]) < 1e-9) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const divisor = a[col][col]; for (let k = col; k < 4; k++) a[col][k] /= divisor;
    for (let row = 0; row < 3; row++) if (row !== col) {
      const factor = a[row][col]; for (let k = col; k < 4; k++) a[row][k] -= factor * a[col][k];
    }
  }
  return a.map(row => row[3]);
}
function pairs(raw, pose, reference, residualLimit = .35) {
  const c = Math.cos(pose.a), s = Math.sin(pose.a), selected = new Map();
  for (const p of raw) {
    const rx = c * p.x - s * p.y, ry = s * p.x + c * p.y, x = rx + pose.x, y = ry + pose.y;
    let nearest = -1, distance = .7 ** 2;
    for (let i = 0; i < reference.length; i++) {
      const q = reference[i], squared = (x - q.x) ** 2 + (y - q.y) ** 2;
      if (squared < distance) { distance = squared; nearest = i; }
    }
    if (nearest < 0) continue;
    const q = reference[nearest], residual = q.nx * (x - q.x) + q.ny * (y - q.y);
    if (Math.abs(residual) > residualLimit) continue;
    const candidate = { q, rx, ry, residual, distance };
    if (!selected.has(nearest) || selected.get(nearest).distance > distance) selected.set(nearest, candidate);
  }
  return [...selected.values()];
}
function information(matches, lever) {
  const h = Array.from({ length: 3 }, () => [0, 0, 0]), b = [0, 0, 0];
  for (const { q, rx, ry, residual } of matches) {
    const j = [q.nx, q.ny, (-q.nx * ry + q.ny * rx) / lever], weight = Math.min(1, .06 / Math.max(1e-12, Math.abs(residual)));
    for (let r = 0; r < 3; r++) {
      b[r] -= weight * j[r] * residual;
      for (let c = 0; c < 3; c++) h[r][c] += weight * j[r] * j[c];
    }
  }
  const eigen = eigenvalues(h), ratio = eigen[2] > 0 ? Math.max(0, eigen[0] / eigen[2]) : 0;
  return { h, b, ratio, minimum: eigen[0] / Math.max(1, matches.length) };
}
function referenceFor(scan) {
  const raw = points(scan), reference = normals(raw);
  if (raw.length < MIN_POINTS || reference.length < MIN_POINTS) return null;
  const lever = Math.min(8, Math.max(.5, Math.sqrt(reference.reduce((sum, p) => sum + p.x * p.x + p.y * p.y, 0) / reference.length)));
  const matched = reference.map(q => ({ q, rx: q.x, ry: q.y, residual: 0 })), info = information(matched, lever);
  return info.ratio >= .025 && info.minimum >= .005 ? { raw, points: reference, lever, observability: info.ratio } : null;
}
function register(raw, reference, previous) {
  if (raw.length < MIN_POINTS) return { ok: false, reason: 'Pocos retornos válidos para estimar desplazamiento.' };
  const pose = { ...previous }; let iterations = 0, converged = false;
  for (; iterations < 24; iterations++) {
    const matched = pairs(raw, pose, reference.points), info = information(matched, reference.lever);
    if (matched.length < MIN_PAIRS || info.ratio < .004 || info.minimum < .002)
      return { ok: false, reason: 'Geometría insuficiente o ambigua: no se puede separar giro y desplazamiento.' };
    const step = solve(info.h, info.b); if (!step) return { ok: false, reason: 'Registro LiDAR no observable.' };
    const da = step[2] / reference.lever;
    const gain = Math.min(1, .15 / Math.max(1e-12, Math.hypot(step[0], step[1])), (Math.PI / 36) / Math.max(1e-12, Math.abs(da)));
    pose.x += gain * step[0]; pose.y += gain * step[1]; pose.a = wrap(pose.a + gain * da);
    if (Math.hypot(step[0], step[1]) < .0015 && Math.abs(da) < .0006) { converged = true; break; }
  }
  const matched = pairs(raw, pose, reference.points, .12), info = information(matched, reference.lever);
  const quality = { rmse_m: matched.length ? Math.sqrt(matched.reduce((sum, p) => sum + p.residual ** 2, 0) / matched.length) : null,
    inlier_ratio: matched.length / raw.length, inliers: matched.length, points: raw.length,
    observability_ratio: info.ratio, iterations: iterations + 1 };
  if (!converged || matched.length < MIN_PAIRS || quality.inlier_ratio < .5 || quality.rmse_m > .07 || info.ratio < .025 || info.minimum < .005)
    return { ok: false, quality, reason: 'Registro rechazado por correspondencia, residuo o geometría insuficientes.' };
  if (Math.hypot(pose.x - previous.x, pose.y - previous.y) > MAX_STEP_M || Math.abs(wrap(pose.a - previous.a)) > MAX_STEP_RAD)
    return { ok: false, quality, reason: 'Movimiento demasiado grande para este registro local; fija una referencia nueva.' };
  return { ok: true, pose, quality };
}

export class LidarOdometry {
  constructor() { this.everReferenced = false; this.retiredBoots = []; this.clear(); }
  clear() {
    this.reference = null; this.referenceId = null; this.source = null; this.last = null;
    this.latestRaw = null; this.rawAt = null; this.pose = null; this.poseAt = null; this.goodTime = null;
    this.quality = null; this.state = 'waiting'; this.reason = 'Esperando una referencia LiDAR con geometría suficiente.';
    this.requiresReset = this.everReferenced;
  }
  clearConnection() { this.clear(); }
  resetReference(scan = null, now, { ageMs = 0, source = this.source || 'usb' } = {}) {
    const candidate = scan || this.latestRaw;
    if (candidate && (this.retiredBoots.includes(candidate.boot_id) || (this.last && candidate.boot_id === this.last.boot_id &&
        !(candidate.time_ms === this.last.time_ms && candidate.probe === this.last.probe && candidate.seq === this.last.seq) &&
        (!newer(candidate.time_ms, this.last.time_ms) || (candidate.probe === this.last.probe ? !newer(candidate.seq, this.last.seq) : !newer(candidate.probe, this.last.probe))))))
      return { kind: 'rejected', reason: 'Un escaneo anterior o de un arranque retirado no puede fijar una referencia nueva.' };
    if (scan && this.latestRaw && candidate.boot_id === this.latestRaw.boot_id && candidate.probe === this.latestRaw.probe && candidate.seq === this.latestRaw.seq &&
        JSON.stringify(candidate.distances) !== JSON.stringify(this.latestRaw.distances))
      return { kind: 'rejected', reason: 'La referencia no coincide con el último escaneo recibido.' };
    const age = scan && this.latestRaw && candidate.boot_id === this.latestRaw.boot_id && candidate.probe === this.latestRaw.probe && candidate.seq === this.latestRaw.seq
      ? Math.max(ageMs, now - this.rawAt) : scan ? ageMs : now - this.rawAt;
    if (!validScan(candidate) || !validTime(now, age) || age >= FRESH_MS || !['usb', 'wifi', 'espnow'].includes(source))
      return { kind: 'rejected', reason: 'Espera un escaneo LiDAR nuevo de menos de medio segundo.' };
    const reference = referenceFor(candidate);
    if (!reference) return { kind: 'rejected', reason: 'La referencia necesita superficies en varias direcciones; una pared o pasillo no basta.' };
    this.reference = reference; this.referenceId = identity(candidate); this.source = source;
    this.latestRaw = cloneScan(candidate); this.rawAt = now - age; this.last = identity(candidate);
    this.pose = { x: 0, y: 0, a: 0 }; this.poseAt = now - age; this.goodTime = candidate.time_ms;
    this.everReferenced = true; this.requiresReset = false; this.state = 'reference';
    this.quality = { rmse_m: 0, inlier_ratio: reference.points.length / reference.raw.length, inliers: reference.points.length, points: reference.raw.length,
      observability_ratio: reference.observability, iterations: 0 };
    this.reason = 'Referencia LiDAR fija; desplazamiento inicial en cero. Estimación local, sin encoders.';
    return { kind: 'reference' };
  }
  setReference(...args) { return this.resetReference(...args); }
  acceptScan(scan, now, { ageMs = 0, source = 'usb' } = {}) {
    if (!validScan(scan) || !validTime(now, ageMs) || ageMs >= FRESH_MS || !['usb', 'wifi', 'espnow'].includes(source))
      return { kind: 'invalid', reason: 'Escaneo LiDAR inválido o vencido.' };
    if (this.retiredBoots.includes(scan.boot_id)) return { kind: 'replay' };
    if (this.last && scan.boot_id === this.last.boot_id) {
      if (!newer(scan.time_ms, this.last.time_ms) || (scan.probe === this.last.probe ? !newer(scan.seq, this.last.seq) : !newer(scan.probe, this.last.probe)))
        return { kind: 'replay' };
    }
    const changedBoot = this.last && this.last.boot_id !== scan.boot_id, changedSource = this.source && this.source !== source;
    if (changedBoot || changedSource) {
      if (changedBoot) { this.retiredBoots.push(this.last.boot_id); if (this.retiredBoots.length > 8) this.retiredBoots.shift(); }
      this.clear(); this.requiresReset = true; this.state = 'unreferenced';
      this.reason = 'Cambió el arranque o la fuente. Fija explícitamente una referencia LiDAR nueva.';
    }
    this.last = identity(scan); this.latestRaw = cloneScan(scan); this.rawAt = now - ageMs; this.source = source;
    if (!this.reference) {
      if (!this.requiresReset) return this.resetReference(null, now, { source });
      return { kind: 'unreferenced', reason: this.reason };
    }
    if (this.goodTime === null || delta32(scan.time_ms, this.goodTime) > MAX_GAP_MS || now - ageMs - this.poseAt > MAX_GAP_MS) {
      this.requiresReset = true; this.state = 'lost'; this.reason = 'Seguimiento perdido tras una pausa; fija una referencia LiDAR nueva.';
      return { kind: 'lost', reason: this.reason };
    }
    if (this.requiresReset) return { kind: 'lost', reason: this.reason };
    const result = register(points(scan), this.reference, this.pose);
    if (!result.ok) { this.state = 'lost'; this.reason = result.reason; this.quality = result.quality || null; return { kind: 'rejected', reason: result.reason }; }
    this.pose = result.pose; this.quality = result.quality; this.poseAt = now - ageMs; this.goodTime = scan.time_ms;
    this.state = 'tracking'; this.reason = 'Desplazamiento estimado solo con LiDAR respecto a la referencia fija.';
    return { kind: 'tracking' };
  }
  view(now) {
    const age = this.poseAt === null || !Number.isFinite(now) ? null : now - this.poseAt;
    const visible = age !== null && age >= 0 && age < HOLD_MS;
    const fresh = visible && age < FRESH_MS && ['reference', 'tracking'].includes(this.state);
    const pose = visible ? { x_m: this.pose.x, y_m: this.pose.y, yaw_deg_ccw: this.pose.a * 180 / Math.PI } : null;
    const rawAge = this.rawAt === null ? null : now - this.rawAt;
    return { state: !fresh && this.poseAt !== null && ['reference', 'tracking'].includes(this.state) ? 'stale' : this.state,
      reason: age !== null && age >= HOLD_MS ? 'La estimación LiDAR venció; no se muestra una posición actual.' : this.reason,
      pose, delta: pose ? { ...pose } : null, quality: this.quality ? { ...this.quality } : null,
      ageMs: visible ? age : null, fresh, held: visible && !fresh,
      rawAgeMs: rawAge !== null && rawAge >= 0 ? rawAge : null,
      canResetReference: rawAge !== null && rawAge >= 0 && rawAge < FRESH_MS && Boolean(this.latestRaw && referenceFor(this.latestRaw)),
      reference: this.referenceId ? { ...this.referenceId } : null, source: this.source, referenceFrozen: true };
  }
  snapshot(now) { return this.view(now); }
}
