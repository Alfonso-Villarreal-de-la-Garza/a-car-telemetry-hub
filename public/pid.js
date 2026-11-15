const wheels = ["lf", "rf", "lb", "rb"];
const names = { lf: "Delantera izquierda", rf: "Delantera derecha", lb: "Trasera izquierda", rb: "Trasera derecha" };
const number = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 2 });
const gainNumber = new Intl.NumberFormat("es-MX", { maximumSignificantDigits: 6 });
const styles = `
  .pid-shell { height:100%; min-height:0; display:grid; grid-template-rows:auto auto minmax(180px,1fr); gap:.65rem; }
  .pid-heading { display:flex; flex-wrap:wrap; align-items:baseline; justify-content:space-between; gap:.35rem 1rem; }
  .pid-heading h2 { font-size:1.05rem; }
  .pid-heading p, .pid-explanation { margin:0; color:var(--muted,#52647a); font-size:.76rem; }
  .pid-table-wrap { min-width:0; overflow-x:auto; border:1px solid var(--border,#d7e1ec); border-radius:.7rem; }
  .pid-table { width:100%; border-collapse:collapse; text-align:right; font-size:.8rem; font-variant-numeric:tabular-nums; }
  .pid-table caption { text-align:left; padding:.45rem .7rem; color:var(--muted,#52647a); font-size:.75rem; }
  .pid-table th,.pid-table td { padding:.55rem .65rem; white-space:nowrap; border-top:1px solid var(--border,#d7e1ec); }
  .pid-table th:first-child,.pid-table td:first-child { text-align:left; }
  .pid-table thead { background:#f4f7fa; color:var(--muted,#52647a); }
  .pid-table tbody th { color:var(--accent,#08735d); }
  .pid-table [data-valid="false"] td { color:var(--muted,#52647a); }
  .pid-table [data-selected="true"] { background:#f1f9f6; }
  .pid-table [hidden], .pid-wheel-select [hidden] { display:none; }
  .pid-unit { display:block; font-size:.67rem; font-weight:400; margin-top:.1rem; }
  .pid-chart { min-height:0; display:grid; grid-template-rows:auto minmax(160px,1fr); gap:.45rem; border:1px solid var(--border,#d7e1ec); border-radius:.7rem; padding:.65rem; }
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
  .pid-canvas-wrap canvas { display:block; width:100%; height:100%; min-height:160px; }
  @media(max-width:800px) {
    .pid-shell { grid-template-rows:auto auto minmax(280px,1fr); }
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
  root.querySelector("[data-pid-explanation]").textContent = grouped ? groupExplanation : wheelExplanation;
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

function drawChart() {
  if (!canvas) return;
  const rectangle = canvas.getBoundingClientRect();
  if (rectangle.width < 20 || rectangle.height < 20) return;
  const width = rectangle.width;
  const height = rectangle.height;
  const scale = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const context = canvas.getContext("2d");
  if (!context) return;
  context.scale(scale, scale);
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

export function mountPidView(container) {
  observer?.disconnect();
  if (!document.getElementById("pid-panel-style")) {
    const style = document.createElement("style");
    style.id = "pid-panel-style";
    style.textContent = styles;
    document.head.append(style);
  }
  container.innerHTML = `
    <div class="pid-shell">
      <div class="pid-heading">
        <div>
          <h2>Control de velocidad PID</h2>
          <p class="pid-explanation" data-pid-explanation>${wheelExplanation}</p>
        </div>
        <p data-pid-status>Sin telemetría PID</p>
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
    </div>
  `;
  root = container;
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
      queueDraw();
    });
  }
  selectedWheel = "lf";
  tableRows.lf.dataset.selected = "true";
  observer = new ResizeObserver(queueDraw);
  observer.observe(container);
  clearPidView();
}

export function updatePidView(frame, now = performance.now()) {
  if (!root || !frame?.readings || !numeric(now)) return;
  setRearGroup(Array.isArray(frame.groups) && frame.groups.join(",") === "0,1,2,2");
  const readings = {};
  for (const wheel of wheels) {
    const reading = frame.readings[wheel] ?? {};
    const valid = reading.valid === true && numeric(reading.measured);
    readings[wheel] = { ...reading, valid };
    const row = tableRows[wheel];
    row.dataset.valid = String(valid);
    const values = {
      kp: textValue(reading.kp, true),
      ki: textValue(reading.ki, true),
      kd: textValue(reading.kd, true),
      reference: textValue(reading.reference),
      ramped: textValue(reading.ramped),
      measured: valid ? textValue(reading.measured) : "—",
      error: valid && numeric(reading.reference) ? textValue(reading.reference - reading.measured) : "—",
      duty: numeric(reading.duty) ? textValue(reading.duty * 100) : "—",
      valid: valid ? "Válida" : "Sin dato",
    };
    for (const [field, text] of Object.entries(values)) {
      row.querySelector(`[data-pid-field="${field}"]`).textContent = text;
    }
  }
  if (chartHistory.length && now < chartHistory.at(-1).time) chartHistory = [];
  chartHistory.push({ time: now, readings });
  chartHistory = chartHistory.filter((entry) => now - entry.time <= 60000).slice(-2000);
  root.querySelector("[data-pid-status]").textContent = numeric(frame.time)
    ? `Actualizado · reloj del STM32 ${number.format(frame.time / 1000)} s`
    : "Telemetría PID recibida";
  queueDraw();
}

export function clearPidView() {
  chartHistory = [];
  if (!root) return;
  setRearGroup(false);
  for (const row of Object.values(tableRows)) {
    row.dataset.valid = "false";
    for (const cell of row.querySelectorAll("[data-pid-field]")) cell.textContent = "—";
  }
  root.querySelector("[data-pid-status]").textContent = "Sin telemetría PID";
  queueDraw();
}
