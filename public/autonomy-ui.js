import { decodeRemoteWire, REMOTE_MAX_AGE_MS, REMOTE_OP } from "./remote-control.js";
import { XBOX_ROUTE_LIMITS, NAVIGATION_RPM_MILLI_MAX } from "./xbox-route-limits.js";
const uint32 = value => Number.isInteger(value) && !Object.is(value, -0) && value >= 0 && value <= 0xffffffff;
const signed32 = value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
export const AUTONOMY_STATES = ["En espera", "Recorriendo 1 m", "Recorrido completado", "Detenido", "Falla"];
export const AUTONOMY_REASONS = ["Sin incidencia", "Parada solicitada", "Configuración", "Temporización", "Encoder", "IMU", "Supervisión de motores", "Heartbeat vencido", "Tiempo agotado", "Desviación", "Sin avance"];
export const AUTONOMY_PRESENTATION_MS = 5000;
const readinessChecks = [
  [2, "IMU calibrada"], [4, "IMU reciente"], [1, "Posición fusionada"],
  [8, "Carrito quieto"], [16, "RB mantenido y palanca centrada"],
];
export function autonomyRequirements(record) {
  return readinessChecks.map(([flag, label]) => ({ label, ready: Boolean(record && record.flags & flag) }));
}
const keys = ["bootId", "frameSequence", "sequence", "timeMs", "state", "reason", "flags", "xMm", "yMm", "headingMdeg", "goalMm", "progressMm", "lateralMm", "headingErrorMdeg", "leftRpmMilli", "rightRpmMilli", "remainingMm"];
export function parseAutonomyFrame(line) {
  const fields = decodeRemoteWire(line, "N1", keys.length, 256);
  if (!fields || !fields.slice(0, 7).every(uint32) || !fields.slice(7).every(signed32) || !fields[0] || !fields[1] ||
      fields[4] > 4 || fields[5] > 10 || fields[6] > 63 || Math.abs(fields[9]) > 180000 ||
      Math.abs(fields[7]) > 1000000000 || Math.abs(fields[8]) > 1000000000 || Math.abs(fields[13]) > 180000 || fields[10] < 0 || fields[10] > XBOX_ROUTE_LIMITS.metricMm ||
      [11, 12, 16].some(index => Math.abs(fields[index]) > XBOX_ROUTE_LIMITS.metricMm) ||
      [14, 15].some(index => Math.abs(fields[index]) > NAVIGATION_RPM_MILLI_MAX)) return null;
  return Object.fromEntries(keys.map((key, index) => [key, fields[index]]));
}
const csvFields = ["host_ms", "stm_ms", "boot_id", "frame_sequence", "state", "reason", "fusion_valid", "imu_calibrated", "x_m", "y_m", "heading_deg", "goal_m", "progress_m", "remaining_m", "lateral_error_m", "heading_error_deg", "left_reference_rpm", "right_reference_rpm",
  ...["lf", "rf", "lb", "rb"].flatMap(wheel => ["reference_rpm", "ramped_rpm", "measured_rpm", "error_rpm", "duty_fraction", "kp", "ki", "kd"].map(field => `${wheel}_${field}`)),
  "n1_flags", "n1_sequence", "n1_source_age_ms", "pid_stm_ms", "pid_source_age_ms", "car_session", "client_session", "telemetry_sequence"];
export class AutonomyRun {
  constructor(remote, { clock = () => performance.now(), onChange = () => {}, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
    this.remote = remote; this.clock = clock; this.onChange = onChange;
    this.setInterval = (callback, delay) => setIntervalImpl(callback, delay);
    this.clearInterval = id => clearIntervalImpl(id);
    this.record = null; this.receivedAt = null; this.expiresAt = null; this.retiredOrigins = []; this.active = false;
    this.timer = null; this.runBinding = null; this.seenRunning = false; this.startDeadline = null;
    this.notice = "Prueba limitada: 1 m, 0.10 m/s, máximo 45 RPM; límite PWM 35 %, inicial 25 %; ganancias provisionales.";
    this.rows = []; this.pid = null; this.pidReceivedAt = null; this.pidAgeMs = 0; this.hidden = false;
  }
  fresh(now = this.clock()) { return this.record !== null && this.expiresAt !== null && now < this.expiresAt; }
  presentation(now = this.clock()) {
    const ageMs = this.receivedAt === null ? Infinity : now - this.receivedAt;
    if (!this.record || this.record.bootId !== this.remote.context?.bootId || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= AUTONOMY_PRESENTATION_MS) return null;
    return { record: this.record, ageMs, held: !this.fresh(now) };
  }
  startProblem() {
    const problem = this.remote.problem({ disarmed: true });
    if (problem) return problem;
    if (this.hidden) return "Mantén esta pestaña visible para conservar la supervisión.";
    if (this.remote.busy || this.remote.pending.size > 0) return "Espera la confirmación de la orden anterior.";
    if (this.active || this.record?.state === 1) return "La prueba ya está activa; usa Detener.";
    if (!this.fresh()) return "Espera una pose fusionada N1 de menos de 600 ms.";
    if (this.record.state === 4) return "Corrige la falla y fija una referencia de navegación válida antes de repetir la prueba.";
    if (this.record.bootId !== this.remote.context?.bootId) return "La pose pertenece a otro arranque del STM32.";
    if (!(this.record.flags & 2)) return "Calibra la IMU con el carrito quieto y horizontal antes de iniciar.";
    if (!(this.record.flags & 4)) return "Espera una lectura reciente de la IMU calibrada.";
    if (!(this.record.flags & 1)) return "Falta una posición fusionada válida de encoders e IMU.";
    if (!(this.record.flags & 8)) return "Detén el carrito antes de iniciar el recorrido.";
    if (!(this.record.flags & 16)) return "Mantén RB con la palanca centrada y A/B sueltos; no habilites la marcha manual.";
    return null;
  }
  accept(value, ageMs = 0) {
    const record = typeof value === "string" ? parseAutonomyFrame(value) : null, now = this.clock();
    if (!record || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= REMOTE_MAX_AGE_MS || record.bootId !== this.remote.context?.bootId) return false;
    const key = `${record.bootId}:${record.frameSequence}`;
    if (this.retiredOrigins.includes(key)) return false;
    if (this.record) {
      const oldKey = `${this.record.bootId}:${this.record.frameSequence}`;
      if (key !== oldKey) {
        this.retiredOrigins.push(oldKey); this.retiredOrigins = this.retiredOrigins.slice(-8);
        if (this.active && this.ownsRunLease()) this.stop("Cambió la referencia de navegación; vuelve a iniciar manualmente.");
        else if (this.active) { this.endHeartbeat(); this.active = false; }
      } else if (!newer(record.sequence, this.record.sequence)) return false;
    }
    this.record = record; this.receivedAt = now - ageMs; this.expiresAt = now + REMOTE_MAX_AGE_MS - ageMs;
    if (this.active) {
      this.addEvidence(record, now, ageMs);
      if (record.state === 1) this.seenRunning = true;
      // An old COMPLETE/STOPPED N1 can still be in flight while a new START
      // is being delivered. It cannot revoke the new attempt's heartbeat.
      if (record.state === 4 || this.seenRunning && record.state !== 1 && record.state !== 0) {
        this.endHeartbeat(); this.active = false;
        this.notice = `${AUTONOMY_STATES[record.state]} · ${AUTONOMY_REASONS[record.reason]}. Verifica la distancia real con una regla.`;
      }
    }
    this.onChange(); return true;
  }
  acceptPid(frame, ageMs = 0) {
    if (frame?.readings && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < REMOTE_MAX_AGE_MS) {
      this.pid = frame; this.pidReceivedAt = this.clock(); this.pidAgeMs = ageMs;
    }
  }
  addEvidence(record, now, ageMs) {
    const row = [now - ageMs, record.timeMs, record.bootId, record.frameSequence, record.state, record.reason, record.flags & 1 ? 1 : 0, record.flags & 2 ? 1 : 0,
      record.xMm / 1000, record.yMm / 1000, record.headingMdeg / 1000, record.goalMm / 1000, record.progressMm / 1000, record.remainingMm / 1000,
      record.lateralMm / 1000, record.headingErrorMdeg / 1000, record.leftRpmMilli / 1000, record.rightRpmMilli / 1000];
    const pidFresh = this.pid && this.pidReceivedAt !== null && now - this.pidReceivedAt + this.pidAgeMs < REMOTE_MAX_AGE_MS;
    for (const wheel of ["lf", "rf", "lb", "rb"]) {
      const reading = pidFresh ? this.pid.readings[wheel] : null;
      row.push(reading?.reference ?? "", reading?.ramped ?? "", reading?.valid ? reading.measured : "", reading?.valid && Number.isFinite(reading.reference) ? reading.reference - reading.measured : "", reading?.duty ?? "",
        reading?.kp ?? "", reading?.ki ?? "", reading?.kd ?? "");
    }
    row.push(record.flags, record.sequence, ageMs, pidFresh ? this.pid.time ?? "" : "", pidFresh ? now - this.pidReceivedAt + this.pidAgeMs : "",
      this.remote.context?.carSession ?? "", this.remote.clientSession, this.remote.context?.telemetrySequence ?? "");
    this.rows.push(row); this.rows = this.rows.slice(-10000);
  }
  async start() {
    const problem = this.startProblem(); if (problem) throw new Error(problem);
    this.active = true; this.rows = []; this.notice = "Solicitud de recorrido enviada; esperando confirmación del carrito.";
    this.runBinding = `${this.remote.context.carSession}:${this.remote.context.bootId}`;
    this.seenRunning = false; this.startDeadline = this.clock() + 2500;
    this.addEvidence(this.record, this.clock(), this.clock() - this.receivedAt);
    this.timer = this.setInterval(() => this.heartbeat(), 100); this.onChange();
    try {
      const result = await this.remote.request(REMOTE_OP.START, { a: 1000, b: 100, c: 0 });
      if (this.active) this.notice = "Recorrido aceptado · conserva RB y la pestaña visible. Detener interrumpe la prueba.";
      this.onChange(); return result;
    } catch (error) { await this.stop(`No se confirmó el inicio: ${error.message}`); throw error; }
  }
  async heartbeat() {
    if (!this.active) return;
    if (!this.ownsRunLease()) {
      this.endHeartbeat(); this.active = false; this.notice = "Terminó la supervisión de esta sesión; no se controla una misión ajena."; this.onChange(); return;
    }
    if (this.hidden || !this.fresh() || !this.remote.ownsHeartbeat() || (!this.seenRunning && this.clock() >= this.startDeadline) ||
        this.runBinding !== `${this.remote.context?.carSession}:${this.remote.context?.bootId}` || this.record.bootId !== this.remote.context?.bootId) {
      await this.stop("Se perdió la supervisión reciente; parada solicitada. No hay reinicio automático."); return;
    }
    try { await this.remote.request(REMOTE_OP.HEARTBEAT, {}, { track: false }); }
    catch { await this.stop("Falló el heartbeat; parada solicitada. No hay reinicio automático."); }
  }
  ownsRunLease() {
    return this.remote.ownsHeartbeat() && this.remote.heartbeatBinding?.op === REMOTE_OP.START &&
      this.runBinding === `${this.remote.context?.carSession}:${this.remote.context?.bootId}`;
  }
  endHeartbeat() { if (this.timer !== null) this.clearInterval(this.timer); this.timer = null; if (this.ownsRunLease()) this.remote.releaseHeartbeat(); }
  async stop(message = "Parada solicitada; espera la confirmación del estado del carrito.") {
    this.endHeartbeat(); this.active = false; this.notice = message; this.onChange();
    try { return await this.remote.request(REMOTE_OP.STOP, {}, { track: false }); }
    catch { this.notice = `${message} El enlace no permitió confirmar el envío; la supervisión del carrito debe detenerlo al vencer el heartbeat.`; this.onChange(); return null; }
  }
  setHidden(hidden) {
    this.hidden = Boolean(hidden);
    if (this.hidden && this.active && this.ownsRunLease()) this.stop("Pestaña oculta: parada solicitada; vuelve a iniciar manualmente.");
    else if (this.hidden && this.active) { this.endHeartbeat(); this.active = false; }
    this.onChange();
  }
  disconnect() {
    if (this.active && this.ownsRunLease()) this.stop("Conexión cerrada: parada solicitada; vuelve a iniciar manualmente.");
    this.endHeartbeat(); this.active = false; this.record = null; this.expiresAt = null; this.pid = null;
    this.onChange();
  }
  csv() { return `${csvFields.join(",")}\r\n${this.rows.map(row => row.join(",")).join("\r\n")}\r\n`; }
}

const styles = `.autonomy-shell{height:100%;min-height:0;display:grid;grid-template-rows:auto auto minmax(80px,1fr) auto;gap:.45rem}.autonomy-actions{display:flex;flex-wrap:wrap;gap:.35rem;align-items:center}.autonomy-actions button{padding:.35rem .55rem}.autonomy-actions [data-auto-stop]{border-color:#a63d30;color:#a63d30}.autonomy-values{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.35rem}.autonomy-values>div{border:1px solid var(--border,#d7e1ec);border-radius:.5rem;padding:.4rem .55rem;min-width:0}.autonomy-values small{display:block;color:var(--muted,#52647a);font-size:.68rem}.autonomy-values strong{font-size:1.1rem;font-variant-numeric:tabular-nums}.autonomy-plot{min-height:0;border:1px solid var(--border,#d7e1ec);border-radius:.5rem;padding:.3rem}.autonomy-plot svg{display:block;width:100%;height:100%;min-height:70px}.autonomy-notice{margin:0;color:var(--muted,#52647a);font-size:.72rem;line-height:1.3}.autonomy-state{font-size:.78rem;color:var(--accent,#08735d)}@media(max-width:800px){.autonomy-values{grid-template-columns:repeat(4,minmax(0,1fr))}.autonomy-values strong{font-size:.95rem}}`;
export function mountAutonomyView(container, { run, calibrate = () => {}, zero = () => {}, download = () => {} } = {}) {
  if (!container) return { render() {} };
  if (!document.getElementById("autonomy-panel-style")) { const style = document.createElement("style"); style.id = "autonomy-panel-style"; style.textContent = styles; document.head.append(style); }
  container.innerHTML = `<div class="autonomy-shell"><div class="autonomy-actions"><button type="button" data-auto-start>Recorrer 1 m</button><button type="button" data-auto-stop>Detener</button><button type="button" data-auto-cal>Calibrar IMU</button><button type="button" data-auto-zero>Cero de navegación</button><button type="button" data-auto-csv>Descargar CSV</button><span class="autonomy-state" data-auto-state>Sin N1 reciente</span></div><div class="autonomy-values">${[["x","X fusionada","m"],["y","Y fusionada","m"],["yaw","Giro fusionado","°"],["progress","Avance","m"],["remaining","Restante","m"],["lateral","Error lateral","m"],["heading","Error de giro","°"],["speed","Referencia L / R","RPM"]].map(([id,label,unit])=>`<div><small>${label}</small><strong data-auto-value="${id}">—</strong> <small style="display:inline">${unit}</small></div>`).join("")}</div><div class="autonomy-plot"><svg viewBox="0 0 600 120" preserveAspectRatio="none" role="img" aria-label="Avance estimado en metros y referencia de un metro; no sustituye una medición con regla"><line x1="15" y1="20" x2="585" y2="20" stroke="#2463c2" stroke-dasharray="5 4"/><line x1="15" y1="105" x2="585" y2="105" stroke="#d7e1ec"/><polyline data-auto-trace fill="none" stroke="#08735d" stroke-width="2"/><text x="18" y="14" fill="#52647a" font-size="10">Referencia 1 m · avance estimado</text></svg></div><p class="autonomy-notice" data-auto-notice></p></div>`;
  const readiness = document.createElement("div");
  readiness.className = "autonomy-readiness";
  readiness.innerHTML = '<p data-auto-requirements></p><p data-auto-blocker role="status" aria-live="polite"></p>';
  container.querySelector(".autonomy-values").before(readiness);
  const readinessStyle = document.createElement("style");
  readinessStyle.textContent = '.autonomy-shell{grid-template-rows:auto auto auto minmax(80px,1fr) auto}.autonomy-readiness{display:grid;gap:.2rem;font-size:.72rem;color:var(--muted,#52647a)}.autonomy-readiness p{margin:0;overflow-wrap:anywhere}';
  container.append(readinessStyle);
  const get = selector => container.querySelector(selector);
  const action = async fn => { try { await fn(); } catch (error) { run.notice = error.message; } render(); };
  get("[data-auto-start]").addEventListener("click", () => action(() => run.start()));
  get("[data-auto-stop]").addEventListener("click", () => action(() => run.stop()));
  get("[data-auto-cal]").addEventListener("click", () => action(calibrate));
  get("[data-auto-zero]").addEventListener("click", () => action(zero));
  get("[data-auto-csv]").addEventListener("click", () => download(run.csv()));
  function render() {
    const presentation = run.presentation(), record = presentation?.record ?? null, problem = run.startProblem();
    get("[data-auto-start]").disabled = Boolean(problem); get("[data-auto-start]").title = problem || "Recorrido limitado con supervisión Xbox y heartbeat.";
    get("[data-auto-stop]").disabled = !run.remote.context?.connected;
    const configProblem = run.remote.problem({ disarmed: true });
    const calibrationMayWait = Boolean(presentation) && run.remote.configurationMayWait();
    get("[data-auto-cal]").disabled = (Boolean(configProblem) && !calibrationMayWait) || run.active || run.remote.busy || run.remote.pending.size > 0;
    get("[data-auto-cal]").title = calibrationMayWait ? "Esperará hasta 1.5 s una muestra reciente; conserva el carrito quieto y desarmado." : configProblem || "Carrito quieto y desarmado durante toda la calibración.";
    get("[data-auto-zero]").disabled = Boolean(configProblem) || run.active || run.remote.busy || run.remote.pending.size > 0 || !run.fresh() || !record || (record.flags & 15) !== 15;
    get("[data-auto-zero]").title = configProblem || "Cero del giro y de la posición fusionada del STM32; conserva las cuentas originales de los encoders. Requiere IMU válida y carrito quieto.";
    get("[data-auto-csv]").disabled = run.rows.length === 0;
    get("[data-auto-state]").textContent = record ? `${AUTONOMY_STATES[record.state]} · ${AUTONOMY_REASONS[record.reason]}${record.flags & 1 ? "" : " · fusión no válida"}${presentation.held ? ` · Última lectura ${(presentation.ageMs / 1000).toFixed(1)} s` : ""}` : "Sin N1 reciente";
    get("[data-auto-requirements]").textContent = autonomyRequirements(record).map(check => `${check.ready ? "✓" : "○"} ${check.label}`).join(" · ");
    get("[data-auto-blocker]").textContent = run.active ? "Recorrido en curso · conserva RB; Detener interrumpe la prueba." : problem ? `Inicio bloqueado: ${problem}` : "Listo para iniciar · recorrido de 1 m a 0.10 m/s.";
    const values = record ? { x:record.xMm/1000,y:record.yMm/1000,yaw:record.headingMdeg/1000,progress:record.progressMm/1000,remaining:record.remainingMm/1000,lateral:record.lateralMm/1000,heading:record.headingErrorMdeg/1000,speed:`${(record.leftRpmMilli/1000).toFixed(1)} / ${(record.rightRpmMilli/1000).toFixed(1)}` } : {};
    if (record && !(record.flags & 1)) for (const key of ["x", "y", "yaw"]) values[key] = null;
    for (const id of ["x","y","yaw","progress","remaining","lateral","heading","speed"]) get(`[data-auto-value="${id}"]`).textContent = typeof values[id] === "number" ? values[id].toFixed(id === "yaw" || id === "heading" ? 1 : 3) : values[id] ?? "—";
    get("[data-auto-notice]").textContent = run.notice;
    const recent = run.rows.slice(-225), points = recent.map((row,index)=>`${15+570*index/Math.max(1,recent.length-1)},${105-Math.max(-.1,Math.min(1.2,row[12]))*85}`).join(" ");
    get("[data-auto-trace]").setAttribute("points", points);
  }
  render(); return { render };
}
