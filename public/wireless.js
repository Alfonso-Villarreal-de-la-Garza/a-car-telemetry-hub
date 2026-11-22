import { parseControlFrame, parseFrame, parsePidFrame } from "./telemetry.js";

export const wirelessEndpoint = "/api/telemetry";
export const wirelessMaxAgeMs = 1000;
export const directWifiUrl = "http://192.168.4.1/?source=esp32";

const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const flag = value => value === true || value === false || value === 0 || value === 1;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;

export function wirelessManualCaption(manual) {
  const xbox = manual.connected ? "Xbox conectado" : "Xbox desconectado";
  if (manual.faults !== 0 || manual.stm_state === 4) {
    const detail = manual.faults ? `Falla 0x${manual.faults.toString(16).toUpperCase()}` : "Falla";
    return { text: `Wi-Fi · ${detail} · ${xbox}`, state: "error" };
  }
  if (manual.ack_age > 300) return { text: `Wi-Fi · sin respuesta reciente del STM32 · ${xbox}`, state: "waiting" };
  if (!manual.connected) return { text: "Wi-Fi · Xbox desconectado · manejo deshabilitado", state: "waiting" };
  if (!manual.ble_guard) return { text: "Wi-Fi · Xbox sin supervisión · manejo deshabilitado", state: "waiting" };
  const states = ["Desarmado", "Habilitado", "Motores activos", "Esperando inversión"];
  const active = manual.stm_state > 0;
  const detail = active && manual.permission !== 2 ? "Sin permiso manual" : states[manual.stm_state];
  return { text: `Wi-Fi · ${detail} · ${xbox}`, state: active && manual.permission !== 2 ? "waiting" : "live" };
}

export function parseWirelessSnapshot(value) {
  if (!value || value.schema !== 1 || !uint32(value.session) || value.session === 0 ||
      !uint32(value.sequence) || !uint32(value.age_ms) ||
      !Array.isArray(value.lines) || value.lines.length !== 3 ||
      !value.lines.every(line => typeof line === "string" && line.length <= 512 && !/[\r\n]/.test(line))) return null;
  const [counts, control, pid] = [
    parseFrame(value.lines[0]), parseControlFrame(value.lines[1]), parsePidFrame(value.lines[2]),
  ];
  if (!counts || counts.time === null || !control || !pid || counts.time !== pid.time) return null;
  const manual = value.manual;
  if (!manual || ![manual.connected, manual.ble_guard].every(flag) ||
      !uint32(manual.permission) || manual.permission > 2 ||
      !uint32(manual.stm_state) || manual.stm_state > 4 ||
      ![manual.faults, manual.valid, manual.reason, manual.ack_age].every(uint32) || manual.valid > 15) return null;
  return {
    session: value.session, sequence: value.sequence, ageMs: value.age_ms,
    time: counts.time,
    lines: value.lines, manual: { ...manual, connected: Boolean(manual.connected), ble_guard: Boolean(manual.ble_guard) },
  };
}

// A cached response cannot make an old STM32 sample appear current.
export class WirelessSnapshotTracker {
  constructor() { this.snapshot = null; this.receivedAt = null; }

  accept(value, now) {
    const snapshot = parseWirelessSnapshot(value);
    if (!snapshot) return { kind: "waiting", reason: "Esperando telemetría válida del STM32" };
    if (snapshot.ageMs > wirelessMaxAgeMs) return { kind: "waiting", reason: "Wi-Fi conectado · sin datos recientes del STM32" };
    const sessionReset = this.snapshot !== null && snapshot.session !== this.snapshot.session;
    if (this.snapshot && !sessionReset && !newer(snapshot.sequence, this.snapshot.sequence)) {
      if (snapshot.sequence !== this.snapshot.sequence) return { kind: "waiting", reason: "Esperando una muestra nueva del STM32" };
      if (now - this.receivedAt > wirelessMaxAgeMs) return { kind: "waiting", reason: "Wi-Fi conectado · telemetría detenida" };
      return { kind: "same" };
    }
    const reset = sessionReset || (this.snapshot !== null && snapshot.time !== this.snapshot.time &&
      !newer(snapshot.time, this.snapshot.time));
    this.snapshot = snapshot;
    this.receivedAt = now;
    return { kind: "fresh", snapshot, reset };
  }
}

export function startWirelessPolling({ onSnapshot, onWaiting, fetchImpl = fetch }) {
  const tracker = new WirelessSnapshotTracker();
  let stopped = false;
  let timer;
  let controller;
  let watchdog;
  let lastFreshAt = null;
  const stale = () => {
    if (lastFreshAt !== null && performance.now() - lastFreshAt > wirelessMaxAgeMs) {
      onWaiting("Wi-Fi conectado · sin datos recientes");
    }
  };
  watchdog = setInterval(stale, 250);
  async function poll() {
    controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1200);
    try {
      const response = await fetchImpl(wirelessEndpoint, {
        signal: controller.signal, cache: "no-store", credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) throw new Error("Wi-Fi conectado · esperando al STM32");
      const result = tracker.accept(await response.json(), performance.now());
      if (stopped) return;
      if (result.kind === "fresh") {
        lastFreshAt = performance.now();
        onSnapshot(result.snapshot, result.reset);
      } else if (result.kind === "waiting") {
        onWaiting(result.reason);
      }
    } catch (error) {
      if (!stopped) onWaiting(error.name === "AbortError"
        ? "Sin respuesta del ESP32 · reintentando"
        : error.message === "Wi-Fi conectado · esperando al STM32"
          ? error.message : "Sin señal Wi-Fi del ESP32 · reintentando");
    } finally {
      clearTimeout(timeout);
      if (!stopped) timer = setTimeout(poll, 200);
    }
  }
  poll();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      clearInterval(watchdog);
      controller?.abort();
    },
  };
}
