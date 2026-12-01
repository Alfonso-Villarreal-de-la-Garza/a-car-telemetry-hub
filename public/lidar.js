export const LIDAR_BINS = 180;
export const LIDAR_PARTS = 3;
export const LIDAR_BINS_PER_PART = 60;
export const LIDAR_ASSEMBLY_MS = 500;
export const LIDAR_HOLD_MS = 5000;
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
const sameKey = (a, b) => a && b && a.boot_id === b.boot_id && a.probe === b.probe && a.seq === b.seq && a.time_ms === b.time_ms && a.duration_ms === b.duration_ms;

export function parseLidarFrame(line) {
  if (typeof line !== "string" || line.length > 340) return null;
  const match = /^@([^*\r\n]+)\*([0-9A-Fa-f]{4})$/.exec(line.replace(/\r?\n$/, ""));
  if (!match) return null;
  let crc = 0xffff;
  for (const character of match[1]) {
    crc ^= character.charCodeAt(0) << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  if (crc !== Number.parseInt(match[2], 16)) return null;
  const fields = match[1].split(",");
  const timed = fields[0] === "L2", numericEnd = timed ? 10 : 9;
  if ((!timed && fields[0] !== "L1") || fields.length !== numericEnd + 1 || !fields.slice(1, numericEnd).every(value => /^\d{1,10}$/.test(value)) ||
      !/^[0-9A-F]{240}$/.test(fields[numericEnd])) return null;
  const values = fields.slice(1, numericEnd).map(Number);
  if (!values.every(uint32)) return null;
  const [boot_id, probe, seq, time_ms] = values;
  const duration_ms = timed ? values[4] : undefined;
  const [part, parts, start_bin, count] = values.slice(timed ? 5 : 4);
  if (!boot_id || !probe || !seq || part >= LIDAR_PARTS || parts !== LIDAR_PARTS ||
      count !== LIDAR_BINS_PER_PART || start_bin !== part * LIDAR_BINS_PER_PART ||
      (timed && (duration_ms < 1 || duration_ms > 1000))) return null;
  return { boot_id, probe, seq, time_ms, ...(timed ? { duration_ms } : {}), part, distances: Array.from({ length: count },
    (_, index) => Number.parseInt(fields[numericEnd].slice(index * 4, index * 4 + 4), 16)) };
}

// Only complete, ordered revolutions become observations. Neither duplicates
// nor a slow final fragment can extend the first fragment's display deadline.
export class LidarTracker {
  constructor() { this.disconnect(); }
  disconnect() {
    this.epoch = null; this.retiredBoots = []; this.pending = null;
    this.lastStarted = null; this.record = null; this.receivedAt = null;
  }
  accept(line, now, { ageMs = 0 } = {}) {
    if (!Number.isFinite(now) || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= LIDAR_HOLD_MS) return { kind: "invalid" };
    if (this.pending && (now < this.pending.receivedAt || now - this.pending.receivedAt >= LIDAR_ASSEMBLY_MS)) this.pending = null;
    const frame = parseLidarFrame(line);
    if (!frame) return { kind: "invalid" };
    const epochChanged = !this.epoch || this.epoch.boot_id !== frame.boot_id || this.epoch.probe !== frame.probe;
    if (epochChanged) {
      if (frame.part !== 0 || this.retiredBoots.includes(frame.boot_id) ||
          (this.epoch?.boot_id === frame.boot_id && !newer(frame.probe, this.epoch.probe))) return { kind: "old" };
      if (this.epoch && this.epoch.boot_id !== frame.boot_id) {
        this.retiredBoots.push(this.epoch.boot_id);
        if (this.retiredBoots.length > 8) this.retiredBoots.shift();
      }
      this.epoch = { boot_id: frame.boot_id, probe: frame.probe };
      this.pending = this.lastStarted = this.record = this.receivedAt = null;
    }
    if (frame.part === 0) {
      if (this.pending && this.pending.seq === frame.seq && !sameKey(this.pending, frame)) {
        this.pending = null; return { kind: "invalid" };
      }
      if (sameKey(this.pending, frame)) {
        if (this.pending.parts[0].every((value, index) => value === frame.distances[index])) return { kind: "same" };
        this.pending = null; return { kind: "invalid" };
      }
      if (this.lastStarted && (!newer(frame.seq, this.lastStarted.seq) || !newer(frame.time_ms, this.lastStarted.time_ms))) return { kind: "old" };
      this.lastStarted = { seq: frame.seq, time_ms: frame.time_ms };
      this.pending = { ...frame, parts: [frame.distances], receivedAt: now - ageMs };
      return { kind: "pending" };
    }
    const pending = this.pending;
    if (pending && pending.seq === frame.seq && !sameKey(pending, frame)) {
      this.pending = null; return { kind: "invalid" };
    }
    if (!sameKey(pending, frame)) return { kind: "old" };
    if (frame.part < pending.parts.length) {
      if (pending.parts[frame.part].every((value, index) => value === frame.distances[index])) return { kind: "same" };
      this.pending = null; return { kind: "invalid" };
    }
    if (frame.part !== pending.parts.length) { this.pending = null; return { kind: "invalid" }; }
    pending.parts.push(frame.distances);
    if (pending.parts.length !== LIDAR_PARTS) return { kind: "pending" };
    this.record = { boot_id: frame.boot_id, probe: frame.probe, seq: frame.seq, time_ms: frame.time_ms,
      ...(frame.duration_ms === undefined ? {} : { duration_ms: frame.duration_ms }),
      distances: pending.parts.flat() };
    this.receivedAt = pending.receivedAt; this.pending = null;
    return { kind: "scan", scan: this.record };
  }
  view(now) {
    const ageMs = now - this.receivedAt;
    const visible = this.record !== null && Number.isFinite(now) && ageMs >= 0 && ageMs < LIDAR_HOLD_MS;
    return { scan: visible ? this.record : null, ageMs: visible ? ageMs : null };
  }
}

// LiDAR commands never arm motors. Starting requires a quiet known profile;
// stopping remains available during motion on the explicit LiDAR drive profile.
export class LidarCommandGate {
  constructor() { this.disconnect(); }
  disconnect() { this.identity = null; this.lastIdentity = null; this.identityAt = null; this.control = null; this.controlAt = null; this.controlTime = null; }
  acceptIdentity(line, now) {
    const fields = /^identity t=(\d+) profile=(\S+) target=(\S+) motor_mask=(\d+) encoder_mask=(\d+) output_enabled=(\d+) driver_fault_mask=(\d+) git_revision=(\S+) git_dirty=(\S+) source_sha256=([0-9a-fA-F]{64})$/.exec(line);
    const knownProfile = fields && ((fields[2] === "LIDAR_C1_DIAGNOSTIC" && fields[3] === "lidar-diagnostic") ||
      (fields[2] === "4DRV8874_AUTONOMOUS_LIDAR" && fields[3] === "autonomous-lidar"));
    const diagnostic = fields?.[3] === "lidar-diagnostic";
    if (!fields || !knownProfile || !Number.isFinite(now) || !uint32(Number(fields[1])) ||
        fields[4] !== "15" || fields[5] !== "15" || !/^[01]$/.test(fields[6]) ||
        !uint32(Number(fields[7])) || Number(fields[7]) > 15 ||
        (diagnostic && (fields[6] !== "0" || fields[7] !== "0")) || !/[1-9a-f]/i.test(fields[10])) {
      this.identity = null; this.identityAt = null; this.control = null; this.controlAt = null; return false;
    }
    const next = { time: Number(fields[1]), source: fields[10].toLowerCase(), target: fields[3], outputEnabled: Number(fields[6]), driverFaultMask: Number(fields[7]) };
    if (this.lastIdentity && next.source === this.lastIdentity.source && next.time === this.lastIdentity.time) {
      if (JSON.stringify(next) !== JSON.stringify(this.lastIdentity)) {
        this.identity = this.control = null; this.identityAt = this.controlAt = null; return false;
      }
      return this.identity !== null;
    }
    if (this.lastIdentity && (next.source !== this.lastIdentity.source || next.target !== this.lastIdentity.target || !newer(next.time, this.lastIdentity.time))) {
      this.control = null; this.controlAt = null; this.controlTime = null;
    }
    this.identity = this.lastIdentity = next; this.identityAt = now; return true;
  }
  acceptControl(frame, now) {
    if (!frame || !Number.isFinite(now) || !uint32(frame.time) || frame.state !== 0 || frame.faults !== 0 || frame.drivers !== 0 || frame.valid !== 15 ||
        !["lf", "rf", "lb", "rb"].every(channel => frame.readings?.[channel]?.dutyMilli === 0 &&
          Number.isFinite(frame.readings[channel].rpm) && Math.abs(frame.readings[channel].rpm) <= 2)) {
      if (uint32(frame?.time) && (this.controlTime === null || newer(frame.time, this.controlTime))) this.controlTime = frame.time;
      this.control = null; this.controlAt = null; return false;
    }
    if (this.controlTime !== null && !newer(frame.time, this.controlTime)) return this.control?.time === frame.time;
    this.controlTime = frame.time;
    this.control = { time: frame.time }; this.controlAt = now; return true;
  }
  ready(now) {
    return this.canStop(now) && this.identity.outputEnabled === 0 && this.identity.driverFaultMask === 0 &&
      this.control !== null && now >= this.controlAt && now - this.controlAt < 1000;
  }
  get target() { return this.identity?.target ?? null; }
  canStop(now) { return Number.isFinite(now) && this.identity !== null && now >= this.identityAt && now - this.identityAt < 1000; }
  command(operation, now) {
    if (operation === "stop") return this.canStop(now) ? "LIDAR STOP\n" : null;
    return operation === "live" && this.ready(now) ? "LIDAR LIVE\n" : null;
  }
}

export function mountLidarView(container) {
  const ns = "http://www.w3.org/2000/svg";
  const make = (name, attrs = {}, text) => {
    const node = document.createElementNS(ns, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const svg = make("svg", { viewBox: "-300 -160 600 320", role: "img", "aria-label": "Puntos LiDAR en el marco del sensor; cero hacia arriba" });
  const grid = make("g", { fill: "none", stroke: "#dbe4e8", "stroke-width": 1 });
  for (const radius of [45, 90, 135]) grid.append(make("circle", { cx: 0, cy: 0, r: radius }));
  grid.append(make("path", { d: "M-145 0H145M0-145V145" }));
  const marks = make("g", { fill: "#69818a", "font-size": 13, "text-anchor": "middle" });
  marks.append(make("text", { x: 0, y: -144 }, "0° LiDAR"), make("text", { x: 173, y: 5 }, "90°"),
    make("text", { x: 0, y: 157 }, "180°"), make("text", { x: -175, y: 5 }, "270°"));
  const dots = make("g", { id: "lidar-points", fill: "#087a64" });
  const origin = make("circle", { cx: 0, cy: 0, r: 3.2, fill: "#1c5860" });
  const empty = make("text", { id: "lidar-empty", x: 0, y: 30, fill: "#617780", "font-size": 15, "text-anchor": "middle" }, "En espera de datos del LiDAR");
  svg.append(grid, marks, dots, origin, empty); container.replaceChildren(svg);
  let drawnKey = null, drawnRange = null;
  return { render(view, rangeMeters = 12) {
    const scan = view.scan, key = scan ? `${scan.boot_id}:${scan.probe}:${scan.seq}` : null;
    if (key === drawnKey && drawnRange === rangeMeters) return;
    drawnKey = key; drawnRange = rangeMeters;
    const points = [];
    if (scan) for (const [bin, value] of scan.distances.entries()) {
      const meters = value / 4000;
      if (!value || meters > rangeMeters) continue;
      const angle = (bin * 2 + 1) * Math.PI / 180, radius = meters / rangeMeters * 135;
      points.push(make("circle", { cx: (Math.sin(angle) * radius).toFixed(3), cy: (-Math.cos(angle) * radius).toFixed(3), r: 1.9 }));
    }
    dots.replaceChildren(...points);
    empty.setAttribute("visibility", scan ? "hidden" : "visible");
    container.dataset.scanSequence = key ?? "";
    container.dataset.pointCount = String(points.length);
    svg.setAttribute("aria-label", scan ? `${points.length} puntos LiDAR visibles; radio ${rangeMeters} metros; marco del sensor` : "Sin puntos LiDAR recientes");
  } };
}
