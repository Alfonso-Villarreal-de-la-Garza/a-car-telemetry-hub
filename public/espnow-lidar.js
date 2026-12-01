import { parseLidarFrame } from "./lidar.js";
import { parsePoseFrame } from "./navigation.js";
import { decodeRemoteWire, REMOTE_OP, REMOTE_MAX_AGE_MS, REMOTE_LIDAR_STATUS_MAX_AGE_MS, remoteIdentityProblem } from "./remote-control.js";

const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
const age = value => Number.isFinite(value) && value >= 0 && value <= 10000;
const encoder = new TextEncoder();
export const LIDAR_RADIO_MAX_LINE_BYTES = 2400;
export const LIDAR_STATUS_FRESH_MS = REMOTE_LIDAR_STATUS_MAX_AGE_MS;
export const LIDAR_RENEW_MS = 1000;

export function parseLidarStatus(line) {
  const fields = decodeRemoteWire(line, "L4", 8, 160);
  if (!fields || !fields.every(uint32) || !fields[0] || !fields[1] || fields[3] > 15) return null;
  const [boot_id, seq, time_ms, flags, probe, token, errors, dropped] = fields;
  return { boot_id, seq, time_ms, flags, probe, token, errors, dropped };
}

// This is a separate sequence domain from ACN1 wheel/control publications.
// No successful LiDAR parse can create or refresh a motor-command context.
export function parseEspNowLidarEnvelope(line) {
  if (typeof line !== "string" || line.length > LIDAR_RADIO_MAX_LINE_BYTES ||
      /[\r\n\u0000]/.test(line) || encoder.encode(line).length > LIDAR_RADIO_MAX_LINE_BYTES) return null;
  let value;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 6 || value.bridge !== "espnow-lidar" ||
      !uint32(value.receiver_session) || !value.receiver_session || !uint32(value.car_session) || !value.car_session ||
      !uint32(value.publication_sequence) || !uint32(value.transport_age_ms) || value.transport_age_ms > 1000 ||
      !value.lidar || typeof value.lidar !== "object" || Array.isArray(value.lidar) || !uint32(value.lidar.age_ms)) return null;
  const payload = value.lidar, totalAgeMs = payload.age_ms + value.transport_age_ms;
  if (!age(totalAgeMs)) return null;
  if (payload.kind === "status") {
    if (Object.keys(payload).length !== 3) return null;
    const status = parseLidarStatus(payload.wire);
    if (!status) return null;
    return { ...value, totalAgeMs, status };
  }
  if (payload.kind !== "scan" || Object.keys(payload).length !== 4 || !Array.isArray(payload.parts) || payload.parts.length !== 3 ||
      !Array.isArray(payload.poses) || payload.poses.length !== 3) return null;
  const parts = payload.parts.map(parseLidarFrame);
  if (parts.some((part, index) => !part || part.part !== index || part.duration_ms === undefined)) return null;
  const first = parts[0];
  if (parts.some(part => ["boot_id", "probe", "seq", "time_ms", "duration_ms"].some(key => part[key] !== first[key]))) return null;
  const poses = payload.poses.map(entry => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).length !== 2 || !uint32(entry.age_ms)) return null;
    const pose = parsePoseFrame(entry.wire), ageMs = entry.age_ms + value.transport_age_ms;
    return pose && pose.boot_id === first.boot_id ? { pose, ageMs } : null;
  });
  if (poses.some(pose => !pose)) return null;
  if (!poses.every(entry => entry.pose.valid === poses[0].pose.valid)) return null;
  return { ...value, totalAgeMs, parts, poses };
}

export class EspNowLidarReceiver {
  constructor({ clock = () => performance.now(), onScan = () => {}, onStatus = () => {}, onReset = () => {} } = {}) {
    this.clock = clock; this.onScan = onScan; this.onStatus = onStatus; this.onReset = onReset;
    this.context = null; this.disconnect();
  }
  disconnect() {
    this.receiverSession = null; this.carSession = null; this.sequence = null;
    this.lastPayload = null; this.retiredReceivers = []; this.retiredCars = [];
  }
  setContext(context) {
    const before = this.context;
    this.context = context;
    if (!context || before && (before.carSession !== context.carSession || before.bootId !== context.bootId)) {
      this.disconnect(); this.onReset();
    }
  }
  acceptLine(line) {
    const value = parseEspNowLidarEnvelope(line), now = this.clock();
    if (!value || !Number.isFinite(now)) return { kind: "invalid" };
    const boot = value.status?.boot_id ?? value.parts[0].boot_id;
    if (!this.context?.connected || this.context.source !== "espnow" || this.context.carSession !== value.car_session || this.context.bootId !== boot)
      return { kind: "unbound" };
    if (this.retiredReceivers.includes(value.receiver_session) || this.retiredCars.includes(value.car_session)) return { kind: "replay" };
    const changedReceiver = this.receiverSession !== null && this.receiverSession !== value.receiver_session;
    const changedCar = this.carSession !== null && this.carSession !== value.car_session;
    if (changedReceiver || changedCar) {
      if (changedReceiver) this.retiredReceivers = [...this.retiredReceivers, this.receiverSession].slice(-8);
      if (changedCar) this.retiredCars = [...this.retiredCars, this.carSession].slice(-8);
      this.sequence = null; this.lastPayload = null; this.onReset();
    }
    if (this.sequence !== null && !newer(value.publication_sequence, this.sequence)) {
      if (value.publication_sequence !== this.sequence) return { kind: "replay" };
      return { kind: JSON.stringify(value.lidar) === this.lastPayload ? "same" : "invalid" };
    }
    this.receiverSession = value.receiver_session; this.carSession = value.car_session;
    this.sequence = value.publication_sequence; this.lastPayload = JSON.stringify(value.lidar);
    if (value.status) {
      if (value.totalAgeMs >= LIDAR_STATUS_FRESH_MS) return { kind: "stale" };
      this.onStatus(value.status, value.totalAgeMs); return { kind: "status" };
    }
    // age_ms is measured from the closing scan boundary, not the midpoint.
    // Downstream L2 consumers add the known half-duration exactly once.
    if (value.totalAgeMs + value.parts[0].duration_ms / 2 >= 500) return { kind: "stale" };
    this.onScan(value.lidar.parts, value.poses, value.totalAgeMs);
    return { kind: "scan" };
  }
}

// The sensor lease is independent of the autonomous motor lease. It never
// arms, stops, or renews motors, and no timer survives a source/boot change.
export class WirelessLidarControl {
  constructor(client, { clock = () => performance.now(), onChange = () => {}, token = () =>
    ((globalThis.crypto?.getRandomValues?.(new Uint32Array(1))[0] || Math.floor(Math.random() * 0xffffffff)) >>> 0) || 1,
    setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout } = {}) {
    this.client = client; this.clock = clock; this.onChange = onChange; this.token = token;
    this.setTimeout = (fn, delay) => setTimeoutImpl(fn, delay); this.clearTimeout = id => clearTimeoutImpl(id);
    this.status = null; this.statusAt = null; this.owner = null; this.timer = null;
    this.waitTask = null;
    this.busy = false; this.hidden = false; this.notice = "";
  }
  statusFresh(now = this.clock()) {
    return this.status && Number.isFinite(now) && now >= this.statusAt && now - this.statusAt < LIDAR_STATUS_FRESH_MS &&
      this.status.boot_id === this.client.context?.bootId;
  }
  acceptStatus(record, ageMs = 0) {
    const now = this.clock();
    if (!record || !age(ageMs) || ageMs >= LIDAR_STATUS_FRESH_MS || !Number.isFinite(now)) return false;
    if (this.status && record.boot_id === this.status.boot_id && !newer(record.seq, this.status.seq)) {
      if (record.seq !== this.status.seq || JSON.stringify(record) !== JSON.stringify(this.status)) return false;
      this.statusAt = Math.min(this.statusAt, now - ageMs); return true;
    }
    if (this.status && record.boot_id === this.status.boot_id && record.time_ms !== this.status.time_ms &&
        !newer(record.time_ms, this.status.time_ms)) return false;
    this.status = { ...record }; this.statusAt = now - ageMs;
    if (this.owner && record.token === this.owner.token && (record.flags & 12) === 12) this.owner.observedActive = true;
    else if (this.owner && (this.owner.observedActive || now - this.owner.startedAt >= 2500))
      this.release("Escaneo detenido por el carrito; vuelve a iniciarlo manualmente.");
    this.onChange(); return true;
  }
  canStart() {
    return !this.busy && !this.owner && !this.hidden && this.statusFresh() && (this.status.flags & 1) !== 0 &&
      (this.status.flags & 6) === 0 && (this.client.problem({ disarmed: true }) === null || this.canWaitForStart());
  }
  canWaitForStart() {
    const context = this.client.context, now = this.clock();
    const ageMs = context?.ageMs + now - context?.receivedAt;
    return Number.isFinite(ageMs) && ageMs >= REMOTE_MAX_AGE_MS && ageMs <= 1500 && this.client.configurationMayWait();
  }
  cancelWait(message = "Espera de escaneo cancelada.") {
    const entry = this.waitTask;
    if (!entry) return false;
    this.waitTask = null; this.clearTimeout(entry.timer);
    entry.reject(new Error(message)); return true;
  }
  waitForFreshCore(binding, { renewing = false, owner = null } = {}) {
    // Wait for genuinely fresh evidence; no timestamp or send guard is changed.
    const deadline = this.clock() + (renewing ? 500 : 1500);
    return new Promise((resolve, reject) => {
      const entry = { timer: null, reject };
      const finish = error => {
        if (this.waitTask !== entry) return;
        this.waitTask = null; this.clearTimeout(entry.timer);
        if (error) reject(new Error(error)); else resolve();
      };
      const check = () => {
        const context = this.client.context, now = this.clock();
        if (this.waitTask !== entry) return;
        if (this.hidden || !context?.connected || context.source !== "espnow" ||
            context.carSession !== binding.carSession || context.bootId !== binding.bootId ||
            renewing && this.owner !== owner) return finish("Cambió la conexión o la sesión del escaneo.");
        if (!Number.isFinite(now) || now >= deadline) return finish("No llegó telemetría reciente para el LiDAR; vuelve a intentarlo.");
        if (!renewing && (!this.statusFresh(now) || !(this.status.flags & 1) || (this.status.flags & 6)))
          return finish("Cambió el estado del LiDAR mientras se esperaba telemetría.");
        if (renewing) {
          if (this.status?.boot_id !== binding.bootId || this.status.token !== owner.token || (this.status.flags & 9) !== 9)
            return finish("Cambió el permiso del sensor mientras se esperaba su estado.");
          if (this.statusFresh(now)) return finish();
          entry.timer = this.setTimeout(check, 20); return;
        }
        const problem = this.client.problem({ disarmed: true });
        if (!problem) return finish();
        // These checks only classify an expired core; the original record is
        // retained, and client.request independently checks <600 ms at send.
        const mayWait = this.client.configurationMayWait();
        if (!mayWait) return finish(problem);
        entry.timer = this.setTimeout(check, 20);
      };
      this.waitTask = entry; check();
    });
  }
  canStop() { return !this.busy && this.statusFresh() && this.client.context?.connected === true; }
  release(notice = "") {
    if (this.cancelWait()) this.busy = false;
    if (this.timer !== null) this.clearTimeout(this.timer);
    this.timer = null; this.owner = null;
    if (notice) this.notice = notice;
    this.onChange();
  }
  disconnect() { this.release(); this.status = null; this.statusAt = null; this.busy = false; this.notice = ""; this.onChange(); }
  async start() {
    if (!this.canStart()) throw new Error("Espera estado LiDAR reciente y detén/desarma el carrito antes de iniciar.");
    const context = this.client.context, token = this.token();
    if (!uint32(token) || !token) throw new Error("No se pudo crear la sesión del LiDAR.");
    this.busy = true; this.notice = "Solicitando escaneo inalámbrico…"; this.onChange();
    try {
      if (this.client.problem({ disarmed: true })) {
        this.notice = "Esperando una lectura nueva para iniciar el LiDAR…"; this.onChange();
        await this.waitForFreshCore(context);
      }
      if (this.hidden || this.client.context?.carSession !== context.carSession || this.client.context?.bootId !== context.bootId ||
          !this.statusFresh() || !(this.status.flags & 1) || (this.status.flags & 6))
        throw new Error("Cambió la sesión o el estado antes de iniciar el escaneo.");
      await this.client.request(REMOTE_OP.LIDAR_START, { a: token });
      if (this.hidden || this.client.context?.carSession !== context.carSession || this.client.context?.bootId !== context.bootId)
        throw new Error("Cambió la sesión antes de iniciar el escaneo.");
      this.owner = { carSession: context.carSession, bootId: context.bootId, token, observedActive: false, startedAt: this.clock() };
      this.notice = "Escaneo ESP-NOW activo · puedes conducir despacio; renovación cada segundo";
      this.schedule();
    } catch (error) { this.release(); this.notice = error.message; throw error; }
    finally { this.busy = false; this.onChange(); }
  }
  schedule() {
    if (this.timer !== null) this.clearTimeout(this.timer);
    this.timer = this.setTimeout(() => { this.timer = null; this.renew(); }, LIDAR_RENEW_MS);
  }
  async renew() {
    const owner = this.owner, context = this.client.context;
    if (!owner) return;
    if (this.hidden || owner.carSession !== context?.carSession || owner.bootId !== context?.bootId || !context?.connected) {
      this.release("Escaneo sin renovación: se detendrá por su supervisión de 3 s."); return;
    }
    try {
      // The independent sensor lease uses its own live L4 witness. Stale
      // wheel/PID publications cannot renew motors or prevent sensor renewal.
      if (!this.statusFresh()) await this.waitForFreshCore(context, { renewing: true, owner });
      if (!this.statusFresh() || this.status.token !== owner.token || (this.status.flags & 9) !== 9)
        throw new Error("Espera el estado LiDAR reciente de este permiso.");
      await this.client.request(REMOTE_OP.LIDAR_RENEW, { a: owner.token }, { track: false,
        sensorLease: { status: { ...this.status }, statusAt: this.statusAt,
          carSession: owner.carSession, clientSession: this.client.clientSession } });
      if (this.owner === owner) this.schedule();
    } catch (error) { if (this.owner === owner) this.release(`Escaneo sin renovación: ${error.message}`); }
  }
  async stop() {
    this.release();
    if (!this.canStop()) throw new Error("Espera identificación reciente del LiDAR para detenerlo.");
    this.busy = true; this.notice = "Solicitando parada del LiDAR…"; this.onChange();
    try { await this.client.request(REMOTE_OP.LIDAR_STOP); this.notice = "LiDAR detenido"; }
    catch (error) { this.notice = error.message; throw error; }
    finally { this.busy = false; this.onChange(); }
  }
  setHidden(hidden) {
    this.hidden = Boolean(hidden);
    if (this.hidden && this.owner) this.stop().catch(() => {});
    else if (this.hidden && this.waitTask) this.release("Escaneo pendiente cancelado al ocultar la página.");
  }
}
