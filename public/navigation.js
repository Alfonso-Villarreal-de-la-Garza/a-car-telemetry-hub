export const POSE_MAX_AGE_MS = 500;
export const CAPTURE_POSE_MAX_AGE_MS = 150;
// Observational recording may bridge radio delivery jitter. These limits do
// not grant actuator permission or change currentPose()/fresh() at 500 ms.
export const RECORDING_MAX_AGE_MS = 5000;
export const NAVIGATION_FRAME_BYTES = 192;
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const flag = value => value === 0 || value === 1;
const coordinate = value => Number.isInteger(value) && Math.abs(value) <= 1000000000;
const heading = value => Number.isInteger(value) && Math.abs(value) <= 180000;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
const notOlder = (value, previous) => value === previous || newer(value, previous);
const frameKey = pose => `${pose.boot_id}:${pose.frame_seq}`;
const geometry = pose => Number.isInteger(pose.wheel_diameter_um) && pose.wheel_diameter_um >= 10000 && pose.wheel_diameter_um <= 1000000 &&
  Number.isInteger(pose.track_um) && pose.track_um >= 10000 && pose.track_um <= 3000000;

function crc16(text) {
  let crc = 0xffff;
  for (let index = 0; index < text.length; index++) {
    crc ^= text.charCodeAt(index) << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}
function fields(line, tag, count, signedIndices) {
  if (typeof line !== "string" || line.length >= NAVIGATION_FRAME_BYTES) return null;
  const wire = line.replace(/\n$/, "").replace(/\r$/, "");
  const match = /^@([^*\r\n]+)\*([0-9a-fA-F]{4})$/.exec(wire);
  if (!match || crc16(match[1]) !== Number.parseInt(match[2], 16)) return null;
  const values = match[1].split(",");
  if (values.length !== count || values[0] !== tag) return null;
  for (let index = 1; index < count; index++) {
    if (!(signedIndices.includes(index) ? /^-?\d+$/ : /^\d+$/).test(values[index])) return null;
  }
  return values.slice(1).map(Number);
}
export function validatePose(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !["boot_id", "frame_seq", "seq", "time_ms", "wheel_diameter_um", "track_um"].every(key => uint32(value[key])) ||
      !flag(value.valid) || !coordinate(value.x_mm) || !coordinate(value.y_mm) || !heading(value.heading_mdeg)) return null;
  const configured = geometry(value);
  if (value.valid && (!value.boot_id || !value.frame_seq || !configured)) return null;
  if (!value.valid && !configured && (value.wheel_diameter_um !== 0 || value.track_um !== 0)) return null;
  return Object.fromEntries(["boot_id", "frame_seq", "seq", "time_ms", "valid", "x_mm", "y_mm", "heading_mdeg", "wheel_diameter_um", "track_um"].map(key => [key, value[key]]));
}
export function validateCapture(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !["session", "seq", "pressed_ms", "reason", "boot_id", "frame_seq", "pose_seq", "pose_ms", "pose_age_ms"].every(key => uint32(value[key])) ||
      !value.session || !flag(value.accepted) || value.reason > 9 || !coordinate(value.x_mm) || !coordinate(value.y_mm) || !heading(value.heading_mdeg)) return null;
  if (value.accepted && (value.reason !== 0 || !value.boot_id || !value.frame_seq || value.pose_age_ms > CAPTURE_POSE_MAX_AGE_MS)) return null;
  if (!value.accepted && (value.reason === 0 || value.x_mm !== 0 || value.y_mm !== 0 || value.heading_mdeg !== 0)) return null;
  return Object.fromEntries(["session", "seq", "pressed_ms", "accepted", "reason", "boot_id", "frame_seq", "pose_seq", "pose_ms", "x_mm", "y_mm", "heading_mdeg", "pose_age_ms"].map(key => [key, value[key]]));
}
export function parsePoseFrame(line) {
  const n = fields(line, "P1", 11, [6, 7, 8]);
  return n ? validatePose(Object.fromEntries(["boot_id", "frame_seq", "seq", "time_ms", "valid", "x_mm", "y_mm", "heading_mdeg", "wheel_diameter_um", "track_um"].map((key, index) => [key, n[index]]))) : null;
}
export function parseCaptureFrame(line) {
  const n = fields(line, "W1", 14, [10, 11, 12]);
  return n ? validateCapture(Object.fromEntries(["session", "seq", "pressed_ms", "accepted", "reason", "boot_id", "frame_seq", "pose_seq", "pose_ms", "x_mm", "y_mm", "heading_mdeg", "pose_age_ms"].map((key, index) => [key, n[index]]))) : null;
}
export function captureReason(reason) {
  return ["Posición capturada", "Sin posición del carrito", "La posición del carrito está vencida", "La posición o la geometría del carrito no es válida",
    "Ruta llena (32 puntos)", "Punto duplicado", "Recorrido activo", "La referencia cambió", "Fuera del área de ±100 m por eje", "La ruta supera 200 m enseñados"][reason] || "Captura no válida";
}

// Browser capture state never grants motion permission. Events are consumed
// even while recording is off so retained Wi-Fi history cannot be backfilled.
export class NavigationRecorder {
  constructor() {
    this.pose = null; this.expiresAt = null; this.source = null;
    this.recording = false; this.armPose = null; this.session = null;
    this.recordingValid = false; this.lastCapturedPose = null;
    this.lastEvent = null; this.retiredSessions = []; this.retiredFrames = [];
    this.seen = []; this.lastDropped = 0;
  }
  fresh(now) {
    return Number.isFinite(now) && this.pose?.valid === 1 && geometry(this.pose) && this.expiresAt !== null && now < this.expiresAt;
  }
  currentPose(now) { return this.fresh(now) ? { ...this.pose } : null; }
  poseAge(now) { return this.expiresAt === null ? Infinity : POSE_MAX_AGE_MS + now - this.expiresAt; }
  recordingLive(now) {
    const age = this.poseAge(now);
    return this.recordingValid && this.pose?.valid === 1 && geometry(this.pose) && Number.isFinite(now) && Number.isFinite(age) && age >= 0 && age < RECORDING_MAX_AGE_MS;
  }
  currentRecordingPose(now) { return this.recordingLive(now) ? { ...this.pose } : null; }
  pause() { const active = this.recording; this.recording = false; this.armPose = null; return active; }
  disconnect() { this.expiresAt = null; this.recordingValid = false; return this.pause(); }
  tick(now) { return !this.recordingLive(now) && this.pause(); }
  enable(now) {
    if (!this.recordingLive(now)) return false;
    this.recording = true; this.armPose = { ...this.pose }; this.lastCapturedPose = null; return true;
  }
  acceptDrops(value) {
    if (!uint32(value)) return { kind: "invalid", dropped: false, pausedForDrop: false };
    const dropped = newer(value, this.lastDropped);
    const pausedForDrop = dropped && this.pause();
    this.lastDropped = value;
    return { kind: "drops", dropped, pausedForDrop };
  }
  acceptPose(value, now, sourceAgeMs = 0, source = "usb") {
    const pose = typeof value === "string" ? parsePoseFrame(value) : validatePose(value);
    if (!Number.isFinite(now) || !Number.isFinite(sourceAgeMs) || sourceAgeMs < 0) {
      this.recordingValid = false; this.pause(); return { kind: "invalid" };
    }
    // A damaged wire frame is not an authoritative invalid-pose report. Drop
    // it without renewing either deadline; a valid P1 with valid=0 still pauses.
    if (!pose) {
      if (this.source !== null && source !== this.source) { this.recordingValid = false; this.pause(); }
      return { kind: "invalid" };
    }
    if (!pose.valid && (!pose.boot_id || !pose.frame_seq)) {
      this.expiresAt = null; this.source = source; this.recordingValid = false; this.pause();
      return { kind: "stale", pose };
    }
    const expiresAt = now + POSE_MAX_AGE_MS - sourceAgeMs;
    const changedSource = this.source !== null && source !== this.source;
    const changedFrame = this.pose !== null && frameKey(this.pose) !== frameKey(pose);
    if (changedFrame) {
      if (this.retiredFrames.includes(frameKey(pose)) ||
          (pose.boot_id === this.pose.boot_id && !newer(pose.frame_seq, this.pose.frame_seq))) return { kind: "replay" };
      this.retiredFrames.push(frameKey(this.pose));
      if (this.retiredFrames.length > 8) this.retiredFrames.shift();
    } else if (this.pose) {
      if (!newer(pose.seq, this.pose.seq)) {
        if (pose.seq !== this.pose.seq) return { kind: "replay" };
        if (JSON.stringify(pose) !== JSON.stringify(this.pose)) { this.recordingValid = false; this.pause(); return { kind: "invalid" }; }
        this.expiresAt = this.expiresAt === null ? null : Math.min(this.expiresAt, expiresAt);
        if (changedSource) { this.source = source; this.pause(); }
        this.tick(now);
        return { kind: changedSource ? "source" : this.fresh(now) ? "same" : "stale" };
      }
      if (!notOlder(pose.time_ms, this.pose.time_ms)) return { kind: "replay" };
    }
    const changedGeometry = this.pose !== null && (pose.wheel_diameter_um !== this.pose.wheel_diameter_um || pose.track_um !== this.pose.track_um);
    this.pose = pose; this.expiresAt = expiresAt; this.source = source; this.recordingValid = pose.valid === 1;
    if (changedSource || changedFrame || changedGeometry || !this.recordingLive(now)) this.pause();
    return { kind: changedFrame ? "frame" : changedSource ? "source" : changedGeometry ? "geometry" : this.fresh(now) ? "fresh" : "stale", pose: { ...pose } };
  }
  acceptCapture(value, now, deliveryAgeMs = 0) {
    const event = typeof value === "string" ? parseCaptureFrame(value) : validateCapture(value);
    if (!event || !Number.isFinite(now)) return { kind: "invalid" };
    const key = `${event.session}:${event.seq}`;
    if (this.seen.includes(key) || this.retiredSessions.includes(event.session)) return { kind: "replay" };
    if (this.session !== null && event.session !== this.session) {
      this.retiredSessions.push(this.session);
      if (this.retiredSessions.length > 8) this.retiredSessions.shift();
      const wasRecording = this.pause(); this.session = event.session; this.lastEvent = event.seq;
      this.seen.push(key); if (this.seen.length > 128) this.seen.shift();
      return { kind: wasRecording ? "session" : "baseline", event };
    }
    if (this.session === event.session && this.lastEvent !== null && !newer(event.seq, this.lastEvent)) return { kind: "replay" };
    const missed = this.session === event.session && this.lastEvent !== null ? ((event.seq - this.lastEvent) >>> 0) - 1 : 0;
    this.session = event.session; this.lastEvent = event.seq;
    this.seen.push(key); if (this.seen.length > 128) this.seen.shift();
    if (!this.recording) return { kind: "baseline", event, message: event.accepted ? null : captureReason(event.reason) };
    if (missed > 0) { this.pause(); return { kind: "gap", event, missed }; }
    if (!this.recordingLive(now) || !Number.isFinite(deliveryAgeMs) || deliveryAgeMs < 0 || deliveryAgeMs >= RECORDING_MAX_AGE_MS) {
      this.pause(); return { kind: "stale", event };
    }
    if (!event.accepted) return { kind: "rejected", event, message: captureReason(event.reason) };
    if (frameKey(event) !== frameKey(this.armPose) || frameKey(event) !== frameKey(this.pose)) {
      this.pause(); return { kind: "frame", event };
    }
    // A strictly later STM sample is the recording barrier. Browser and ESP
    // clocks are independent; this does not infer the exact button-press time.
    if (!newer(event.pose_seq, this.armPose.seq) || !newer(event.pose_ms, this.armPose.time_ms)) return { kind: "late", event };
    // Event history can arrive after the currently displayed P1 has expired.
    // Bound it against that source timeline, without adding radio age twice.
    const poseLag = (this.pose.time_ms - event.pose_ms) | 0;
    if (this.poseAge(now) + Math.max(0, poseLag) >= RECORDING_MAX_AGE_MS || poseLag < -RECORDING_MAX_AGE_MS) {
      this.pause(); return { kind: "stale", event };
    }
    if (this.lastCapturedPose && (!notOlder(event.pose_seq, this.lastCapturedPose.seq) || !notOlder(event.pose_ms, this.lastCapturedPose.time_ms)))
      return { kind: "late", event };
    this.lastCapturedPose = { seq: event.pose_seq, time_ms: event.pose_ms };
    return { kind: "point", event, point: { x: event.x_mm / 1000, y: event.y_mm / 1000 } };
  }
  acceptNavigation(value, now, { source = "wifi", deliveryAgeMs = 0 } = {}) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return { pose: { kind: "invalid" }, events: [] };
    let pose;
    if (value.pose === null) { const paused = this.disconnect(); pose = { kind: "disconnected", paused }; }
    else if (!uint32(value.pose_age_ms) || !Number.isFinite(deliveryAgeMs) || deliveryAgeMs < 0) { this.disconnect(); pose = { kind: "invalid" }; }
    else pose = this.acceptPose(value.pose, now, value.pose_age_ms + deliveryAgeMs, source);
    // This is a bounded history eviction counter, not proof of a lost live
    // event. Only a discontinuity in unseen W1 sequence numbers pauses capture.
    const dropped = uint32(value.dropped) && newer(value.dropped, this.lastDropped);
    if (uint32(value.dropped)) this.lastDropped = value.dropped;
    const events = [];
    if (Array.isArray(value.events) && value.events.length <= 32) {
      for (const event of value.events) events.push(this.acceptCapture(event, now, deliveryAgeMs));
    }
    return { pose, events, dropped, pausedForDrop: events.some(event => event.kind === "gap") };
  }
}
