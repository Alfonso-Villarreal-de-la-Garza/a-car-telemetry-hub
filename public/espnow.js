import { parseWirelessSnapshot, WirelessSnapshotTracker } from "./wireless.js";
import { parseDiagnostic } from "./diagnostics.js";

export const ESP_NOW_MAX_LINE_BYTES = 4352;
export const ESP_NOW_SERIAL_LINE_BYTES = 4608;
const uint32 = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (value, previous) => value !== previous && ((value - previous) >>> 0) < 0x80000000;
const encoder = new TextEncoder();

export function parseEspNowEnvelope(line) {
  if (typeof line !== "string" || line.length > ESP_NOW_MAX_LINE_BYTES ||
      /[\r\n\u0000]/.test(line) || encoder.encode(line).length > ESP_NOW_MAX_LINE_BYTES) return null;
  let value;
  try { value = JSON.parse(line); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).length !== 5 || value.bridge !== "espnow" ||
      !uint32(value.receiver_session) || value.receiver_session === 0 ||
      !uint32(value.publication_sequence) ||
      !uint32(value.transport_age_ms) || value.transport_age_ms > 1000 ||
      !value.snapshot || typeof value.snapshot !== "object" || Array.isArray(value.snapshot) ||
      value.snapshot.schema !== 1 || !uint32(value.snapshot.session) || value.snapshot.session === 0 ||
      !uint32(value.snapshot.sequence) || !uint32(value.snapshot.age_ms)) return null;
  return { receiverSession: value.receiver_session, publicationSequence: value.publication_sequence, transportAgeMs: value.transport_age_ms,
    snapshot: value.snapshot };
}

// The receiver age is additional to every transmitter/sensor age. Publication
// identity gates auxiliary callbacks as well as wheels, so replayed USB lines
// cannot refresh diagnostics, manual status, navigation, or IMU deadlines.
export function startEspNowTelemetry({
  onSnapshot, onWaiting, onDiagnostic = () => {}, onNavigation = () => {}, onImu = () => {},
  onNetwork = () => {}, onManual = () => {}, onTransport = () => {}, onReset = () => {},
  onRemoteContext = () => {}, onRemoteAck = () => {}, onAutonomy = () => {}, onPath = () => {}, onRoute = () => {},
  clock = () => performance.now(), setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout,
} = {}) {
  const tracker = new WirelessSnapshotTracker();
  let stopped = false, active = false, receiverSession = null, senderSession = null, sequence = null;
  let publicationSnapshot = null;
  let pendingReset = false, watchdogTimer;
  const retiredReceivers = [], retiredSenders = [];
  const retire = (list, value) => { list.push(value); if (list.length > 8) list.shift(); };
  const waiting = () => {
    if (active && !tracker.isFresh(clock())) onWaiting?.("ESP-NOW · USB · sin datos recientes del carrito");
  };
  function acceptLine(line) {
    if (stopped) return { kind: "stopped" };
    const envelope = parseEspNowEnvelope(line), now = clock();
    if (!envelope || !Number.isFinite(now)) return { kind: "invalid" };
    const value = envelope.snapshot;
    if (retiredReceivers.includes(envelope.receiverSession) || retiredSenders.includes(value.session)) return { kind: "replay" };
    const senderReset = senderSession !== null && value.session !== senderSession;
    if (!senderReset && sequence !== null && envelope.publicationSequence !== sequence && !newer(envelope.publicationSequence, sequence)) return { kind: "replay" };
    const distinct = senderSession === null || senderReset || envelope.publicationSequence !== sequence;
    const serialized = JSON.stringify(value);
    if (!distinct && serialized !== publicationSnapshot) return { kind: "invalid" };
    const receiverReset = receiverSession !== null && receiverSession !== envelope.receiverSession;
    if (receiverReset) retire(retiredReceivers, receiverSession);
    receiverSession = envelope.receiverSession;
    if (!active) { active = true; onTransport("espnow"); }
    if (receiverReset || senderReset) { pendingReset = true; onReset(); }
    if (senderReset) retire(retiredSenders, senderSession);
    senderSession = value.session;
    sequence = envelope.publicationSequence;
    publicationSnapshot = serialized;
    const result = tracker.accept(value, now, envelope.transportAgeMs);
    if (result.kind === "fresh") onRemoteContext(result.snapshot, {
      ageMs: result.snapshot.ageMs + envelope.transportAgeMs, receivedAt: now, receiverSession,
    });
    if (distinct && envelope.transportAgeMs < 1000) {
      const diagnostic = value.diagnostic === undefined ? null : parseDiagnostic(value.diagnostic);
      if (diagnostic) onDiagnostic(diagnostic, value.boot ?? null, envelope.transportAgeMs);
      const parsed = parseWirelessSnapshot(value);
      if (parsed) onManual(parsed.manual, envelope.transportAgeMs);
      if (value.navigation && typeof value.navigation === "object" && !Array.isArray(value.navigation))
        onNavigation(value.navigation, envelope.transportAgeMs);
      if (value.imu !== undefined) onImu(value.imu, envelope.transportAgeMs);
      const ack = value.remote_ack;
      if (ack && typeof ack === "object" && !Array.isArray(ack) && typeof ack.wire === "string" && ack.wire.length <= 160 && uint32(ack.age_ms))
        onRemoteAck(ack.wire, ack.age_ms + envelope.transportAgeMs);
      const autonomy = value.navigation?.autonomy;
      if (autonomy && typeof autonomy === "object" && !Array.isArray(autonomy) && typeof autonomy.wire === "string" && autonomy.wire.length <= 256 && uint32(autonomy.age_ms))
        onAutonomy(autonomy.wire, autonomy.age_ms + envelope.transportAgeMs);
      const path = value.path;
      if (path && typeof path === "object" && !Array.isArray(path) && typeof path.wire === "string" && path.wire.length <= 256 && uint32(path.age_ms))
        onPath(path.wire, path.age_ms + envelope.transportAgeMs);
      if (value.route === null || value.route && typeof value.route === "object" && !Array.isArray(value.route))
        onRoute(value.route, envelope.transportAgeMs, { carSession: value.session });
      if (value.network && typeof value.network === "object" && !Array.isArray(value.network)) onNetwork(value.network);
    }
    if (result.kind === "fresh") {
      onSnapshot?.(result.snapshot, result.reset || pendingReset, {
        ageMs: result.snapshot.ageMs + envelope.transportAgeMs,
        transportAgeMs: envelope.transportAgeMs, expiresAt: tracker.expiresAt, receiverSession,
      });
      pendingReset = false;
    } else if (result.kind === "waiting") waiting();
    return result;
  }
  function watchdog() {
    if (stopped) return;
    waiting();
    watchdogTimer = setTimeoutImpl(watchdog, 100);
  }
  watchdogTimer = setTimeoutImpl(watchdog, 100);
  return {
    acceptLine,
    get active() { return active; },
    stop() { stopped = true; clearTimeoutImpl(watchdogTimer); },
  };
}
