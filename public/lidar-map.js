import { validatePose } from "./navigation.js";
import { LidarPoseHistory, LIDAR_POSE_BRACKET_MS, LIDAR_SCAN_TRANSLATION_MM, LIDAR_SCAN_ROTATION_MDEG, LIDAR_SCAN_WARP_MM } from "./lidar-pose-history.js";

export const MAP_MAX_FILE_BYTES = 1024 * 1024;
export const MAP_POSE_MAX_AGE_MS = 500;
export const MAP_PRESENTATION_MS = 5000;
const WIDTH = 250, HEIGHT = 250, RESOLUTION = .1, ORIGIN = [-12.5, -12.5];
const POSE_SCAN_TOLERANCE_MS = 250, MATCH_TOLERANCE_M = .2;
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
const normalize = value => ((value + 180) % 360 + 360) % 360 - 180;
const roundZero = value => Math.abs(value) < 1e-10 ? 0 : value;
const elapsed = (value, previous) => ((value - previous + 0x80000000) >>> 0) - 0x80000000;
const epoch = pose => pose ? [pose.boot_id, pose.frame_seq, pose.wheel_diameter_um, pose.track_um].join(":") : null;
const samePose = (a, b) => Boolean(a && b && JSON.stringify(a) === JSON.stringify(b));
const finiteClock = now => Number.isFinite(now) && now >= 0;
const positiveInteger = value => Number.isInteger(value) && value > 0 && value <= 0xffffffff;

function freshPose(value) {
  const pose = validatePose(value);
  if (!pose?.valid) throw new Error("Espera una posición válida del carrito.");
  return pose;
}
function validMount(value) {
  if (!value || value.confirmed !== true || !["x_m", "y_m", "yaw_deg_ccw"].every(key => Number.isFinite(value[key])) ||
      Math.abs(value.x_m) > 2 || Math.abs(value.y_m) > 2 || Math.abs(value.yaw_deg_ccw) > 180)
    throw new Error("Confirma el montaje del LiDAR: X/Y entre −2 y 2 m, giro entre −180° y 180°.");
  return { x_m: value.x_m, y_m: value.y_m, yaw_deg_ccw: value.yaw_deg_ccw, confirmed: true };
}
function validName(value) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80) throw new Error("El nombre del mapa debe tener de 1 a 80 caracteres.");
  return value.trim();
}
function validScan(value) {
  return Boolean(value && ["boot_id", "probe", "seq"].every(key => positiveInteger(value[key])) && uint32(value.time_ms) &&
    (value.duration_ms === undefined || Number.isInteger(value.duration_ms) && value.duration_ms >= 1 && value.duration_ms <= 1000) &&
    Array.isArray(value.distances) && value.distances.length === 180 && value.distances.every(range => Number.isInteger(range) && range >= 0 && range <= 65535));
}
function scanKey(scan) { return `${scan.boot_id}:${scan.probe}`; }
function scanIdentity(scan) { return { ...Object.fromEntries(["boot_id", "probe", "seq", "time_ms"].map(key => [key, scan[key]])),
  ...(scan.duration_ms === undefined ? {} : { duration_ms: scan.duration_ms }) }; }
function timingMetadata() {
  return { model: "L2_midpoint_P1_bracket/v1", clock: "STM32_milliseconds", compensation: "none_motion_gate",
    maximum_pose_gap_ms: LIDAR_POSE_BRACKET_MS, maximum_translation_mm: LIDAR_SCAN_TRANSLATION_MM,
    maximum_rotation_mdeg: LIDAR_SCAN_ROTATION_MDEG, maximum_estimated_warp_mm: LIDAR_SCAN_WARP_MM,
    timed_scan_count: 0, legacy_scan_count: 0 };
}
function validateTiming(value, count, first, last) {
  if (value === undefined) {
    if (first.duration_ms !== undefined || last.duration_ms !== undefined) throw new Error("El mapa L2 necesita metadatos de asociación temporal.");
    return null;
  }
  const expected = timingMetadata();
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.entries(expected).some(([key, n]) => !key.endsWith("scan_count") && value[key] !== n) ||
      !["timed_scan_count", "legacy_scan_count"].every(k => Number.isInteger(value[k]) && value[k] >= 0) ||
      value.timed_scan_count + value.legacy_scan_count !== count ||
      value.timed_scan_count < [first, last].filter(s => s.duration_ms !== undefined).length ||
      value.legacy_scan_count < [first, last].filter(s => s.duration_ms === undefined).length)
    throw new Error("Los metadatos temporales o los límites de movimiento del mapa no son válidos.");
  return { ...expected, timed_scan_count: value.timed_scan_count, legacy_scan_count: value.legacy_scan_count };
}
function localPose(raw, origin) {
  if (!raw || !origin || epoch(raw) !== epoch(origin)) return null;
  const radians = origin.heading_mdeg * Math.PI / 180000, cosine = Math.cos(radians), sine = Math.sin(radians);
  const x = (raw.x_mm - origin.x_mm) / 1000, y = (raw.y_mm - origin.y_mm) / 1000;
  return { x: roundZero(cosine * x + sine * y), y: roundZero(-sine * x + cosine * y),
    heading_deg: normalize((raw.heading_mdeg - origin.heading_mdeg) / 1000) };
}
function transform(point, pose) {
  const angle = pose.heading_deg * Math.PI / 180, cosine = Math.cos(angle), sine = Math.sin(angle);
  return { x: pose.x + cosine * point.x - sine * point.y, y: pose.y + sine * point.x + cosine * point.y };
}
export function lidarMapPointToView(point, reference) {
  if (!reference) return { x: point.x, y: point.y };
  const angle = reference.heading_deg * Math.PI / 180, cosine = Math.cos(angle), sine = Math.sin(angle);
  const x = point.x - reference.x, y = point.y - reference.y;
  return { x: roundZero(cosine * x + sine * y), y: roundZero(-sine * x + cosine * y) };
}
function cellFor(x, y) {
  const col = Math.floor((x - ORIGIN[0]) / RESOLUTION), row = Math.floor((y - ORIGIN[1]) / RESOLUTION);
  return col >= 0 && col < WIDTH && row >= 0 && row < HEIGHT ? [col, row] : null;
}
function rayCells(start, end) {
  let [x, y] = start;
  const [xe, ye] = end, dx = Math.abs(xe - x), dy = -Math.abs(ye - y);
  const sx = x < xe ? 1 : -1, sy = y < ye ? 1 : -1, cells = [];
  let error = dx + dy;
  for (;;) {
    cells.push(y * WIDTH + x);
    if (x === xe && y === ye) return cells;
    const twice = 2 * error;
    if (twice >= dy) { error += dy; x += sx; }
    if (twice <= dx) { error += dx; y += sy; }
  }
}

// Import accepts only this bounded vehicle-frame format. A recorded sensor-only
// rehearsal cannot be mistaken for a map registered to odometry.
export function validateLidarMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.schema !== "acar.lidar-map/v1" ||
      typeof value.id !== "string" || !/^[A-Za-z0-9_.:-]{1,100}$/.test(value.id)) throw new Error("Archivo de mapa A-CAR no válido.");
  const origin = freshPose(value.origin), mount = validMount(value.mount), name = validName(value.name), grid = value.grid;
  if (!grid || grid.width !== WIDTH || grid.height !== HEIGHT || grid.resolution_m !== RESOLUTION ||
      !Array.isArray(grid.origin_m) || grid.origin_m.length !== 2 || !grid.origin_m.every((v, i) => v === ORIGIN[i]) ||
      grid.row_order !== "x_fastest_y_increasing" || !Array.isArray(grid.data) || grid.data.length !== WIDTH * HEIGHT || !grid.data.every(v => v === -1 || v === 0 || v === 100))
    throw new Error("La cuadrícula debe ser de 250 × 250 celdas de 0.10 m, con valores −1, 0 o 100.");
  if (!value.frame || value.frame.id !== "map_local" || value.frame.x_positive !== "forward_at_creation" ||
      value.frame.y_positive !== "left_at_creation" || value.frame.yaw_positive !== "counterclockwise")
    throw new Error("El marco del mapa no es compatible con la odometría.");
  if (!value.metadata || !Number.isSafeInteger(value.metadata.created_ms) || value.metadata.created_ms < 0 ||
      !Number.isInteger(value.metadata.scan_count) || value.metadata.scan_count < 3 || value.metadata.scan_count > 1000000000 ||
      !validScanMetadata(value.metadata.first_scan) || !validScanMetadata(value.metadata.last_scan) ||
      value.metadata.first_scan.boot_id !== origin.boot_id || value.metadata.last_scan.boot_id !== origin.boot_id ||
      (value.metadata.first_scan.probe !== value.metadata.last_scan.probe && !newer(value.metadata.last_scan.probe, value.metadata.first_scan.probe)) || !grid.data.includes(100))
    throw new Error("El mapa necesita al menos tres escaneos válidos y obstáculos observados.");
  if (!newer(value.metadata.last_scan.time_ms, value.metadata.first_scan.time_ms) ||
      (value.metadata.first_scan.probe === value.metadata.last_scan.probe && !newer(value.metadata.last_scan.seq, value.metadata.first_scan.seq)))
    throw new Error("Los escaneos del mapa no están ordenados temporalmente.");
  const timing = validateTiming(value.metadata.timing, value.metadata.scan_count, value.metadata.first_scan, value.metadata.last_scan);
  return {
    schema: "acar.lidar-map/v1", id: value.id, name,
    frame: { id: "map_local", x_positive: "forward_at_creation", y_positive: "left_at_creation", yaw_positive: "counterclockwise" },
    origin, mount,
    grid: { width: WIDTH, height: HEIGHT, resolution_m: RESOLUTION, origin_m: [...ORIGIN], row_order: "x_fastest_y_increasing", data: [...grid.data] },
    metadata: { created_ms: value.metadata.created_ms, scan_count: value.metadata.scan_count,
      first_scan: scanIdentity(value.metadata.first_scan), last_scan: scanIdentity(value.metadata.last_scan),
      ...(timing ? { timing } : {}),
      source: timing?.timed_scan_count ? timing.legacy_scan_count ? "L1_L2_180_nearest_return_sectors_2deg" : "L2_180_nearest_return_sectors_2deg" : "L1_180_nearest_return_sectors_2deg", sensor_angle_positive: "clockwise", distance_conversion: "metres=q2/4000",
      pose_source: "P1_wheel_odometry", scan_matching: false, imu_fusion: false,
      inverse_model: { p_hit: .7, p_miss: .4, cap_log_odds: 3.5, minimum_observations: 3, occupied_threshold: .65, free_threshold: .35 } },
  };
}
function validScanMetadata(value) { return Boolean(value && ["boot_id", "probe", "seq"].every(key => positiveInteger(value[key])) && uint32(value.time_ms) &&
  (value.duration_ms === undefined || Number.isInteger(value.duration_ms) && value.duration_ms >= 1 && value.duration_ms <= 1000)); }
export function parseLidarMap(text) {
  if (typeof text !== "string" || text.length > MAP_MAX_FILE_BYTES || new TextEncoder().encode(text).length > MAP_MAX_FILE_BYTES)
    throw new Error("El archivo de mapa supera 1 MB.");
  let value;
  try { value = JSON.parse(text); } catch { throw new Error("El archivo no contiene JSON válido."); }
  return validateLidarMap(value);
}
export function serializeLidarMap(value) {
  const text = JSON.stringify(validateLidarMap(value));
  if (new TextEncoder().encode(text).length > MAP_MAX_FILE_BYTES) throw new Error("El mapa supera 1 MB.");
  return text;
}

export class LiveLidarMap {
  constructor() {
    this.state = "empty"; this.revision = 0; this.map = null;
    this.alignmentOrigin = null; this.sessionOrigin = null; this.displayOrigin = null; this.displayOriginKind = "inicio";
    this.poseRecord = null; this.poseAt = null; this.poseFreshUntil = null; this.poseSource = null; this.posePaused = false;
    this.retiredPoseEpochs = []; this.retiredBoots = [];
    this.lastStreams = new Map(); this.retiredStreams = []; this.activeStream = null;
    this.overlay = null; this.comparison = null; this.status = "Conecta el carrito para recibir posición y LiDAR.";
    this.odds = null; this.observations = null; this.gridCache = null; this.centersCache = null;
    this.poseHistory = new LidarPoseHistory(); this.pendingScan = null; this.lastTimedStreams = new Map();
  }
  poseFresh(now) { return finiteClock(now) && this.poseRecord && this.poseFreshUntil !== null && now >= this.poseAt && now < this.poseFreshUntil; }
  requirePose(pose, now) {
    const validated = freshPose(pose);
    if (!finiteClock(now) || !this.poseFresh(now) || !samePose(validated, this.poseRecord))
      throw new Error("Espera una posición nueva de menos de 0.5 s.");
    return validated;
  }
  setPose(value, now, { ageMs = 0, source = "usb" } = {}) {
    const pose = validatePose(value);
    const pauseBuilding = this.state === "building" && this.poseRecord && source === this.poseSource &&
      finiteClock(now) && Number.isFinite(ageMs) && ageMs >= 0 && (!pose || epoch(pose) === epoch(this.poseRecord));
    if (!pose || !finiteClock(now) || !Number.isFinite(ageMs) || ageMs < 0 || !["usb", "wifi", "espnow"].includes(source)) {
      this.clearTemporal();
      this.poseFreshUntil = null; this.posePaused = true; if (!pauseBuilding) this.stop(); this.overlay = this.comparison = null;
      this.status = pauseBuilding ? "Grabación en pausa; esperando posición válida de la misma referencia. El mapa se conserva."
        : "Sin posición válida reciente; adquisición y comparación detenidas.";
      return { kind: "invalid" };
    }
    if (!pose.valid) {
      this.clearTemporal();
      this.poseFreshUntil = null; this.posePaused = true; if (!pauseBuilding) this.stop();
      this.status = pauseBuilding ? "Grabación en pausa; esperando posición válida de la misma referencia. El mapa se conserva."
        : "Posición del carrito no válida; mapa detenido.";
      return { kind: "invalid" };
    }
    if (this.retiredPoseEpochs.includes(epoch(pose)) || this.retiredBoots.includes(pose.boot_id)) return { kind: "replay" };
    const changedEpoch = this.poseRecord && epoch(pose) !== epoch(this.poseRecord);
    const changedSource = this.poseSource !== null && source !== this.poseSource;
    if (changedEpoch && pose.boot_id === this.poseRecord.boot_id && pose.frame_seq !== this.poseRecord.frame_seq && !newer(pose.frame_seq, this.poseRecord.frame_seq))
      return { kind: "replay" };
    if (!changedEpoch && this.poseRecord && pose.seq === this.poseRecord.seq) {
      if (!samePose(pose, this.poseRecord)) { this.poseHistory.clear(); this.pendingScan = null; return { kind: "invalid" }; }
      this.poseFreshUntil = this.poseFreshUntil === null ? null : Math.min(this.poseFreshUntil, now + MAP_POSE_MAX_AGE_MS - ageMs);
      if (!changedSource) return { kind: this.poseFresh(now) ? "same" : "stale" };
    } else if (!changedEpoch && this.poseRecord && (!newer(pose.seq, this.poseRecord.seq) ||
      (pose.time_ms !== this.poseRecord.time_ms && !newer(pose.time_ms, this.poseRecord.time_ms)))) return { kind: "replay" };
    if (changedEpoch || changedSource) {
      this.clearTemporal();
      if (changedEpoch) {
        this.retiredPoseEpochs.push(epoch(this.poseRecord)); if (this.retiredPoseEpochs.length > 8) this.retiredPoseEpochs.shift();
        if (pose.boot_id !== this.poseRecord.boot_id) { this.retiredBoots.push(this.poseRecord.boot_id); if (this.retiredBoots.length > 8) this.retiredBoots.shift(); }
      }
      this.stop(); this.alignmentOrigin = null; this.overlay = this.comparison = null;
      this.sessionOrigin = ageMs < MAP_POSE_MAX_AGE_MS ? { ...pose } : null;
      this.displayOrigin = ageMs < MAP_POSE_MAX_AGE_MS ? { ...pose } : null; this.displayOriginKind = "inicio";
      this.lastStreams.clear(); this.retiredStreams = []; this.activeStream = null;
      this.status = "Cambió la referencia de posición. Coloca el carrito en el inicio del mapa y pulsa Ubicar inicio.";
    }
    if (!this.sessionOrigin && ageMs < MAP_POSE_MAX_AGE_MS) this.sessionOrigin = { ...pose };
    if (!this.displayOrigin && ageMs < MAP_POSE_MAX_AGE_MS) this.displayOrigin = { ...pose };
    const repeatedSample = samePose(pose, this.poseRecord);
    this.poseAt = repeatedSample ? Math.min(this.poseAt, now - ageMs) : now - ageMs;
    this.poseFreshUntil = repeatedSample && this.poseFreshUntil !== null
      ? Math.min(this.poseFreshUntil, now + MAP_POSE_MAX_AGE_MS - ageMs)
      : repeatedSample ? null : now + MAP_POSE_MAX_AGE_MS - ageMs;
    this.poseRecord = pose; this.poseSource = source;
    if (this.poseFresh(now)) this.posePaused = false;
    this.poseHistory.add(pose, now, { ageMs, source });
    const pending = this.retryPending(now);
    if (this.state === "empty" && this.poseFresh(now))
      this.status = "Posición válida. Inicia el escaneo para crear un mapa.";
    return { kind: changedEpoch || changedSource ? "frame" : this.poseFresh(now) ? "fresh" : "stale", pose: { ...pose }, ...(pending ? { mapping: pending } : {}) };
  }
  create(value, { name = "Mapa LiDAR", mount } = {}, now) {
    const pose = this.requirePose(value, now), checkedMount = validMount(mount), checkedName = validName(name);
    const map = { schema: "acar.lidar-map/v1", id: `map-${pose.boot_id}-${pose.frame_seq}-${pose.seq}-${Math.trunc(now)}`,
      name: checkedName, origin: { ...pose }, mount: checkedMount,
      frame: { id: "map_local", x_positive: "forward_at_creation", y_positive: "left_at_creation", yaw_positive: "counterclockwise" },
      grid: { width: WIDTH, height: HEIGHT, resolution_m: RESOLUTION, origin_m: [...ORIGIN], row_order: "x_fastest_y_increasing", data: new Int8Array(WIDTH * HEIGHT).fill(-1) },
      metadata: { created_ms: Math.trunc(now), scan_count: 0, first_scan: null, last_scan: null, timing: timingMetadata() } };
    this.map = map; this.alignmentOrigin = { ...pose };
    this.odds = new Float32Array(WIDTH * HEIGHT); this.observations = new Uint32Array(WIDTH * HEIGHT);
    this.gridCache = this.centersCache = null; this.overlay = this.comparison = null;
    this.lastStreams.clear(); this.retiredStreams = []; this.activeStream = null;
    this.pendingScan = null; this.lastTimedStreams.clear();
    this.state = "building"; this.status = "Creando mapa con escaneos nuevos y posición P1. Sin SLAM."; this.revision++;
    return { ok: true };
  }
  stop() {
    this.pendingScan = null;
    if (this.state === "building" || this.state === "comparing") {
      this.state = this.map ? "ready" : "empty";
      this.status = this.map ? "Referencia congelada. Puedes guardarla o comparar." : "Sin mapa.";
    }
    return { ok: true };
  }
  setComparing(enabled, now) {
    if (!enabled) { this.stop(); return { ok: true }; }
    if (!this.map || this.map.metadata.scan_count < 3 || !this.map.grid.data.includes(100)) throw new Error("Crea o carga un mapa con al menos tres escaneos y obstáculos.");
    if (!this.alignmentOrigin || !this.poseFresh(now) || epoch(this.alignmentOrigin) !== epoch(this.poseRecord))
      throw new Error("Espera posición nueva y ubica el carrito en el inicio del mapa.");
    this.state = "comparing"; this.comparison = null; this.overlay = null;
    this.status = "Comparando escaneos nuevos contra la referencia congelada.";
    return { ok: true };
  }
  alignAtStart(value, now) {
    if (!this.map) throw new Error("Primero crea o carga un mapa.");
    const pose = this.requirePose(value, now);
    this.stop(); this.alignmentOrigin = { ...pose }; this.overlay = this.comparison = null;
    this.status = "Inicio del mapa ubicado en la pose actual. Conserva la posición y orientación marcadas.";
    return { ok: true };
  }
  resetView(value = null, now) {
    const pose = freshPose(value || this.poseRecord), age = now - this.poseAt;
    if (!finiteClock(now) || !samePose(pose, this.poseRecord) || !Number.isFinite(age) || age < 0 || age >= MAP_PRESENTATION_MS)
      throw new Error("Espera una posición mostrada de menos de cinco segundos para poner X/Y en cero.");
    this.displayOrigin = { ...pose }; this.displayOriginKind = "reset";
    // The view zero does not move the map. Refill temporal witnesses before
    // another L2 integration; no queued pre-reset cloud can appear afterwards.
    this.poseHistory.clear(); this.pendingScan = null;
    return { ok: true };
  }
  clearConnection() {
    this.clearTemporal();
    this.stop(); this.alignmentOrigin = null; this.sessionOrigin = this.displayOrigin = null;
    this.poseRecord = null; this.poseAt = this.poseFreshUntil = null; this.poseSource = null;
    this.overlay = this.comparison = null; this.lastStreams.clear(); this.retiredStreams = []; this.activeStream = null;
    this.status = this.map ? "Mapa conservado; conexión cerrada. Vuelve a ubicar su inicio al reconectar." : "Conecta el carrito para recibir posición y LiDAR.";
  }
  clearTemporal() { this.poseHistory.clear(); this.pendingScan = null; this.lastTimedStreams.clear(); }
  expirePending(now) {
    if (!this.pendingScan) return false;
    const age = now - this.pendingScan.observedAt + this.pendingScan.scan.duration_ms / 2;
    if (!finiteClock(now) || now < this.pendingScan.observedAt || age < 0 || age >= MAP_POSE_MAX_AGE_MS) {
      this.pendingScan = null; this.status = "Escaneo L2 vencido esperando P1; no se integró una nube antigua."; return true;
    }
    return false;
  }
  retryPending(now) {
    if (!this.pendingScan || this.expirePending(now)) return null;
    const pending = this.pendingScan;
    return this.ingestScan(pending.scan, now, { ageMs: now - pending.observedAt, source: pending.source, retry: true });
  }
  ingestScan(scan, now, { ageMs = 0, source = "usb", retry = false, poseWitnesses = null } = {}) {
    const reject = reason => { this.status = reason; return { kind: "rejected", reason }; };
    if (!validScan(scan) || !finiteClock(now) || !Number.isFinite(ageMs) || ageMs < 0) return reject("Escaneo no válido.");
    if (this.state !== "building" && this.state !== "comparing") return { kind: "ignored" };
    if (this.posePaused) return reject("Grabación en pausa; esperando posición válida de la misma referencia.");
    const timed = scan.duration_ms !== undefined, acquisitionAge = ageMs + (timed ? scan.duration_ms / 2 : 0);
    // Radio scans carry three original P1 witnesses. They belong only to this
    // acquisition and cannot replace the latest vehicle pose or its deadline.
    let packetHistory = null;
    if (poseWitnesses !== null) {
      if (!timed || source !== "espnow" || source !== this.poseSource || !this.poseRecord?.valid ||
          !Array.isArray(poseWitnesses) || poseWitnesses.length !== 3)
        return reject("Escaneo inalámbrico sin una referencia P1 conocida y coherente.");
      packetHistory = new LidarPoseHistory();
      const scanEnd = (scan.time_ms + Math.ceil(scan.duration_ms / 2)) >>> 0;
      for (const witness of poseWitnesses) {
        const pose = validatePose(witness?.pose);
        if (!pose?.valid || epoch(pose) !== epoch(this.poseRecord) || pose.boot_id !== scan.boot_id ||
            !Number.isFinite(witness.ageMs) || witness.ageMs < 0 || witness.ageMs >= 2000 ||
            Math.abs(witness.ageMs - ageMs - elapsed(scanEnd, pose.time_ms)) > 50)
          return reject("Testigos P1 inalámbricos inválidos, vencidos o de otra referencia.");
        const last = packetHistory.samples.at(-1);
        if (last && samePose(last.pose, pose)) {
          last.observedAt = Math.min(last.observedAt, now - witness.ageMs);
        } else if (packetHistory.add(pose, now, { ageMs: witness.ageMs, source, historical: true }).kind !== "new")
          return reject("Testigos P1 inalámbricos fuera de orden o contradictorios.");
      }
    }
    if ((!this.poseFresh(now) && !packetHistory) || acquisitionAge >= MAP_POSE_MAX_AGE_MS) {
      if (timed) this.pendingScan = null;
      return reject("Esperando escaneo y posición recientes; la última lectura solo se conserva para mostrar.");
    }
    if (source !== this.poseSource || scan.boot_id !== this.poseRecord.boot_id || !this.alignmentOrigin || epoch(this.alignmentOrigin) !== epoch(this.poseRecord))
      return reject("Escaneo y posición pertenecen a referencias distintas. Ubica el inicio del mapa.");
    if (!timed && Math.abs(elapsed(scan.time_ms, this.poseRecord.time_ms)) > POSE_SCAN_TOLERANCE_MS)
      return reject("Escaneo y posición separados por más de 250 ms; esperando datos coherentes.");
    const stream = scanKey(scan), previous = this.lastStreams.get(stream);
    if (this.retiredStreams.includes(stream) || (previous && (!newer(scan.seq, previous.seq) || !newer(scan.time_ms, previous.time_ms)))) return { kind: "ignored" };
    let matchedPose = this.poseRecord, timedMatch = null;
    if (timed) {
      if (!retry) {
        const seen = this.lastTimedStreams.get(stream), signature = JSON.stringify(scan);
        if (seen && scan.seq === seen.seq) {
          if (signature !== seen.signature) { this.pendingScan = null; return reject("Una nube L2 repetida cambió de contenido o duración."); }
          return { kind: this.pendingScan ? "pending" : "ignored" };
        }
        if (seen && (!newer(scan.seq, seen.seq) || !newer(scan.time_ms, seen.time_ms))) return { kind: "ignored" };
        this.lastTimedStreams.set(stream, { seq: scan.seq, time_ms: scan.time_ms, signature });
        if (this.lastTimedStreams.size > 16) this.lastTimedStreams.delete(this.lastTimedStreams.keys().next().value);
        this.pendingScan = null;
        if (this.activeStream && this.activeStream !== stream) {
          const oldProbe = Number(this.activeStream.split(":")[1]);
          if (!newer(scan.probe, oldProbe)) return { kind: "ignored" };
          this.retiredStreams.push(this.activeStream); if (this.retiredStreams.length > 8) this.retiredStreams.shift();
        }
        this.activeStream = stream;
      }
      const ranges = scan.distances.filter(q2 => q2 > 0 && q2 <= 48000);
      timedMatch = (packetHistory || this.poseHistory).resolve(scan, now, { source, maximumRangeM: ranges.length ? Math.max(...ranges) / 4000 : 0,
        mountRadiusM: Math.hypot(this.map.mount.x_m, this.map.mount.y_m) });
      if (timedMatch.kind === "pending") {
        if (packetHistory) return reject("Los testigos P1 no cubren el cierre de la nube inalámbrica; no se extrapola.");
        if (!retry) this.pendingScan = { scan: { ...scan, distances: [...scan.distances] }, source, observedAt: now - ageMs };
        this.status = timedMatch.reason; return { kind: "pending", reason: timedMatch.reason };
      }
      this.pendingScan = null;
      if (timedMatch.kind !== "ready") return reject(timedMatch.reason);
      matchedPose = timedMatch.pose;
    }
    if (this.activeStream && this.activeStream !== stream) {
      const oldProbe = Number(this.activeStream.split(":")[1]);
      if (scan.boot_id === this.poseRecord.boot_id && !newer(scan.probe, oldProbe)) return { kind: "ignored" };
      this.retiredStreams.push(this.activeStream); if (this.retiredStreams.length > 8) this.retiredStreams.shift();
    }
    this.activeStream = stream; this.lastStreams.set(stream, { seq: scan.seq, time_ms: scan.time_ms });
    if (this.lastStreams.size > 16) this.lastStreams.delete(this.lastStreams.keys().next().value);
    const robot = localPose(matchedPose, this.alignmentOrigin), points = [], mount = this.map.mount;
    const mountPose = { x: mount.x_m, y: mount.y_m, heading_deg: mount.yaw_deg_ccw };
    const sensor = transform({ x: mount.x_m, y: mount.y_m }, robot);
    for (let index = 0; index < 180; index++) {
      const radius = scan.distances[index] / 4000;
      if (!scan.distances[index] || radius > 12) continue;
      const angle = (index * 2 + 1) * Math.PI / 180;
      points.push(transform(transform({ x: radius * Math.cos(angle), y: -radius * Math.sin(angle) }, mountPose), robot));
    }
    if (!points.length) return reject("Escaneo sin retornos utilizables; las zonas sin retorno siguen desconocidas.");
    this.overlay = { points, receivedAt: now - acquisitionAge, identity: scanIdentity(scan), timing: timedMatch?.motion || null };
    if (this.state === "building") {
      const start = cellFor(sensor.x, sensor.y);
      if (!start) return reject("El sensor quedó fuera de los límites del mapa.");
      const hits = new Set(), frees = new Set();
      for (const point of points) {
        const end = cellFor(point.x, point.y); if (!end) continue;
        const cells = rayCells(start, end); hits.add(cells.at(-1));
        for (const index of cells.slice(0, -1)) frees.add(index);
      }
      if (!hits.size) return reject("Los retornos están fuera de los límites del mapa.");
      const hitLog = Math.log(.7 / .3), missLog = Math.log(.4 / .6), occupied = Math.log(.65 / .35), free = Math.log(.35 / .65);
      const update = (index, increment) => {
        this.observations[index] = Math.min(0xffffffff, this.observations[index] + 1);
        this.odds[index] = Math.max(-3.5, Math.min(3.5, this.odds[index] + increment));
        this.map.grid.data[index] = this.observations[index] < 3 ? -1 : this.odds[index] >= occupied ? 100 : this.odds[index] <= free ? 0 : -1;
      };
      for (const index of frees) if (!hits.has(index)) update(index, missLog);
      for (const index of hits) update(index, hitLog);
      this.map.metadata.scan_count++;
      this.map.metadata.timing ||= { ...timingMetadata(), legacy_scan_count: this.map.metadata.scan_count - 1 };
      this.map.metadata.timing[timed ? "timed_scan_count" : "legacy_scan_count"]++;
      this.map.metadata.first_scan ||= scanIdentity(scan); this.map.metadata.last_scan = scanIdentity(scan);
      this.gridCache = this.centersCache = null; this.revision++;
      this.status = `Creando mapa · ${this.map.metadata.scan_count} escaneos · ${timed ? "L2 alineado con P1; límite de movimiento, sin deskew" : "L1: tiempo de cierre; referencia estática, sin compensación de movimiento"}.`;
      return { kind: "integrated", ...(timedMatch ? { timing: timedMatch.motion, bracket: timedMatch.bracket } : {}) };
    }
    this.comparison = this.compare(points);
    this.overlay.points = this.comparison.classified;
    this.status = this.comparison.overlap_sufficient ? "Comparación activa · revisa cobertura y coincidencia juntas." : "Solapamiento insuficiente: revisa la ubicación inicial y el montaje.";
    return { kind: "compared" };
  }
  compare(points) {
    if (!this.centersCache) {
      this.centersCache = [];
      for (let index = 0; index < this.map.grid.data.length; index++) if (this.map.grid.data[index] === 100)
        this.centersCache.push({ x: ORIGIN[0] + (index % WIDTH + .5) * RESOLUTION, y: ORIGIN[1] + (Math.floor(index / WIDTH) + .5) * RESOLUTION });
    }
    const distances = [], classified = [];
    let known = 0, matched = 0;
    for (const point of points) {
      const cell = cellFor(point.x, point.y);
      if (!cell || this.map.grid.data[cell[1] * WIDTH + cell[0]] === -1) { classified.push({ ...point, classification: "unknown" }); continue; }
      known++;
      let best = Infinity;
      for (const occupied of this.centersCache) best = Math.min(best, (point.x - occupied.x) ** 2 + (point.y - occupied.y) ** 2);
      const distance = Math.sqrt(best), match = distance <= MATCH_TOLERANCE_M;
      distances.push(distance); if (match) matched++;
      classified.push({ ...point, classification: match ? "match" : "different" });
    }
    distances.sort((a, b) => a - b);
    const middle = Math.floor(distances.length / 2), median = !distances.length ? null : distances.length % 2 ? distances[middle] : (distances[middle - 1] + distances[middle]) / 2;
    return { points: points.length, known, matched, coverage_percent: 100 * known / points.length,
      coincidence_percent: known ? 100 * matched / known : null, support_percent: 100 * matched / points.length,
      median_distance_m: median, tolerance_m: MATCH_TOLERANCE_M, overlap_sufficient: known / points.length >= .5, classified };
  }
  exportMap() {
    if (!this.map) throw new Error("Todavía no hay un mapa.");
    return validateLidarMap({ ...this.map, grid: { ...this.map.grid, data: Array.from(this.map.grid.data) } });
  }
  loadMap(value, currentPose = null, now) {
    const checked = typeof value === "string" ? parseLidarMap(value) : validateLidarMap(value);
    // All validation precedes replacing the current map.
    this.map = checked; this.state = "ready"; this.alignmentOrigin = null;
    this.pendingScan = null; this.lastTimedStreams.clear();
    if (currentPose && finiteClock(now) && this.poseFresh(now) && samePose(validatePose(currentPose), this.poseRecord) && epoch(currentPose) === epoch(checked.origin))
      this.alignmentOrigin = { ...checked.origin };
    this.odds = this.observations = null; this.overlay = this.comparison = null; this.gridCache = this.centersCache = null;
    this.lastStreams.clear(); this.retiredStreams = []; this.activeStream = null; this.revision++;
    this.status = this.alignmentOrigin ? "Mapa cargado en la misma referencia de odometría." : "Mapa cargado. Coloca el carrito en su posición y orientación inicial y pulsa Ubicar inicio.";
    return { ok: true, aligned: Boolean(this.alignmentOrigin) };
  }
  snapshot(now) {
    this.expirePending(now);
    const age = this.poseAt === null || !finiteClock(now) ? null : now - this.poseAt;
    const heldPose = age !== null && age >= 0 && age < MAP_PRESENTATION_MS ? this.poseRecord : null;
    const origin = this.map ? this.alignmentOrigin : this.sessionOrigin;
    const pose = heldPose && origin ? localPose(heldPose, origin) : null;
    const displayPose = heldPose && this.displayOrigin ? localPose(heldPose, this.displayOrigin) : null;
    const viewReference = origin && this.displayOrigin ? localPose(this.displayOrigin, origin) : null;
    const scanAge = this.overlay && finiteClock(now) ? now - this.overlay.receivedAt : null;
    const visibleScan = scanAge !== null && scanAge >= 0 && scanAge < MAP_PRESENTATION_MS;
    if (this.map && !this.gridCache) this.gridCache = Object.freeze({ ...this.map.grid, origin_m: Object.freeze([...ORIGIN]), data: Object.freeze(Array.from(this.map.grid.data)) });
    let comparison = null;
    if (visibleScan && this.comparison) { const { classified, ...summary } = this.comparison; comparison = { ...summary }; }
    return { state: this.state, revision: this.revision,
      map: this.map ? { id: this.map.id, name: this.map.name, grid: this.gridCache, mount: { ...this.map.mount }, origin: { ...this.map.origin }, scan_count: this.map.metadata.scan_count } : null,
      aligned: Boolean(this.map && this.alignmentOrigin && epoch(this.alignmentOrigin) === epoch(this.poseRecord)),
      pose, displayPose, poseAgeMs: heldPose ? age : null, poseFresh: Boolean(heldPose && this.poseFresh(now)),
      viewReference, positionOrigin: this.displayOriginKind,
      points: visibleScan ? this.overlay.points.map(point => ({ ...point, classification: point.classification || "building" })) : [],
      comparison, scanAgeMs: visibleScan ? scanAge : null, status: this.status };
  }
}
