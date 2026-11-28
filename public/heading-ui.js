import { AutonomyRun } from "./autonomy-ui.js";
import { bitsFloat32, decodeRemoteWire, encodeHeadingReference, HEADING_GAIN_LIMITS, HEADING_KP_MIN, REMOTE_MAX_AGE_MS, REMOTE_OP, validateHeadingGains } from "./remote-control.js";

const keys = ["bootId", "frameSequence", "sequence", "timeMs", "mode", "targetMdeg", "errorMdeg", "rateMdps", "omegaMradS", "integralMradS", "kpBits", "kiBits", "kdBits", "settled"];
const u32 = value => Number.isInteger(value) && !Object.is(value, -0) && value >= 0 && value <= 0xffffffff;
const newer = (value, before) => value !== before && ((value - before) >>> 0) < 0x80000000;
export function parseHeadingFrame(wire) {
  const value = decodeRemoteWire(wire, "H1", keys.length, 256);
  if (!value || !value.slice(0, 5).every(u32) || !value.slice(10).every(u32) || !value[0] || !value[1] || value[4] > 1 || value[13] > 1 ||
      Math.abs(value[5]) > 180000 || Math.abs(value[6]) > 180000 || Math.abs(value[7]) > 500000 || Math.abs(value[8]) > 1000 || Math.abs(value[9]) > 1000) return null;
  const gains = { kp: bitsFloat32(value[10]), ki: bitsFloat32(value[11]), kd: bitsFloat32(value[12]) };
  if (!validateHeadingGains(gains).valid) return null;
  return { ...Object.fromEntries(keys.map((key, index) => [key, value[index]])), gains };
}

export class HeadingRun extends AutonomyRun {
  constructor(remote, options = {}) {
    super(remote, options);
    this.heading = null; this.headingReceivedAt = null; this.headingExpiresAt = null; this.seenHeading = false;
    this.notice = "0° conserva el origen existente; positivo gira a la izquierda. Kp mínima 0.001 para iniciar la corrección; Ki y Kd pueden ser cero. Mantén RB y supervisión activa.";
  }
  headingFresh(now = this.clock()) {
    return this.heading !== null && this.heading.bootId === this.remote.context?.bootId && this.heading.bootId === this.record?.bootId &&
      this.heading.frameSequence === this.record?.frameSequence && this.headingExpiresAt !== null && now < this.headingExpiresAt && this.fresh(now);
  }
  headingPresentation(now = this.clock()) {
    const ageMs = this.headingReceivedAt === null ? Infinity : now - this.headingReceivedAt;
    if (!this.heading || this.heading.bootId !== this.remote.context?.bootId || this.heading.bootId !== this.record?.bootId ||
        this.heading.frameSequence !== this.record?.frameSequence || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 5000) return null;
    return { record: this.heading, ageMs, held: ageMs >= 1500 };
  }
  acceptHeading(wire, ageMs = 0) {
    const record = parseHeadingFrame(wire), now = this.clock();
    if (!record || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= 5000 || record.bootId !== this.remote.context?.bootId ||
        record.bootId !== this.record?.bootId || record.frameSequence !== this.record?.frameSequence) return false;
    if (this.heading && this.heading.bootId === record.bootId && this.heading.frameSequence === record.frameSequence && !newer(record.sequence, this.heading.sequence)) return false;
    this.heading = record; this.headingReceivedAt = now - ageMs; this.headingExpiresAt = now + REMOTE_MAX_AGE_MS - ageMs;
    if (this.headingFresh(now)) this.remote.acceptHeading(record, ageMs, this.record);
    if (this.active && this.headingFresh(now) && record.mode === 1 && this.record.state === 1) {
      this.seenHeading = true;
      this.notice = record.settled ? "Objetivo adquirido; vuelve a corregir al superar 3°. El control continúa activo mientras mantengas RB." : "Adquiriendo el ángulo objetivo; mantén RB. Detener interrumpe el control.";
    }
    this.onChange(); return true;
  }
  startProblem() {
    const problem = super.startProblem();
    if (problem) return problem;
    if (!this.headingFresh()) return "Espera telemetría H1 reciente del mismo marco de navegación.";
    return null;
  }
  async start(degrees = 0) {
    const reference = encodeHeadingReference(degrees);
    const problem = this.startProblem(); if (problem) throw new Error(problem);
    this.active = true; this.rows = []; this.seenRunning = false; this.seenHeading = false;
    this.runBinding = `${this.remote.context.carSession}:${this.remote.context.bootId}`;
    this.startDeadline = this.clock() + 2500;
    this.notice = "Referencia angular enviada; esperando confirmación y control activo.";
    this.timer = this.setInterval(() => this.heartbeat(), 100); this.onChange();
    try {
      const result = await this.remote.request(REMOTE_OP.HEADING_START, { a: reference });
      if (this.active) this.notice = "Control angular aceptado; conserva RB y esta pestaña visible.";
      this.onChange(); return result;
    } catch (error) { await this.stop(`No se confirmó el control angular: ${error.message}`); throw error; }
  }
  async heartbeat() {
    if (!this.active) return;
    if (this.seenHeading && (!this.headingFresh() || this.heading.mode !== 1) || !this.seenHeading && this.clock() >= this.startDeadline) {
      await this.stop("Se perdió la lectura angular reciente; parada solicitada. No hay reinicio automático."); return;
    }
    await super.heartbeat();
  }
  async applyGains(values) {
    const checked = validateHeadingGains(values); if (!checked.valid) throw new RangeError(checked.message);
    return this.remote.requestConfiguration(REMOTE_OP.HEADING_PID, { gains: checked.gains });
  }
  disconnect() {
    super.disconnect(); this.heading = null; this.headingReceivedAt = null; this.headingExpiresAt = null; this.seenHeading = false;
  }
}

const styles = `.heading-shell{height:100%;min-height:0;display:grid;grid-template-rows:auto auto auto minmax(70px,1fr) auto;gap:.45rem}.heading-controls,.heading-gains{display:flex;flex-wrap:wrap;gap:.45rem;align-items:center}.heading-controls label,.heading-gains label{font-size:.76rem}.heading-controls input,.heading-gains input{width:6rem;padding:.35rem}.heading-controls button,.heading-gains button{padding:.4rem .65rem}.heading-values{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:.4rem}.heading-values>div{border:1px solid var(--border,#d7e1ec);border-radius:.5rem;padding:.5rem;min-width:0}.heading-values small{display:block;font-size:.7rem;color:var(--muted,#52647a)}.heading-values strong{font-size:1.35rem;font-variant-numeric:tabular-nums}.heading-plot{min-height:0;display:flex;align-items:center;justify-content:center;border:1px solid var(--border,#d7e1ec);border-radius:.6rem}.heading-plot svg{height:100%;width:100%;max-height:250px}.heading-notice{font-size:.73rem;line-height:1.3;min-height:2.6em;margin:0;color:var(--muted,#52647a)}.heading-caption{margin:0;min-height:1.3em;font-size:.73rem;color:var(--muted,#52647a)}.heading-values [data-state=stale]{color:var(--muted,#52647a)}`;
const text = (node, value) => { if (node.textContent !== String(value)) node.textContent = String(value); };
const property = (node, key, value) => { if (node[key] !== value) node[key] = value; };
export function mountHeadingView(container, { run, calibrate = () => {}, zero = () => {} } = {}) {
  if (!container) return { render() {} };
  if (!document.getElementById("heading-panel-style")) { const style = document.createElement("style"); style.id = "heading-panel-style"; style.textContent = styles; document.head.append(style); }
  const gainInputs = Object.entries(HEADING_GAIN_LIMITS).map(([key, max]) => {
    const min = key === "kp" ? HEADING_KP_MIN : 0;
    return `<label>${key.toUpperCase()} (${min}–${max}) <input data-heading-gain="${key}" type="number" min="${min}" max="${max}" step="any"></label>`;
  }).join("");
  container.innerHTML = `<div class="heading-shell">
    <div><p class="heading-caption">Objetivo en el marco actual · 0° conserva el origen · positivo = izquierda (antihorario)</p>
      <div class="heading-controls"><label>Objetivo ° <input data-heading-target type="number" min="-180" max="180" step="1" value="0"></label>
        <button type="button" data-heading-start>Activar control</button><button type="button" data-heading-stop>Detener</button>
        <button type="button" data-heading-cal>Calibrar IMU</button><button type="button" data-heading-zero>Cero de navegación</button></div></div>
    <div class="heading-gains">${gainInputs}<button type="button" data-heading-apply>Aplicar ganancias</button>
      <span data-heading-actual-gains class="heading-caption">Ganancias reales: —</span></div>
    <div class="heading-values">${[["target","Objetivo °"],["yaw","Giro actual °"],["error","Error °"],["rate","Velocidad de giro °/s"]].map(([key,label]) => `<div><small>${label}</small><strong data-heading-value="${key}">—</strong></div>`).join("")}</div>
    <div class="heading-plot"><svg viewBox="0 0 300 180" role="img" aria-label="Giro real y objetivo angular">
      <circle cx="150" cy="95" r="65" fill="none" stroke="#d7e1ec"/>
      <line x1="150" y1="95" x2="150" y2="35" stroke="#2463c2" stroke-width="3" data-heading-target-arrow/>
      <line x1="150" y1="95" x2="150" y2="40" stroke="#08735d" stroke-width="4" data-heading-yaw-arrow/>
      <text x="150" y="15" text-anchor="middle" fill="#52647a" font-size="11">0° · marco de navegación</text>
      <text x="20" y="175" fill="#2463c2" font-size="11">Azul: objetivo</text><text x="175" y="175" fill="#08735d" font-size="11">Verde: medición</text></svg></div>
    <div><p class="heading-caption" data-heading-state></p><p class="heading-notice" data-heading-notice></p></div></div>`;
  const get = selector => container.querySelector(selector);
  let dirty = false, applying = false;
  const action = async callback => { try { await callback(); } catch (error) { run.notice = error.message; } render(); };
  get("[data-heading-start]").addEventListener("click", () => action(() => {
    const value = get("[data-heading-target]").value;
    if (value.trim() === "") throw new RangeError("Escribe el objetivo angular.");
    return run.start(Number(value));
  }));
  get("[data-heading-stop]").addEventListener("click", () => action(() => run.stop()));
  get("[data-heading-cal]").addEventListener("click", () => action(calibrate));
  get("[data-heading-zero]").addEventListener("click", () => action(zero));
  for (const input of container.querySelectorAll("[data-heading-gain]")) input.addEventListener("input", () => { dirty = true; render(); });
  get("[data-heading-apply]").addEventListener("click", () => action(async () => {
    applying = true; render();
    try { await run.applyGains(Object.fromEntries(Object.keys(HEADING_GAIN_LIMITS).map(key => [key, get(`[data-heading-gain="${key}"]`).value]))); dirty = false; run.notice = "Ganancias angulares confirmadas por ACK y por telemetría H1; permanecen en RAM."; }
    finally { applying = false; }
  }));
  function render() {
    const shown = run.headingPresentation(), pose = run.presentation(), current = shown?.record;
    const problem = run.startProblem(), configProblem = run.remote.problem({ disarmed: true });
    property(get("[data-heading-target]"), "disabled", run.active || run.record?.state === 1);
    property(get("[data-heading-target]"), "title", run.active || run.record?.state === 1 ? "Detén el control antes de cambiar la referencia angular." : "Referencia del marco actual; cambiarla requiere activar una nueva prueba.");
    property(get("[data-heading-start]"), "disabled", Boolean(problem)); property(get("[data-heading-start]"), "title", problem || "Mantén RB y la palanca centrada; para cambiar el objetivo, detén y vuelve a activar.");
    property(get("[data-heading-stop]"), "disabled", !run.remote.context?.connected);
    const canConfigure = !configProblem || run.remote.configurationMayWait();
    for (const selector of ["[data-heading-cal]", "[data-heading-zero]"]) property(get(selector), "disabled", !canConfigure || run.active || run.remote.busy);
    const values = current ? { target: current.targetMdeg / 1000, yaw: pose?.record.headingMdeg / 1000, error: current.errorMdeg / 1000, rate: current.rateMdps / 1000 } : {};
    for (const key of ["target", "yaw", "error", "rate"]) {
      const node = get(`[data-heading-value="${key}"]`); text(node, Number.isFinite(values[key]) ? values[key].toFixed(1) : "—");
      const state = !current ? "waiting" : shown.held ? "stale" : "live"; if (node.dataset.state !== state) node.dataset.state = state;
    }
    for (const key of Object.keys(HEADING_GAIN_LIMITS)) {
      const input = get(`[data-heading-gain="${key}"]`); if (!dirty) property(input, "value", current ? String(current.gains[key]) : "");
      property(input, "disabled", applying || run.remote.busy || !current);
    }
    const checked = validateHeadingGains(Object.fromEntries(Object.keys(HEADING_GAIN_LIMITS).map(key => [key, get(`[data-heading-gain="${key}"]`).value])));
    property(get("[data-heading-apply]"), "disabled", !current || !checked.valid || !canConfigure || run.active || applying || run.remote.busy);
    property(get("[data-heading-apply]"), "title", !checked.valid ? checked.message : configProblem || "Esperará una lectura reciente hasta 1.5 s y confirmará las ganancias reales.");
    text(get("[data-heading-actual-gains]"), current ? `Reales: Kp ${current.gains.kp.toPrecision(4)} · Ki ${current.gains.ki.toPrecision(4)} · Kd ${current.gains.kd.toPrecision(4)}` : "Ganancias reales: —");
    const lastControlling = current?.mode === 1 && run.record?.state === 1;
    text(get("[data-heading-state]"), shown ? shown.held ? `Última lectura · edad ${Math.floor(shown.ageMs / 1000)} s`
      : lastControlling ? current.settled ? "Último estado · manteniendo orientación" : "Último estado · adquiriendo objetivo" : "Telemetría angular recibida" : "Esperando H1 de navegación");
    const transientAgeProblem = current && /600 ms|H1 reciente/.test(problem ?? "");
    text(get("[data-heading-notice]"), problem && !run.active && !transientAgeProblem ? problem : run.notice);
    const setArrow = (selector, angle) => { const node = get(selector), value = `rotate(${-angle} 150 95)`; if (node.getAttribute("transform") !== value) node.setAttribute("transform", value); };
    setArrow("[data-heading-target-arrow]", values.target || 0); setArrow("[data-heading-yaw-arrow]", values.yaw || 0);
  }
  render(); return { render };
}
