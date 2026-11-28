import { PID_GAIN_KEYS, REMOTE_GAIN_MIN, REMOTE_GAIN_MAX, validatePidGain, validatePidGains } from "./remote-control.js";
const wheels = ["lf", "rf", "lb", "rb"];
const names = { lf: "Delantera izquierda", rf: "Delantera derecha", lb: "Trasera izquierda", rb: "Trasera derecha" };
const number = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 2 });
const gainNumber = new Intl.NumberFormat("es-MX", { maximumSignificantDigits: 6 });
const styles = `
  .pid-shell { height:100%; min-height:0; display:grid; grid-template-rows:auto auto auto minmax(130px,1fr); gap:.4rem; }
  .pid-shell [hidden] { display:none; }
  .pid-shell[data-section="autonomy"],.pid-shell[data-section="heading"] { grid-template-rows:auto minmax(0,1fr); }
  .pid-subviews,.pid-gain-editor { display:flex; flex-wrap:wrap; align-items:center; gap:.3rem .5rem; }
  .pid-subviews button { padding:.25rem .5rem; }
  .pid-subviews button[aria-pressed="true"] { background:#e5f4ee; border-color:var(--accent,#08735d); color:var(--accent,#08735d); }
  .pid-gain-editor { font-size:.73rem; border:1px solid var(--border,#d7e1ec); border-radius:.6rem; padding:.35rem .5rem; }
  .pid-gain-editor label { display:flex; align-items:center; gap:.25rem; }
  .pid-gain-editor input { width:5.5rem; min-width:0; padding:.25rem; font-size:.75rem; }
  .pid-gain-editor input[aria-invalid="true"] { border-color:#b8322c; background:#fff7f5; }
  .pid-gain-range { color:var(--muted,#52647a); font-size:.66rem; white-space:nowrap; }
  .pid-gain-editor button { padding:.3rem .5rem; }
  .pid-gain-editor p { margin:0; flex:1 1 18rem; font-size:.7rem; color:var(--muted,#52647a); height:2.6em; line-height:1.3; overflow:hidden; }
  .pid-autonomy-host { min-height:0; }
  .pid-heading { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:.35rem 1rem; }
  .pid-heading h2 { font-size:1.05rem; }
  .pid-heading p, .pid-explanation { margin:0; color:var(--muted,#52647a); font-size:.76rem; }
  .pid-heading [data-pid-status] { flex:0 0 23rem; width:23rem; max-width:100%; height:2.6em; line-height:1.3; overflow:hidden; font-variant-numeric:tabular-nums; }
  .pid-table-wrap { min-width:0; overflow-x:auto; border:1px solid var(--border,#d7e1ec); border-radius:.7rem; }
  .pid-table { width:100%; table-layout:fixed; border-collapse:collapse; text-align:right; font-size:.8rem; font-variant-numeric:tabular-nums; }
  .pid-table caption { text-align:left; padding:.45rem .7rem; color:var(--muted,#52647a); font-size:.75rem; }
  .pid-table th,.pid-table td { padding:.32rem .55rem; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; border-top:1px solid var(--border,#d7e1ec); }
  .pid-table th:first-child,.pid-table td:first-child { text-align:left; width:8%; }
  .pid-table th:last-child,.pid-table td:last-child { width:12%; }
  .pid-table thead { background:#f4f7fa; color:var(--muted,#52647a); }
  .pid-table tbody th { color:var(--accent,#08735d); }
  .pid-table [data-valid="false"] td { color:var(--muted,#52647a); }
  .pid-table [data-selected="true"] { background:#f1f9f6; }
  .pid-table [hidden], .pid-wheel-select [hidden] { display:none; }
  .pid-unit { display:block; font-size:.67rem; font-weight:400; margin-top:.1rem; }
  .pid-chart { min-height:0; display:grid; grid-template-rows:auto minmax(100px,1fr); gap:.35rem; border:1px solid var(--border,#d7e1ec); border-radius:.7rem; padding:.5rem; }
  .pid-chart-toolbar,.pid-wheel-select,.pid-legend { display:flex; align-items:center; flex-wrap:wrap; gap:.35rem .65rem; }
  .pid-chart-toolbar { justify-content:space-between; }
  .pid-wheel-select button { padding:.3rem .6rem; }
  .pid-wheel-select button[aria-pressed="true"] { color:#fff; background:var(--accent,#08735d); border-color:var(--accent,#08735d); }
  .pid-legend { color:var(--muted,#52647a); font-size:.72rem; }
  .pid-legend span { display:flex; align-items:center; gap:.3rem; }
  .pid-swatch { width:1.2rem; border-top:3px solid; display:inline-block; }
  .pid-swatch.reference { border-color:#2463c2; border-top-style:dashed; }
  .pid-swatch.measured { border-color:#08735d; }
  .pid-swatch.error { border-color:#a25519; }
  .pid-canvas-wrap { min-height:0; position:relative; }
  .pid-canvas-wrap canvas { display:block; width:100%; height:100%; min-height:100px; }
  @media(max-width:800px) {
    .pid-shell { grid-template-rows:auto auto auto minmax(130px,1fr); }
    .pid-table th,.pid-table td { padding:.45rem; }
  }
`;

let root = null;
let canvas = null;
let observer = null;
let selectedWheel = "lf";
let selectedButtons = [];
let tableRows = {};
let chartHistory = [];
let pendingDraw = false;
let rearGrouped = false;
let latestFrame = null, gainDirty = false, gainPending = false, remotePending = false, gainProblem = "Conecta el receptor ESP-NOW por USB.";
let presentationHeld = false, presentationAgeMs = 0;
let selectedSection = "pid", pidStatusText = "Sin telemetría PID";
let sectionStatus = { autonomy: "Esperando telemetría de navegación N1", heading: "Esperando telemetría angular H1" };
let gainAllowWait = false;
let gainAction = null, gainNotice = "Ganancias provisionales en RAM · edita la rueda seleccionada con el carrito quieto y desarmado; se pierden al reiniciar el STM32.";

const wheelExplanation = "Error = referencia − medición. Ganancias expresadas para una salida de duty entre 0 y 1.";
const groupExplanation = "Tres lazos PID. El error de Traseros usa el promedio de LB y RB. Los cuatro encoders individuales siguen en Telemetría.";

function numeric(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function textValue(value, gain = false) {
  if (!numeric(value)) return "—";
  if (gain && value !== 0 && Math.abs(value) < 0.00001) return value.toExponential(2);
  return (gain ? gainNumber : number).format(value);
}

const validityMessages = new WeakMap();
const staleGainProblem = "Espera telemetría nueva de menos de 600 ms.";
function setText(element, value) {
  const text = String(value);
  if (element.textContent !== text) element.textContent = text;
}
function setProperty(element, key, value) {
  if (element[key] !== value) element[key] = value;
}
function setData(element, key, value) {
  const text = String(value);
  if (element.dataset[key] !== text) element.dataset[key] = text;
}
function setAttribute(element, key, value) {
  const text = String(value);
  if (element.getAttribute(key) !== text) element.setAttribute(key, text);
}
function renderHeader() {
  if (!root) return;
  const heading = selectedSection === "heading", autonomy = selectedSection === "autonomy";
  setText(root.querySelector("[data-pid-title]"), heading ? "Control de ángulo PID" : autonomy ? "Navegación autónoma · 1 m" : "Control de velocidad PID");
  setText(root.querySelector("[data-pid-explanation]"), heading
    ? "Error angular = objetivo − medición. PID en radianes; salida de giro en rad/s. La vista muestra grados."
    : autonomy ? "Avance con encoders e IMU · objetivo 1 m · velocidad 0.10 m/s · supervisión Xbox."
      : rearGrouped ? groupExplanation : wheelExplanation);
  setText(root.querySelector("[data-pid-status]"), heading || autonomy ? sectionStatus[selectedSection] : pidStatusText);
}
function renderPresentationState() {
  if (!root || !latestFrame) return;
  setData(root.querySelector(".pid-shell"), "state", presentationHeld ? "stale" : "live");
  pidStatusText = presentationHeld
    ? `Última lectura PID · edad ${Math.floor(presentationAgeMs / 1000)} s · hasta 5 s`
    : "Telemetría PID activa · lecturas recientes";
  renderHeader();
  for (const row of Object.values(tableRows)) {
    setData(row, "state", presentationHeld ? "stale" : "live");
    const valid = row.dataset.valid === "true";
    const label = valid ? presentationHeld ? "Última válida" : "Válida" : "Sin dato";
    const cell = row.querySelector('[data-pid-field="valid"]');
    setText(cell, label); setProperty(cell, "title", label);
  }
}

function queueDraw() {
  if (pendingDraw) return;
  pendingDraw = true;
  requestAnimationFrame(() => {
    pendingDraw = false;
    drawChart();
  });
}

function setRearGroup(grouped) {
  if (!root || rearGrouped === grouped) return;
  rearGrouped = grouped;
  chartHistory = [];
  tableRows.rb.hidden = grouped;
  const rearLabel = tableRows.lb.querySelector("th");
  rearLabel.textContent = grouped ? "Traseros LB + RB" : "LB";
  rearLabel.title = grouped ? "Promedio de los motores traseros LB y RB" : names.lb;
  renderHeader();
  root.querySelector("[data-pid-caption]").textContent = grouped
    ? "Configuración y mediciones de los tres lazos"
    : "Configuración y mediciones por rueda";
  root.querySelector("[data-pid-unit-heading]").textContent = grouped ? "Lazo" : "Rueda";
  if (grouped && selectedWheel === "rb") selectedWheel = "lb";
  for (const button of selectedButtons) {
    const wheel = button.dataset.pidSelect;
    button.hidden = grouped && wheel === "rb";
    button.textContent = grouped && wheel === "lb" ? "Traseros" : wheel.toUpperCase();
    button.setAttribute("aria-label", grouped && wheel === "lb"
      ? "Graficar promedio de los motores traseros LB y RB" : `Graficar ${names[wheel]}`);
    button.setAttribute("aria-pressed", String(wheel === selectedWheel));
  }
  for (const wheel of wheels) tableRows[wheel].dataset.selected = String(wheel === selectedWheel);
}

function axisRange(values, includeZero = false) {
  const valid = values.filter(numeric);
  if (!valid.length) return [-10, 10];
  let low = Math.min(...valid);
  let high = Math.max(...valid);
  if (includeZero) {
    low = Math.min(low, 0);
    high = Math.max(high, 0);
  }
  const padding = Math.max((high - low) * 0.12, 2);
  return [low - padding, high + padding];
}

export function configurePidCanvas(target, width, height, devicePixelRatio = 1) {
  const scale = Math.min(devicePixelRatio || 1, 2);
  const pixelWidth = Math.round(width * scale);
  const pixelHeight = Math.round(height * scale);
  if (target.width !== pixelWidth) target.width = pixelWidth;
  if (target.height !== pixelHeight) target.height = pixelHeight;
  const context = target.getContext("2d");
  if (context) context.setTransform(scale, 0, 0, scale, 0, 0);
  return context;
}

function drawChart() {
  if (!canvas) return;
  const rectangle = canvas.getBoundingClientRect();
  if (rectangle.width < 20 || rectangle.height < 20) return;
  const width = rectangle.width;
  const height = rectangle.height;
  const context = configurePidCanvas(canvas, width, height, window.devicePixelRatio);
  if (!context) return;
  context.clearRect(0, 0, width, height);
  context.font = "11px system-ui, sans-serif";

  const left = 65;
  const right = width - 16;
  const top = 22;
  const bottom = height - 29;
  const gap = 30;
  const plotHeight = Math.max(30, bottom - top - gap);
  const speedBottom = top + plotHeight * 0.62;
  const errorTop = speedBottom + gap;
  const history = chartHistory.map((entry) => ({
    time: entry.time,
    value: entry.readings[selectedWheel],
  }));
  const end = history.at(-1)?.time ?? 0;
  const timeSpan = Math.min(60000, Math.max(10000, end - (history[0]?.time ?? end)));
  const start = end - timeSpan;
  const x = (time) => left + (time - start) / timeSpan * (right - left);
  const speedValues = history.flatMap(({ value }) => [value.reference, value.valid ? value.measured : null]);
  const errorValues = history.map(({ value }) =>
    value.valid && numeric(value.reference) && numeric(value.measured) ? value.reference - value.measured : null);
  const speedRange = axisRange(speedValues, true);
  const errorRange = axisRange(errorValues, true);

  function axis(label, yTop, yBottom, range) {
    const position = (value) => yBottom - (value - range[0]) / (range[1] - range[0]) * (yBottom - yTop);
    context.fillStyle = "#52647a";
    context.textAlign = "left";
    context.fillText(label, left, yTop - 8);
    for (let tick = 0; tick <= 3; tick += 1) {
      const value = range[0] + tick * (range[1] - range[0]) / 3;
      const y = position(value);
      context.beginPath();
      context.strokeStyle = "#e5ecf3";
      context.setLineDash([]);
      context.moveTo(left, y);
      context.lineTo(right, y);
      context.stroke();
      context.fillStyle = "#52647a";
      context.textAlign = "right";
      context.fillText(number.format(value), left - 8, y + 4);
    }
    return position;
  }

  const speedY = axis("Velocidad (RPM)", top, speedBottom, speedRange);
  const errorY = axis("Error (RPM)", errorTop, bottom, errorRange);
  context.fillStyle = "#52647a";
  context.textAlign = "center";
  for (let tick = 0; tick <= 4; tick += 1) {
    const time = start + tick * timeSpan / 4;
    const label = time === end ? "ahora" : number.format((time - end) / 1000);
    context.fillText(label, left + tick / 4 * (right - left), height - 12);
  }
  context.textAlign = "right";
  context.fillText("Tiempo relativo (s)", right, height - 1);

  function series(readValue, y, color, dashed = false) {
    context.save();
    context.beginPath();
    context.rect(left, top, right - left, bottom - top);
    context.clip();
    context.beginPath();
    context.strokeStyle = color;
    context.lineWidth = 2;
    context.setLineDash(dashed ? [6, 4] : []);
    let connected = false;
    let previousTime = null;
    for (const entry of history) {
      const value = readValue(entry.value);
      if (!numeric(value) || (previousTime !== null && entry.time - previousTime > 2000)) connected = false;
      if (numeric(value)) {
        if (connected) context.lineTo(x(entry.time), y(value));
        else context.moveTo(x(entry.time), y(value));
        connected = true;
      }
      previousTime = entry.time;
    }
    context.stroke();
    context.restore();
  }

  series((value) => value.reference, speedY, "#2463c2", true);
  series((value) => value.valid ? value.measured : null, speedY, "#08735d");
  series((value) => value.valid && numeric(value.reference) && numeric(value.measured)
    ? value.reference - value.measured : null, errorY, "#a25519");

  if (history.length < 2) {
    context.fillStyle = "#52647a";
    context.textAlign = "center";
    context.fillText("Esperando muestras de telemetría PID", (left + right) / 2, (top + bottom) / 2);
  }
}

export function mountPidView(container, { onApplyGains = null } = {}) {
  observer?.disconnect();
  if (!document.getElementById("pid-panel-style")) {
    const style = document.createElement("style");
    style.id = "pid-panel-style";
    style.textContent = styles;
    document.head.append(style);
  }
  container.innerHTML = `
    <div class="pid-shell" data-section="pid">
      <div class="pid-heading">
        <div>
          <h2 data-pid-title>Control de velocidad PID</h2>
          <p class="pid-explanation" data-pid-explanation>${wheelExplanation}</p>
        </div>
        <p data-pid-status>Sin telemetría PID</p>
        <div class="pid-subviews" role="group" aria-label="Vista de control"><button type="button" data-pid-section="pid" aria-pressed="true">Ganancias y RPM</button><button type="button" data-pid-section="autonomy" aria-pressed="false">Prueba autónoma 1 m</button><button type="button" data-pid-section="heading" aria-pressed="false">Control de ángulo</button></div>
      </div>
      <div class="pid-gain-editor" aria-label="Editar ganancias PID provisionales">
        <strong data-pid-edit-wheel>LF</strong>
        ${PID_GAIN_KEYS.map(key => `<label>${key.toUpperCase()} <input type="number" data-pid-gain="${key}" aria-label="Ganancia ${key.toUpperCase()} provisional" aria-describedby="pid-gain-limits" min="${REMOTE_GAIN_MIN}" max="${REMOTE_GAIN_MAX}" step="any" inputmode="decimal" disabled></label>`).join("")}
        <span class="pid-gain-range" id="pid-gain-limits">Cada ganancia: ${REMOTE_GAIN_MIN}–${REMOTE_GAIN_MAX}</span>
        <button type="button" data-pid-apply disabled>Aplicar ganancias</button><p data-pid-gain-status role="status" aria-live="polite">${gainNotice}</p>
      </div>
      <div class="pid-table-wrap">
        <table class="pid-table">
          <caption data-pid-caption>Configuración y mediciones por rueda</caption>
          <thead><tr>
            <th scope="col" data-pid-unit-heading>Rueda</th>
            <th scope="col">Kp</th><th scope="col">Ki</th><th scope="col">Kd</th>
            <th scope="col">Referencia<span class="pid-unit">RPM</span></th>
            <th scope="col">Rampa<span class="pid-unit">RPM</span></th>
            <th scope="col">Medida<span class="pid-unit">RPM</span></th>
            <th scope="col">Error<span class="pid-unit">RPM</span></th>
            <th scope="col">Duty<span class="pid-unit">%</span></th>
            <th scope="col">Lectura</th>
          </tr></thead>
          <tbody>${wheels.map((wheel) => `
            <tr data-pid-wheel="${wheel}" data-valid="false">
              <th scope="row" title="${names[wheel]}">${wheel.toUpperCase()}</th>
              ${["kp", "ki", "kd", "reference", "ramped", "measured", "error", "duty", "valid"].map((field) =>
                `<td data-pid-field="${field}">—</td>`).join("")}
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
      <div class="pid-chart">
        <div class="pid-chart-toolbar">
          <div class="pid-wheel-select" role="group" aria-label="Rueda para la gráfica">
            ${wheels.map((wheel) => `<button type="button" data-pid-select="${wheel}" aria-label="Graficar ${names[wheel]}" aria-pressed="${wheel === "lf"}">${wheel.toUpperCase()}</button>`).join("")}
          </div>
          <div class="pid-legend" aria-label="Leyenda">
            <span><i class="pid-swatch reference"></i>Referencia</span>
            <span><i class="pid-swatch measured"></i>Medición</span>
            <span><i class="pid-swatch error"></i>Error</span>
          </div>
        </div>
        <div class="pid-canvas-wrap"><canvas role="img" aria-label="Historial de referencia, velocidad medida y error en revoluciones por minuto, hasta 60 segundos"></canvas></div>
      </div>
      <div class="pid-autonomy-host" data-pid-autonomy hidden></div>
      <div class="pid-autonomy-host" data-pid-heading hidden></div>
    </div>
  `;
  root = container;
  selectedSection = "pid"; pidStatusText = "Sin telemetría PID";
  sectionStatus = { autonomy: "Esperando telemetría de navegación N1", heading: "Esperando telemetría angular H1" };
  gainAction = onApplyGains; gainDirty = false; gainPending = false; latestFrame = null;
  rearGrouped = false;
  canvas = container.querySelector("canvas");
  tableRows = Object.fromEntries(wheels.map((wheel) => [
    wheel, container.querySelector(`[data-pid-wheel="${wheel}"]`),
  ]));
  selectedButtons = [...container.querySelectorAll("[data-pid-select]")];
  for (const button of selectedButtons) {
    button.addEventListener("click", () => {
      selectedWheel = button.dataset.pidSelect;
      for (const item of selectedButtons) item.setAttribute("aria-pressed", String(item === button));
      for (const wheel of wheels) tableRows[wheel].dataset.selected = String(wheel === selectedWheel);
      gainDirty = false; renderGainEditor();
      queueDraw();
    });
  }
  selectedWheel = "lf";
  tableRows.lf.dataset.selected = "true";
  observer = new ResizeObserver(queueDraw);
  observer.observe(container);
  for (const input of container.querySelectorAll("[data-pid-gain]")) input.addEventListener("input", () => { gainDirty = true; renderGainEditor(); });
  container.querySelector("[data-pid-apply]").addEventListener("click", async () => {
    if (gainPending || remotePending || (gainProblem && !gainMayWaitForFreshSample()) || !gainAction || !latestFrame) return;
    const checked = validatePidGains(Object.fromEntries(PID_GAIN_KEYS.map(key => [key, container.querySelector(`[data-pid-gain="${key}"]`).value])));
    if (!checked.valid) {
      gainNotice = checked.message; renderGainEditor(); return;
    }
    const wheel = selectedWheel;
    gainPending = true; gainNotice = `${wheel.toUpperCase()}: enviando; esperando aceptación y lectura de las ganancias reales.`; renderGainEditor();
    try { await gainAction(wheel, checked.gains); gainDirty = false; gainNotice = `${wheel.toUpperCase()}: ganancias confirmadas por el carrito y por telemetría; almacenadas en RAM hasta reiniciar el STM32.`; }
    catch (error) { gainNotice = error.message; }
    finally { gainPending = false; renderGainEditor(); }
  });
  for (const button of container.querySelectorAll("[data-pid-section]")) button.addEventListener("click", () => {
    const section = button.dataset.pidSection;
    selectedSection = section;
    container.querySelector(".pid-shell").dataset.section = section;
    for (const item of container.querySelectorAll("[data-pid-section]")) item.setAttribute("aria-pressed", String(item === button));
    for (const selector of [".pid-gain-editor", ".pid-table-wrap", ".pid-chart"]) container.querySelector(selector).hidden = section !== "pid";
    container.querySelector("[data-pid-autonomy]").hidden = section !== "autonomy";
    container.querySelector("[data-pid-heading]").hidden = section !== "heading"; renderHeader(); queueDraw();
  });
  clearPidView();
  return { autonomyContainer: container.querySelector("[data-pid-autonomy]"), headingContainer: container.querySelector("[data-pid-heading]"),
    setSectionStatus(section, value) { if (section === "heading" || section === "autonomy") { sectionStatus[section] = value; renderHeader(); } },
    setPresentationState({ ageMs = 0, held = false } = {}) {
      if (!latestFrame) return;
      presentationHeld = held; presentationAgeMs = ageMs;
      renderPresentationState();
    },
    setRemoteState({ problem = null, pending = false, allowWait = false } = {}) {
      gainProblem = problem; remotePending = pending; gainAllowWait = allowWait; renderGainEditor();
    } };
}

function gainMayWaitForFreshSample() {
  return gainAllowWait && gainProblem === staleGainProblem && Boolean(latestFrame) && presentationAgeMs < 5000;
}

function renderGainEditor() {
  if (!root) return;
  setText(root.querySelector("[data-pid-edit-wheel]"), selectedWheel.toUpperCase());
  let invalidMessage = "";
  for (const key of PID_GAIN_KEYS) {
    const input = root.querySelector(`[data-pid-gain="${key}"]`); if (!input) continue;
    // Draft editing is local; only Apply depends on command freshness/guards.
    setProperty(input, "disabled", gainPending || remotePending || !latestFrame);
    if (!gainDirty) setProperty(input, "value", numeric(latestFrame?.readings[selectedWheel]?.[key]) ? String(latestFrame.readings[selectedWheel][key]) : "");
    const checked = validatePidGain(input.value, key);
    setAttribute(input, "aria-invalid", !checked.valid && gainDirty);
    const validityMessage = checked.valid ? "" : checked.message;
    if (validityMessages.get(input) !== validityMessage) {
      input.setCustomValidity?.(validityMessage); validityMessages.set(input, validityMessage);
    }
    setProperty(input, "title", checked.valid ? `Rango permitido: ${REMOTE_GAIN_MIN} a ${REMOTE_GAIN_MAX}.` : checked.message);
    if (!checked.valid && !invalidMessage) invalidMessage = checked.message;
  }
  const apply = root.querySelector("[data-pid-apply]");
  const canWait = gainMayWaitForFreshSample();
  const waitNotice = "Al aplicar, esperará una lectura nueva hasta 1.5 s; sin ella no enviará cambios.";
  setProperty(apply, "disabled", gainPending || remotePending || (Boolean(gainProblem) && !canWait) || Boolean(invalidMessage) || !gainAction || !latestFrame);
  setProperty(apply, "title", canWait ? waitNotice : gainProblem || invalidMessage || "Se confirmará con ACK y ganancias devueltas por telemetría.");
  // Radio age changes the command tooltip/gate, never the visible panel layout.
  const notice = gainDirty && invalidMessage ? invalidMessage : gainProblem && gainProblem !== staleGainProblem ? gainProblem : gainNotice;
  const noticeElement = root.querySelector("[data-pid-gain-status]");
  setText(noticeElement, notice); setProperty(noticeElement, "title", notice);
}

export function updatePidView(frame, now = performance.now()) {
  if (!root || !frame?.readings || !numeric(now)) return;
  setRearGroup(Array.isArray(frame.groups) && frame.groups.join(",") === "0,1,2,2");
  latestFrame = frame;
  const readings = {};
  for (const wheel of wheels) {
    const reading = frame.readings[wheel] ?? {};
    const valid = reading.valid === true && numeric(reading.measured);
    readings[wheel] = { ...reading, valid };
    const row = tableRows[wheel];
    setData(row, "valid", valid);
    const values = {
      kp: textValue(reading.kp, true),
      ki: textValue(reading.ki, true),
      kd: textValue(reading.kd, true),
      reference: textValue(reading.reference),
      ramped: textValue(reading.ramped),
      measured: valid ? textValue(reading.measured) : "—",
      error: valid && numeric(reading.reference) ? textValue(reading.reference - reading.measured) : "—",
      duty: numeric(reading.duty) ? textValue(reading.duty * 100) : "—",
      valid: valid ? presentationHeld ? "Última válida" : "Válida" : "Sin dato",
    };
    for (const [field, text] of Object.entries(values)) {
      const cell = row.querySelector(`[data-pid-field="${field}"]`);
      setText(cell, text); setProperty(cell, "title", text);
    }
  }
  if (chartHistory.length && now < chartHistory.at(-1).time) chartHistory = [];
  chartHistory.push({ time: now, readings });
  chartHistory = chartHistory.filter((entry) => now - entry.time <= 60000).slice(-2000);
  renderPresentationState();
  queueDraw();
  renderGainEditor();
}

export function clearPidView() {
  chartHistory = [];
  latestFrame = null;
  presentationHeld = false; presentationAgeMs = 0;
  if (!root) return;
  setData(root.querySelector(".pid-shell"), "state", "waiting");
  setRearGroup(false);
  for (const row of Object.values(tableRows)) {
    setData(row, "valid", false);
    setData(row, "state", "waiting");
    for (const cell of row.querySelectorAll("[data-pid-field]")) { setText(cell, "—"); setProperty(cell, "title", ""); }
  }
  pidStatusText = "Sin telemetría PID"; renderHeader();
  queueDraw();
  renderGainEditor();
}
