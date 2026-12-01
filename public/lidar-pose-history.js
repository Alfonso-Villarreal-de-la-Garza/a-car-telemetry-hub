import { validatePose } from "./navigation.js";

export const LIDAR_POSE_HISTORY_MS = 2000;
export const LIDAR_POSE_HISTORY_SAMPLES = 64;
export const LIDAR_POSE_BRACKET_MS = 250;
export const LIDAR_SCAN_TRANSLATION_MM = 30;
export const LIDAR_SCAN_ROTATION_MDEG = 3000;
export const LIDAR_SCAN_WARP_MM = 50;
const delta = (a, b) => ((a - b + 0x80000000) >>> 0) - 0x80000000;
const newer = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
const normalize = n => ((n + 180000) % 360000 + 360000) % 360000 - 180000;
const key = (p, source) => [source, p.boot_id, p.frame_seq, p.wheel_diameter_um, p.track_um].join(":");
const sameValue = (a, b) => a.x_mm === b.x_mm && a.y_mm === b.y_mm && a.heading_mdeg === b.heading_mdeg;

// Historical measurements are retained for interpolation, not as fresh actuator
// feedback. Live updates are <500 ms old. Atomic radio history may include
// older witnesses within the same two-second bound; resolve still requires a
// latest witness <500 ms old. No query extrapolates or bridges a frame change.
export class LidarPoseHistory {
  constructor() { this.clear(); }
  clear() { this.samples = []; this.epoch = null; this.source = null; this.lastSequence = null; this.lastTime = null; }
  add(value, now, { ageMs = 0, source = "usb", historical = false } = {}) {
    const p = validatePose(value);
    if (!p?.valid || !Number.isFinite(now) || now < 0 || !Number.isFinite(ageMs) || ageMs < 0 ||
        ageMs >= (historical ? LIDAR_POSE_HISTORY_MS : 500) ||
        !["usb", "wifi", "espnow"].includes(source)) return { kind: "invalid" };
    const next = key(p, source);
    if (this.epoch !== next) { this.clear(); this.epoch = next; this.source = source; }
    if (this.lastSequence !== null && !newer(p.seq, this.lastSequence)) return { kind: "old" };
    if (this.lastTime !== null && p.time_ms !== this.lastTime && !newer(p.time_ms, this.lastTime)) return { kind: "old" };
    this.lastSequence = p.seq;
    if (p.time_ms === this.lastTime) {
      const previous = this.samples.at(-1);
      if (!previous || !sameValue(previous.pose, p)) {
        // Contradictory values at one STM32 instant invalidate both witnesses.
        this.samples = []; return { kind: "conflict" };
      }
      previous.observedAt = Math.min(previous.observedAt, now - ageMs);
      return { kind: "same" };
    }
    this.lastTime = p.time_ms;
    this.samples.push({ pose: p, observedAt: now - ageMs });
    while (this.samples.length > LIDAR_POSE_HISTORY_SAMPLES ||
      this.samples.length > 1 && delta(p.time_ms, this.samples[0].pose.time_ms) > LIDAR_POSE_HISTORY_MS) this.samples.shift();
    return { kind: "new" };
  }
  interpolate(time) {
    const exact = this.samples.find(sample => sample.pose.time_ms === time);
    if (exact) return { pose: { ...exact.pose }, before: exact.pose, after: exact.pose };
    let before = null, after = null;
    for (const sample of this.samples) {
      const distance = delta(sample.pose.time_ms, time);
      if (distance < 0) before = sample.pose;
      else if (distance > 0) { after = sample.pose; break; }
    }
    if (!before || !after) return null;
    const span = delta(after.time_ms, before.time_ms);
    if (span <= 0 || span > LIDAR_POSE_BRACKET_MS) return { gap: true };
    const fraction = delta(time, before.time_ms) / span;
    return { before, after, pose: { ...before, time_ms: time,
      x_mm: before.x_mm + fraction * (after.x_mm - before.x_mm),
      y_mm: before.y_mm + fraction * (after.y_mm - before.y_mm),
      heading_mdeg: normalize(before.heading_mdeg + fraction * normalize(after.heading_mdeg - before.heading_mdeg)) } };
  }
  resolve(scan, now, { source = "usb", maximumRangeM, mountRadiusM = 0 } = {}) {
    const reject = reason => ({ kind: "rejected", reason });
    if (!scan || !Number.isInteger(scan.duration_ms) || scan.duration_ms < 1 || scan.duration_ms > 1000 ||
        !Number.isInteger(scan.time_ms) || scan.time_ms < 0 || scan.time_ms > 0xffffffff)
      return reject("Intervalo L2 no válido.");
    if (!Number.isFinite(maximumRangeM) || maximumRangeM <= 0 || maximumRangeM > 12 || !Number.isFinite(mountRadiusM) || mountRadiusM < 0)
      return reject("Escaneo sin retornos utilizables para estimar su distorsión.");
    if (!this.samples.length) return { kind: "pending", reason: "Esperando historia P1 para asociar el escaneo L2." };
    const latest = this.samples.at(-1);
    if (source !== this.source || scan.boot_id !== latest.pose.boot_id) return reject("Escaneo e historia P1 pertenecen a referencias distintas.");
    if (!Number.isFinite(now) || this.samples.some(s => s.observedAt > now) || now - latest.observedAt >= 500) return reject("La historia P1 no tiene una actualización reciente.");
    const start = (scan.time_ms - Math.floor(scan.duration_ms / 2)) >>> 0;
    const end = (start + scan.duration_ms) >>> 0;
    if (delta(start, this.samples[0].pose.time_ms) < 0) return reject("Falta P1 anterior al inicio de la vuelta; no se extrapola la posición.");
    if (delta(end, latest.pose.time_ms) > 0) return { kind: "pending", reason: "Esperando P1 posterior al cierre de la vuelta L2; no se extrapola." };
    const first = this.interpolate(start), middle = this.interpolate(scan.time_ms), last = this.interpolate(end);
    if (!first || !middle || !last) return reject("No hay P1 a ambos lados del intervalo del escaneo.");
    if (first.gap || middle.gap || last.gap) return reject("P1 separado por más de 250 ms; escaneo sin asociación temporal fiable.");
    const path = [first.pose, ...this.samples.map(s => s.pose).filter(p => delta(p.time_ms, start) > 0 && delta(end, p.time_ms) > 0), last.pose];
    let translation = 0, rotation = 0;
    for (let i = 1; i < path.length; i++) {
      if (delta(path[i].time_ms, path[i - 1].time_ms) > LIDAR_POSE_BRACKET_MS) return reject("P1 separado por más de 250 ms durante la vuelta.");
      translation += Math.hypot(path[i].x_mm - path[i - 1].x_mm, path[i].y_mm - path[i - 1].y_mm);
      rotation += Math.abs(normalize(path[i].heading_mdeg - path[i - 1].heading_mdeg));
    }
    const fromMiddle = [...path, middle.pose];
    const maximumTranslation = Math.max(...fromMiddle.map(p => Math.hypot(p.x_mm - middle.pose.x_mm, p.y_mm - middle.pose.y_mm)));
    const maximumAngle = Math.max(...fromMiddle.map(p => Math.abs(normalize(p.heading_mdeg - middle.pose.heading_mdeg))));
    const warp = maximumTranslation + 2000 * (maximumRangeM + mountRadiusM) * Math.sin(maximumAngle * Math.PI / 360000);
    const motion = { translation_mm: translation, rotation_mdeg: rotation, estimated_warp_mm: warp,
      maximum_range_m: maximumRangeM, start_ms: start, midpoint_ms: scan.time_ms, end_ms: end };
    if (translation > LIDAR_SCAN_TRANSLATION_MM || rotation > LIDAR_SCAN_ROTATION_MDEG || warp > LIDAR_SCAN_WARP_MM)
      return { kind: "rejected", motion, reason: "Movimiento excesivo durante la vuelta: detente o enseña más despacio. La nube no se compensa por movimiento." };
    return { kind: "ready", pose: middle.pose, motion,
      bracket: { before_seq: first.before.seq, before_ms: first.before.time_ms, after_seq: last.after.seq, after_ms: last.after.time_ms } };
  }
}
