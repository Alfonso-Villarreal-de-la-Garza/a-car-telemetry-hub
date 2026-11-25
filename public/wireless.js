import { parseControlFrame, parseFrame, parsePidFrame } from "./telemetry.js";
import { parseDiagnostic } from "./diagnostics.js";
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
  const [counts, control, pid] = [parseFrame(value.lines[0]), parseControlFrame(value.lines[1]), parsePidFrame(value.lines[2])];
  if (!counts || counts.time === null || !control || !pid || counts.time !== pid.time) return null;
  const manual = value.manual;
  if (!manual || ![manual.connected, manual.ble_guard].every(flag) ||
      !uint32(manual.permission) || manual.permission > 2 || !uint32(manual.stm_state) || manual.stm_state > 4 ||
      ![manual.faults, manual.valid, manual.reason, manual.ack_age].every(uint32) || manual.valid > 15) return null;
  const diagnostic = value.diagnostic === undefined ? null : parseDiagnostic(value.diagnostic);
  return {
    session: value.session, sequence: value.sequence, ageMs: value.age_ms, time: counts.time,
    lines: value.lines, diagnostic, network: value.network ?? null, boot: value.boot ?? null,
    manual: { ...manual, connected: Boolean(manual.connected), ble_guard: Boolean(manual.ble_guard) },
  };
}

// Freshness expires at an absolute local deadline, including source age and
// (for HTTP) the complete request time as a conservative delivery-age bound.
export class WirelessSnapshotTracker {
  constructor() {
    this.snapshot = null;
    this.receivedAt = null;
    this.expiresAt = null;
    this.retiredSessions = [];
  }
  isFresh(now) { return this.expiresAt !== null && now < this.expiresAt; }
  accept(value, now, transportAgeMs = 0) {
    const snapshot = parseWirelessSnapshot(value);
    if (!snapshot || !Number.isFinite(now) || !Number.isFinite(transportAgeMs) || transportAgeMs < 0)
      return { kind: "waiting", reason: "Esperando telemetría válida del STM32" };
    const expiresAt = now + wirelessMaxAgeMs - snapshot.ageMs - transportAgeMs;
    if (expiresAt <= now) return { kind: "waiting", reason: "Wi-Fi conectado · sin datos recientes del STM32" };
    if (this.retiredSessions.includes(snapshot.session))
      return { kind: "waiting", reason: "Esperando una muestra nueva del STM32" };
    const sessionReset = this.snapshot !== null && snapshot.session !== this.snapshot.session;
    if (this.snapshot && !sessionReset && !newer(snapshot.sequence, this.snapshot.sequence)) {
      if (snapshot.sequence !== this.snapshot.sequence)
        return { kind: "waiting", reason: "Esperando una muestra nueva del STM32" };
      this.expiresAt = Math.min(this.expiresAt, expiresAt);
      return this.isFresh(now) ? { kind: "same" }
        : { kind: "waiting", reason: "Wi-Fi conectado · telemetría detenida" };
    }
    const reset = sessionReset || (this.snapshot !== null && snapshot.time !== this.snapshot.time && !newer(snapshot.time, this.snapshot.time));
    if (sessionReset) {
      this.retiredSessions.push(this.snapshot.session);
      if (this.retiredSessions.length > 8) this.retiredSessions.shift();
    }
    this.snapshot = snapshot;
    this.receivedAt = now;
    this.expiresAt = expiresAt;
    return { kind: "fresh", snapshot, reset };
  }
}

// WebSocket carries read-only server snapshots. HTTP polling is automatic when
// a proxy/browser/server does not support it; neither transport sends commands.
export function startWirelessTelemetry({
  onSnapshot, onWaiting, onDiagnostic = () => {}, onNavigation = () => {}, onImu = () => {}, onNetwork = () => {}, onTransport = () => {},
  fetchImpl = globalThis.fetch, webSocketImpl = globalThis.WebSocket,
  locationImpl = globalThis.location, clock = () => performance.now(),
  setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  const tracker = new WirelessSnapshotTracker();
  let stopped = false, socket = null, socketLive = false, polling = true;
  let pollTimer, retryTimer, watchdogTimer, connectTimer, requestTimer, controller;
  let retryDelay = 1000, lastSocketMessage = null, pollEpoch = 0;
  // A failed packet cannot invalidate a different, still-fresh snapshot.
  const waiting = reason => { if (!stopped && !tracker.isFresh(clock())) onWaiting?.(reason); };
  const clear = timer => { if (timer !== undefined) clearTimeoutImpl(timer); };
  function accept(value, transportAgeMs = 0) {
    if (stopped) return;
    // Diagnostic history survives stale/missing wheel telemetry; its own age
    // and boot identity are passed through for the event display to assess.
    if (value?.schema === 1) {
      const diagnostic = value.diagnostic === undefined ? null : parseDiagnostic(value.diagnostic);
      if (diagnostic) onDiagnostic(diagnostic, value.boot ?? null);
      if (value.network && typeof value.network === "object") onNetwork(value.network);
      if (value.navigation && typeof value.navigation === "object") onNavigation(value.navigation, transportAgeMs);
      if (value.imu !== undefined) onImu(value.imu, transportAgeMs);
    }
    const result = tracker.accept(value, clock(), transportAgeMs);
    if (result.kind === "fresh") onSnapshot?.(result.snapshot, result.reset);
    else if (result.kind === "waiting") waiting(result.reason);
  }
  async function poll() {
    if (stopped || !polling) return;
    const activeController = new AbortController();
    controller = activeController;
    const epoch = pollEpoch;
    const started = clock();
    const timeout = setTimeoutImpl(() => activeController.abort(), 1200);
    requestTimer = timeout;
    try {
      const response = await fetchImpl(wirelessEndpoint, {
        signal: activeController.signal, cache: "no-store", credentials: "same-origin",
        headers: { Accept: "application/json" },
      });
      const value = await response.json();
      if (stopped || !polling || epoch !== pollEpoch || activeController.signal.aborted) return;
      if (!response.ok && value?.schema !== 1) throw new Error("waiting");
      accept(value, Math.max(0, clock() - started));
    } catch (error) {
      if (!stopped && polling && epoch === pollEpoch) waiting(error.name === "AbortError"
        ? "Sin respuesta del ESP32 · reintentando" : "Sin señal Wi-Fi del ESP32 · reintentando");
    } finally {
      clear(timeout);
      if (controller === activeController) controller = null;
      if (!stopped && polling && epoch === pollEpoch) pollTimer = setTimeoutImpl(poll, 200);
    }
  }
  function startPolling() {
    if (stopped || polling) return;
    polling = true;
    ++pollEpoch;
    onTransport("polling");
    clear(pollTimer);
    pollTimer = setTimeoutImpl(poll, 0);
  }
  function scheduleReconnect() {
    if (stopped || !webSocketImpl || retryTimer !== undefined) return;
    retryTimer = setTimeoutImpl(() => { retryTimer = undefined; connect(); }, retryDelay);
    retryDelay = Math.min(10000, retryDelay * 2);
  }
  function failSocket(activeSocket) {
    if (activeSocket !== socket) return;
    socket = null; socketLive = false; lastSocketMessage = null;
    clear(connectTimer);
    // Detach handlers before close: one failure schedules only one reconnect.
    activeSocket.onopen = activeSocket.onmessage = activeSocket.onerror = activeSocket.onclose = null;
    try { activeSocket.close(); } catch {}
    startPolling();
    scheduleReconnect();
  }
  function connect() {
    if (stopped || !webSocketImpl || socket) return;
    try {
      const endpoint = new URL("/ws", locationImpl?.href ?? "http://192.168.4.1/");
      endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
      const activeSocket = new webSocketImpl(endpoint.href);
      socket = activeSocket;
      connectTimer = setTimeoutImpl(() => failSocket(activeSocket), 2000);
      activeSocket.onmessage = event => {
        if (stopped || socket !== activeSocket) return;
        if (typeof event.data !== "string" || event.data.length > 8192) { failSocket(activeSocket); return; }
        let value;
        try { value = JSON.parse(event.data); } catch { failSocket(activeSocket); return; }
        if (value?.schema !== 1) { failSocket(activeSocket); return; }
        lastSocketMessage = clock();
        if (!socketLive) {
          socketLive = true; polling = false; retryDelay = 1000; ++pollEpoch;
          clear(connectTimer); clear(pollTimer); controller?.abort();
          onTransport("websocket");
        }
        accept(value);
      };
      activeSocket.onerror = activeSocket.onclose = () => failSocket(activeSocket);
    } catch { startPolling(); scheduleReconnect(); }
  }
  function watchdog() {
    if (stopped) return;
    if (tracker.snapshot && !tracker.isFresh(clock())) waiting("Wi-Fi conectado · sin datos recientes");
    if (socket && socketLive && clock() - lastSocketMessage >= 1500) failSocket(socket);
    watchdogTimer = setTimeoutImpl(watchdog, 100);
  }
  onTransport("polling");
  poll(); connect(); watchdogTimer = setTimeoutImpl(watchdog, 100);
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      for (const timer of [pollTimer, retryTimer, watchdogTimer, connectTimer, requestTimer]) clear(timer);
      controller?.abort();
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        try { socket.close(); } catch {}
      }
      socket = null;
    },
  };
}

// Kept for existing callers and browsers which only need the REST endpoint.
export function startWirelessPolling(options) {
  return startWirelessTelemetry({ ...options, webSocketImpl: null });
}
