import { channels, countsPerTurn, lineReader, parseControlFrame, parseFrame, parsePidFrame, parseSensorFrame, rpmBetween } from "./telemetry.js";
import { mountPidView, updatePidView, clearPidView } from "./pid.js";
import { directWifiUrl, startWirelessTelemetry, wirelessManualCaption } from "./wireless.js";
import { DiagnosticHistory, diagnosticCaption, diagnosticWheelNames, parseDiagnostic, parseDiagnosticFrame } from "./diagnostics.js";
import { mountWaypointEditor } from "./waypoints.js";

mountPidView(document.getElementById("pid-view"));
const waypointEditor = mountWaypointEditor(document.getElementById("waypoint-editor"));
function showView() {
  const pidSelected = location.hash === "#pid";
  document.getElementById("pid-view").hidden = !pidSelected;
  document.getElementById("telemetry-view").hidden = pidSelected;
  document.getElementById("pid-tab").setAttribute("aria-selected", String(pidSelected));
  document.getElementById("telemetry-tab").setAttribute("aria-selected", String(!pidSelected));
}
document.getElementById("pid-tab").addEventListener("click", () => { location.hash = "pid"; });
document.getElementById("telemetry-tab").addEventListener("click", () => { location.hash = "telemetry"; });
window.addEventListener("hashchange", showView);
showView();

const byId = (id) => document.getElementById(id);
const connect = byId("connect");
const disconnect = byId("disconnect");
const demo = byId("demo");
const wifi = byId("wifi");
const status = byId("status");
const car = byId("sensor-car");
const ultrasonicCone = byId("ultrasonic-cone");
const imuHeadingError = byId("imu-heading-error");
const imuDirection = byId("imu-direction");
const ultrasonic = byId("ultrasonic-distance");
const sensorStatus = byId("sensor-status");
const useEsp32 = location.hostname === "192.168.4.1" || location.hostname === "acar.local" ||
  (location.protocol === "http:" && new URLSearchParams(location.search).get("source") === "esp32");
const rearPairDemo = new URLSearchParams(location.search).get("demo") === "rear-pair";
const fullScaleRpm = 330;
const decimal = new Intl.NumberFormat("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const integer = new Intl.NumberFormat("es-MX");
const heading = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 1, signDisplay: "exceptZero" });
const percentage = new Intl.NumberFormat("es-MX", { style: "percent", maximumFractionDigits: 1 });
const displays = Object.fromEntries(channels.map((channel) => [
  channel,
  Object.fromEntries(["turns", "rpm", "counts", "ab", "errors", "speed", "percent"].map((field) => [
    field, byId(`${channel}-${field}`),
  ])),
]));

let mode = "idle";
let previous = null;
let reader = null;
let wireless = null;
let demoTimer = null;
let stopped = false;
let staleTimer = null;
let sensorTimer = null;
let controlExpected = false;
let pendingControlFrame = null;
let lastControl = null;
let pidTimer = null;
const diagnosticHistory = new DiagnosticHistory();
let diagnosticReceivedAt = null;
let diagnosticObservedAt = null;
let diagnosticTelemetryAt = null;
let diagnosticTransport = "none";
let diagnosticNetwork = null;
let diagnosticBoot = null;
let selectedDiagnosticKey = null;
const diagnosticDialog = byId("diagnostic-dialog");
const diagnosticSelect = byId("diagnostic-history");

function diagnosticIsFresh(now = performance.now()) {
  return (mode === "serial" || mode === "esp32") && diagnosticHistory.current !== null &&
    diagnosticReceivedAt !== null &&
    now - diagnosticReceivedAt + (diagnosticHistory.current.age_ms ?? 0) < 2000;
}

function diagnosticControlIsFresh(now = performance.now()) {
  return (mode === "serial" || mode === "esp32") && lastControl !== null &&
    diagnosticTelemetryAt !== null && now - diagnosticTelemetryAt < 2000;
}

function readNetwork(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = {};
  for (const key of ["connected", "stations", "event", "event_ms", "disconnect_reason", "heap",
    "min_heap", "max_block", "reset_reason", "ws_clients", "tx_timeouts", "rx_timeouts", "tx_errors",
    "http_stack_hwm_bytes", "publisher_stack_hwm_bytes"]) {
    if (Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 0xffffffff) result[key] = value[key];
  }
  if (typeof value.mode === "string" && /^[a-z_]{1,16}$/i.test(value.mode)) result.mode = value.mode;
  if (typeof value.sdk_version === "string" && /^[a-z0-9.+_-]{1,48}$/i.test(value.sdk_version)) result.sdk_version = value.sdk_version;
  if (typeof value.software_coexistence === "boolean" || value.software_coexistence === 0 || value.software_coexistence === 1) result.software_coexistence = Boolean(value.software_coexistence);
  if (typeof value.ip === "string" && /^\d{1,3}(?:\.\d{1,3}){3}$/.test(value.ip) &&
      value.ip.split(".").every(part => Number(part) <= 255)) result.ip = value.ip;
  return result;
}

function readBoot(value) {
  if (!value || typeof value !== "object") return null;
  return Object.fromEntries(["esp_session", "esp_reset_reason", "stm_boot_id"].filter(key =>
    Number.isInteger(value[key]) && value[key] >= 0 && value[key] <= 0xffffffff).map(key => [key, value[key]]));
}

const diagnosticHex = value => `0x${value.toString(16).toUpperCase().padStart(8, "0")}`;
const diagnosticWheels = bits => bits ? diagnosticWheelNames(bits) : "Ninguna";

function renderDiagnosticEvent() {
  const entries = diagnosticHistory.export();
  if (!entries.some(entry => entry.key === selectedDiagnosticKey)) selectedDiagnosticKey = entries[0]?.key ?? null;
  const options = entries.map(entry => {
    const option = document.createElement("option");
    option.value = entry.key;
    option.textContent = `${entry.transport === "usb" ? "USB" : "Wi-Fi"} · arranque ${entry.boot_id} · incidente ${entry.event_seq}`;
    return option;
  });
  diagnosticSelect.replaceChildren(...options);
  diagnosticSelect.disabled = !entries.length;
  diagnosticSelect.value = selectedDiagnosticKey ?? "";
  const entry = entries.find(item => item.key === selectedDiagnosticKey);
  const caption = diagnosticCaption(entry);
  byId("diagnostic-event-title").textContent = entry ? caption.title.replace(/^Último incidente:/, "Incidente:") : "Sin incidentes recibidos";
  byId("diagnostic-event-detail").textContent = entry ? caption.detail : "La ausencia de un registro no confirma qué pasó antes de abrir esta página o en un arranque anterior.";
  byId("diagnostic-event-id").textContent = entry ? `Arranque ${entry.boot_id} · incidente ${entry.event_seq}` : "—";
  byId("diagnostic-event-time").textContent = entry ? `${decimal.format(entry.event_ms / 1000)} s del STM32` : "—";
  byId("diagnostic-event-faults").textContent = entry ? diagnosticHex(entry.faults) : "—";
  byId("diagnostic-event-wheels").textContent = entry
    ? `Controlador: ${diagnosticWheels(entry.drivers)}. Lectura: ${diagnosticWheels(entry.bad_feedback)}. Sin avance: ${diagnosticWheels(entry.no_response)}.` : "—";
  byId("diagnostic-event-received").textContent = entry ? new Date(entry.observedAt).toLocaleString("es-MX") : "—";
  for (const [index, channel] of channels.entries()) {
    byId(`diagnostic-${channel}-ref`).textContent = entry ? decimal.format(entry.ref_milli[index] / 1000) : "—";
    byId(`diagnostic-${channel}-rpm`).textContent = entry ? decimal.format(entry.rpm_milli[index] / 1000) : "—";
    byId(`diagnostic-${channel}-duty`).textContent = entry ? `${decimal.format(entry.duty_milli[index] / 10)} %` : "—";
  }
  byId("diagnostic-count").textContent = String(entries.length);
}

function renderDiagnostics() {
  const current = diagnosticHistory.current;
  const fresh = diagnosticIsFresh();
  const controlFresh = diagnosticControlIsFresh();
  const currentFault = controlFresh && lastControl.faults !== 0;
  byId("diagnostic-open").dataset.state = currentFault ? "error" : diagnosticHistory.entries.length ? "history" : "idle";
  const transport = mode === "serial" ? "USB ST-LINK" : mode === "esp32"
    ? diagnosticTransport === "websocket" ? "Wi-Fi · WebSocket" : "Wi-Fi · HTTP" : mode === "demo" ? "Demostración" : "Sin conexión";
  byId("diagnostic-transport").textContent = transport;
  byId("diagnostic-freshness").textContent = fresh ? "Diagnóstico reciente" : current ? "Diagnóstico guardado · sin actualización reciente" : "Aún no recibido";
  byId("diagnostic-current-state").textContent = controlFresh
    ? `${["Desarmado", "Preparando controladores", "Motores activos", "Falla de motores"][lastControl.state]} · ${diagnosticHex(lastControl.faults)}`
    : "Sin telemetría reciente del control";
  byId("diagnostic-current-boot").textContent = current
    ? `STM32 ${current.boot_id || "sin identificación"}${mode === "esp32" && diagnosticBoot?.esp_session ? ` · ESP32 ${diagnosticBoot.esp_session}` : ""}` : "—";
  byId("diagnostic-reset-flags").textContent = current ? diagnosticHex(current.reset_flags) : "—";
  byId("diagnostic-live-drivers").textContent = fresh ? diagnosticWheels(current.live_drivers) : "— · sin dato reciente";
  byId("diagnostic-current-valid").textContent = fresh ? current.current_valid === 15 ? "Cuatro lecturas válidas" : `Sin lectura: ${diagnosticWheels(15 ^ current.current_valid)}` : "— · sin dato reciente";
  byId("diagnostic-recovery").textContent = fresh
    ? current.recovery_ready ? "Condiciones cumplidas; requiere confirmación desde el mando y después otra habilitación" : "Condiciones no confirmadas"
    : "No se puede determinar sin datos recientes";
  byId("diagnostic-network").textContent = mode === "esp32" && diagnosticNetwork
    ? `${diagnosticNetwork.mode ?? "Wi-Fi"} · ${diagnosticNetwork.ip ?? "IP desconocida"} · ${diagnosticNetwork.stations ?? "—"} clientes · último motivo de desconexión: ${diagnosticNetwork.disconnect_reason ?? "—"}` : "—";
  byId("diagnostic-network-runtime").textContent = mode === "esp32" && diagnosticNetwork
    ? `Memoria libre: ${diagnosticNetwork.heap ?? "—"} bytes · margen de pila HTTP/publicador: ${diagnosticNetwork.http_stack_hwm_bytes ?? "—"}/${diagnosticNetwork.publisher_stack_hwm_bytes ?? "—"} bytes · SDK ${diagnosticNetwork.sdk_version ?? "—"} · coexistencia por software: ${diagnosticNetwork.software_coexistence === undefined ? "desconocida" : diagnosticNetwork.software_coexistence ? "activa" : "inactiva"}` : "—";
  byId("diagnostic-export").disabled = !current && diagnosticHistory.entries.length === 0;
}

function consumeDiagnostic(record, source, boot = null) {
  const parsed = parseDiagnostic(record);
  if (!parsed) return;
  diagnosticHistory.accept(parsed, source);
  diagnosticReceivedAt = performance.now();
  diagnosticObservedAt = new Date().toISOString();
  if (source === "wifi") diagnosticBoot = readBoot(boot);
  renderDiagnosticEvent();
  renderDiagnostics();
}

function exportDiagnosticEvidence() {
  const now = performance.now();
  const evidence = {
    schema: "acar-diagnostic-evidence-1", exported_at: new Date().toISOString(),
    scope: "Read-only observations. Saved incidents are separate from current control state. STM32 incident RAM is cleared by reset; this page history is lost on reload/close. Publication-time live fields are not event-time measurements.",
    current: { mode, transport: diagnosticTransport, diagnostic_fresh: diagnosticIsFresh(now),
      control_fresh: diagnosticControlIsFresh(now), received_at: diagnosticObservedAt,
      diagnostic_age_ms: diagnosticReceivedAt === null ? null : Math.round(now - diagnosticReceivedAt + (diagnosticHistory.current?.age_ms ?? 0)),
      diagnostic: diagnosticHistory.current, control: diagnosticControlIsFresh(now) ? lastControl : null,
      network: mode === "esp32" ? diagnosticNetwork : null, boot: mode === "esp32" ? diagnosticBoot : null },
    saved_events: diagnosticHistory.export(),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2) + "\n"], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `A-CAR-diagnostic-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

byId("diagnostic-open").addEventListener("click", () => {
  renderDiagnosticEvent();
  renderDiagnostics();
  diagnosticDialog.showModal();
});
byId("diagnostic-close").addEventListener("click", () => diagnosticDialog.close());
byId("diagnostic-export").addEventListener("click", exportDiagnosticEvidence);
diagnosticSelect.addEventListener("change", () => { selectedDiagnosticKey = diagnosticSelect.value; renderDiagnosticEvent(); });
setInterval(renderDiagnostics, 500);

function renderSensors(frame) {
  const error = frame?.headingError;
  const shownError = error == null ? null : Math.round(error * 10) / 10;
  car.toggleAttribute("hidden", shownError === null);
  car.style.setProperty("--heading-error", `${shownError ?? 0}deg`);
  imuHeadingError.textContent = shownError === null ? "—" : `${heading.format(shownError)}°`;
  imuDirection.textContent = shownError === null ? "Sin rumbo"
    : shownError === 0 ? "Alineado" : Math.abs(shownError) === 180 ? "Opuesto"
    : shownError > 0 ? "Derecha" : "Izquierda";
  const front = frame?.front;
  ultrasonicCone.classList.toggle("has-echo", typeof front === "number");
  ultrasonic.textContent = typeof front === "number" ? `${decimal.format(front)} cm`
    : front === "noecho" ? "Sin eco" : "—";
  sensorStatus.textContent = frame
    ? (mode === "demo" ? "Datos simulados" : "Telemetría del vehículo")
    : "En espera de datos de sensores";
}

function clearSensors() {
  clearTimeout(sensorTimer);
  renderSensors(null);
}

function setStatus(message, state = "idle") {
  status.textContent = message;
  status.dataset.state = state;
}

function setMode(next) {
  if (next !== mode) {
    diagnosticReceivedAt = null;
    waypointEditor.onSourceDisconnect();
  }
  mode = next;
  diagnosticTransport = mode === "serial" ? "usb" : mode === "esp32" ? "polling" : mode === "demo" ? "demo" : "none";
  connect.disabled = mode !== "idle";
  demo.disabled = mode !== "idle";
  wifi.disabled = mode !== "idle";
  disconnect.disabled = mode === "idle" || mode === "opening" || mode === "closing";
  renderDiagnostics();
}

function clearReadings() {
  // Wheel telemetry and navigation have independent freshness deadlines.
  // Explicit mode changes disconnect navigation; P1 expires itself at 500 ms.
  clearTimeout(staleTimer);
  previous = null;
  pendingControlFrame = null;
  lastControl = null;
  diagnosticTelemetryAt = null;
  clearTimeout(pidTimer);
  clearPidView();
  for (const { speed, ...fields } of Object.values(displays)) {
    for (const field of Object.values(fields)) field.textContent = "—";
    speed.value = 0;
    speed.setAttribute("aria-valuetext", "Velocidad sin datos");
  }
  renderDiagnostics();
}

function renderSpeed(display, rpm) {
  display.rpm.textContent = rpm === null ? "—" : decimal.format(rpm);
  const speedRatio = rpm === null ? 0 : Math.abs(rpm) / fullScaleRpm;
  display.percent.textContent = rpm === null ? "—" : percentage.format(speedRatio);
  display.speed.value = Math.min(100, speedRatio * 100);
  display.speed.setAttribute("aria-valuetext",
    rpm === null ? "Velocidad sin datos" : display.percent.textContent);
}

function consumeControl(frame) {
  controlExpected = true;
  if (!pendingControlFrame) return;
  lastControl = { ...frame, time: pendingControlFrame.time };
  diagnosticTelemetryAt = performance.now();
  for (const channel of channels) {
    const reading = frame.readings[channel];
    const display = displays[channel];
    display.turns.textContent = reading.countsPerTurn > 0
      ? decimal.format(pendingControlFrame.readings[channel].counts * reading.sign / reading.countsPerTurn)
      : "—";
    renderSpeed(display, reading.rpm);
  }
  pendingControlFrame = null;
  const states = ["Desarmado", "Preparando drivers", "Motores activos", "Falla de motores"];
  const details = frame.faults ? ` · fallas 0x${frame.faults.toString(16).toUpperCase()}` : "";
  setStatus(`${states[frame.state]}${details}`, frame.state === 3 || frame.faults ? "error" : "live");
  renderDiagnostics();
}

function consume(line) {
  if (line.startsWith("@P1,")) {
    waypointEditor.acceptPose(line);
    return;
  }
  if (line.startsWith("@W1,")) {
    waypointEditor.acceptCapture(line);
    return;
  }
  const navigationDrops = /^nav_link dropped=(\d+)$/.exec(line);
  if (navigationDrops) {
    waypointEditor.acceptDrops(Number(navigationDrops[1]));
    return;
  }
  const diagnostic = parseDiagnosticFrame(line);
  if (diagnostic) {
    consumeDiagnostic(diagnostic, "usb");
    return;
  }
  const pid = parsePidFrame(line);
  if (pid) {
    if (!lastControl || lastControl.time !== pid.time) return;
    for (const channel of channels) {
      const measured = lastControl.readings[channel];
      const groupedRear = pid.groups !== undefined && (channel === "lb" || channel === "rb");
      const measurementValid = groupedRear
        ? lastControl.readings.lb.rpm !== null && lastControl.readings.rb.rpm !== null
        : measured.rpm !== null;
      const reading = pid.readings[channel];
      Object.assign(pid.readings[channel], {
        measured: pid.groups === undefined ? measured.rpm : reading.feedback,
        valid: measurementValid && (pid.groups === undefined || reading.feedbackValid),
        duty: measured.dutyMilli / 1000,
      });
    }
    updatePidView(pid, performance.now());
    clearTimeout(pidTimer);
    pidTimer = setTimeout(clearPidView, 2000);
    return;
  }
  const sensors = parseSensorFrame(line);
  if (sensors) {
    renderSensors(sensors);
    clearTimeout(sensorTimer);
    if (mode !== "demo") sensorTimer = setTimeout(clearSensors, 2000);
    return;
  }
  const control = parseControlFrame(line);
  if (control) {
    consumeControl(control);
    return;
  }
  const frame = parseFrame(line);
  if (!frame) return;
  for (const channel of channels) {
    const reading = frame.readings[channel];
    const display = displays[channel];
    const rpm = controlExpected ? null : rpmBetween(previous, frame, channel);
    display.turns.textContent = controlExpected ? "—" : decimal.format(reading.counts / countsPerTurn);
    renderSpeed(display, rpm);
    display.counts.textContent = integer.format(reading.counts);
    display.ab.textContent = reading.ab;
    display.errors.textContent = integer.format(reading.errors);
  }
  previous = frame;
  pendingControlFrame = frame;
  if (mode === "demo") return;
  setStatus(controlExpected ? "Recibiendo cuentas · esperando estado de control"
    : frame.time === null ? "Datos recibidos · actualiza el firmware para ver RPM" : "Recibiendo datos", "live");
  clearTimeout(staleTimer);
  staleTimer = setTimeout(() => {
    clearReadings();
    setStatus("Sin datos recientes", "waiting");
  }, 2000);
}

async function connectSerial() {
  if (!navigator.serial) {
    setStatus("Abre localhost con Chrome o Edge para usar el puerto serial", "error");
    return;
  }
  setMode("opening");
  setStatus("Selecciona el puerto ST-LINK", "waiting");
  let port;
  let opened = false;
  let endMessage = "Puerto desconectado";
  let endState = "idle";
  stopped = false;
  controlExpected = false;
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 230400 });
    opened = true;
    const decoder = new TextDecoder();
    const accept = lineReader(consume);
    reader = port.readable.getReader();
    setMode("serial");
    setStatus("Puerto abierto · esperando datos de la NUCLEO", "waiting");
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done || stopped) break;
      accept(decoder.decode(value, { stream: true }));
    }
  } catch (error) {
    if (!stopped) {
      endMessage = error.name === "NotFoundError"
        ? "Selección cancelada"
        : "Error serial · revisa el USB y cierra otras terminales";
      endState = error.name === "NotFoundError" ? "idle" : "error";
    }
  } finally {
    if (reader) reader.releaseLock();
    reader = null;
    if (opened) {
      try { await port.close(); } catch { /* USB may already be disconnected. */ }
    }
    clearReadings();
    clearSensors();
    setMode("idle");
    setStatus(endMessage, endState);
  }
}

function connectEsp32() {
  controlExpected = true;
  setMode("esp32");
  setStatus("Wi-Fi · esperando datos del ESP32", "waiting");
  diagnosticTransport = "polling";
  diagnosticNetwork = null;
  diagnosticBoot = null;
  wireless = startWirelessTelemetry({
    onSnapshot(snapshot, reset) {
      if (reset) {
        clearReadings();
        clearSensors();
      }
      snapshot.lines.forEach(consume);
      const caption = wirelessManualCaption(snapshot.manual);
      setStatus(caption.text, caption.state);
      renderDiagnostics();
    },
    onWaiting(message) {
      clearReadings();
      clearSensors();
      setStatus(message, "waiting");
    },
    onDiagnostic(record, boot) { consumeDiagnostic(record, "wifi", boot); },
    onNavigation(value, deliveryAgeMs) { waypointEditor.acceptNavigation(value, { source: "wifi", deliveryAgeMs }); },
    onNetwork(value) { diagnosticNetwork = readNetwork(value); renderDiagnostics(); },
    onTransport(value) { diagnosticTransport = value; renderDiagnostics(); },
  });
}

function startDemo() {
  controlExpected = false;
  setMode("demo");
  setStatus("Demostración · datos simulados", "demo");
  const start = performance.now();
  const render = () => {
    const ms = Math.round(performance.now() - start);
    const groups = channels.map((channel, index) => {
      const phase = ms / 1000 + index * 1.4;
      const counts = rearPairDemo
        ? Math.round(countsPerTurn / 60 * (90 * ms / 1000 +
          20 * (Math.sin(phase) - Math.sin(index * 1.4))))
        : Math.round(2100 * (Math.sin(phase) - Math.sin(index * 1.4)));
      const a = (counts >>> 1) & 1;
      const b = (counts ^ (counts >>> 1)) & 1;
      return `${channel.toUpperCase()}=${counts} A/B=${a}/${b} err=0`;
    });
    const demoLine = `t=${ms} ${groups.join(" | ")}`;
    const sample = parseFrame(demoLine);
    const preceding = previous;
    consume(demoLine);
    const measuredWheels = channels.map(channel => rpmBetween(preceding, sample, channel));
    const rearMeasured = measuredWheels[2] === null || measuredWheels[3] === null
      ? null : (measuredWheels[2] + measuredWheels[3]) / 2;
    const rearReference = 100 + 10 * (Math.cos(ms / 1000 + 2.8) + Math.cos(ms / 1000 + 4.2));
    updatePidView({ time: ms, ...(rearPairDemo ? { groups: [0, 1, 2, 2] } : {}),
      readings: Object.fromEntries(channels.map((channel, index) => {
      const measured = rearPairDemo && index >= 2 ? rearMeasured : measuredWheels[index];
      const reference = rearPairDemo
        ? (index >= 2 ? rearReference : 100 + 20 * Math.cos(ms / 1000 + index * 1.4))
        : 115 * Math.cos(ms / 1000 + index * 1.4);
      return [channel, { reference, ramped: reference, measured, valid: measured !== null,
        kp: 0.002, ki: 0.01, kd: 0.0001, duty: Math.min(1, Math.abs(reference) / 330) }];
    })) }, performance.now());
    const phase = ms / 1300;
    const yaw = (100 * Math.sin(phase)).toFixed(1);
    const distance = (65 + 38 * Math.cos(phase)).toFixed(1);
    consume(`sensor t=${ms} yaw=${yaw} front=${distance}`);
  };
  render();
  demoTimer = setInterval(render, 200);
}

connect.addEventListener("click", useEsp32 ? connectEsp32 : connectSerial);
if (useEsp32) {
  connect.textContent = "Conectar Wi-Fi";
  wifi.hidden = true;
}
wifi.addEventListener("click", () => {
  window.open(directWifiUrl, "_blank", "noopener,noreferrer");
  setStatus("Conéctate a la red Wi-Fi del carrito y abre 192.168.4.1", "waiting");
});
demo.addEventListener("click", startDemo);
disconnect.addEventListener("click", async () => {
  if (reader) {
    stopped = true;
    setMode("closing");
    clearTimeout(staleTimer);
    setStatus("Cerrando puerto serial", "waiting");
    try { await reader.cancel(); } catch { /* The reader may already have ended. */ }
    return;
  }
  wireless?.stop();
  wireless = null;
  clearInterval(demoTimer);
  demoTimer = null;
  clearReadings();
  clearSensors();
  setMode("idle");
  setStatus("Sin conexión");
});

setMode("idle");
clearReadings();
clearSensors();
setStatus("Sin conexión");
renderDiagnosticEvent();
renderDiagnostics();
