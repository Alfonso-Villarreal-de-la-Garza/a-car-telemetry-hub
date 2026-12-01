export const REMOTE_OP = Object.freeze({ PID: 1, START: 2, STOP: 3, HEARTBEAT: 4, IMU_CALIBRATE: 5, NAV_ZERO: 6,
  PATH_BEGIN: 7, PATH_POINT: 8, PATH_CONFIG: 9, PATH_COMMIT: 10, PATH_START: 11, PATH_HOME: 12, PATH_INVALIDATE: 13,
  LIDAR_START: 14, LIDAR_STOP: 15, LIDAR_RENEW: 16 });
const configurationOps = [1, 5, 6, 7, 8, 9, 10, 12];
const startsMotion = op => op === REMOTE_OP.START || op === REMOTE_OP.PATH_START;
export const REMOTE_MAX_AGE_MS = 600;
export const REMOTE_LIDAR_STATUS_MAX_AGE_MS = 1000;
export const REMOTE_GAIN_MIN = 0;
export const REMOTE_GAIN_MAX = 10;
export const PID_GAIN_KEYS = Object.freeze(["kp", "ki", "kd"]);
export function validatePidGain(value, key = "Ganancia") {
  const label = key.toUpperCase();
  if ((typeof value !== "number" && typeof value !== "string") ||
      (typeof value === "string" && value.trim() === ""))
    return { valid: false, message: `${label}: escribe un valor entre ${REMOTE_GAIN_MIN} y ${REMOTE_GAIN_MAX}.` };
  const number = typeof value === "number" ? value : Number(value.trim());
  if (!Number.isFinite(number) || number < REMOTE_GAIN_MIN || number > REMOTE_GAIN_MAX)
    return { valid: false, message: `${label}: el límite permitido es de ${REMOTE_GAIN_MIN} a ${REMOTE_GAIN_MAX}.` };
  if (number > 0 && Math.fround(number) === 0)
    return { valid: false, message: `${label}: valor demasiado pequeño para el STM32; escribe 0 para desactivar esta acción.` };
  return { valid: true, value: number === 0 ? 0 : number, message: "" };
}
export function validatePidGains(values) {
  const gains = {};
  for (const key of PID_GAIN_KEYS) {
    const result = validatePidGain(values?.[key], key);
    if (!result.valid) return { ...result, key };
    gains[key] = result.value;
  }
  return { valid: true, gains, message: "" };
}
const uint32 = value => Number.isInteger(value) && !Object.is(value, -0) && value >= 0 && value <= 0xffffffff;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
const wheelNames = ["lf", "rf", "lb", "rb"];
export function crc16Ccitt(text) {
  let crc = 0xffff;
  for (const character of text) {
    crc ^= character.charCodeAt(0) << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ (crc & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return crc;
}
export function remoteWire(body) { return `@${body}*${crc16Ccitt(body).toString(16).toUpperCase().padStart(4, "0")}\n`; }
export function decodeRemoteWire(line, prefix, fields, limit = 256) {
  if (typeof line !== "string" || line.length > limit || /[^\x20-\x7e\r\n]/.test(line)) return null;
  const match = /^@([^*\r\n]+)\*([a-fA-F0-9]{4})(?:\r?\n)?$/.exec(line);
  if (!match || crc16Ccitt(match[1]) !== Number.parseInt(match[2], 16)) return null;
  const values = match[1].split(",");
  if (values.length !== fields + 1 || values.shift() !== prefix || !values.every(value => /^-?\d+$/.test(value))) return null;
  const numbers = values.map(Number);
  return numbers.every(Number.isSafeInteger) ? numbers : null;
}
export function float32Bits(value) {
  const checked = validatePidGain(value);
  if (typeof value !== "number" || !checked.valid) throw new RangeError(checked.message || "Ganancia no válida.");
  const data = new DataView(new ArrayBuffer(4));
  data.setFloat32(0, checked.value, true);
  return data.getUint32(0, true);
}
export function bitsFloat32(value) {
  if (!uint32(value)) return null;
  const data = new DataView(new ArrayBuffer(4)); data.setUint32(0, value, true);
  const result = data.getFloat32(0, true); return Number.isFinite(result) ? result : null;
}
export function encodeRemoteCommand(value) {
  const fields = [value.clientSession, value.request, value.carSession, value.bootId, value.telemetrySequence,
    value.op, value.wheel ?? 0, value.a ?? 0, value.b ?? 0, value.c ?? 0];
  if (!fields.every(uint32) || fields.slice(0, 4).some(number => number === 0) || value.op < 1 || value.op > 16 ||
      fields[6] > 3 || (value.op !== REMOTE_OP.PID && fields[6] !== 0)) throw new TypeError("Comando remoto no válido.");
  const [a, b, c] = fields.slice(7);
  const validPath = value.op === 7 ? a >= 2 && a <= 32 && b > 0 && c > 0
    : value.op === 8 ? a <= 6000 && b <= 6000 && c <= 31
    : value.op === 9 ? a >= 20 && a <= 120 && b >= 100 && b <= 500 && c > 0
    : value.op === 10 ? a > 0 && b >= 2 && b <= 32
    : value.op === 11 ? a > 0 && b > 0 && c === 0
    : value.op === 12 ? a <= 360000 && b > 0 && c === 0
    : value.op === 13 || value.op === REMOTE_OP.LIDAR_STOP ? a === 0 && b === 0 && c === 0
    : value.op === REMOTE_OP.LIDAR_START || value.op === REMOTE_OP.LIDAR_RENEW ? a > 0 && b === 0 && c === 0 : true;
  if (!validPath) throw new RangeError("Parámetros de ruta fuera de los límites del STM32.");
  const line = remoteWire(`C1,${fields.join(",")}`);
  if (line.length > 192) throw new RangeError("Comando remoto demasiado largo.");
  return line;
}
export function parseRemoteAck(line) {
  const value = decodeRemoteWire(line, "A1", 6, 160);
  if (!value || !value.every(uint32) || !value[0] || !value[1] || value[2] < 1 || value[2] > 16) return null;
  const [clientSession, request, op, status, bootId, detail] = value;
  return { clientSession, request, op, status, bootId, detail };
}
function remoteSessionProblem(context) {
  if (!context || context.source !== "espnow" || context.connected !== true) return "Conecta el receptor ESP-NOW por USB.";
  if (![context.carSession, context.bootId].every(value => uint32(value) && value !== 0) || !uint32(context.telemetrySequence))
    return "Espera la identificación del carrito y del STM32.";
  return null;
}
export function remoteIdentityProblem(context, now) {
  const bindingProblem = remoteSessionProblem(context);
  if (bindingProblem) return bindingProblem;
  const age = context.ageMs + now - context.receivedAt;
  if (!Number.isFinite(now) || !Number.isFinite(age) || age < 0 || age >= REMOTE_MAX_AGE_MS) return "Espera telemetría nueva de menos de 600 ms.";
  return null;
}
export function remoteLidarRenewalProblem(context, now, proof, token, clientSession) {
  const bindingProblem = remoteSessionProblem(context);
  if (bindingProblem) return bindingProblem;
  const status = proof?.status;
  if (!proof || proof.carSession !== context.carSession || proof.clientSession !== clientSession ||
      !status || status.boot_id !== context.bootId || !uint32(status.seq) || !status.seq ||
      !uint32(status.time_ms) || !uint32(status.probe) || !status.probe ||
      !uint32(status.flags) || status.flags > 15 || (status.flags & 9) !== 9 ||
      !uint32(token) || !token || status.token !== token)
    return "Espera el estado LiDAR de esta sesión y su permiso activo.";
  const age = now - proof.statusAt;
  if (!Number.isFinite(now) || !Number.isFinite(proof.statusAt) || !Number.isFinite(age) || age < 0 || age >= REMOTE_LIDAR_STATUS_MAX_AGE_MS)
    return "Espera estado LiDAR reciente de menos de un segundo.";
  return null;
}
export function remoteContextProblem(context, now, { disarmed = false } = {}) {
  const identityProblem = remoteIdentityProblem(context, now);
  if (identityProblem) return identityProblem;
  const control = context.control;
  if (!control || control.faults !== 0 || control.valid !== 15) return "Espera las cuatro ruedas válidas y sin fallas.";
  if (disarmed && (control.state !== 0 || !wheelNames.every(wheel => Math.abs(control.readings?.[wheel]?.rpm ?? Infinity) <= 2 && control.readings[wheel].dutyMilli === 0)))
    return "Detén y desarma el carrito antes de cambiar esta configuración.";
  return null;
}

// Session-bound commands never renew telemetry freshness. Gain changes finish
// only after both an accepted A1 and a later PID telemetry readback agree.
export class RemoteCommandClient {
  constructor({ write, clock = () => performance.now(), clientSession, onChange = () => {},
    setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout } = {}) {
    if (typeof write !== "function") throw new TypeError("Se necesita un transporte de escritura.");
    this.write = write; this.clock = clock; this.onChange = onChange;
    // Invoke injected browser timers as functions, not as methods of this client.
    this.setTimeout = (callback, delay) => setTimeoutImpl(callback, delay);
    this.clearTimeout = id => clearTimeoutImpl(id);
    this.clientSession = clientSession ?? (((globalThis.crypto?.getRandomValues?.(new Uint32Array(1))[0] || Math.floor(Math.random() * 0xffffffff)) >>> 0) || 1);
    if (!uint32(this.clientSession) || !this.clientSession) throw new TypeError("Sesión local no válida.");
    this.requestNumber = 0; this.context = null; this.pending = new Map(); this.retiredBindings = []; this.heartbeatBinding = null;
    this.waitingConfiguration = null;
  }
  get busy() { return this.pending.size > 0 || this.waitingConfiguration !== null; }
  setContext(value) {
    const before = this.context;
    if (!value) { this.cancel("Puerto o sesión desconectados."); this.context = null; this.onChange(); return; }
    const key = `${value.carSession}:${value.bootId}`;
    if (this.retiredBindings.includes(key)) return;
    if (before && (before.carSession !== value.carSession || before.bootId !== value.bootId)) {
      this.retiredBindings.push(`${before.carSession}:${before.bootId}`); this.retiredBindings = this.retiredBindings.slice(-8);
      this.cancel("Cambió el arranque del carrito; vuelve a iniciar manualmente.");
    }
    if (before && before.carSession === value.carSession && before.bootId === value.bootId &&
        !newer(value.telemetrySequence, before.telemetrySequence)) return;
    this.context = { ...value }; this.tryPendingConfiguration(); this.onChange();
  }
  problem(options) {
    if (options?.disarmed && this.heartbeatBinding) return "Detén la prueba autónoma antes de cambiar la configuración.";
    return remoteContextProblem(this.context, this.clock(), options);
  }
  ownsHeartbeat() {
    return this.heartbeatBinding !== null && this.context?.connected === true && this.context?.source === "espnow" &&
      this.context.carSession === this.heartbeatBinding.carSession && this.context.bootId === this.heartbeatBinding.bootId;
  }
  releaseHeartbeat() { this.heartbeatBinding = null; }
  configurationMayWait() {
    const context = this.context, now = this.clock();
    const age = context?.ageMs + now - context?.receivedAt;
    return !this.heartbeatBinding && Number.isFinite(now) && Number.isFinite(context?.ageMs) &&
      Number.isFinite(context?.receivedAt) && Number.isFinite(age) && age >= REMOTE_MAX_AGE_MS &&
      remoteContextProblem({ ...context, ageMs: 0, receivedAt: now }, now, { disarmed: true }) === null;
  }
  async requestConfiguration(op, args = {}) {
    if (!configurationOps.includes(op))
      throw new TypeError("Solo se puede esperar telemetría para una orden de configuración.");
    if (this.busy) throw new Error("Espera la confirmación de la orden anterior.");
    const problem = this.problem({ disarmed: true });
    if (!problem) return this.request(op, args);
    if (!this.configurationMayWait()) throw new Error(problem);
    const context = this.context;
    return new Promise((resolve, reject) => {
      const entry = { op, args: { ...args, ...(args.gains ? { gains: { ...args.gains } } : {}) },
        carSession: context.carSession, bootId: context.bootId, deadline: this.clock() + 1500, resolve, reject };
      this.waitingConfiguration = entry;
      entry.timer = this.setTimeout(() => this.cancelWaitingConfiguration(
        "No llegó telemetría reciente para configurar; vuelve a intentarlo."), 1500);
      this.onChange();
    });
  }
  cancelWaitingConfiguration(message) {
    const entry = this.waitingConfiguration;
    if (!entry) return;
    this.waitingConfiguration = null; this.clearTimeout(entry.timer);
    entry.reject(new Error(message)); this.onChange();
  }
  tryPendingConfiguration() {
    const entry = this.waitingConfiguration;
    if (!entry) return;
    const context = this.context;
    if (this.clock() >= entry.deadline) {
      this.cancelWaitingConfiguration("No llegó telemetría reciente para configurar; vuelve a intentarlo."); return;
    }
    if (context?.carSession !== entry.carSession || context?.bootId !== entry.bootId) {
      this.cancelWaitingConfiguration("Cambió el arranque del carrito; vuelve a iniciar manualmente."); return;
    }
    if (this.pending.size > 0 || this.heartbeatBinding) {
      this.cancelWaitingConfiguration("Otra orden o prueba autónoma impide cambiar la configuración."); return;
    }
    const problem = this.problem({ disarmed: true });
    if (problem) {
      if (!this.configurationMayWait()) this.cancelWaitingConfiguration(problem);
      return;
    }
    this.waitingConfiguration = null; this.clearTimeout(entry.timer);
    // Reuse the normal live validation, ACK and PID readback path exactly once.
    this.request(entry.op, entry.args).then(entry.resolve, entry.reject);
  }
  async request(op, { wheel = 0, a = 0, b = 0, c = 0, gains = null } = {}, { track = true, sensorLease = null } = {}) {
    if (this.waitingConfiguration) {
      if (op === REMOTE_OP.STOP || op === REMOTE_OP.PATH_INVALIDATE) this.cancelWaitingConfiguration(op === REMOTE_OP.STOP
        ? "Parada solicitada; configuración pendiente cancelada." : "Invalidación solicitada; configuración pendiente cancelada.");
      else if (op === REMOTE_OP.LIDAR_STOP || op === REMOTE_OP.LIDAR_RENEW) { /* Independent sensor lease may coexist with a pending configuration. */ }
      else if (op === REMOTE_OP.HEARTBEAT && this.ownsHeartbeat())
        this.cancelWaitingConfiguration("La prueba autónoma impide cambiar la configuración.");
      else throw new Error("Espera la confirmación de la orden anterior.");
    }
    const context = this.context;
    const problem = op === REMOTE_OP.STOP || op === REMOTE_OP.LIDAR_STOP ? (!context?.connected || context.source !== "espnow" ? "No hay conexión USB para enviar STOP." : null)
      : op === REMOTE_OP.PATH_INVALIDATE ? remoteIdentityProblem(context, this.clock())
      : op === REMOTE_OP.HEARTBEAT ? (!this.ownsHeartbeat() ? "No existe una prueba propia de esta sesión para supervisar." : null)
      : op === REMOTE_OP.LIDAR_RENEW ? sensorLease
        ? remoteLidarRenewalProblem(context, this.clock(), sensorLease, a, this.clientSession)
        : remoteIdentityProblem(context, this.clock())
      : this.problem({ disarmed: configurationOps.includes(op) || op === REMOTE_OP.LIDAR_START });
    if (problem) throw new Error(problem);
    if (track && this.pending.size && op !== REMOTE_OP.STOP && op !== REMOTE_OP.PATH_INVALIDATE && op !== REMOTE_OP.LIDAR_STOP) throw new Error("Espera la confirmación de la orden anterior.");
    if (gains) { [a, b, c] = [gains.kp, gains.ki, gains.kd].map(float32Bits); }
    const request = this.requestNumber = (this.requestNumber + 1) >>> 0 || 1;
    const command = { clientSession: this.clientSession, request, carSession: context.carSession,
      bootId: context.bootId, telemetrySequence: context.telemetrySequence, op, wheel, a, b, c };
    const wire = encodeRemoteCommand(command);
    if (startsMotion(op)) this.heartbeatBinding = { carSession: context.carSession, bootId: context.bootId, request, op };
    if (op === REMOTE_OP.STOP) this.releaseHeartbeat();
    let promise, entry;
    if (track) {
      promise = new Promise((resolve, reject) => {
        entry = { command, resolve, reject, sentAt: this.clock(), ack: null, readback: false,
          gains: gains ? { kp: bitsFloat32(a), ki: bitsFloat32(b), kd: bitsFloat32(c) } : null };
        entry.timer = this.setTimeout(() => this.finish(request, new Error(entry.ack && gains
          ? "El carrito aceptó la orden, pero falta confirmar las ganancias por telemetría." : "No llegó confirmación del carrito; no se repite la orden.")), 2500);
        this.pending.set(request, entry);
      });
      // Attach a handler before asynchronous serial writes can reject.
      promise.catch(() => {});
    }
    this.onChange();
    try { await this.write(wire, { ...command, sentAt: this.clock() }); }
    catch (error) { if (startsMotion(op)) this.releaseHeartbeat(); if (track) this.finish(request, error); else throw error; }
    return track ? promise : { sent: true, request };
  }
  finish(request, error = null) {
    const entry = this.pending.get(request); if (!entry) return;
    this.pending.delete(request); this.clearTimeout(entry.timer);
    if (error && startsMotion(entry.command.op) && this.heartbeatBinding?.request === request) this.releaseHeartbeat();
    if (error) entry.reject(error); else entry.resolve({ ...entry.ack, verified: Boolean(entry.gains) });
    this.onChange();
  }
  acceptAck(line, ageMs = 0) {
    const ack = parseRemoteAck(line), now = this.clock();
    if (!ack || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 1000 || ack.clientSession !== this.clientSession) return false;
    const entry = this.pending.get(ack.request);
    if (!entry || ack.op !== entry.command.op || ack.bootId !== entry.command.bootId || now < entry.sentAt) return false;
    if (ack.status !== 0) { this.finish(ack.request, new Error(`Orden rechazada por el carrito: estado ${ack.status}, detalle ${ack.detail}.`)); return true; }
    entry.ack = ack;
    if (!entry.gains || entry.readback) this.finish(ack.request);
    else this.onChange();
    return true;
  }
  acceptPid(frame, ageMs = 0) {
    if (!frame?.readings || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= REMOTE_MAX_AGE_MS || this.problem()) return;
    for (const [request, entry] of this.pending) {
      if (!entry.gains || this.clock() - ageMs < entry.sentAt) continue;
      const actual = frame.readings[wheelNames[entry.command.wheel]];
      entry.readback = actual && ["kp", "ki", "kd"].every(key => Number.isFinite(actual[key]) && actual[key] >= 0 && actual[key] <= REMOTE_GAIN_MAX && float32Bits(actual[key]) === float32Bits(entry.gains[key]));
      if (entry.ack && entry.readback) this.finish(request);
    }
  }
  cancel(message = "Orden cancelada; no se reinicia automáticamente.") {
    this.cancelWaitingConfiguration(message);
    this.releaseHeartbeat();
    for (const request of [...this.pending.keys()]) this.finish(request, new Error(message));
  }
}
