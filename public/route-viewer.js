import { NavigationRecorder, POSE_MAX_AGE_MS } from "./navigation.js";
import { createViewReference, rawToView, rawHeadingToView, PRESENTATION_MAX_AGE_MS } from "./waypoints.js";
import { decodeRemoteWire } from "./remote-control.js";
import { parsePathFrame } from "./pursuit-ui.js";
import { parseAutonomyFrame, AUTONOMY_REASONS } from "./autonomy-ui.js";
import { XBOX_ROUTE_LIMITS, XBOX_ROUTE_MAP_LIMITS, taughtRouteLengthMm } from "./xbox-route-limits.js";
import { clampMapViewport, mapViewToScreen, zoomMapViewport, panMapViewport, fitMapViewport, mapPlotGeometry } from "./map-viewport.js";

const uint = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
const identity = value => `${value.boot_id}:${value.frame_seq}`;
const clean = value => value === 0 ? 0 : value;
const feedbackReasons = ["Punto guardado", "Sin posición válida", "Posición vencida; repite X antes de mover el carrito", "Posición o enlace no válido",
  "Ruta llena (32 puntos)", "Punto duplicado; mueve el carrito antes del siguiente X", "Recorrido activo; no se añaden puntos", "La referencia cambió; inicia una ruta nueva",
  "Fuera del área permitida: ±100 m por eje", "La ruta supera el límite de 200 m enseñados"];
const circuitPhases = ["Sin recorrido activo", "Siguiendo circuito", "Alineando siguiente tramo", "Traslado al primer punto", "Recuperando ángulo inicial", "Circuito completado", "Falla", "Detenido"];
const lbResults = { 16: "enlace Xbox no vigente", 17: "sin respuesta reciente del STM32", 18: "centra la palanca y suelta Menu/View/A/B/X",
  19: "posición de navegación vencida", 20: "posición, IMU o supervisor no válidos", 21: "estado de navegación no disponible para iniciar",
  22: "sin ruta confirmada", 23: "ruta vencida en el enlace", 24: "se necesitan al menos dos puntos",
  25: "la referencia de la ruta no coincide", 26: "el carrito está a más de 0.15 m del último punto",
  27: "el cierre directo supera 100 m", 28: "inicio confirmado por el carrito", 29: "el carrito no confirmó el inicio a tiempo" };

// Informational only: this function neither authorizes nor transmits movement.
export function routeStartObservation({ route, routeFresh = false, pose = null, status = null, navigation = null } = {}) {
  if (!route || !routeFresh) return "LB: esperando ruta reciente; los datos retenidos no confirman las condiciones de inicio.";
  if (route.count < 2) return `LB bloqueado: se necesitan al menos 2 puntos; confirmados ${route.count}/32.`;
  const first = route.points_mm[0], last = route.points_mm.at(-1);
  if (Math.hypot(last[0] - first[0], last[1] - first[1]) > XBOX_ROUTE_LIMITS.closureMm)
    return "LB bloqueado: el cierre directo supera 100 m.";
  if (navigation?.state === 1) return "Recorrido Xbox en curso; este visor no modifica el movimiento.";
  if (!pose || pose.boot_id !== route.boot_id || pose.frame_seq !== route.frame_seq)
    return "LB: falta una posición reciente de la misma referencia para comprobar el inicio.";
  const distance = Math.hypot(pose.x_mm - last[0], pose.y_mm - last[1]) / 1000;
  if (distance > .15) return `LB bloqueado: a ${distance.toFixed(2)} m del último punto; máximo 0.15 m.`;
  if (!status || !navigation) return "LB: faltan datos recientes del mando y sensores; no se puede comprobar el inicio.";
  if (!status.manual.connected || !status.manual.ble_guard) return "LB bloqueado: Xbox sin enlace supervisado.";
  if (!status.control || status.control.valid !== 15) return "LB bloqueado: falta realimentación válida de las cuatro ruedas.";
  if (status.control?.faults) return "LB bloqueado: fallo del supervisor de motores.";
  if (navigation.state === 4 && navigation.reason !== 7) return `LB bloqueado: navegación en falla (${AUTONOMY_REASONS[navigation.reason]}).`;
  if ((navigation.flags & 7) !== 7) return "LB bloqueado: posición o IMU no válidas/recientes.";
  const pad = status.manual.pad;
  if (!Array.isArray(pad) || pad.length !== 8) return "LB: falta confirmar la posición de la palanca y los botones.";
  if (!(pad[2] & 16) || pad[0] & (1 | 2 | 4 | 16 | 32)) return "LB bloqueado: centra la palanca y suelta Menu/View/A/B/X; no hace falta mantener RB.";
  if (!(status.firmwareVersion >= 31)) return "LB: firmware pendiente de actualizar; aún no se confirman los límites nuevos.";
  if (navigation.state === 4 && navigation.reason === 7) return "LB: recuperación del permiso vencido disponible para solicitar; el carrito volverá a comprobar las condiciones.";
  return "LB: sin bloqueos visibles; el carrito comprobará el inicio al pulsarlo.";
}

export function routeSnapshotChecksum(route) {
  let hash = 0x811c9dc5;
  const words = [route.boot_id, route.frame_seq, route.car_session, route.revision, route.count, route.home_heading_mdeg, route.flags,
    ...route.points_mm.flat()];
  for (const word of words) for (let shift = 0; shift < 32; shift += 8)
    hash = Math.imul(hash ^ ((word >>> shift) & 255), 0x01000193) >>> 0;
  return hash;
}
export function validateRouteSnapshot(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !["boot_id", "frame_seq", "car_session", "revision", "seq", "time_ms", "count", "flags", "checksum32", "age_ms"].every(key => uint(value[key])) ||
      !value.boot_id || !value.frame_seq || !value.car_session || !value.revision || value.count > 32 ||
      !Number.isInteger(value.home_heading_mdeg) || Math.abs(value.home_heading_mdeg) > 180000 ||
      value.flags !== (value.count ? 1 : 0) || !value.count && value.home_heading_mdeg !== 0 ||
      !Array.isArray(value.points_mm) || value.points_mm.length !== value.count || value.points_mm.some(point =>
        !Array.isArray(point) || point.length !== 2 || point.some(coordinate => !Number.isInteger(coordinate) || Math.abs(coordinate) > XBOX_ROUTE_LIMITS.coordinateMm)) ||
      taughtRouteLengthMm(value.points_mm) > XBOX_ROUTE_LIMITS.taughtMm + .01) return null;
  const route = Object.fromEntries(["boot_id", "frame_seq", "car_session", "revision", "seq", "time_ms", "count", "home_heading_mdeg", "flags", "checksum32", "age_ms"].map(key => [key, clean(value[key])]));
  route.points_mm = value.points_mm.map(point => point.map(clean));
  return routeSnapshotChecksum(route) === route.checksum32 ? route : null;
}
export function parseRouteFeedback(wire) {
  const n = decodeRemoteWire(wire, "W1", 13, 192);
  if (!n || !n.every((value, index) => [9, 10, 11].includes(index) ? Number.isInteger(value) : uint(value)) || !n[0] || n[3] > 1 || n[4] > 9 ||
      Math.abs(n[9]) > 1000000000 || Math.abs(n[10]) > 1000000000 || Math.abs(n[11]) > 180000 ||
      n[3] === 1 && (n[4] !== 0 || !n[5] || !n[6] || n[12] > 150) || n[3] === 0 && n[4] === 0) return null;
  return { session: n[0], seq: n[1], accepted: n[3], reason: n[4], boot_id: n[5], frame_seq: n[6], message: feedbackReasons[n[4]] };
}

// Full STM snapshots are authoritative. W1 is feedback only; this tracker has
// no upload, edit, local-library, replay-to-point or actuator command path.
export class RouteSnapshotTracker {
  constructor({ clock = () => performance.now() } = {}) {
    this.clock = clock; this.route = null; this.receivedAt = null; this.connected = false; this.retiredSessions = [];
    this.retiredEpochs = []; this.feedback = null;
    this.feedbackSession = null; this.feedbackSequence = null;
  }
  accept(value, deliveryAgeMs = 0, { carSession = null } = {}) {
    const next = validateRouteSnapshot(value), now = this.clock();
    if (!next || !Number.isFinite(deliveryAgeMs) || deliveryAgeMs < 0 || !Number.isFinite(now) ||
        carSession !== null && next.car_session !== carSession || this.retiredSessions.includes(next.car_session) || this.retiredEpochs.includes(identity(next))) return false;
    const before = this.route;
    if (before) {
      if (identity(before) !== identity(next)) {
        if (before.boot_id === next.boot_id && !newer(next.frame_seq, before.frame_seq)) return false;
      } else {
        if (next.revision !== before.revision && !newer(next.revision, before.revision)) return false;
        if (next.revision === before.revision && (next.count !== before.count || next.home_heading_mdeg !== before.home_heading_mdeg ||
            JSON.stringify(next.points_mm) !== JSON.stringify(before.points_mm))) return false;
        if (next.car_session === before.car_session && (!newer(next.seq, before.seq) || next.time_ms !== before.time_ms && !newer(next.time_ms, before.time_ms))) return false;
      }
    }
    if (before && before.car_session !== next.car_session) { this.retiredSessions.push(before.car_session); this.retiredSessions = this.retiredSessions.slice(-8); }
    if (before && identity(before) !== identity(next)) {
      this.retiredEpochs.push(identity(before)); this.retiredEpochs = this.retiredEpochs.slice(-8);
      if (this.feedback && this.feedback.boundEpoch !== identity(next)) this.feedback = null;
    }
    if (!next.count && (!before || before.revision !== next.revision)) this.feedback = null;
    this.route = next; this.receivedAt = now - next.age_ms - deliveryAgeMs; this.connected = true; return true;
  }
  acceptFeedback(wire) {
    const next = parseRouteFeedback(wire); if (!next || this.retiredSessions.includes(next.session) || this.retiredEpochs.includes(identity(next))) return false;
    if (this.feedbackSession === next.session && !newer(next.seq, this.feedbackSequence)) return false;
    this.feedbackSession = next.session; this.feedbackSequence = next.seq;
    this.feedback = { ...next, boundEpoch: next.boot_id && next.frame_seq ? identity(next) : this.route ? identity(this.route) : null }; return true;
  }
  disconnect() { this.connected = false; }
  view() {
    if (!this.route) return { route: null, held: true, ageMs: null, feedback: this.feedback };
    const ageMs = Math.max(0, this.clock() - this.receivedAt);
    return { route: this.route, held: !this.connected || ageMs >= 1500, ageMs,
      feedback: this.feedback?.session === this.route.car_session && this.feedback.boundEpoch === identity(this.route) ? this.feedback : null };
  }
}

export function mountRouteViewer(container, { clock = () => performance.now(), setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval } = {}) {
  if (!container) throw new Error("Falta el contenedor del recorrido Xbox.");
  const doc = container.ownerDocument || document, navigation = new NavigationRecorder(), tracker = new RouteSnapshotTracker({ clock });
  const listeners = [], NS = "http://www.w3.org/2000/svg";
  const make = (tag, attrs = {}, text = "") => { const node = doc.createElement(tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value); node.textContent = text; return node; };
  const svgNode = (tag, attrs = {}, text = "") => { const node = doc.createElementNS(NS, tag); for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value); node.textContent = text; return node; };
  const on = (node, type, fn, options) => { node.addEventListener(type, fn, options); listeners.push(() => node.removeEventListener(type, fn, options)); };
  const header = make("div", { class: "route-viewer-heading" });
  const instruction = make("span", {}, "Xbox: X guarda · desde el último punto, centra la palanca · LB: ir al inicio y recorrer el circuito · B o LB otra vez detienen");
  const fit = make("button", { type: "button", id: "route-fit" }, "Ajustar vista");
  const plus = make("button", { type: "button", "aria-label": "Acercar vista" }, "+");
  const minus = make("button", { type: "button", "aria-label": "Alejar vista" }, "−");
  header.append(instruction, fit, plus, minus);
  const svg = svgNode("svg", { id: "route-map", tabindex: "0", role: "img", "aria-label": "Ruta guardada en el carrito y posición estimada, solo lectura" });
  const footer = make("div", { class: "route-viewer-footer" });
  const summary = make("span", { id: "route-summary" }), poseLabel = make("span", { id: "route-pose" });
  const feedback = make("span", { id: "route-feedback", role: "status", "aria-live": "polite" });
  const readiness = make("span", { id: "route-readiness" });
  const firmware = make("span", { id: "route-firmware" });
  footer.append(summary, poseLabel, feedback, readiness, firmware); container.classList.add("route-viewer"); container.replaceChildren(header, svg, footer);
  let size = { width: 600, height: 300 }, view = clampMapViewport(), reference = null, presentation = null, lastMapPose = null;
  let gesture = null, destroyed = false, referenceRevision = 0, mission = null, missionAt = null, lastShape = null;
  let navigationStatus = null, navigationAt = null, controlStatus = null, controlAt = null;
  let startNotice = null, startNoticeAt = null, noticeEpoch = null, lastLbNotice = "", lastLbKey = null;
  const camera = value => clampMapViewport(value, XBOX_ROUTE_MAP_LIMITS);
  const point = value => rawToView(value, reference);
  const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  const routePoints = () => (tracker.route?.points_mm ?? []).map(([x, y]) => point({ x: x / 1000, y: y / 1000 }));
  const samePoseEpoch = route => lastMapPose && route && lastMapPose.pose.boot_id === route.boot_id && lastMapPose.pose.frame_seq === route.frame_seq;
  const fitView = () => {
    const points = routePoints(), pose = navigation.currentPose(clock());
    if (pose && (!tracker.route || pose.boot_id === tracker.route.boot_id && pose.frame_seq === tracker.route.frame_seq))
      points.push(point({ x: pose.x_mm / 1000, y: pose.y_mm / 1000 }));
    view = fitMapViewport(points, size, { minRadius: .5, limits: XBOX_ROUTE_MAP_LIMITS }); render();
  };
  function getDisplayedReferenceSample(now = clock()) {
    if (!presentation || presentation.record !== navigation.pose || navigation.pose?.valid !== 1 || navigation.expiresAt === null || !Number.isFinite(now)) return null;
    const ageMs = POSE_MAX_AGE_MS + now - presentation.expiresAt;
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= PRESENTATION_MAX_AGE_MS) return null;
    return { pose: { ...presentation.pose }, source: navigation.source, ageMs, expiresAt: presentation.expiresAt };
  }
  function getPosePresentation() {
    const sample = getDisplayedReferenceSample();
    return sample ? { pose: sample.pose, ageMs: sample.ageMs, fresh: navigation.fresh(clock()) && navigation.pose === presentation.record } : null;
  }
  function resetReference() { const had = reference !== null; reference = null; referenceRevision++; render(); return had; }
  function prepareDisplayedReferenceZero(now = clock()) {
    const sample = getDisplayedReferenceSample(now);
    if (destroyed || !sample) return { ok: false, message: "Espera una posición mostrada de menos de cinco segundos." };
    const next = createViewReference(sample.pose), record = navigation.pose, deadline = navigation.expiresAt, source = navigation.source;
    const revision = referenceRevision, beforeReference = reference, beforeView = view; let committed = false;
    const ready = () => !committed && !destroyed && navigation.pose === record && navigation.expiresAt === deadline && navigation.source === source &&
      presentation?.record === record && referenceRevision === revision;
    return { ok: true, ...sample, ready,
      commit() { if (!ready()) return { ok: false, message: "Las lecturas cambiaron; vuelve a pulsar Reset." };
        committed = true; reference = next; referenceRevision++; view = camera(); return { ok: true }; },
      rollback() { if (committed) { reference = beforeReference; view = beforeView; referenceRevision = revision; committed = false; } },
      render() { if (committed) render(); } };
  }
  function acceptPose(value, ageMs = 0, options = {}) {
    const result = navigation.acceptPose(value, options.observedAt ?? clock(), ageMs, options.source ?? "usb");
    if (["frame", "source", "geometry"].includes(result.kind)) resetReference();
    if (["invalid", "disconnected"].includes(result.kind) || navigation.pose?.valid !== 1 || navigation.expiresAt === null) presentation = null;
    else if (result.pose) {
      presentation = { pose: { ...navigation.pose }, record: navigation.pose, expiresAt: navigation.expiresAt };
      lastMapPose = { pose: { ...navigation.pose }, receivedAt: clock() - ageMs, connected: true };
    } else if (presentation?.record === navigation.pose) presentation.expiresAt = Math.min(presentation.expiresAt, navigation.expiresAt);
    render(); return result;
  }
  function acceptNavigation(value, options = {}) {
    if (!value || typeof value !== "object" || value.pose === null) { onSourceDisconnect(); return { pose: { kind: "disconnected" }, events: [] }; }
    const age = value.pose_age_ms + (options.deliveryAgeMs ?? 0);
    const result = acceptPose(value.pose, age, options);
    for (const wire of Array.isArray(value.events) ? value.events.slice(-1) : []) observeCapture(wire);
    render(); return { pose: result, events: [] };
  }
  function observeCapture(wire) {
    const accepted = tracker.acceptFeedback(wire);
    if (accepted && tracker.feedback?.accepted) lastLbNotice = "";
    return accepted;
  }
  function onSourceDisconnect() {
    navigation.disconnect(); presentation = null; tracker.disconnect();
    navigationStatus = null; controlStatus = null;
    startNotice = null; startNoticeAt = null; lastLbNotice = "";
    if (lastMapPose) lastMapPose.connected = false;
    reference = null; referenceRevision++; render();
  }
  function resize() {
    if (destroyed) return;
    const bounds = svg.getBoundingClientRect(); if (bounds.width > 0 && bounds.height > 0) size = { width: bounds.width, height: bounds.height };
    render();
  }
  function render() {
    if (destroyed) return;
    const state = tracker.view(), route = state.route;
    const length = route ? taughtRouteLengthMm(route.points_mm) / 1000 : 0;
    const longFirmware = controlStatus?.firmwareVersion >= 31;
    text(summary, route ? `${route.count}/32 puntos confirmados · ${length.toFixed(2)}${longFirmware ? "/200" : ""} m enseñados · regreso ${route.count ? (route.home_heading_mdeg / 1000).toFixed(1) + "°" : "sin definir"} · ${state.held ? "última ruta recibida" : "ruta del carrito"}` : "Esperando la ruta completa del carrito · los respaldos locales se conservan aparte");
    text(firmware, controlStatus?.firmwareVersion >= 34
      ? "ESP32 34+ · requiere STM32 compatible con 264 RPM · traslado, vuelta completa y ángulo inicial · crucero 0.94 m/s (80%)."
      : controlStatus?.firmwareVersion >= 33
      ? "ESP32 33+ · requiere STM32 de circuito compatible · traslado, vuelta completa y ángulo inicial · 0.25 m/s."
      : controlStatus?.firmwareVersion >= 32
      ? "ESP32 32 · regreso directo; circuito completo pendiente de ESP32 33 y STM32 compatible."
      : longFirmware ? "ESP32 31+ · rutas largas compatibles; circuito completo pendiente de ESP32 33 y STM32 compatible."
      : "Firmware pendiente de actualizar: rutas largas requieren ESP32 31+; circuito completo requiere ESP32 33 y STM32 compatible.");
    const pose = lastMapPose?.pose, poseAge = lastMapPose ? Math.max(0, clock() - lastMapPose.receivedAt) : Infinity;
    const displayed = pose ? point({ x: pose.x_mm / 1000, y: pose.y_mm / 1000 }) : null;
    text(poseLabel, displayed ? `X ${displayed.x.toFixed(3)} m · Y ${displayed.y.toFixed(3)} m · ${rawHeadingToView(pose.heading_mdeg / 1000, reference).toFixed(1)}°${poseAge >= 500 || !lastMapPose.connected ? " · última posición" : ""}${route && !samePoseEpoch(route) ? " · referencia distinta de la ruta" : ""}` : "Sin posición del carrito");
    const missionFresh = mission && clock() - missionAt < 5000 && route && mission.bootId === route.boot_id && mission.frameSequence === route.frame_seq;
    const status = state.feedback ? `${state.feedback.accepted ? "X aceptado" : "X rechazado"}: ${state.feedback.message}. Confirmados ${route?.count ?? 0}/32 puntos.` : route?.count === 0
      ? "Ruta vacía en el carrito · pulsa X en el Xbox para guardar el primer punto." : "Los puntos se guardan con X en el Xbox; este mapa solo los muestra.";
    const missionText = missionFresh && mission.mode === 2 ? `${circuitPhases[mission.phase]}${mission.phase === 1 ? ` · tramo ${mission.segment + 1}/${mission.count}` : ""} · ${(mission.progressMm / 1000).toFixed(2)} m recorridos · ${(mission.remainingMm / 1000).toFixed(2)} m restantes · ` : "";
    text(feedback, `${missionText}${status}`);
    const nav = navigationStatus && clock() - navigationAt < 600 && route && navigationStatus.bootId === route.boot_id && navigationStatus.frameSequence === route.frame_seq ? navigationStatus : null;
    const controls = controlStatus && clock() - controlAt + controlStatus.manual.ack_age < 600 && route && controlStatus.bootId === route.boot_id && controlStatus.carSession === route.car_session ? controlStatus : null;
    const currentEpoch = route ? `${identity(route)}:${route.revision}` : null;
    if (noticeEpoch !== currentEpoch) { noticeEpoch = currentEpoch; startNotice = null; startNoticeAt = null; lastLbNotice = ""; }
    const freshPose = navigation.currentPose(clock());
    const observation = routeStartObservation({ route, routeFresh: !state.held, pose: freshPose, status: controls, navigation: nav });
    if (!state.held && /^LB bloqueado:|^Recorrido Xbox|^LB: sin bloqueos|^LB: recuperación/.test(observation)) {
      startNotice = observation;
      startNoticeAt = Math.min(tracker.receivedAt, freshPose ? navigation.expiresAt - POSE_MAX_AGE_MS : tracker.receivedAt,
        controls ? controlAt : clock(), nav ? navigationAt : clock());
    }
    // Keep observational text through normal radio jitter, never a permission.
    const heldNotice = startNotice !== null && clock() - startNoticeAt < 5000;
    text(readiness, `${heldNotice ? `Última observación: ${startNotice}` : "LB: confirmando condiciones; los datos retenidos no autorizan movimiento."}${lastLbNotice}`);
    footer.dataset.captureState = state.feedback && !state.feedback.accepted ? "rejected" : "normal";
    footer.dataset.state = state.held ? "stale" : "live";
    const points = routePoints(), shape = JSON.stringify([points, view, size, displayed, pose?.heading_mdeg, Boolean(pose && (!route || samePoseEpoch(route))), reference?.heading]);
    if (shape === lastShape) return; lastShape = shape;
    svg.setAttribute("viewBox", `0 0 ${size.width} ${size.height}`);
    const spacing = view.radius / 4, magnitude = 10 ** Math.floor(Math.log10(spacing));
    const step = [1, 2, 5, 10].find(value => value * magnitude >= spacing) * magnitude;
    const elements = [], geometry = mapPlotGeometry(size.width, size.height);
    const label = (value, x, y) => svgNode("text", { x, y, fill: "#65788d", "font-size": 10 }, typeof value === "number" ? Number(value.toPrecision(8)) : value);
    elements.push(svgNode("rect", { x: geometry.left, y: geometry.top, width: geometry.size, height: geometry.size, fill: "#fff", stroke: "#dce5ed" }));
    for (let offset = -Math.ceil(view.radius / step); offset <= Math.ceil(view.radius / step); offset++) {
      const x = view.x + offset * step, y = view.y + offset * step;
      const a = mapViewToScreen({ x, y: view.y - view.radius }, view, size, XBOX_ROUTE_MAP_LIMITS), b = mapViewToScreen({ x, y: view.y + view.radius }, view, size, XBOX_ROUTE_MAP_LIMITS);
      const c = mapViewToScreen({ x: view.x - view.radius, y }, view, size, XBOX_ROUTE_MAP_LIMITS), d = mapViewToScreen({ x: view.x + view.radius, y }, view, size, XBOX_ROUTE_MAP_LIMITS);
      elements.push(svgNode("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: "#edf1f5" }), svgNode("line", { x1: c.x, y1: c.y, x2: d.x, y2: d.y, stroke: "#edf1f5" }));
    }
    elements.push(svgNode("polyline", { points: points.map(p => { const pixel = mapViewToScreen(p, view, size, XBOX_ROUTE_MAP_LIMITS); return `${pixel.x},${pixel.y}`; }).join(" "), fill: "none", stroke: "#087b68", "stroke-width": 2.5, "aria-label": "Circuito: puntos en orden de captura" }));
    const direction = (a, b, from, to, color) => {
      const length = Math.hypot(b.x - a.x, b.y - a.y); if (length < 12) return;
      const x = (a.x + b.x) / 2, y = (a.y + b.y) / 2, angle = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
      elements.push(svgNode("path", { d: "M-5 -4 L5 0 L-5 4 Z", fill: color,
        transform: `translate(${x} ${y}) rotate(${angle})`, "aria-label": `Sentido del circuito: ${from} → ${to}` }));
    };
    for (let index = 1; index < points.length; index++) direction(
      mapViewToScreen(points[index - 1], view, size, XBOX_ROUTE_MAP_LIMITS),
      mapViewToScreen(points[index], view, size, XBOX_ROUTE_MAP_LIMITS), index, index + 1, "#087b68");
    if (points.length > 1) {
      const first = mapViewToScreen(points[0], view, size, XBOX_ROUTE_MAP_LIMITS), last = mapViewToScreen(points.at(-1), view, size, XBOX_ROUTE_MAP_LIMITS);
      elements.push(svgNode("line", { x1: last.x, y1: last.y, x2: first.x, y2: first.y, stroke: "#8054a6", "stroke-width": 2,
        "stroke-dasharray": "7 5", "aria-label": "Traslado y cierre del circuito: último punto al primero" }));
      direction(last, first, points.length, 1, "#8054a6");
      elements.push(label("Último", last.x + 10, last.y - 10));
    }
    points.forEach((p, index) => {
      const pixel = mapViewToScreen(p, view, size, XBOX_ROUTE_MAP_LIMITS);
      const node = svgNode("g", { "aria-label": `Punto ${index + 1}: X ${p.x.toFixed(3)}, Y ${p.y.toFixed(3)} metros` });
      node.append(svgNode("circle", { cx: pixel.x, cy: pixel.y, r: index ? 7 : 10, fill: index ? "#fff" : "#087b68", stroke: "#087b68", "stroke-width": 2 }),
        svgNode("text", { x: pixel.x, y: pixel.y + 3, "text-anchor": "middle", "font-size": 9, fill: index ? "#087b68" : "#fff" }, String(index + 1)));
      elements.push(node);
    });
    if (points.length) {
      const first = mapViewToScreen(points[0], view, size, XBOX_ROUTE_MAP_LIMITS), homeYaw = rawHeadingToView(route.home_heading_mdeg / 1000, reference);
      elements.push(label("Inicio / ángulo inicial", first.x + 12, first.y - 12));
      elements.push(svgNode("path", { d: "M0 -23 L-4 -16 L4 -16 Z", fill: "#087b68",
        transform: `translate(${first.x} ${first.y}) rotate(${-homeYaw})`, "aria-label": "Orientación guardada del primer punto" }));
    }
    if (pose && (!route || samePoseEpoch(route))) {
      const pixel = mapViewToScreen(displayed, view, size, XBOX_ROUTE_MAP_LIMITS), yaw = rawHeadingToView(pose.heading_mdeg / 1000, reference);
      elements.push(svgNode("path", { d: "M0 -14 L-9 9 L0 5 L9 9 Z", fill: "#2c6cb0", stroke: "#fff", "stroke-width": 1.5,
        transform: `translate(${pixel.x} ${pixel.y}) rotate(${-yaw})`, "aria-label": "Robot: última posición estimada" }));
    }
    elements.push(label("+X / frente ↑ · +Y ←", geometry.left + 5, geometry.top + 13));
    elements.push(label("Rueda: zoom · arrastrar: desplazar la vista", geometry.left + 5, geometry.top + geometry.size - 6));
    svg.replaceChildren(...elements);
  }
  const pixel = event => { const bounds = svg.getBoundingClientRect(); return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }; };
  on(fit, "click", fitView);
  for (const [button, factor] of [[plus, 1.3], [minus, 1 / 1.3]]) on(button, "click", () => { view = zoomMapViewport(view, factor, { x: size.width / 2, y: size.height / 2 }, size, XBOX_ROUTE_MAP_LIMITS); render(); });
  on(svg, "wheel", event => { event.preventDefault(); view = zoomMapViewport(view, Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * .005), pixel(event), size, XBOX_ROUTE_MAP_LIMITS); render(); }, { passive: false });
  on(svg, "pointerdown", event => { if (event.button !== 0) return; event.preventDefault(); gesture = { id: event.pointerId, pixel: pixel(event), view }; svg.setPointerCapture?.(event.pointerId); });
  on(svg, "pointermove", event => { if (!gesture || gesture.id !== event.pointerId) return; const p = pixel(event); view = panMapViewport(gesture.view, { x: p.x - gesture.pixel.x, y: p.y - gesture.pixel.y }, size, XBOX_ROUTE_MAP_LIMITS); render(); });
  const end = event => { if (gesture?.id === event.pointerId) { gesture = null; if (svg.hasPointerCapture?.(event.pointerId)) svg.releasePointerCapture(event.pointerId); } };
  on(svg, "pointerup", end); on(svg, "pointercancel", end);
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null; observer?.observe(container);
  const timer = setIntervalImpl(render, 100); resize();
  return { resize, render, getCurrentRawPose: () => navigation.currentPose(clock()), getPosePresentation, getDisplayedReferenceSample,
    prepareDisplayedReferenceZero, resetReference, clearPosePresentation() { presentation = null; render(); },
    canZeroReference: () => Boolean(navigation.currentPose(clock())),
    zeroReference() { if (!navigation.currentPose(clock())) return { ok: false, message: "Espera una posición vigente." }; const plan = prepareDisplayedReferenceZero(); const result = plan.ok ? plan.commit() : plan; if (result.ok) plan.render(); return result; },
    acceptPose, acceptNavigation, onSourceDisconnect,
    acceptCapture(wire) { const accepted = observeCapture(wire); render(); return { kind: accepted ? "observed" : "ignored" }; },
    acceptDrops() { return { kind: "observed" }; },
    acceptRoute(value, age = 0, options = {}) { if (value === null) { tracker.disconnect(); render(); return false; }
      const first = tracker.route === null; const accepted = tracker.accept(value, age, options); if (accepted && first) fitView(); else render(); return accepted; },
    acceptPath(wire, age = 0) { const parsed = parsePathFrame(wire); if (parsed && Number.isFinite(age) && age >= 0) { mission = parsed; missionAt = clock() - age; } render(); },
    acceptAutonomy(wire, age = 0) { const parsed = parseAutonomyFrame(wire);
      if (!parsed || !Number.isFinite(age) || age < 0 || navigationStatus && parsed.bootId === navigationStatus.bootId && parsed.frameSequence === navigationStatus.frameSequence && !newer(parsed.sequence, navigationStatus.sequence)) return false;
      navigationStatus = parsed; navigationAt = clock() - age; render(); return true; },
    acceptStatus(value, age = 0) {
      if (!value || !uint(value.bootId) || !value.bootId || !uint(value.carSession) || !value.carSession || !Number.isFinite(age) || age < 0 ||
        !value.manual || !uint(value.manual.ack_age) || !uint(value.manual.faults) ||
        ![value.manual.connected, value.manual.ble_guard].every(flag => flag === 0 || flag === 1 || typeof flag === "boolean")) return false;
      const manual = { ...value.manual };
      if (Array.isArray(manual.pad) && manual.pad.length === 8 && manual.pad.every(uint)) manual.pad = [...manual.pad]; else delete manual.pad;
      controlStatus = { bootId: value.bootId, carSession: value.carSession, manual, control: value.control,
        firmwareVersion: uint(value.firmwareVersion) ? value.firmwareVersion : null }; controlAt = clock() - age;
      const pad = manual.pad;
      const key = pad ? JSON.stringify([value.bootId, value.carSession, ...pad.slice(3, 7)]) : null;
      if (key !== lastLbKey && pad?.[3] === 4 && pad[4] === 80 && lbResults[pad[5]]) lastLbNotice = ` Último LB: ${lbResults[pad[5]]}.`;
      else if (pad && pad[3] !== 4) lastLbNotice = "";
      if (key !== null) lastLbKey = key;
      render(); return true;
    },
    getViewport: () => ({ ...view }),
    getRouteSnapshot: () => tracker.route ? structuredClone(tracker.route) : null,
    destroy() { destroyed = true; observer?.disconnect(); clearIntervalImpl(timer); for (const remove of listeners) remove(); } };
}
