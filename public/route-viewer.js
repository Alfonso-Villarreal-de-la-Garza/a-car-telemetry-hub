import { NavigationRecorder, POSE_MAX_AGE_MS } from "./navigation.js";
import { createViewReference, rawToView, rawHeadingToView, PRESENTATION_MAX_AGE_MS } from "./waypoints.js";
import { decodeRemoteWire } from "./remote-control.js";
import { parsePathFrame } from "./pursuit-ui.js";
import { clampMapViewport, mapViewToScreen, zoomMapViewport, panMapViewport, fitMapViewport, mapPlotGeometry } from "./map-viewport.js";

const uint = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
const newer = (a, b) => a !== b && ((a - b) >>> 0) < 0x80000000;
const identity = value => `${value.boot_id}:${value.frame_seq}`;
const clean = value => value === 0 ? 0 : value;
const feedbackReasons = ["Punto guardado", "Sin posición válida", "Posición vencida; repite X antes de mover el carrito", "Posición o enlace no válido",
  "Ruta llena (32 puntos)", "Punto duplicado; mueve el carrito antes del siguiente X", "Recorrido activo; no se añaden puntos", "La referencia cambió; inicia una ruta nueva"];
const closurePhases = ["Sin cierre activo", "Preparando cierre", "Alineando hacia el inicio", "Cerrando al inicio", "Recuperando ángulo inicial", "Circuito completado", "Falla", "Detenido"];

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
        !Array.isArray(point) || point.length !== 2 || point.some(coordinate => !Number.isInteger(coordinate) || Math.abs(coordinate) > 3000))) return null;
  const route = Object.fromEntries(["boot_id", "frame_seq", "car_session", "revision", "seq", "time_ms", "count", "home_heading_mdeg", "flags", "checksum32", "age_ms"].map(key => [key, clean(value[key])]));
  route.points_mm = value.points_mm.map(point => point.map(clean));
  return routeSnapshotChecksum(route) === route.checksum32 ? route : null;
}
export function parseRouteFeedback(wire) {
  const n = decodeRemoteWire(wire, "W1", 13, 192);
  if (!n || !n.every((value, index) => [9, 10, 11].includes(index) ? Number.isInteger(value) : uint(value)) || !n[0] || n[3] > 1 || n[4] > 7 ||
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
    if (before && identity(before) !== identity(next)) { this.retiredEpochs.push(identity(before)); this.retiredEpochs = this.retiredEpochs.slice(-8); }
    if (!next.count && (!before || before.revision !== next.revision)) this.feedback = null;
    this.route = next; this.receivedAt = now - next.age_ms - deliveryAgeMs; this.connected = true; return true;
  }
  acceptFeedback(wire) {
    const next = parseRouteFeedback(wire); if (!next || this.retiredSessions.includes(next.session)) return false;
    if (this.feedback?.session === next.session && !newer(next.seq, this.feedback.seq)) return false;
    this.feedback = next; return true;
  }
  disconnect() { this.connected = false; }
  view() {
    if (!this.route) return { route: null, held: true, ageMs: null, feedback: this.feedback };
    const ageMs = Math.max(0, this.clock() - this.receivedAt);
    return { route: this.route, held: !this.connected || ageMs >= 1500, ageMs,
      feedback: this.feedback?.session === this.route.car_session && (!this.feedback.accepted || identity(this.feedback) === identity(this.route)) ? this.feedback : null };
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
  const instruction = make("span", {}, "Xbox: X guarda · desde el último punto, centra la palanca y pulsa LB para cerrar al inicio · B o LB otra vez detienen");
  const fit = make("button", { type: "button", id: "route-fit" }, "Ajustar vista");
  const plus = make("button", { type: "button", "aria-label": "Acercar vista" }, "+");
  const minus = make("button", { type: "button", "aria-label": "Alejar vista" }, "−");
  header.append(instruction, fit, plus, minus);
  const svg = svgNode("svg", { id: "route-map", tabindex: "0", role: "img", "aria-label": "Ruta guardada en el carrito y posición estimada, solo lectura" });
  const footer = make("div", { class: "route-viewer-footer" });
  const summary = make("span", { id: "route-summary" }), poseLabel = make("span", { id: "route-pose" });
  const feedback = make("span", { id: "route-feedback", role: "status", "aria-live": "polite" });
  footer.append(summary, poseLabel, feedback); container.classList.add("route-viewer"); container.replaceChildren(header, svg, footer);
  let size = { width: 600, height: 300 }, view = clampMapViewport(), reference = null, presentation = null, lastMapPose = null;
  let gesture = null, destroyed = false, referenceRevision = 0, mission = null, missionAt = null, lastShape = null;
  const point = value => rawToView(value, reference);
  const text = (node, value) => { if (node.textContent !== value) node.textContent = value; };
  const routePoints = () => (tracker.route?.points_mm ?? []).map(([x, y]) => point({ x: x / 1000, y: y / 1000 }));
  const samePoseEpoch = route => lastMapPose && route && lastMapPose.pose.boot_id === route.boot_id && lastMapPose.pose.frame_seq === route.frame_seq;
  const fitView = () => { view = fitMapViewport(routePoints(), size, { minRadius: .5 }); render(); };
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
        committed = true; reference = next; referenceRevision++; view = clampMapViewport(); return { ok: true }; },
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
    for (const wire of Array.isArray(value.events) ? value.events.slice(-1) : []) tracker.acceptFeedback(wire);
    render(); return { pose: result, events: [] };
  }
  function onSourceDisconnect() {
    navigation.disconnect(); presentation = null; tracker.disconnect();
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
    text(summary, route ? `${route.count} puntos · regreso ${route.count ? (route.home_heading_mdeg / 1000).toFixed(1) + "°" : "sin definir"} · ${state.held ? "última ruta recibida" : "ruta del carrito"}` : "Esperando la ruta completa del carrito · los respaldos locales se conservan aparte");
    const pose = lastMapPose?.pose, poseAge = lastMapPose ? Math.max(0, clock() - lastMapPose.receivedAt) : Infinity;
    const displayed = pose ? point({ x: pose.x_mm / 1000, y: pose.y_mm / 1000 }) : null;
    text(poseLabel, displayed ? `X ${displayed.x.toFixed(3)} m · Y ${displayed.y.toFixed(3)} m · ${rawHeadingToView(pose.heading_mdeg / 1000, reference).toFixed(1)}°${poseAge >= 500 || !lastMapPose.connected ? " · última posición" : ""}${route && !samePoseEpoch(route) ? " · referencia distinta de la ruta" : ""}` : "Sin posición del carrito");
    const missionFresh = mission && clock() - missionAt < 5000 && route && mission.bootId === route.boot_id && mission.frameSequence === route.frame_seq;
    const status = state.feedback ? `${state.feedback.message} · ${route?.count ?? 0} puntos guardados` : route?.count === 0
      ? "Ruta vacía en el carrito · pulsa X en el Xbox para guardar el primer punto." : "Los puntos se guardan con X en el Xbox; este mapa solo los muestra.";
    text(feedback, `${missionFresh && mission.mode === 2 ? `${closurePhases[mission.phase]} · ${(mission.progressMm / 1000).toFixed(2)} m · ` : ""}${status}`);
    footer.dataset.state = state.held ? "stale" : "live";
    const points = routePoints(), shape = JSON.stringify([points, view, size, displayed, pose?.heading_mdeg, Boolean(pose && (!route || samePoseEpoch(route))), reference?.heading]);
    if (shape === lastShape) return; lastShape = shape;
    svg.setAttribute("viewBox", `0 0 ${size.width} ${size.height}`);
    const elements = [], geometry = mapPlotGeometry(size.width, size.height), step = view.radius <= 1 ? .25 : view.radius <= 4 ? .5 : 1;
    const label = (value, x, y) => svgNode("text", { x, y, fill: "#65788d", "font-size": 10 }, value);
    elements.push(svgNode("rect", { x: geometry.left, y: geometry.top, width: geometry.size, height: geometry.size, fill: "#fff", stroke: "#dce5ed" }));
    for (let offset = -Math.ceil(view.radius / step); offset <= Math.ceil(view.radius / step); offset++) {
      const x = view.x + offset * step, y = view.y + offset * step;
      const a = mapViewToScreen({ x, y: view.y - view.radius }, view, size), b = mapViewToScreen({ x, y: view.y + view.radius }, view, size);
      const c = mapViewToScreen({ x: view.x - view.radius, y }, view, size), d = mapViewToScreen({ x: view.x + view.radius, y }, view, size);
      elements.push(svgNode("line", { x1: a.x, y1: a.y, x2: b.x, y2: b.y, stroke: "#edf1f5" }), svgNode("line", { x1: c.x, y1: c.y, x2: d.x, y2: d.y, stroke: "#edf1f5" }));
    }
    elements.push(svgNode("polyline", { points: points.map(p => { const pixel = mapViewToScreen(p, view, size); return `${pixel.x},${pixel.y}`; }).join(" "), fill: "none", stroke: "#087b68", "stroke-width": 2.5 }));
    if (points.length > 1) {
      const first = mapViewToScreen(points[0], view, size), last = mapViewToScreen(points.at(-1), view, size);
      elements.push(svgNode("line", { x1: last.x, y1: last.y, x2: first.x, y2: first.y, stroke: "#8054a6", "stroke-width": 2,
        "stroke-dasharray": "7 5", "aria-label": "Cierre automático virtual: último punto al inicio" }));
      elements.push(label("Último", last.x + 10, last.y - 10));
    }
    points.forEach((p, index) => {
      const pixel = mapViewToScreen(p, view, size);
      const node = svgNode("g", { "aria-label": `Punto ${index + 1}: X ${p.x.toFixed(3)}, Y ${p.y.toFixed(3)} metros` });
      node.append(svgNode("circle", { cx: pixel.x, cy: pixel.y, r: index ? 7 : 10, fill: index ? "#fff" : "#087b68", stroke: "#087b68", "stroke-width": 2 }),
        svgNode("text", { x: pixel.x, y: pixel.y + 3, "text-anchor": "middle", "font-size": 9, fill: index ? "#087b68" : "#fff" }, String(index + 1)));
      elements.push(node);
    });
    if (points.length) {
      const first = mapViewToScreen(points[0], view, size), homeYaw = rawHeadingToView(route.home_heading_mdeg / 1000, reference);
      elements.push(label("Inicio / ángulo inicial", first.x + 12, first.y - 12));
      elements.push(svgNode("path", { d: "M0 -23 L-4 -16 L4 -16 Z", fill: "#087b68",
        transform: `translate(${first.x} ${first.y}) rotate(${-homeYaw})`, "aria-label": "Orientación guardada del primer punto" }));
    }
    if (pose && (!route || samePoseEpoch(route))) {
      const pixel = mapViewToScreen(displayed, view, size), yaw = rawHeadingToView(pose.heading_mdeg / 1000, reference);
      elements.push(svgNode("path", { d: "M0 -14 L-9 9 L0 5 L9 9 Z", fill: "#2c6cb0", stroke: "#fff", "stroke-width": 1.5,
        transform: `translate(${pixel.x} ${pixel.y}) rotate(${-yaw})`, "aria-label": "Robot: última posición estimada" }));
    }
    elements.push(label("+X / frente ↑ · +Y ←", geometry.left + 5, geometry.top + 13));
    elements.push(label("Verde: puntos enseñados · punteado: cierre automático", geometry.left + 5, geometry.top + geometry.size - 18));
    elements.push(label("Rueda: zoom · arrastrar: desplazar la vista", geometry.left + 5, geometry.top + geometry.size - 6));
    svg.replaceChildren(...elements);
  }
  const pixel = event => { const bounds = svg.getBoundingClientRect(); return { x: event.clientX - bounds.left, y: event.clientY - bounds.top }; };
  on(fit, "click", fitView);
  for (const [button, factor] of [[plus, 1.3], [minus, 1 / 1.3]]) on(button, "click", () => { view = zoomMapViewport(view, factor, { x: size.width / 2, y: size.height / 2 }, size); render(); });
  on(svg, "wheel", event => { event.preventDefault(); view = zoomMapViewport(view, Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * .005), pixel(event), size); render(); }, { passive: false });
  on(svg, "pointerdown", event => { if (event.button !== 0) return; event.preventDefault(); gesture = { id: event.pointerId, pixel: pixel(event), view }; svg.setPointerCapture?.(event.pointerId); });
  on(svg, "pointermove", event => { if (!gesture || gesture.id !== event.pointerId) return; const p = pixel(event); view = panMapViewport(gesture.view, { x: p.x - gesture.pixel.x, y: p.y - gesture.pixel.y }, size); render(); });
  const end = event => { if (gesture?.id === event.pointerId) { gesture = null; if (svg.hasPointerCapture?.(event.pointerId)) svg.releasePointerCapture(event.pointerId); } };
  on(svg, "pointerup", end); on(svg, "pointercancel", end);
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null; observer?.observe(container);
  const timer = setIntervalImpl(render, 100); resize();
  return { resize, render, getCurrentRawPose: () => navigation.currentPose(clock()), getPosePresentation, getDisplayedReferenceSample,
    prepareDisplayedReferenceZero, resetReference, clearPosePresentation() { presentation = null; render(); },
    canZeroReference: () => Boolean(navigation.currentPose(clock())),
    zeroReference() { if (!navigation.currentPose(clock())) return { ok: false, message: "Espera una posición vigente." }; const plan = prepareDisplayedReferenceZero(); const result = plan.ok ? plan.commit() : plan; if (result.ok) plan.render(); return result; },
    acceptPose, acceptNavigation, onSourceDisconnect,
    acceptCapture(wire) { const accepted = tracker.acceptFeedback(wire); render(); return { kind: accepted ? "observed" : "ignored" }; },
    acceptDrops() { return { kind: "observed" }; },
    acceptRoute(value, age = 0, options = {}) { if (value === null) { tracker.disconnect(); render(); return false; }
      const first = tracker.route === null; const accepted = tracker.accept(value, age, options); if (accepted && first) fitView(); else render(); return accepted; },
    acceptPath(wire, age = 0) { const parsed = parsePathFrame(wire); if (parsed && Number.isFinite(age) && age >= 0) { mission = parsed; missionAt = clock() - age; } render(); },
    getRouteSnapshot: () => tracker.route ? structuredClone(tracker.route) : null,
    destroy() { destroyed = true; observer?.disconnect(); clearIntervalImpl(timer); for (const remove of listeners) remove(); } };
}
