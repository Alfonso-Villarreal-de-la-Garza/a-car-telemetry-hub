import { channels, countsPerTurn, lineReader, parseControlFrame, parseFrame, parsePidFrame, parseSensorFrame, rpmBetween, SerialCapture } from "./telemetry.js";
import { mountPidView, updatePidView, clearPidView } from "./pid.js";
import { directWifiUrl, parseWirelessSnapshot, startWirelessTelemetry, wirelessManualCaption } from "./wireless.js";
import { DiagnosticHistory, diagnosticCaption, diagnosticWheelNames, parseDiagnostic, parseDiagnosticFrame } from "./diagnostics.js";
import { createViewReference, PRESENTATION_MAX_AGE_MS, presentationAge, rawHeadingToView, rawToView } from "./waypoints.js";
import { ImuTracker, parseImuFrame } from "./imu.js";
import { ESP_NOW_SERIAL_LINE_BYTES, parseEspNowEnvelope, startEspNowTelemetry } from "./espnow.js";
import { LidarTracker, LidarCommandGate, mountLidarView } from "./lidar.js";
import { EspNowLidarReceiver, WirelessLidarControl } from "./espnow-lidar.js";
import { mountMappingView } from "./mapping-ui.js";
import { RemoteCommandClient, REMOTE_OP } from "./remote-control.js";
import { AutonomyRun, mountAutonomyView } from "./autonomy-ui.js";
import { mountRouteViewer } from "./route-viewer.js";

const pidView = mountPidView(document.getElementById("pid-view"), { onApplyGains: applyPidGains });
const waypointEditor = mountRouteViewer(document.getElementById("waypoint-editor"));
const mappingView = mountMappingView(document.getElementById("mapping-panel"));
function showView() {
  const selected = location.hash === "#pid" ? "pid" : location.hash === "#lidar" ? "lidar" : ["#navigation", "#sensors"].includes(location.hash) ? "navigation" : "odometry";
  for (const view of ["odometry", "navigation", "lidar", "pid"]) {
    document.getElementById(`${view}-view`).hidden = view !== selected;
    document.getElementById(`${view}-tab`).setAttribute("aria-selected", String(view === selected));
  }
  document.getElementById("more-menu").open = false;
}
document.getElementById("pid-tab").addEventListener("click", () => { location.hash = "pid"; });
document.getElementById("navigation-tab").addEventListener("click", () => { location.hash = "navigation"; });
document.getElementById("lidar-tab").addEventListener("click", () => { location.hash = "lidar"; });
document.getElementById("odometry-tab").addEventListener("click", () => { location.hash = "odometry"; });
window.addEventListener("hashchange", showView);
showView();

const byId = (id) => document.getElementById(id);
const connect = byId("connect");
const disconnect = byId("disconnect");
const captureSave = byId("capture-save");
const serialCapture = new SerialCapture();
const demo = byId("demo");
const wifi = byId("wifi");
const status = byId("status");
const zeroReferenceButton = byId("zero-reference");
const zeroReferenceHint = "Cero de vista de esta sesión: giro, posición y vueltas. Las rutas conservan sus coordenadas del STM32.";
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
let usbBridge = null;
let serialBridgeActive = false, serialDataAgeMs = 0;
let serialPort = null, serialConnectionToken = 0, lidarWriting = false;
let lidarWrites = Promise.resolve(), lidarCommandMessage = "";
const lidar = new LidarTracker(), lidarGate = new LidarCommandGate();
const lidarView = mountLidarView(byId("lidar-live-view"));
let demoTimer = null;
let stopped = false;
let staleTimer = null;
let sensorTimer = null;
let imuTimer = null, legacyImuTimer = null;
let currentFront = "na", legacyHeading = null;
const imu = new ImuTracker();
let imuPresentation = null;
let controlExpected = false;
let pendingControlFrame = null;
let lastControl = null;
let lastWheelSnapshot = null, wheelReference = null;
let speedPresentation = null;
const wheelReferenceMaxAgeMs = 500;
const sequenceNewer = (value, before) => value !== before && ((value - before) >>> 0) < 0x80000000;
let pidTimer = null;
// Visual continuity tolerates normal radio/USB jitter; command safety stays 600 ms.
const PID_PRESENTATION_LIVE_MS = 1500;
let pidPresentation = null, pidSourceTime = null, pidBinding = null;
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
let remoteQueued = 0;
let wirelessCaptionState = null;
const remoteClient = new RemoteCommandClient({ write: writeRemoteCommand, clock: () => performance.now(),
  onChange: renderRemoteControls, setTimeoutImpl: setTimeout, clearTimeoutImpl: clearTimeout });
const wirelessLidar = new WirelessLidarControl(remoteClient, { onChange: renderLidar, clock: () => performance.now(),
  setTimeoutImpl: setTimeout, clearTimeoutImpl: clearTimeout });
const lidarRadio = new EspNowLidarReceiver({
  clock: () => performance.now(),
  onStatus(record, ageMs) { wirelessLidar.acceptStatus(record, ageMs); renderLidar(); },
  onScan(parts, poseWitnesses, ageMs) {
    if (mode !== "serial" || !serialBridgeActive) return;
    const now = performance.now();
    for (const part of parts) {
      const result = lidar.accept(part, now, { ageMs });
      if (result.kind === "scan") mappingView.acceptScan(result.scan, now, {
        ageMs: now - lidar.receivedAt, source: "espnow", poseWitnesses,
      });
    }
    renderLidar();
  },
  onReset() { clearLidar(false); },
});
const autonomyRun = new AutonomyRun(remoteClient, { clock: () => performance.now(), onChange: renderRemoteControls,
  setIntervalImpl: setInterval, clearIntervalImpl: clearInterval });
const autonomyView = mountAutonomyView(pidView?.autonomyContainer, { run: autonomyRun,
  calibrate: () => sendRemoteConfiguration(REMOTE_OP.IMU_CALIBRATE, "Calibración aceptada: conserva el carrito inmóvil y espera el estado de la IMU."),
  zero: () => sendRemoteConfiguration(REMOTE_OP.NAV_ZERO, "Cero de posición fusionada y giro aceptado; las cuentas originales de los encoders se conservan. Espera la nueva referencia."),
  download: downloadAutonomyEvidence });

function renderRemoteControls() {
  renderPidPresentation();
  pidView?.setRemoteState?.({ problem: remoteClient.problem({ disarmed: true }), pending: remoteClient.busy,
    allowWait: remoteClient.configurationMayWait() });
  autonomyView?.render();
  if (/^(?:ESP-NOW · USB · último estado recibido|Wi-Fi ·)/.test(status.textContent)) renderVehicleWirelessCaption();
}

function renderVehicleWirelessCaption(manual = null, source = null, ageMs = 0) {
  const now = performance.now();
  if (manual) wirelessCaptionState = { manual, source, receivedAt: now - Math.max(0, ageMs) };
  const saved = wirelessCaptionState;
  if (!saved || (mode !== "esp32" && !(mode === "serial" && serialBridgeActive))) return;
  const manualFresh = now >= saved.receivedAt && now - saved.receivedAt < 1000;
  const control = diagnosticControlIsFresh(now) ? lastControl : null;
  const activeNavigation = autonomyRun.fresh(now) && autonomyRun.record.state === 1;
  let caption = wirelessManualCaption(saved.manual);
  if (control?.faults || control?.state === 3) caption = { text: `Wi-Fi · Falla de motores 0x${control.faults.toString(16).toUpperCase()} · ${saved.manual.connected ? "Xbox conectado" : "Xbox desconectado"}`, state: "error" };
  else if (manualFresh && (saved.manual.faults || saved.manual.stm_state === 4)) { /* Preserve the authoritative fault caption. */ }
  else if (activeNavigation || control?.state === 2) {
    const guard = !manualFresh ? " · estado del mando sin actualizar" : !saved.manual.connected
      ? " · supervisión Xbox perdida" : !saved.manual.ble_guard ? " · Xbox sin supervisión" : saved.manual.ack_age > 300 ? " · sin respuesta reciente del STM32" : "";
    caption = { text: `Wi-Fi · ${activeNavigation ? "Navegación autónoma activa" : "Motores activos · sin estado autónomo reciente"} · ${saved.manual.connected ? "Xbox conectado" : "Xbox desconectado"}${guard}`, state: guard ? "waiting" : "live" };
  } else if (!manualFresh) caption = { text: "Wi-Fi · sin datos recientes del carrito", state: "waiting" };
  setStatus(saved.source === "espnow" ? caption.text.replace(/^Wi-Fi/, "ESP-NOW · USB · último estado recibido") : caption.text, caption.state);
}

async function applyPidGains(wheel, gains) {
  return remoteClient.requestConfiguration(REMOTE_OP.PID, { wheel: channels.indexOf(wheel), gains });
}

async function sendRemoteConfiguration(op, notice) {
  await remoteClient.requestConfiguration(op);
  autonomyRun.notice = notice; renderRemoteControls();
}

function downloadAutonomyEvidence(csv) {
  const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = "A-CAR_autonomy_1m.csv";
  document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderSerialCapture() {
  const capture = serialCapture.snapshot();
  captureSave.disabled = capture.lines === 0;
  captureSave.textContent = capture.truncated ? "Guardar captura de prueba (límite)" : "Guardar captura de prueba";
  captureSave.title = `${capture.lines} líneas · ${(capture.bytes / 1048576).toFixed(2)} MiB · ${capture.state === "recording" ? "capturando USB" : capture.truncated ? "captura detenida por límite" : "captura conservada"}. Límite: 32 MiB o 250000 líneas. Finales LF; no es una copia exacta de bytes. Una conexión USB nueva inicia otra captura.`;
  Object.assign(captureSave.dataset, { captureState: capture.state, captureBytes: String(capture.bytes),
    captureLines: String(capture.lines), captureTruncated: String(capture.truncated) });
}

function downloadSerialCapture() {
  if (!serialCapture.lines) return;
  const url = URL.createObjectURL(new Blob([serialCapture.log()], { type: "text/plain;charset=utf-8" }));
  const anchor = document.createElement("a"); anchor.href = url; anchor.download = serialCapture.filename();
  document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  renderSerialCapture();
}
captureSave.addEventListener("click", downloadSerialCapture);
renderSerialCapture();

async function writeRemoteCommand(wire, command) {
  const boundPort = serialPort, token = serialConnectionToken;
  if (remoteQueued >= (command.op === REMOTE_OP.STOP ? 3 : 2)) throw new Error("Salida USB ocupada: parada por pérdida de supervisión.");
  remoteQueued++;
  const job = lidarWrites.catch(() => {}).then(async () => {
    if (mode !== "serial" || !serialBridgeActive || !boundPort?.writable || serialPort !== boundPort || token !== serialConnectionToken ||
        remoteClient.context?.carSession !== command.carSession || remoteClient.context?.bootId !== command.bootId ||
        (command.op !== REMOTE_OP.STOP && performance.now() - command.sentAt > 150))
      throw new Error("Cambió la conexión o la orden venció antes de enviarse.");
    const writer = boundPort.writable.getWriter();
    try { await writer.write(new TextEncoder().encode(wire)); } finally { writer.releaseLock(); }
  });
  lidarWrites = job;
  try { await job; } finally { remoteQueued--; }
}

document.addEventListener?.("visibilitychange", () => {
  const hidden = document.visibilityState !== "visible";
  autonomyRun.setHidden(hidden); wirelessLidar.setHidden(hidden);
});
window.addEventListener("pagehide", () => { autonomyRun.setHidden(true); wirelessLidar.setHidden(true); });
setInterval(renderRemoteControls, 100);

function renderLidar() {
  const now = performance.now(), view = lidar.view(now);
  const range = Number(byId("lidar-range").value) || 12;
  lidarView.render(view, range);
  const direct = mode === "serial" && !serialBridgeActive && serialPort !== null;
  const radio = mode === "serial" && serialBridgeActive && serialPort !== null;
  const ready = radio ? wirelessLidar.canStart() : direct && lidarGate.ready(now) && !lidarWriting;
  const canStop = radio ? wirelessLidar.canStop() : direct && lidarGate.canStop(now) && !lidarWriting;
  const mappingProfile = lidarGate.target === "autonomous-lidar";
  byId("lidar-start").disabled = !ready; byId("lidar-stop").disabled = !canStop;
  byId("lidar-start").textContent = radio ? "Escanear inalámbrico" : "Escanear 60 s";
  byId("lidar-command-status").textContent = radio ? wirelessLidar.notice || (wirelessLidar.statusFresh()
    ? ready ? "LiDAR por ESP-NOW · inicia detenido y conduce despacio para mapear"
      : "LiDAR por ESP-NOW · estado reciente; para iniciar, detén y desarma el carrito"
    : "Esperando capacidad y estado LiDAR recientes del carrito") : lidarCommandMessage || (mappingProfile
    ? ready ? "LiDAR por ST-LINK · inicio en reposo · mapeo lento con poses sincronizadas"
      : "LiDAR por ST-LINK · detén y desarma el carrito para iniciar otro escaneo"
    : ready ? "Escaneo USB · motores bloqueados"
      : "LiDAR requiere USB ST-LINK y firmware compatible");
  byId("lidar-live-status").textContent = view.scan
    ? `${view.scan.distances.filter(value => value > 0).length}/180 sectores · ${view.scan.distances.filter(value => value > range * 4000).length} fuera de radio · secuencia ${view.scan.seq} · recepción ${view.ageMs < 1000 ? "<1" : Math.floor(view.ageMs / 1000)} s · marco LiDAR`
    : "Marco del sensor · montaje angular sin calibrar · sin puntos recientes";
  mappingView.render(now);
}

function clearLidar(resetRadio = true) {
  lidar.disconnect(); lidarGate.disconnect(); if (resetRadio) lidarRadio?.disconnect(); wirelessLidar?.disconnect();
  mappingView.disconnect(); lidarCommandMessage = ""; renderLidar();
}

// The map receives the original source-aged P1 sample, never a refreshed copy
// of a held display value. Its own 500 ms gate governs integration/comparison.
function updateMappingPose(now = performance.now()) {
  const sample = waypointEditor.getDisplayedReferenceSample?.(now);
  mappingView.setPose(sample?.pose ?? null, now, {
    ageMs: sample?.ageMs ?? 0, source: sample?.source ?? telemetrySource() ?? "usb",
  });
}

async function sendLidarCommand(operation) {
  if (mode === "serial" && serialBridgeActive) {
    try { await (operation === "live" ? wirelessLidar.start() : wirelessLidar.stop()); }
    catch (error) { wirelessLidar.notice = error.message; }
    finally { renderLidar(); }
    return;
  }
  const boundPort = serialPort, token = serialConnectionToken;
  const job = lidarWrites.catch(() => {}).then(async () => {
    const command = lidarGate.command(operation, performance.now());
    if (mode !== "serial" || serialBridgeActive || !boundPort || boundPort !== serialPort || token !== serialConnectionToken || !command || !boundPort.writable)
      throw new Error("Espera ST-LINK y una identidad LiDAR reciente; para iniciar, detén y desarma el carrito.");
    lidarWriting = true; renderLidar();
    const writer = boundPort.writable.getWriter();
    try { await writer.write(new TextEncoder().encode(command)); }
    finally { writer.releaseLock(); lidarWriting = false; }
    if (boundPort === serialPort && token === serialConnectionToken) lidarCommandMessage = operation === "live"
      ? "Solicitud enviada · escaneo limitado a 60 s" : "Solicitud de parada enviada";
  });
  lidarWrites = job;
  try { await job; } catch (error) { lidarCommandMessage = error.message; }
  finally { lidarWriting = false; renderLidar(); }
}

byId("lidar-start").addEventListener("click", () => sendLidarCommand("live"));
byId("lidar-stop").addEventListener("click", () => sendLidarCommand("stop"));
byId("lidar-range").addEventListener("change", renderLidar);
setInterval(renderLidar, 250);
renderLidar();

function diagnosticIsFresh(now = performance.now()) {
  return (mode === "serial" || mode === "esp32") && diagnosticHistory.current !== null &&
    diagnosticReceivedAt !== null &&
    now - diagnosticReceivedAt + (diagnosticHistory.current.age_ms ?? 0) < (serialBridgeActive ? 1000 : 2000);
}

function diagnosticControlIsFresh(now = performance.now()) {
  return (mode === "serial" || mode === "esp32") && lastControl !== null &&
    diagnosticTelemetryAt !== null && now - diagnosticTelemetryAt < (serialBridgeActive ? 1000 : 2000);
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
    option.textContent = `${entry.transport === "usb" ? "USB" : entry.transport === "espnow" ? "ESP-NOW · USB" : "Wi-Fi"} · arranque ${entry.boot_id} · incidente ${entry.event_seq}`;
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
  const transport = mode === "serial" ? serialBridgeActive ? "ESP-NOW · USB" : "USB ST-LINK" : mode === "esp32"
    ? diagnosticTransport === "websocket" ? "Wi-Fi · WebSocket" : "Wi-Fi · HTTP" : mode === "demo" ? "Demostración" : "Sin conexión";
  byId("diagnostic-transport").textContent = transport;
  byId("diagnostic-freshness").textContent = fresh ? "Diagnóstico reciente" : current ? "Diagnóstico guardado · sin actualización reciente" : "Aún no recibido";
  byId("diagnostic-current-state").textContent = controlFresh
    ? `${["Desarmado", "Preparando controladores", "Motores activos", "Falla de motores"][lastControl.state]} · ${diagnosticHex(lastControl.faults)}`
    : "Sin telemetría reciente del control";
  byId("diagnostic-current-boot").textContent = current
    ? `STM32 ${current.boot_id || "sin identificación"}${(mode === "esp32" || serialBridgeActive) && diagnosticBoot?.esp_session ? ` · ESP32 ${diagnosticBoot.esp_session}` : ""}` : "—";
  byId("diagnostic-reset-flags").textContent = current ? diagnosticHex(current.reset_flags) : "—";
  byId("diagnostic-live-drivers").textContent = fresh ? diagnosticWheels(current.live_drivers) : "— · sin dato reciente";
  byId("diagnostic-current-valid").textContent = fresh ? current.current_valid === 15 ? "Cuatro lecturas válidas" : `Sin lectura: ${diagnosticWheels(15 ^ current.current_valid)}` : "— · sin dato reciente";
  byId("diagnostic-recovery").textContent = fresh
    ? current.recovery_ready ? "Condiciones cumplidas; requiere confirmación desde el mando y después otra habilitación" : "Condiciones no confirmadas"
    : "No se puede determinar sin datos recientes";
  byId("diagnostic-network").textContent = (mode === "esp32" || serialBridgeActive) && diagnosticNetwork
    ? `${diagnosticNetwork.mode ?? "Wi-Fi"} · ${diagnosticNetwork.ip ?? "IP desconocida"} · ${diagnosticNetwork.stations ?? "—"} clientes · último motivo de desconexión: ${diagnosticNetwork.disconnect_reason ?? "—"}` : "—";
  byId("diagnostic-network-runtime").textContent = (mode === "esp32" || serialBridgeActive) && diagnosticNetwork
    ? `Memoria libre: ${diagnosticNetwork.heap ?? "—"} bytes · margen de pila HTTP/publicador: ${diagnosticNetwork.http_stack_hwm_bytes ?? "—"}/${diagnosticNetwork.publisher_stack_hwm_bytes ?? "—"} bytes · SDK ${diagnosticNetwork.sdk_version ?? "—"} · coexistencia por software: ${diagnosticNetwork.software_coexistence === undefined ? "desconocida" : diagnosticNetwork.software_coexistence ? "activa" : "inactiva"}` : "—";
  byId("diagnostic-export").disabled = !current && diagnosticHistory.entries.length === 0;
}

function consumeDiagnostic(record, source, boot = null, deliveryAgeMs = 0) {
  const parsed = parseDiagnostic(record);
  if (!parsed) return;
  if (wheelReference && parsed.boot_id && parsed.boot_id !== wheelReference.boot_id) resetLocalReferences();
  diagnosticHistory.accept(parsed, source);
  diagnosticReceivedAt = performance.now() - deliveryAgeMs;
  diagnosticObservedAt = new Date().toISOString();
  if (source === "wifi" || source === "espnow") diagnosticBoot = readBoot(boot);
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
      network: mode === "esp32" || serialBridgeActive ? diagnosticNetwork : null,
      boot: mode === "esp32" || serialBridgeActive ? diagnosticBoot : null },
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

function estimateVehicleSpeed(control, diameter) {
  // Undo the reported encoder sign, then apply STM32's physical forward signs.
  const forwardSigns = [-1, 1, -1, 1];
  return channels.reduce((sum, channel, index) => sum +
    control.readings[channel].rpm * control.readings[channel].sign * forwardSigns[index], 0) / 4 * Math.PI * diameter / 60;
}
const poseEpoch = pose => pose ? [pose.boot_id, pose.frame_seq, pose.wheel_diameter_um, pose.track_um].join(":") : null;

function readImuPresentation(now) {
  const view = imu.view(now);
  if (imuPresentation && 500 + now - imuPresentation.expiresAt >= PRESENTATION_MAX_AGE_MS) imuPresentation = null;
  return !view.valid && imuPresentation
    ? { ...view, headingError: imuPresentation.headingError, held: true,
      age_ms: 500 + now - imuPresentation.expiresAt,
      status: `Último giro IMU · edad ${presentationAge(500 + now - imuPresentation.expiresAt)}` }
    : view.valid ? { ...view, status: `Último giro IMU · edad ${presentationAge(view.age_ms)}` }
      : imu.headingPresentation(now)?.age_ms >= PRESENTATION_MAX_AGE_MS
        ? { ...view, status: "Sin actualización de la IMU" } : view;
}

function renderOdometry() {
  const now = performance.now(), real = mode === "serial" || mode === "esp32";
  const presentation = real ? waypointEditor.getPosePresentation?.() : null;
  const candidate = presentation?.pose;
  const pose = candidate?.valid === 1 && [candidate.x_mm, candidate.y_mm, candidate.heading_mdeg].every(Number.isFinite) ? candidate : null;
  const point = pose ? rawToView({ x: pose.x_mm / 1000, y: pose.y_mm / 1000 }, wheelReference?.pose_origin) : null;
  const headingPresentation = real ? readImuPresentation(now) : null;
  const angle = headingPresentation?.headingError ?? null;
  byId("odometry-x").textContent = point ? `${decimal.format(point.x)} m` : "—";
  byId("odometry-y").textContent = point ? `${decimal.format(point.y)} m` : "—";
  byId("odometry-heading").textContent = angle === null ? "—" : `${heading.format(angle)}°`;
  byId("odometry-heading").title = "Giro relativo de la IMU · 0° es el origen elegido · derecha positiva, igual que Navegación";
  const body = byId("odometry-car");
  body.toggleAttribute("hidden", angle === null);
  body.dataset.state = angle === null ? "waiting" : headingPresentation.held ? "stale" : "live";
  byId("odometry-heading").dataset.state = body.dataset.state;
  for (const id of ["odometry-x", "odometry-y"]) byId(id).dataset.state = pose ? presentation.fresh ? "live" : "stale" : "waiting";
  body.style.transform = angle === null ? "" : `rotate(${angle}deg)`;
  const freshWheels = real && lastWheelSnapshot && lastControl?.valid === 15 &&
    now >= lastWheelSnapshot.receivedAt && now - lastWheelSnapshot.receivedAt < wheelReferenceMaxAgeMs &&
    channels.every(channel => Number.isFinite(lastControl.readings[channel].rpm));
  const currentPose = real ? waypointEditor.getCurrentRawPose?.() : null;
  const diameter = currentPose ? currentPose.wheel_diameter_um / 1000000 : 0.068;
  const currentVelocity = freshWheels ? estimateVehicleSpeed(lastControl, diameter) : null;
  if (speedPresentation && now - speedPresentation.receivedAt >= PRESENTATION_MAX_AGE_MS) speedPresentation = null;
  if (speedPresentation && pose && speedPresentation.poseEpoch !== poseEpoch(pose)) {
    if (currentVelocity !== null) speedPresentation = { ...speedPresentation, velocity: currentVelocity, poseEpoch: poseEpoch(pose) };
    else speedPresentation = null;
  }
  if (currentVelocity !== null && speedPresentation?.time === lastWheelSnapshot.frame.time) speedPresentation.velocity = currentVelocity;
  const velocity = currentVelocity ?? (real ? speedPresentation?.velocity ?? null : null);
  const heldSpeed = currentVelocity === null && velocity !== null;
  byId("odometry-speed").textContent = velocity === null ? "—" : `${decimal.format(velocity)} m/s`;
  byId("odometry-speed").dataset.state = velocity === null ? "waiting" : heldSpeed ? "stale" : "live";
  byId("odometry-speed").title = "Velocidad longitudinal estimada con cuatro encoders; no mide deslizamiento sobre el piso";
  const control = diagnosticControlIsFresh(now)
    ? ["Desarmado", "Preparando controladores", "Motores activos", "Falla de motores"][lastControl.state] : "sin estado de control reciente";
  const caption = byId("odometry-status");
  caption.textContent = pose
    ? `Última posición P1${wheelReference?.pose_origin ? " · vista relativa" : ""} · edad ${presentationAge(presentation.ageMs)} · ${control}`
    : mode === "demo" ? "Demostración · sin pose P1 simulada" : `Sin actualización de posición · ${control}`;
  if (angle !== null) caption.textContent += ` · Giro IMU · edad ${presentationAge(headingPresentation.age_ms)}`;
  if (velocity !== null) caption.textContent += ` · Última velocidad · edad ${presentationAge(now - (heldSpeed ? speedPresentation.receivedAt : lastWheelSnapshot.receivedAt))}`;
  caption.dataset.state = pose && presentation.fresh ? "live" : "waiting";
}
setInterval(renderCurrentSensors, 100);

function renderSensors(frame) {
  const error = frame?.headingError;
  const shownError = error == null ? null : Math.round(error * 10) / 10;
  car.toggleAttribute("hidden", shownError === null);
  car.dataset.state = shownError === null ? "waiting" : frame?.held ? "stale" : "live";
  imuHeadingError.dataset.state = car.dataset.state;
  car.style.setProperty("--heading-error", `${shownError ?? 0}deg`);
  imuHeadingError.textContent = shownError === null ? "—" : `${heading.format(shownError)}°`;
  imuDirection.textContent = shownError === null ? "Sin rumbo"
    : shownError === 0 ? "Alineado" : Math.abs(shownError) === 180 ? "Opuesto"
    : shownError > 0 ? "Derecha" : "Izquierda";
  const front = frame?.front;
  ultrasonicCone.classList.toggle("has-echo", typeof front === "number");
  ultrasonic.textContent = typeof front === "number" ? `${decimal.format(front)} cm`
    : front === "noecho" ? "Sin eco" : "—";
  sensorStatus.textContent = frame?.status ?? (frame
    ? (mode === "demo" ? "Datos simulados" : "Telemetría del vehículo")
    : "En espera de datos de sensores");
}

function renderCurrentSensors() {
  const now = performance.now();
  const view = imu.authoritative ? readImuPresentation(now) : {
    headingError: legacyHeading,
    status: legacyHeading === null ? "En espera de la IMU" : mode === "demo" ? "Datos simulados" : "Giro relativo de la IMU · formato anterior",
  };
  renderSensors({ ...view, front: currentFront });
  updateZeroReferenceButton();
  renderOdometry();
}

function clearSensors() {
  clearTimeout(sensorTimer);
  currentFront = "na";
  renderCurrentSensors();
}

function clearAllSensors() {
  clearTimeout(imuTimer); clearTimeout(legacyImuTimer);
  imu.disconnect(); imuPresentation = null; legacyHeading = null;
  clearSensors();
}

function consumeImu(value, deliveryAgeMs = 0, envelope = false, source = "wifi") {
  const now = performance.now();
  const result = envelope ? imu.acceptEnvelope(value, now, { deliveryAgeMs, source }) : imu.accept(value, now);
  if (result.kind === "replay") return;
  if (result.kind === "invalid") { imuPresentation = null; renderCurrentSensors(); return; }
  checkReferenceEpoch();
  const observation = imu.observation;
  // Only an accepted, calibrated heading may survive observer expiry.
  // Uncalibrated/invalid flags and a different source/reference erase it.
  if (observation?.flags !== 31 || (imuPresentation &&
      (imuPresentation.source !== imu.source || imuPresentation.boot_id !== observation.boot_id ||
       imuPresentation.origin_seq !== observation.origin_seq))) imuPresentation = null;
  const acceptedHeading = result.kind !== "same" || imuPresentation ? imu.headingPresentation(now) : null;
  if (acceptedHeading && acceptedHeading.age_ms < PRESENTATION_MAX_AGE_MS) imuPresentation = { headingError: acceptedHeading.headingError,
    expiresAt: imu.expiresAt, source: imu.source, boot_id: observation.boot_id, origin_seq: observation.origin_seq };
  else if (imuPresentation) imuPresentation.expiresAt = Math.min(imuPresentation.expiresAt, imu.expiresAt);
  if (imu.authoritative) { clearTimeout(legacyImuTimer); legacyHeading = null; }
  clearTimeout(imuTimer);
  renderCurrentSensors();
  if (imu.fresh(now)) imuTimer = setTimeout(renderCurrentSensors, Math.max(0, imu.expiresAt - now));
}

function setStatus(message, state = "idle") {
  status.textContent = message;
  status.dataset.state = state;
}

function setMode(next) {
  if (next !== mode) {
    resetPidPresentation();
    autonomyRun.disconnect(); remoteClient.setContext(null);
    wirelessCaptionState = null;
    clearLidar();
    diagnosticReceivedAt = null;
    waypointEditor.onSourceDisconnect();
    resetLocalReferences(); lastWheelSnapshot = null;
    clearAllSensors();
    serialBridgeActive = false; serialDataAgeMs = 0;
  }
  mode = next;
  diagnosticTransport = mode === "serial" ? "usb" : mode === "esp32" ? "polling" : mode === "demo" ? "demo" : "none";
  connect.disabled = mode !== "idle";
  demo.disabled = mode !== "idle";
  wifi.disabled = mode !== "idle";
  disconnect.disabled = mode === "idle" || mode === "opening" || mode === "closing";
  renderDiagnostics();
  updateZeroReferenceButton();
  renderOdometry();
  renderLidar();
}

function wheelSignature(control) {
  return channels.map(channel => `${control.readings[channel].countsPerTurn}:${control.readings[channel].sign}`).join("|");
}

function displayedCount(raw, channel) {
  const count = raw - (wheelReference?.counts[channel] ?? 0);
  return Number.isSafeInteger(count) ? count : null;
}

function renderWheelPositions() {
  if (!lastWheelSnapshot || !lastControl) return;
  for (const channel of channels) {
    const count = displayedCount(lastWheelSnapshot.frame.readings[channel].counts, channel);
    const reading = lastWheelSnapshot.control.readings[channel];
    displays[channel].counts.textContent = count === null ? "—" : integer.format(count);
    displays[channel].turns.textContent = count === null ? "—" : decimal.format(count * reading.sign / reading.countsPerTurn || 0);
  }
}

function resetLocalReferences() {
  wheelReference = null; imu.resetReference(); imuPresentation = null; speedPresentation = null;
  waypointEditor.resetReference?.();
  renderWheelPositions();
  renderCurrentSensors();
}

function telemetrySource() {
  return mode === "serial" ? serialBridgeActive ? "espnow" : "usb" : mode === "esp32" ? "wifi" : null;
}

function associateWheelEpoch(now = performance.now()) {
  const sample = waypointEditor.getDisplayedReferenceSample?.(now), wheel = lastWheelSnapshot;
  if (!sample || !wheel || sample.source !== wheel.source || wheel.boot_id !== null || wheel.frame_seq !== null ||
      !Number.isFinite(now - wheel.receivedAt) || now - wheel.receivedAt < 0 || now - wheel.receivedAt >= PRESENTATION_MAX_AGE_MS) return;
  Object.assign(wheel, { boot_id: sample.pose.boot_id, frame_seq: sample.pose.frame_seq,
    wheel_diameter_um: sample.pose.wheel_diameter_um, track_um: sample.pose.track_um });
}

function checkReferenceEpoch() {
  if (!wheelReference) return;
  const pose = waypointEditor.getDisplayedReferenceSample?.()?.pose, observation = imu.observation;
  if (wheelReference.mode !== mode || wheelReference.imu_source !== imu.source ||
      (pose && (pose.boot_id !== wheelReference.boot_id || pose.frame_seq !== wheelReference.frame_seq ||
      pose.wheel_diameter_um !== wheelReference.wheel_diameter_um || pose.track_um !== wheelReference.track_um)) ||
      (observation && (observation.boot_id !== wheelReference.boot_id || observation.origin_seq !== wheelReference.imu_origin_seq))) {
    resetLocalReferences();
  }
}

function prepareLocalReference(now = performance.now()) {
  const fail = problem => ({ ok: false, problem });
  const source = telemetrySource(), wheel = lastWheelSnapshot, control = wheel?.control;
  if (!source) return fail("Conecta datos reales del carrito.");
  const age = wheel ? now - wheel.receivedAt : NaN;
  if ((waypointEditor.getRouteSnapshot?.()?.count ?? 0) > 0)
    return fail("La ruta del Xbox conserva su referencia. Vacíala con View + X y calibra con Menu antes de usar Reset.");
  if (control && control.state !== 0 || autonomyRun.record?.state === 1)
    return fail("Detén y desarma el carrito antes de usar Reset.");
  if (!wheel || !control || wheel.source !== source || !Number.isFinite(age) || age < 0 || age >= PRESENTATION_MAX_AGE_MS ||
      !lastControl || lastControl !== control || previous?.time !== control.time ||
      !Number.isInteger(control.time) || wheel.frame.time !== control.time || control.valid !== 15 ||
      !channels.every(channel => Number.isSafeInteger(wheel.frame.readings[channel].counts) && Number.isFinite(control.readings[channel].rpm)))
    return fail("Espera las cuatro lecturas mostradas de menos de cinco segundos.");
  const map = waypointEditor.prepareDisplayedReferenceZero?.(now);
  if (!map?.ok) return fail(map?.message || "Espera posición mostrada y alinea el origen de la ruta.");
  const heading = imu.prepareDisplayedReferenceZero(now, PRESENTATION_MAX_AGE_MS);
  if (!heading.ok || !Number.isFinite(readImuPresentation(now).headingError))
    return fail("Espera una IMU calibrada y mostrada de menos de cinco segundos.");
  const pose = map.pose;
  if (map.source !== source || heading.source !== source || pose.boot_id !== heading.record.boot_id ||
      pose.boot_id !== wheel.boot_id || pose.frame_seq !== wheel.frame_seq ||
      pose.wheel_diameter_um !== wheel.wheel_diameter_um || pose.track_um !== wheel.track_um)
    return fail("Las lecturas pertenecen a referencias distintas; espera datos compatibles del carrito.");
  return { ok: true, wheel, control, pose, heading, map, source };
}

function referenceProblem(now = performance.now()) { const plan = prepareLocalReference(now); return plan.ok ? null : plan.problem; }

function updateZeroReferenceButton() {
  const problem = referenceProblem();
  zeroReferenceButton.disabled = problem !== null;
  zeroReferenceButton.title = `${zeroReferenceHint}${problem ? ` ${problem}` : ""}`;
}

function zeroReferences() {
  const now = performance.now(), plan = prepareLocalReference(now);
  if (!plan.ok) { setStatus(plan.problem, "waiting"); return false; }
  const { pose, wheel, control, heading, map } = plan;
  if (lastWheelSnapshot !== wheel || !heading.ready() || !map.ready() || !heading.commit()) {
    setStatus("Las lecturas cambiaron; vuelve a pulsar Reset.", "waiting"); return false;
  }
  let result;
  try { result = map.commit(); } catch (error) { result = { ok: false, message: error.message }; }
  if (!result?.ok) { map.rollback?.(); heading.rollback(); setStatus(result?.message || "No se pudo fijar el cero de vista.", "waiting"); return false; }
  imuPresentation = { headingError: 0, expiresAt: heading.expiresAt, source: heading.source,
    boot_id: heading.record.boot_id, origin_seq: heading.record.origin_seq };
  wheelReference = { mode, boot_id: pose.boot_id, frame_seq: pose.frame_seq,
    pose_origin: createViewReference(pose),
    wheel_diameter_um: pose.wheel_diameter_um, track_um: pose.track_um,
    imu_origin_seq: heading.record.origin_seq, imu_source: heading.source, signature: wheelSignature(control),
    counts: Object.fromEntries(channels.map(channel => [channel, wheel.frame.readings[channel].counts])) };
  map.render?.();
  mappingView.resetView();
  renderWheelPositions(); renderCurrentSensors();
  setStatus("Referencias locales en cero · RPM y rutas conservan sus datos originales", "live");
  return true;
}
zeroReferenceButton.addEventListener("click", zeroReferences);
setInterval(updateZeroReferenceButton, 100);

function resetPidPresentation() {
  clearTimeout(pidTimer); pidTimer = null;
  pidPresentation = null; pidSourceTime = null; pidBinding = null;
  clearPidView();
}

function bindPidIdentity(snapshot, source) {
  const binding = `${source}:${snapshot.session ?? 0}:${snapshot.boot?.stm_boot_id ?? 0}`;
  if (pidBinding !== null && binding !== pidBinding) resetPidPresentation();
  pidBinding = binding;
}

function renderPidPresentation() {
  if (!pidPresentation) return;
  const ageMs = performance.now() - pidPresentation.receivedAt;
  if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= PRESENTATION_MAX_AGE_MS) {
    clearTimeout(pidTimer); pidTimer = null;
    pidPresentation = null;
    // Keep pidSourceTime: repeating an expired source report cannot revive it.
    clearPidView();
    return;
  }
  pidView?.setPresentationState?.({ ageMs, held: ageMs >= PID_PRESENTATION_LIVE_MS });
}

function acceptPidPresentation(frame) {
  if (pidSourceTime === frame.time) return false;
  const receivedAt = performance.now() - serialDataAgeMs;
  if (pidSourceTime !== null && !sequenceNewer(frame.time, pidSourceTime)) resetPidPresentation();
  pidSourceTime = frame.time;
  pidPresentation = { receivedAt };
  updatePidView(frame, receivedAt);
  clearTimeout(pidTimer);
  pidTimer = setTimeout(renderPidPresentation, Math.max(0, PRESENTATION_MAX_AGE_MS - serialDataAgeMs));
  renderPidPresentation();
  return true;
}

function clearReadings({ holdPid = false } = {}) {
  // Wheel telemetry and navigation have independent freshness deadlines.
  // Explicit mode changes disconnect navigation; P1 expires itself at 500 ms.
  clearTimeout(staleTimer);
  previous = null;
  pendingControlFrame = null;
  lastControl = null;
  diagnosticTelemetryAt = null;
  if (holdPid) renderPidPresentation();
  else resetPidPresentation();
  for (const { speed, ...fields } of Object.values(displays)) {
    for (const field of Object.values(fields)) field.textContent = "—";
    speed.value = 0;
    speed.setAttribute("aria-valuetext", "Velocidad sin datos");
  }
  renderDiagnostics();
  updateZeroReferenceButton();
  renderOdometry();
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
  if (mode === "serial" && !serialBridgeActive) lidarGate.acceptControl(lastControl, performance.now());
  diagnosticTelemetryAt = performance.now() - serialDataAgeMs;
  if (wheelReference && wheelSignature(lastControl) !== wheelReference.signature) resetLocalReferences();
  if (lastWheelSnapshot && lastControl.time !== lastWheelSnapshot.frame.time &&
      !sequenceNewer(lastControl.time, lastWheelSnapshot.frame.time)) resetLocalReferences();
  const receivedAt = lastWheelSnapshot?.frame.time === lastControl.time ? lastWheelSnapshot.receivedAt : diagnosticTelemetryAt;
  const sameSample = lastWheelSnapshot?.frame.time === lastControl.time;
  const pose = waypointEditor.getCurrentRawPose?.();
  const epoch = sameSample ? lastWheelSnapshot : waypointEditor.getDisplayedReferenceSample?.();
  const metadata = sameSample ? epoch : epoch?.source === telemetrySource() ? epoch.pose : null;
  lastWheelSnapshot = { frame: pendingControlFrame, control: lastControl, receivedAt,
    source: telemetrySource(), boot_id: metadata?.boot_id ?? null, frame_seq: metadata?.frame_seq ?? null,
    wheel_diameter_um: metadata?.wheel_diameter_um ?? null, track_um: metadata?.track_um ?? null };
  if (frame.valid !== 15 || !channels.every(channel => Number.isFinite(frame.readings[channel].rpm))) speedPresentation = null;
  else if ((mode === "serial" || mode === "esp32") && (!sameSample || speedPresentation)) {
    // Keep the accepted snapshot's original source-aged timestamp even when
    // it already exceeds the display's 500 ms deadline on arrival.
    speedPresentation = { velocity: estimateVehicleSpeed(frame, pose ? pose.wheel_diameter_um / 1000000 : 0.068),
      time: lastControl.time, receivedAt, poseEpoch: poseEpoch(pose ?? waypointEditor.getPosePresentation?.()?.pose) };
  }
  renderWheelPositions();
  for (const channel of channels) {
    const reading = frame.readings[channel];
    renderSpeed(displays[channel], reading.rpm);
  }
  pendingControlFrame = null;
  const states = ["Desarmado", "Preparando drivers", "Motores activos", "Falla de motores"];
  const details = frame.faults ? ` · fallas 0x${frame.faults.toString(16).toUpperCase()}` : "";
  setStatus(`${states[frame.state]}${details}`, frame.state === 3 || frame.faults ? "error" : "live");
  renderDiagnostics();
  updateZeroReferenceButton();
  renderOdometry();
}

function consume(line) {
  if (line.startsWith("identity ") && mode === "serial" && !serialBridgeActive) {
    if (!lidarGate.acceptIdentity(line, performance.now())) { lidar.disconnect(); mappingView.pauseScanInput(); lidarCommandMessage = ""; }
    renderLidar(); return;
  }
  if (line.startsWith("@L1,") || line.startsWith("@L2,")) {
    if (mode === "serial" && !serialBridgeActive) {
      const now = performance.now(), result = lidar.accept(line, now);
      if (result.kind === "scan") mappingView.acceptScan(result.scan, now, { ageMs: now - lidar.receivedAt, source: "usb" });
      renderLidar();
    }
    return;
  }
  if (line.startsWith("lidar event=") && mode === "serial" && !serialBridgeActive) {
    if (/\bevent=scan_begin\b/.test(line)) lidarCommandMessage = lidarGate.target === "autonomous-lidar"
      ? "Escaneando por ST-LINK · el mapa descarta vueltas con movimiento excesivo"
      : "Escaneando por USB · motores bloqueados";
    else if (/\bevent=result\b/.test(line)) {
      const reason = /\breason=([a-z_]+)\b/.exec(line)?.[1];
      lidarCommandMessage = /\bscan_ok=1\b/.test(line) ? "Escaneo terminado · última lectura retenida 5 s" :
        reason === "user_stop" ? "LiDAR detenido" : `Diagnóstico finalizado: ${reason || "revisa el registro"}`;
    }
    renderLidar(); return;
  }
  if (line.startsWith("@I1,")) {
    if (mode === "serial" && !serialBridgeActive) {
      const record = parseImuFrame(line);
      if (record) bindPidIdentity({ boot: { stm_boot_id: record.boot_id } }, "usb");
    }
    consumeImu(line);
    return;
  }
  if (line.startsWith("@P1,")) {
    waypointEditor.acceptPose(line);
    updateMappingPose();
    associateWheelEpoch();
    checkReferenceEpoch(); updateZeroReferenceButton();
    renderOdometry();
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
    if (acceptPidPresentation(pid) && serialBridgeActive) {
      remoteClient.acceptPid(pid, serialDataAgeMs); autonomyRun.acceptPid(pid, serialDataAgeMs);
    }
    return;
  }
  const sensors = parseSensorFrame(line);
  if (sensors) {
    currentFront = sensors.front;
    clearTimeout(sensorTimer);
    if (mode !== "demo") sensorTimer = setTimeout(clearSensors, 2000);
    if (!imu.authoritative) {
      legacyHeading = sensors.headingError;
      clearTimeout(legacyImuTimer);
      if (mode !== "demo") legacyImuTimer = setTimeout(() => { legacyHeading = null; renderCurrentSensors(); }, 2000);
    }
    renderCurrentSensors();
    return;
  }
  const control = parseControlFrame(line);
  if (control) {
    consumeControl(control);
    return;
  }
  if (line.startsWith("control ")) { lidarGate.acceptControl(null, performance.now()); speedPresentation = null; renderOdometry(); return; }
  const frame = parseFrame(line);
  if (!frame) {
    if (/^(?:t=\d+ |LF=)/.test(line)) { speedPresentation = null; renderOdometry(); }
    return;
  }
  for (const channel of channels) {
    const reading = frame.readings[channel];
    const display = displays[channel];
    const rpm = controlExpected ? null : rpmBetween(previous, frame, channel);
    const count = displayedCount(reading.counts, channel);
    display.turns.textContent = controlExpected || count === null ? "—" : decimal.format(count / countsPerTurn);
    renderSpeed(display, rpm);
    display.counts.textContent = count === null ? "—" : integer.format(count);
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
    clearReadings({ holdPid: true });
    setStatus("Sin datos recientes", "waiting");
  }, Math.max(0, (serialBridgeActive ? 1000 : 2000) - serialDataAgeMs));
}

function snapshotCallbacks(source) {
  const bridge = source === "espnow";
  return {
    onRemoteContext(snapshot, timing) {
      bindPidIdentity(snapshot, source);
      const bootId = snapshot.boot?.stm_boot_id;
      const context = { source, connected: mode === "serial" && serialBridgeActive,
        carSession: snapshot.session, bootId, telemetrySequence: snapshot.sequence,
        receivedAt: timing.receivedAt, ageMs: timing.ageMs, control: parseControlFrame(snapshot.lines[1]), manual: snapshot.manual,
        firmwareVersion: snapshot.boot?.esp_version };
      remoteClient.setContext(context);
      lidarRadio.setContext(context);
      waypointEditor.acceptStatus?.(context, timing.ageMs ?? 0);
      renderRemoteControls();
    },
    onRemoteAck(wire, ageMs) { remoteClient.acceptAck(wire, ageMs); renderRemoteControls(); },
    onAutonomy(wire, ageMs) { autonomyRun.accept(wire, ageMs); waypointEditor.acceptAutonomy?.(wire, ageMs); renderVehicleWirelessCaption(); renderRemoteControls(); },
    onPath(wire, ageMs) { waypointEditor.acceptPath?.(wire, ageMs); renderRemoteControls(); },
    onRoute(value, ageMs, options) { waypointEditor.acceptRoute?.(value, ageMs, options); updateZeroReferenceButton(); },
    onSnapshot(snapshot, reset, timing = {}) {
      if (reset) {
        mappingView.disconnect();
        resetLocalReferences(); lastWheelSnapshot = null;
        clearReadings(); clearSensors();
      }
      bindPidIdentity(snapshot, source);
      serialDataAgeMs = bridge ? timing.ageMs : snapshot.ageMs ?? 0;
      try { snapshot.lines.forEach(consume); } finally { serialDataAgeMs = 0; }
      renderVehicleWirelessCaption(snapshot.manual, source, bridge ? timing.ageMs : snapshot.ageMs ?? 0);
      renderDiagnostics();
    },
    onWaiting(message) {
      clearReadings({ holdPid: true });
      if (!bridge) clearSensors();
      setStatus(message, "waiting");
    },
    onDiagnostic(record, boot, deliveryAgeMs = 0) { consumeDiagnostic(record, source, boot, deliveryAgeMs); },
    onNavigation(value, deliveryAgeMs) {
      waypointEditor.acceptNavigation(value, { source, deliveryAgeMs });
      updateMappingPose();
      associateWheelEpoch();
      checkReferenceEpoch(); updateZeroReferenceButton();
      renderOdometry();
    },
    onImu(value, deliveryAgeMs) { consumeImu(value, deliveryAgeMs, true, source); },
    onManual(manual, deliveryAgeMs) {
      renderVehicleWirelessCaption(manual, source, deliveryAgeMs);
    },
    onNetwork(value) { diagnosticNetwork = readNetwork(value); renderDiagnostics(); },
    onTransport(value) {
      if (bridge && !serialBridgeActive) {
        clearLidar();
        serialBridgeActive = true; controlExpected = true;
        resetLocalReferences(); lastWheelSnapshot = null;
        clearReadings(); clearAllSensors();
      }
      diagnosticTransport = value; renderDiagnostics();
    },
    onReset() {
      autonomyRun.disconnect(); remoteClient.setContext(null);
      lidarRadio.setContext(null);
      mappingView.disconnect();
      resetLocalReferences(); lastWheelSnapshot = null; clearReadings(); clearSensors();
      waypointEditor.onSourceDisconnect(); waypointEditor.clearPosePresentation?.(); renderOdometry();
      consumeImu(null, 0, true, source);
    },
  };
}

function createSerialReceiver() {
  usbBridge?.stop();
  usbBridge = startEspNowTelemetry(snapshotCallbacks("espnow"));
  return lineReader(line => {
    // Capture actual inbound serial lines before JSON/protocol acceptance.
    // Wi-Fi polling and generated demo frames never enter this receiver.
    if (mode === "serial") { serialCapture.appendLine(line); renderSerialCapture(); }
    if (line.trimStart().startsWith("{")) {
      const lidarResult = lidarRadio.acceptLine(line);
      if (lidarResult.kind !== "invalid") return;
      const result = usbBridge.acceptLine(line);
      if (result.kind === "waiting") {
        const envelope = parseEspNowEnvelope(line);
        if (envelope?.snapshot.lines !== undefined && !parseWirelessSnapshot(envelope.snapshot)) { speedPresentation = null; renderOdometry(); }
      }
      return;
    }
    if (!usbBridge.active && line.length <= 512) consume(line);
  }, { maxLineBytes: ESP_NOW_SERIAL_LINE_BYTES });
}

async function connectSerial() {
  if (!navigator.serial) {
    setStatus("Abre localhost con Chrome o Edge para usar el puerto serial", "error");
    return;
  }
  setMode("opening");
  setStatus("Selecciona el receptor USB o el puerto ST-LINK", "waiting");
  let port;
  let opened = false;
  let captureStarted = false;
  let endMessage = "Puerto desconectado";
  let endState = "idle";
  stopped = false;
  controlExpected = false;
  try {
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: 230400 });
    opened = true;
    serialPort = port; ++serialConnectionToken;
    const decoder = new TextDecoder();
    reader = port.readable.getReader();
    serialCapture.start({ source: "webserial", baudRate: 230400, maxLineBytes: ESP_NOW_SERIAL_LINE_BYTES });
    captureStarted = true; renderSerialCapture();
    setMode("serial");
    const accept = createSerialReceiver();
    setStatus("Puerto USB abierto · esperando telemetría", "waiting");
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
    if (captureStarted) { serialCapture.stop(); renderSerialCapture(); }
    autonomyRun.disconnect(); remoteClient.setContext(null);
    serialPort = null; ++serialConnectionToken;
    await lidarWrites.catch(() => {});
    usbBridge?.stop(); usbBridge = null;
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
  wireless = startWirelessTelemetry(snapshotCallbacks("wifi"));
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
    if (autonomyRun.active && autonomyRun.ownsRunLease()) await autonomyRun.stop("Cierre USB solicitado: parada enviada; vuelve a iniciar manualmente.");
    if (wirelessLidar.owner && wirelessLidar.canStop()) await wirelessLidar.stop().catch(() => {});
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
