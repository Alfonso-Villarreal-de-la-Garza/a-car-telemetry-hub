import { LidarMapLocalizer } from './lidar-map-localization.js';

const FRESH = 500, HOLD = 5000;
const clockDefault = () => globalThis.performance?.now?.() ?? Date.now();
const absoluteNow = () => globalThis.performance?.timeOrigin !== undefined
  ? performance.timeOrigin + performance.now() : Date.now();
const empty = (mapId = null, reason = 'Carga un mapa fijo y espera escaneos nuevos.') => ({
  state: mapId ? 'searching' : 'notlocalized', reason, mapId, pose: null,
  sensorPose: null, robotPose: null, scan: null, quality: null, ageMs: null,
  fresh: false, held: false, canRelocalize: Boolean(mapId), mappedSource: 'lidar-map',
});

// A single worker job plus one replaceable latest scan. Search work never
// runs on the browser's serial/render thread; late answers cannot renew age.
export class LidarMapLocalizationClient {
  constructor({ clock = clockDefault, onUpdate = () => {}, workerFactory,
    synchronous = typeof window === 'undefined' && !workerFactory } = {}) {
    this.clock = clock; this.onUpdate = onUpdate; this.generation = 0; this.nextJob = 0;
    this.active = null; this.pending = null; this.worker = null; this.disposed = false;
    this.current = empty(); this.asOf = clock(); this.mapId = null;
    if (synchronous) { this.core = new LidarMapLocalizer(); return; }
    try {
      const factory = workerFactory || ((url, options) => new Worker(url, options));
      this.worker = factory(new URL('./lidar-map-localization-worker.js', import.meta.url), { type: 'module' });
      this.worker.onmessage = event => this.receive(event.data);
      this.worker.onerror = () => this.fail('No pudo iniciarse el cálculo de localización. Recarga el panel.');
    } catch { this.fail('Este navegador no permite el cálculo de localización en segundo plano.'); }
  }
  fail(reason) {
    this.worker?.terminate(); this.worker = null;
    this.pending = this.active = null; this.current = { ...empty(this.mapId, reason), state: 'unavailable', canRelocalize: false };
    this.asOf = this.clock();
    queueMicrotask(() => { if (!this.disposed) this.onUpdate(); });
  }
  command(type, data = {}, now = this.clock()) {
    if (this.disposed) return;
    this.generation++; this.pending = null; this.current = empty(this.mapId); this.asOf = now;
    if (!this.worker) {
      this.fail('Este navegador no permite el cálculo de localización en segundo plano.'); return;
    }
    if (this.worker && !this.disposed) this.worker.postMessage({ type, generation: this.generation,
      now, sentAbs: absoluteNow(), ...data });
  }
  setMap(map, now = this.clock()) {
    if (this.core) return this.core.setMap(map, now);
    this.mapId = map?.id || null; this.command('map', { map }, now);
    return { kind: map ? 'map' : 'cleared' };
  }
  requestRelocalization() {
    if (this.core) return this.core.requestRelocalization();
    this.command('relocalize');
  }
  clearConnection() {
    if (this.core) return this.core.clearConnection();
    this.command('clear'); this.current.reason = 'Sin escaneos recientes para localizar el LiDAR.';
  }
  acceptScan(scan, now = this.clock(), { ageMs = 0, source = 'usb' } = {}) {
    if (this.core) return this.core.acceptScan(scan, now, { ageMs, source });
    if (this.disposed || !this.worker || !scan || !Array.isArray(scan.distances) || scan.distances.length !== 180 ||
        !Number.isFinite(now) || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= FRESH) return { kind: 'invalid' };
    this.pending = { generation: this.generation, scan: { ...scan, distances: [...scan.distances] },
      observedAt: now - ageMs, source };
    this.pump(); return { kind: 'queued' };
  }
  pump() {
    if (this.disposed || this.active || !this.pending || !this.worker) return;
    const job = this.pending; this.pending = null;
    const now = this.clock(), ageMs = now - job.observedAt;
    if (job.generation !== this.generation || ageMs < 0 || ageMs >= FRESH) return;
    this.active = { jobId: ++this.nextJob, generation: job.generation };
    this.worker.postMessage({ type: 'scan', ...this.active, scan: job.scan, source: job.source,
      now, ageMs, sentAbs: absoluteNow() });
  }
  receive(message) {
    if (this.disposed || !message || !['result', 'ack'].includes(message.type)) return;
    if (message.type === 'result') {
      if (!this.active || message.jobId !== this.active.jobId) return;
      this.active = null;
    }
    if (message.generation === this.generation && message.snapshot && Number.isFinite(message.asOf)) {
      this.current = message.snapshot; this.asOf = message.asOf;
      this.onUpdate();
    }
    this.pump();
  }
  view(now = this.clock()) {
    if (this.core) return this.core.view(now);
    const result = structuredClone(this.current), elapsed = Math.max(0, now - this.asOf);
    if (!Number.isFinite(now) || !Number.isFinite(elapsed)) return empty(this.mapId);
    const age = Number.isFinite(result.ageMs) ? result.ageMs + elapsed : null;
    const hasPose = Boolean(result.sensorPose || result.pose);
    const visible = hasPose && age !== null && age >= 0 && age < HOLD;
    const fresh = Boolean(visible && age < FRESH && result.fresh === true && result.state === 'tracking');
    if (!visible) { result.pose = result.sensorPose = result.robotPose = result.scan = null; }
    if (result.state === 'tracking' && !fresh) result.state = 'stale';
    result.ageMs = visible ? age : null; result.fresh = fresh; result.held = Boolean(visible && !fresh);
    return result;
  }
  snapshot(now = this.clock()) { return this.view(now); }
  destroy() { this.disposed = true; this.pending = this.active = null; this.worker?.terminate(); }
}
