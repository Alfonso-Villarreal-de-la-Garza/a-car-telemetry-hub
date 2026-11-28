import { REMOTE_OP, REMOTE_MAX_AGE_MS, decodeRemoteWire, remoteIdentityProblem } from "./remote-control.js";
import { parseAutonomyFrame } from "./autonomy-ui.js";
import { validateRoute } from "./routes.js";
import { XBOX_ROUTE_LIMITS } from "./xbox-route-limits.js";

export const PATH_PHASES = Object.freeze(["Sin recorrido", "Ida", "Giro de regreso", "Regreso", "Orientación inicial", "Completado", "Falla", "Detenido"]);
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
const epoch = value => `${value?.bootId}:${value?.frameSequence}`;
const wrapDegrees = value => ((value + 180) % 360 + 360) % 360 - 180;
const randomToken = () => ((globalThis.crypto?.getRandomValues?.(new Uint32Array(1))[0] || Math.floor(Math.random() * 0xffffffff)) >>> 0) || 1;

export function parsePathFrame(wire) {
  const n = decodeRemoteWire(wire, "Q1", 18, 256);
  if (!n || !n.every((value, index) => [8, 9, 10, 17].includes(index) ? Number.isInteger(value) : uint32(value)) ||
      !n[0] || !n[1] || n[4] > 2 || n[6] > 32 || n[7] > 31 || Math.abs(n[8]) > XBOX_ROUTE_LIMITS.coordinateMm || Math.abs(n[9]) > XBOX_ROUTE_LIMITS.coordinateMm ||
      Math.abs(n[10]) > 1000000 || n[11] > XBOX_ROUTE_LIMITS.metricMm || n[12] > XBOX_ROUTE_LIMITS.metricMm || n[13] > XBOX_ROUTE_LIMITS.metricMm || n[15] > 2 || n[16] > 7 || Math.abs(n[17]) > 180000) return null;
  const keys = ["bootId", "frameSequence", "sequence", "timeMs", "mode", "token", "count", "segment", "targetXmm", "targetYmm",
    "curvatureMilli", "progressMm", "remainingMm", "goalDistanceMm", "checksum", "owner", "phase", "homeHeadingMdeg"];
  return Object.fromEntries(keys.map((key, index) => [key, n[index]]));
}

export function pathChecksum({ frameSequence, token, points, speedMmps, lookaheadMm, homeHeadingMdeg }) {
  const words = [frameSequence, token, points.length, speedMmps, lookaheadMm, homeHeadingMdeg,
    ...points.flatMap(point => [point.x, point.y])];
  let hash = 0x811c9dc5;
  for (const word of words) {
    const unsigned = word >>> 0;
    for (let byte = 0; byte < 4; byte++) hash = Math.imul(hash ^ ((unsigned >>> (byte * 8)) & 255), 0x01000193) >>> 0;
  }
  return hash;
}

// Quantization is part of the wire contract. Validate the actual millimetre
// route rather than silently trimming or uploading a different geometry.
export function preparePath(route, { speed = .08, lookahead = .2, token = randomToken() } = {}) {
  const canonical = validateRoute(route);
  if (!canonical.frame.pose_origin) throw new Error("Confirma Alinear origen con la referencia actual antes de preparar la ruta.");
  if (!Number.isFinite(canonical.frame.home_heading_deg))
    throw new Error("Falta la orientación de regreso: ve al primer punto y pulsa Fijar orientación inicial, o graba el primer punto con X.");
  if (canonical.points.length > 32) throw new Error("El recorrido autónomo admite de 2 a 32 puntos; el editor no recorta la ruta.");
  if (!Number.isFinite(speed) || speed < .02 || speed > .12 || !Number.isFinite(lookahead) || lookahead < .1 || lookahead > .5 || !uint32(token) || !token)
    throw new Error("Velocidad permitida: 0.02–0.12 m/s; anticipación: 0.10–0.50 m.");
  if (canonical.points.some(point => Math.abs(point.x) > 3 || Math.abs(point.y) > 3)) throw new Error("Los puntos del recorrido deben estar entre −3 y 3 metros por eje.");
  const points = canonical.points.map(point => ({ x: Math.round(point.x * 1000) || 0, y: Math.round(point.y * 1000) || 0 }));
  let lengthMm = 0;
  for (let index = 1; index < points.length; index++) {
    const distance = Math.hypot(points[index].x - points[index - 1].x, points[index].y - points[index - 1].y);
    if (distance < 1) throw new Error("Separa los puntos consecutivos al menos un milímetro.");
    lengthMm += distance;
  }
  if (lengthMm < 60 || lengthMm > 5000) throw new Error("La longitud de ida debe estar entre 0.06 y 5 metros.");
  const speedMmps = Math.round(speed * 1000), lookaheadMm = Math.round(lookahead * 1000);
  const returnRequired = Math.hypot(points.at(-1).x - points[0].x, points.at(-1).y - points[0].y) > 30;
  const totalLengthMm = lengthMm * (returnRequired ? 2 : 1);
  if (totalLengthMm / speedMmps + 20 > 180) throw new Error("Ida y vuelta exceden el límite de 180 segundos; acorta la ruta o aumenta la velocidad permitida.");
  const result = { points, token, frameSequence: canonical.frame.pose_origin.frame_seq, bootId: canonical.frame.pose_origin.boot_id,
    speedMmps, lookaheadMm, homeHeadingMdeg: Math.round(canonical.frame.home_heading_deg * 1000) || 0, lengthMm, returnRequired, totalLengthMm };
  return { ...result, checksum: pathChecksum(result) };
}

export function pathStartGeometryProblem(path, pose) {
  if (Math.hypot(path.points[0].x - pose.xMm, path.points[0].y - pose.yMm) > 150)
    return "Regresa manualmente al primer punto (a menos de 0.15 m) antes de preparar o iniciar.";
  const tangent = Math.atan2(path.points[1].y - path.points[0].y, path.points[1].x - path.points[0].x) * 180 / Math.PI;
  if (Math.abs(wrapDegrees(tangent - pose.headingMdeg / 1000)) > 60)
    return "Orienta el carrito hacia el primer tramo (diferencia máxima de 60°).";
  return null;
}

export class PursuitRun {
  constructor(remote, { clock = () => performance.now(), onChange = () => {}, token = randomToken,
    setIntervalImpl = setInterval, clearIntervalImpl = clearInterval, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout } = {}) {
    this.remote = remote; this.clock = clock; this.onChange = onChange; this.makeToken = token;
    this.setInterval = (fn, ms) => setIntervalImpl(fn, ms); this.clearInterval = id => clearIntervalImpl(id);
    this.setTimeout = (fn, ms) => setTimeoutImpl(fn, ms); this.clearTimeout = id => clearTimeoutImpl(id);
    this.route = null; this.signature = ""; this.settings = { speed: .08, lookahead: .2 }; this.generation = 0;
    this.navigation = null; this.path = null; this.navReceivedAt = null; this.pathReceivedAt = null; this.retiredEpochs = [];
    this.prepared = null; this.uploading = false; this.invalidating = false; this.active = false; this.hidden = false; this.timer = null; this.lease = null;
    this.invalidationPending = false; this.invalidationBinding = null; this.lastInvalidationAttempt = null;
    this.readback = null; this.seenRunning = false; this.startDeadline = 0; this.startedAt = 0;
    this.notice = "Graba puntos con X; vuelve manualmente al inicio y prepara la ruta. Ida y vuelta conservan la referencia original.";
  }
  setRoute(route) {
    const signature = JSON.stringify(route ?? null);
    if (signature === this.signature) return;
    const hadPrepared = Boolean(this.prepared) || this.hasRemoteRoute();
    this.signature = signature; this.route = route; this.invalidate("Ruta modificada; vuelve a prepararla.");
    if (hadPrepared) void this.invalidateRemote();
  }
  setSettings(speed, lookahead) {
    if (speed === this.settings.speed && lookahead === this.settings.lookahead) return;
    const hadPrepared = Boolean(this.prepared) || this.hasRemoteRoute();
    this.settings = { speed, lookahead }; this.invalidate("Ajustes modificados; vuelve a preparar la ruta.");
    if (hadPrepared) void this.invalidateRemote();
  }
  invalidate(message) {
    this.generation++; this.prepared = null;
    if (this.readback) { const pending = this.readback; this.readback = null; this.clearTimeout(pending.timer); pending.reject(new Error(message)); }
    if (this.active) void this.stop(message);
    this.notice = message; this.onChange();
  }
  syncContext() {
    const context = this.remote.context;
    if (this.prepared && (!context?.connected || context.source !== "espnow" || context.bootId !== this.prepared.bootId || context.carSession !== this.prepared.carSession))
      this.invalidate("Cambió la conexión o el arranque; vuelve a preparar la ruta.");
    if (!this.invalidationPending || this.invalidating || this.uploading || !context || !this.navigation) return;
    const binding = `${context.carSession}:${context.bootId}:${this.navigation.frameSequence}`;
    if (binding !== this.invalidationBinding) {
      // A deferred edit never gains authority over a different car/MCU frame.
      this.invalidationPending = false; this.invalidationBinding = null; this.lastInvalidationAttempt = null; return;
    }
    const attempt = `${binding}:${context.telemetrySequence}`;
    if (!remoteIdentityProblem(context, this.clock()) && this.lastInvalidationAttempt !== attempt) void this.invalidateRemote();
  }
  fresh(now = this.clock()) {
    const n = this.navigation, q = this.path;
    return Boolean(n && q && n.bootId === this.remote.context?.bootId && epoch(n) === epoch(q) && n.sequence === q.sequence && n.timeMs === q.timeMs &&
      now >= this.navReceivedAt && now >= this.pathReceivedAt && now - this.navReceivedAt < REMOTE_MAX_AGE_MS && now - this.pathReceivedAt < REMOTE_MAX_AGE_MS);
  }
  presentation(now = this.clock()) {
    if (!this.path || this.path.bootId !== this.remote.context?.bootId || now < this.pathReceivedAt || now - this.pathReceivedAt >= 5000) return null;
    return { path: this.path, navigation: this.navigation, held: !this.fresh(now), ageMs: now - this.pathReceivedAt };
  }
  editorLocked() {
    return this.uploading || this.invalidating || this.active || Boolean(this.presentation()?.path.mode === 2 && this.navigation?.state === 1);
  }
  acceptNavigation(wire, ageMs = 0) {
    const next = parseAutonomyFrame(wire), now = this.clock();
    if (!next || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 600 || next.bootId !== this.remote.context?.bootId || this.retiredEpochs.includes(epoch(next))) return false;
    const previous = this.navigation;
    if (previous && epoch(previous) !== epoch(next)) {
      if (previous.bootId === next.bootId && !newer(next.frameSequence, previous.frameSequence)) return false;
      this.retiredEpochs.push(epoch(previous)); this.retiredEpochs = this.retiredEpochs.slice(-8);
      this.invalidate("Cambió el origen de navegación; alinea y prepara la ruta de nuevo.");
    } else if (previous && (!newer(next.sequence, previous.sequence) || (next.timeMs !== previous.timeMs && !newer(next.timeMs, previous.timeMs)))) return false;
    this.navigation = next; this.navReceivedAt = now - ageMs; this.update(); return true;
  }
  acceptPath(wire, ageMs = 0) {
    const next = parsePathFrame(wire), now = this.clock();
    if (!next || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 600 || next.bootId !== this.remote.context?.bootId || this.retiredEpochs.includes(epoch(next))) return false;
    if (this.path && epoch(this.path) === epoch(next) && !newer(next.sequence, this.path.sequence)) return false;
    if (this.navigation && epoch(this.navigation) !== epoch(next)) return false;
    this.path = next; this.pathReceivedAt = now - ageMs; this.update(); return true;
  }
  matchesPrepared(path = this.prepared) {
    const q = this.path;
    return Boolean(path && q && q.bootId === path.bootId && q.frameSequence === path.frameSequence && q.token === path.token &&
      q.count === path.points.length && q.checksum === path.checksum && q.homeHeadingMdeg === path.homeHeadingMdeg);
  }
  update() {
    if (this.fresh()) {
      if (this.readback?.test()) { const pending = this.readback; this.readback = null; this.clearTimeout(pending.timer); pending.resolve(); }
      if (this.prepared && !this.matchesPrepared()) this.invalidate("La ruta cargada cambió o fue invalidada por el manejo manual; vuelve a prepararla.");
      if (this.active) {
        if (this.navigation.state === 1 && this.path.mode === 2 && this.path.owner === 1 && this.matchesPrepared()) this.seenRunning = true;
        const terminal = this.navigation.state === 4 || this.seenRunning && this.navigation.state !== 1;
        if (terminal) {
          this.active = false; this.endHeartbeat();
          this.notice = this.navigation.state === 2 && this.path.phase === 5 ? "Ida y vuelta completadas; orientación inicial alcanzada. Comprueba la precisión física."
            : `Recorrido ${this.navigation.state === 4 ? "con falla" : "detenido"}; no se reinicia automáticamente.`;
        }
      }
    }
    this.onChange();
  }
  candidate() { return preparePath(this.route, { ...this.settings, token: 1 }); }
  hasRemoteRoute() {
    return Boolean(this.path?.token && this.path.bootId === this.remote.context?.bootId && epoch(this.path) === epoch(this.navigation));
  }
  prepareProblem({ start = false } = {}) {
    const problem = this.remote.problem({ disarmed: true });
    if (problem) return problem;
    if (this.hidden) return "Mantén la pestaña visible para preparar o iniciar.";
    if (this.remote.busy || this.uploading || this.invalidating || this.invalidationPending || this.active || this.navigation?.state === 1) return "Espera que termine la orden o detén el recorrido actual.";
    if (!this.fresh()) return "Espera N1 y Q1 de la misma muestra, con menos de 600 ms.";
    if (this.navigation.state === 4) return "Corrige la falla antes de volver a iniciar.";
    if ((this.navigation.flags & 15) !== 15) return "Se requiere posición válida, IMU calibrada y reciente, y carrito quieto.";
    let path;
    try { path = start ? this.prepared : this.candidate(); } catch (error) { return error.message; }
    if (!path) return "Prepara y confirma la ruta antes de iniciar.";
    if (epoch(path) !== epoch(this.navigation)) return "La ruta pertenece a otro arranque u origen; confirma Alinear origen explícitamente.";
    return pathStartGeometryProblem(path, this.navigation);
  }
  startProblem() {
    const problem = this.prepareProblem({ start: true });
    if (problem) return problem;
    if (!this.matchesPrepared()) return "Falta confirmar el checksum de la ruta cargada.";
    if (!(this.navigation.flags & 16)) return "Mantén RB, palanca centrada y A/B sueltos; no armes el modo manual.";
    return null;
  }
  waitForReadback(test) {
    if (this.fresh() && test()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const pending = { test, resolve, reject, timer: null };
      pending.timer = this.setTimeout(() => {
        if (this.readback === pending) this.readback = null;
        reject(new Error("Falta la confirmación Q1 del STM32; la ruta no está preparada."));
      }, 2500);
      this.readback = pending;
    });
  }
  async prepare() {
    const problem = this.prepareProblem(); if (problem) throw new Error(problem);
    const path = preparePath(this.route, { ...this.settings, token: this.makeToken() });
    path.carSession = this.remote.context.carSession;
    const generation = ++this.generation;
    this.prepared = null; this.uploading = true; this.notice = "Cargando ruta por etapas; no se enviará movimiento."; this.onChange();
    const check = () => {
      if (generation !== this.generation || epoch(path) !== epoch(this.navigation) || path.bootId !== this.remote.context?.bootId || path.carSession !== this.remote.context?.carSession)
        throw new Error("La ruta, la conexión o el origen cambiaron durante la carga.");
    };
    const send = async (op, args) => {
      check();
      if (op === REMOTE_OP.PATH_INVALIDATE) await this.remote.request(op, args);
      else await this.remote.requestConfiguration(op, args);
      check();
    };
    try {
      // LB may start the previous committed route between the quiet browser
      // check and BEGIN. Retire it first; BEGIN alone can only reject BUSY.
      const beforeInvalidate = this.path.sequence;
      await send(REMOTE_OP.PATH_INVALIDATE);
      await this.waitForReadback(() => this.path.token === 0 && newer(this.path.sequence, beforeInvalidate) &&
        this.navigation.state !== 1 && (this.navigation.flags & 15) === 15 && this.remote.problem({ disarmed: true }) === null);
      check();
      await send(REMOTE_OP.PATH_BEGIN, { a: path.points.length, b: path.token, c: path.frameSequence });
      for (const [index, point] of path.points.entries()) await send(REMOTE_OP.PATH_POINT, { a: point.x + 3000, b: point.y + 3000, c: index });
      await send(REMOTE_OP.PATH_CONFIG, { a: path.speedMmps, b: path.lookaheadMm, c: path.token });
      await send(REMOTE_OP.PATH_HOME, { a: path.homeHeadingMdeg + 180000, b: path.token, c: 0 });
      await send(REMOTE_OP.PATH_COMMIT, { a: path.token, b: path.points.length, c: path.checksum });
      await this.waitForReadback(() => this.matchesPrepared(path)); check();
      this.prepared = path; this.notice = "Ruta preparada y checksum confirmado. RB + Seguir ruta o LB en Xbox inicia ida, regreso y orientación inicial.";
      return path;
    } catch (error) { this.prepared = null; this.notice = `Preparación incompleta: ${error.message}`; throw error; }
    finally { this.uploading = false; this.onChange(); }
  }
  async invalidateRemote() {
    if (this.invalidating) return false;
    if (!this.invalidationPending) {
      this.invalidationPending = true;
      this.invalidationBinding = `${this.remote.context?.carSession}:${this.remote.context?.bootId}:${this.navigation?.frameSequence}`;
    }
    if (remoteIdentityProblem(this.remote.context, this.clock()) || this.uploading) {
      this.notice = "Ruta local invalidada. No se confirmó borrar la ruta del carrito; detén y prepara de nuevo antes de usar LB."; this.onChange(); return false;
    }
    const beforeInvalidate = this.path?.sequence;
    this.lastInvalidationAttempt = `${this.invalidationBinding}:${this.remote.context.telemetrySequence}`;
    this.invalidating = true; this.onChange();
    try {
      await this.remote.request(REMOTE_OP.PATH_INVALIDATE);
      await this.waitForReadback(() => this.path?.token === 0 && Number.isInteger(beforeInvalidate) && newer(this.path.sequence, beforeInvalidate));
      this.invalidationPending = false; this.invalidationBinding = null; this.lastInvalidationAttempt = null;
      this.notice = "Ruta modificada y retirada del carrito; vuelve a prepararla."; this.onChange(); return true;
    } catch (error) { this.notice = `Ruta local invalidada; borrado remoto sin confirmar: ${error.message}`; this.onChange(); return false; }
    finally { this.invalidating = false; this.onChange(); }
  }
  ownsLease() {
    return Boolean(this.lease && this.remote.ownsHeartbeat() && this.remote.heartbeatBinding?.op === REMOTE_OP.PATH_START &&
      this.remote.heartbeatBinding.request === this.lease.request && this.remote.context?.carSession === this.lease.carSession && this.remote.context?.bootId === this.lease.bootId);
  }
  async start() {
    const problem = this.startProblem(); if (problem) throw new Error(problem);
    this.active = true; this.seenRunning = false; this.startedAt = this.clock(); this.startDeadline = this.clock() + 2500;
    this.notice = "Inicio solicitado; conserva RB y esta pestaña visible.";
    const promise = this.remote.request(REMOTE_OP.PATH_START, { a: this.prepared.token, b: this.prepared.frameSequence, c: 0 });
    this.lease = this.remote.heartbeatBinding ? { ...this.remote.heartbeatBinding } : null;
    this.timer = this.setInterval(() => void this.heartbeat(), 100); this.onChange();
    try { return await promise; }
    catch (error) { await this.stop(`No se confirmó el inicio: ${error.message}`); throw error; }
  }
  async heartbeat() {
    if (!this.active) return;
    if (this.hidden || !this.fresh() || !this.ownsLease() || !this.matchesPrepared() || (this.navigation.flags & 7) !== 7 ||
        (!this.seenRunning && this.clock() >= this.startDeadline) || this.clock() - this.startedAt >= 180000 ||
        (this.seenRunning && (this.path.owner !== 1 || this.path.mode !== 2))) {
      await this.stop("Supervisión vencida: parada solicitada; no hay reinicio automático."); return;
    }
    try { await this.remote.request(REMOTE_OP.HEARTBEAT, {}, { track: false }); }
    catch { await this.stop("Falló el heartbeat; parada solicitada."); }
  }
  endHeartbeat() {
    if (this.timer !== null) this.clearInterval(this.timer); this.timer = null;
    if (this.ownsLease()) this.remote.releaseHeartbeat(); this.lease = null;
  }
  async stop(message = "Parada solicitada. La ruta no se reinicia automáticamente.") {
    this.generation++; this.active = false; this.endHeartbeat(); this.notice = message; this.onChange();
    try { return await this.remote.request(REMOTE_OP.STOP, {}, { track: false }); }
    catch { this.notice = `${message} No se confirmó el envío; el carrito conserva su parada por vencimiento del heartbeat.`; this.onChange(); return null; }
  }
  setHidden(hidden) {
    this.hidden = Boolean(hidden);
    if (this.hidden && this.active) void this.stop("Pestaña oculta: parada solicitada para el recorrido iniciado desde la GUI.");
    this.onChange();
  }
  disconnect() {
    if (this.active) void this.stop("Conexión cerrada: parada solicitada.");
    this.endHeartbeat(); this.invalidate("Conexión cerrada; vuelve a preparar la ruta.");
    this.navigation = null; this.path = null; this.navReceivedAt = null; this.pathReceivedAt = null;
  }
}

export function mountPursuitControls(container, { run, captureHome = () => {}, onSettings = () => {} } = {}) {
  if (!container) return { render() {} };
  const doc = container.ownerDocument || document;
  const make = (tag, text, attributes = {}) => { const node = doc.createElement(tag); if (text) node.textContent = text; for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value); return node; };
  container.classList.add("pursuit-controls");
  const prepare = make("button", "Preparar ruta", { type: "button" }), start = make("button", "Seguir ruta", { type: "button" });
  const stop = make("button", "Detener", { type: "button" }), home = make("button", "Fijar orientación inicial", { type: "button" });
  const speed = make("input", "", { type: "number", min: ".02", max: ".12", step: ".01", "aria-label": "Velocidad de ruta en metros por segundo" }); speed.value = ".08";
  const lookahead = make("input", "", { type: "number", min: ".10", max: ".50", step: ".01", "aria-label": "Anticipación en metros" }); lookahead.value = ".20";
  const settings = make("label", "m/s "); settings.append(speed, make("span", " · anticipación m "), lookahead);
  const state = make("span", "", { role: "status", "aria-live": "polite" });
  container.append(prepare, start, stop, home, settings, state);
  const action = async callback => { try { await callback(); } catch (error) { run.notice = error.message; } render(); };
  prepare.addEventListener("click", () => void action(() => run.prepare()));
  start.addEventListener("click", () => void action(() => run.start()));
  stop.addEventListener("click", () => void action(() => run.stop()));
  home.addEventListener("click", () => void action(captureHome));
  const updateSettings = () => { run.setSettings(Number(speed.value), Number(lookahead.value)); onSettings(); render(); };
  speed.addEventListener("change", updateSettings); lookahead.addEventListener("change", updateSettings);
  const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  function render() {
    const p = run.presentation(), prepareProblem = run.prepareProblem(), startProblem = run.startProblem(), locked = run.editorLocked();
    prepare.disabled = Boolean(prepareProblem); prepare.title = prepareProblem || "Carga y verifica la ruta; no mueve motores.";
    start.disabled = Boolean(startProblem); start.title = startProblem || "Ida, regreso y orientación inicial. Conserva RB y la pestaña visible.";
    stop.disabled = !run.remote.context?.connected;
    home.hidden = Number.isFinite(run.route?.frame?.home_heading_deg); home.disabled = locked;
    speed.disabled = locked; lookahead.disabled = locked;
    const q = p?.path;
    const progress = q?.mode === 2 ? `${PATH_PHASES[q.phase]} · ${(q.progressMm / 1000).toFixed(2)} m · restan ${(q.remainingMm / 1000).toFixed(2)} m · ${q.owner === 2 ? "Xbox" : q.owner === 1 ? "GUI" : "sin mando de marcha"}` : "";
    const message = progress || (run.invalidationPending ? `Retirada de ruta pendiente · ${run.notice}` : run.uploading ? run.notice : run.prepared ? "Ruta preparada · LB en Xbox o Seguir ruta"
      : /incompleta|sin confirmar|No se confirmó|Falla/i.test(run.notice) ? run.notice : prepareProblem ? `Pendiente: ${prepareProblem}` : "Lista para preparar");
    text(state, `${message}${p?.held ? " · última lectura" : ""}`); state.title = run.notice;
    container.title = run.notice;
  }
  render(); return { render };
}
