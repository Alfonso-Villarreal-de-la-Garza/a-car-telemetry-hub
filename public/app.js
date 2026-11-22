import { channels, countsPerTurn, lineReader, parseControlFrame, parseFrame, parsePidFrame, parseSensorFrame, rpmBetween } from "./telemetry.js";
import { mountPidView, updatePidView, clearPidView } from "./pid.js";
import { directWifiUrl, startWirelessPolling, wirelessManualCaption } from "./wireless.js";

mountPidView(document.getElementById("pid-view"));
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
  mode = next;
  connect.disabled = mode !== "idle";
  demo.disabled = mode !== "idle";
  wifi.disabled = mode !== "idle";
  disconnect.disabled = mode === "idle" || mode === "opening" || mode === "closing";
}

function clearReadings() {
  clearTimeout(staleTimer);
  previous = null;
  pendingControlFrame = null;
  lastControl = null;
  clearTimeout(pidTimer);
  clearPidView();
  for (const { speed, ...fields } of Object.values(displays)) {
    for (const field of Object.values(fields)) field.textContent = "—";
    speed.value = 0;
    speed.setAttribute("aria-valuetext", "Velocidad sin datos");
  }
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
}

function consume(line) {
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
  wireless = startWirelessPolling({
    onSnapshot(snapshot, reset) {
      if (reset) {
        clearReadings();
        clearSensors();
      }
      snapshot.lines.forEach(consume);
      const caption = wirelessManualCaption(snapshot.manual);
      setStatus(caption.text, caption.state);
    },
    onWaiting(message) {
      clearReadings();
      clearSensors();
      setStatus(message, "waiting");
    },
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
