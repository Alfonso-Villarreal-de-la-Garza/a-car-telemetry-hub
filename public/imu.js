export const IMU_MAX_AGE_MS = 500;
export const IMU_SOURCE_MAX_AGE_MS = 30;
export const IMU_FRAME_BYTES = 128;
const keys = ["boot_id", "origin_seq", "seq", "time_ms", "age_ms", "flags", "calibration", "fault", "yaw_mdeg", "rate_mdps"];
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
const frameKey = value => `${value.boot_id}:${value.origin_seq}`;
const headingValid = value => value.boot_id !== 0 && value.origin_seq !== 0 && value.flags === 31 &&
  value.calibration === 2 && value.fault === 0 && value.age_ms <= IMU_SOURCE_MAX_AGE_MS;
const relativeHeading = (record, reference, source) => {
  const raw = record?.yaw_mdeg ?? 0;
  const origin = reference && record && reference.frame === frameKey(record) && reference.source === source ? reference.yaw : null;
  return (origin === null ? raw : ((raw - origin + 180000) % 360000 + 360000) % 360000 - 180000) / 1000;
};

export function validateImuRecord(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || !keys.slice(0, 8).every(key => uint32(value[key])) ||
      value.flags > 31 || value.calibration > 3 || value.fault > 6 ||
      !Number.isInteger(value.yaw_mdeg) || Math.abs(value.yaw_mdeg) > 180000 ||
      !Number.isInteger(value.rate_mdps) || Math.abs(value.rate_mdps) > 500000) return null;
  if ((value.flags & 16) !== 0 && !headingValid(value)) return null;
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}
export function parseImuFrame(line) {
  if (typeof line !== "string" || line.length >= IMU_FRAME_BYTES) return null;
  const match = /^@([^*\r\n]+)\*([0-9a-fA-F]{4})$/.exec(line.replace(/\n$/, "").replace(/\r$/, ""));
  if (!match) return null;
  let crc = 0xffff;
  for (let index = 0; index < match[1].length; index++) {
    crc ^= match[1].charCodeAt(index) << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  if (crc !== Number.parseInt(match[2], 16)) return null;
  const fields = match[1].split(",");
  if (fields.length !== 11 || fields[0] !== "I1" ||
      !fields.slice(1).every((field, index) => (index >= 8 ? /^-?\d+$/ : /^\d+$/).test(field))) return null;
  return validateImuRecord(Object.fromEntries(keys.map((key, index) => [key, Number(fields[index + 1])])));
}

function unavailableReason(record, fresh) {
  if (!record) return "En espera de la IMU";
  if (record.fault) return ["", "Configuración de la IMU no válida", "Falla de lectura de la IMU", "IMU no identificada",
    "Falla de configuración de la IMU", "Referencia perdida por una pausa de muestreo", "Giroscopio fuera de rango"][record.fault];
  if (record.calibration === 1) return "Calibrando la IMU · mantén el carrito quieto";
  if (record.calibration === 3) return "La calibración de la IMU no se completó";
  if (!(record.flags & 1)) return "IMU no detectada";
  if (!(record.flags & 2)) return "IMU sin configurar";
  if (!(record.flags & 4) || record.age_ms > IMU_SOURCE_MAX_AGE_MS) return "Muestra de la IMU no válida o vencida";
  if (!(record.flags & 8) || record.calibration !== 2) return "IMU sin calibrar";
  if (!(record.flags & 16) || !record.boot_id || !record.origin_seq) return "IMU sin referencia de giro";
  return fresh ? "Giro relativo de la IMU · 0° es el origen elegido" : "Sin datos recientes de la IMU";
}

// This is a read-only relative gyro heading, independent of wheel odometry.
export class ImuTracker {
  constructor() { this.disconnect(); }
  disconnect() {
    this.record = null; this.observation = null; this.expiresAt = null;
    this.source = null; this.authoritative = false; this.retiredFrames = [];
    this.reference = null;
  }
  fresh(now) {
    return Number.isFinite(now) && this.observation !== null && headingValid(this.observation) &&
      this.expiresAt !== null && now < this.expiresAt;
  }
  view(now) {
    const valid = this.fresh(now);
    return { valid, headingError: valid ? relativeHeading(this.observation, this.reference, this.source) : null,
      status: unavailableReason(this.observation, valid), authoritative: this.authoritative,
      boot_id: this.observation?.boot_id ?? null, origin_seq: this.observation?.origin_seq ?? null,
      time_ms: this.observation?.time_ms ?? null,
      age_ms: this.expiresAt === null ? null : IMU_MAX_AGE_MS - (this.expiresAt - now) };
  }
  // Presentation only: calibration/flags remain mandatory, while observer
  // expiry is reported explicitly. Never use this to zero a reference.
  headingPresentation(now) {
    if (!Number.isFinite(now) || !this.observation || !headingValid(this.observation) || this.expiresAt === null) return null;
    return { headingError: relativeHeading(this.observation, this.reference, this.source),
      age_ms: IMU_MAX_AGE_MS + now - this.expiresAt };
  }
  canZeroReference(now) { return this.fresh(now); }
  zeroReference(now) {
    if (!this.canZeroReference(now)) return false;
    this.reference = { frame: frameKey(this.observation), source: this.source, yaw: this.observation.yaw_mdeg };
    return true;
  }
  // Explicitly bounded local display zero; measurement freshness is unchanged.
  prepareDisplayedReferenceZero(now, maxAgeMs = 5000) {
    const record = this.observation, source = this.source, expiresAt = this.expiresAt;
    const ageMs = IMU_MAX_AGE_MS + now - expiresAt;
    if (!Number.isFinite(now) || !record || !headingValid(record) || !Number.isFinite(expiresAt) ||
        !Number.isFinite(maxAgeMs) || maxAgeMs <= 0 || maxAgeMs > 5000 || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= maxAgeMs)
      return { ok: false };
    const previousReference = this.reference;
    let committed = false;
    const ready = () => !committed && this.observation === record && this.source === source && this.expiresAt === expiresAt;
    return { ok: true, record: { ...record }, source, expiresAt, ageMs, ready,
      commit: () => {
        if (!ready()) return false;
        this.reference = { frame: frameKey(record), source, yaw: record.yaw_mdeg };
        committed = true; return true;
      },
      rollback: () => { if (committed) { this.reference = previousReference; committed = false; } },
    };
  }
  resetReference() { const existed = this.reference !== null; this.reference = null; return existed; }
  accept(value, now, extraAgeMs = 0, source = "usb") {
    const record = typeof value === "string" ? parseImuFrame(value) : validateImuRecord(value);
    if (!record || !Number.isFinite(now) || !Number.isFinite(extraAgeMs) || extraAgeMs < 0) return { kind: "invalid" };
    const expiresAt = now + IMU_MAX_AGE_MS - record.age_ms - extraAgeMs;
    if (!record.boot_id || !record.origin_seq) {
      this.resetReference();
      this.authoritative = true; this.observation = record; this.expiresAt = null; this.source = source;
      return { kind: "unavailable", ...this.view(now) };
    }
    const changedFrame = this.record !== null && frameKey(record) !== frameKey(this.record);
    if (changedFrame) {
      if (this.retiredFrames.includes(frameKey(record)) ||
          (record.boot_id === this.record.boot_id && !newer(record.origin_seq, this.record.origin_seq))) return { kind: "replay" };
    } else if (this.record) {
      if (!newer(record.seq, this.record.seq)) {
        if (record.seq !== this.record.seq) return { kind: "replay" };
        if (JSON.stringify(record) !== JSON.stringify(this.record)) return { kind: "invalid" };
        this.expiresAt = this.expiresAt === null ? null : Math.min(this.expiresAt, expiresAt);
        if (source !== this.source) this.resetReference();
        this.source = source;
        return { kind: "same", ...this.view(now) };
      }
      if (record.time_ms !== this.record.time_ms && !newer(record.time_ms, this.record.time_ms)) return { kind: "replay" };
    }
    if (changedFrame) {
      this.retiredFrames.push(frameKey(this.record));
      if (this.retiredFrames.length > 8) this.retiredFrames.shift();
    }
    if (changedFrame || (this.source !== null && source !== this.source)) this.resetReference();
    this.record = record; this.observation = record; this.expiresAt = expiresAt;
    this.source = source; this.authoritative = true;
    return { kind: changedFrame ? "origin" : "sample", ...this.view(now) };
  }
  acceptEnvelope(value, now, { deliveryAgeMs = 0, source = "wifi" } = {}) {
    if (value === null) {
      this.expiresAt = null; this.observation = null; this.authoritative = true;
      return { kind: "unavailable", ...this.view(now) };
    }
    if (!value || typeof value !== "object" || Array.isArray(value) || !uint32(value.age_ms) ||
        !Number.isFinite(deliveryAgeMs) || deliveryAgeMs < 0) return { kind: "invalid" };
    return this.accept(value.wire, now, value.age_ms + deliveryAgeMs, source);
  }
}
