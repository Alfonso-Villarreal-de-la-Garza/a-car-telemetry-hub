import {
  MAX_ROUTE_FILE_BYTES, createRoute, validateRoute,
  parseRoute, serializeRoute, routeLength, addPoint, movePoint, removePoint, reorderPoint,
} from "./routes.js";
import { NavigationRecorder, POSE_MAX_AGE_MS, validatePose } from "./navigation.js";

export const ROUTE_LIBRARY_KEY = "acar.routes.v1";
export const ROUTE_DRAFT_KEY = "acar.route-draft.v1";
export const PRESENTATION_MAX_AGE_MS = 5000;
export const presentationAge = ageMs => ageMs < 1000 ? "<1 s" : `${Math.floor(ageMs / 1000)} s`;
const SVG = "http://www.w3.org/2000/svg";
const MAX_SAVED_ROUTES = 32;
const rounded = value => Math.round(value * 1000) / 1000 || 0;
const normalizeHeading = value => ((value + 180) % 360 + 360) % 360 - 180;
const withoutRoundoffZero = value => Math.abs(value) < 1e-12 ? 0 : value;

// View coordinates never replace canonical route/P1/W1 coordinates. Raw
// odometry can exceed route bounds, so displayed positions are not clamped.
export function createViewReference(value) {
  const pose = validatePose(value);
  if (!pose?.valid) throw new Error("Se necesita una posición válida para fijar el cero de vista.");
  return { x: pose.x_mm / 1000, y: pose.y_mm / 1000, heading: pose.heading_mdeg / 1000,
    boot_id: pose.boot_id, frame_seq: pose.frame_seq,
    wheel_diameter_um: pose.wheel_diameter_um, track_um: pose.track_um };
}
export function rawToView(point, reference) {
  if (!reference) return { x: point.x, y: point.y };
  const angle = reference.heading * Math.PI / 180, cosine = Math.cos(angle), sine = Math.sin(angle);
  const x = point.x - reference.x, y = point.y - reference.y;
  return { x: withoutRoundoffZero(cosine * x + sine * y), y: withoutRoundoffZero(-sine * x + cosine * y) };
}
export function viewToRaw(point, reference) {
  if (!reference) return { x: point.x, y: point.y };
  const angle = reference.heading * Math.PI / 180, cosine = Math.cos(angle), sine = Math.sin(angle);
  return { x: reference.x + cosine * point.x - sine * point.y,
    y: reference.y + sine * point.x + cosine * point.y };
}
export function rawHeadingToView(heading, reference) {
  return normalizeHeading(heading - (reference?.heading || 0));
}

// A single scale in both directions preserves metric distances at any aspect.
export function worldToScreen(point, view, size) {
  const scale = size.width / view.span;
  return { x: size.width / 2 + (point.x - view.x) * scale,
    y: size.height / 2 - (point.y - view.y) * scale };
}
export function screenToWorld(point, view, size) {
  const scale = size.width / view.span;
  return { x: view.x + (point.x - size.width / 2) / scale,
    y: view.y - (point.y - size.height / 2) / scale };
}
export function fitViewport(points, size) {
  if (!points.length) return { x: 0, y: 0, span: 10 };
  const xs = points.map(point => point.x), ys = points.map(point => point.y);
  const lowX = Math.min(...xs), highX = Math.max(...xs), lowY = Math.min(...ys), highY = Math.max(...ys);
  const aspect = Math.max(1, size.width) / Math.max(1, size.height);
  return { x: (lowX + highX) / 2, y: (lowY + highY) / 2,
    span: Math.max(2, (highX - lowX) * 1.25, (highY - lowY) * aspect * 1.25) };
}

export function mountWaypointEditor(container, { storage, onChange = () => {}, clock = () => performance.now() } = {}) {
  if (!container) throw new Error("Falta el contenedor del editor de rutas.");
  const doc = container.ownerDocument || document;
  let storageIssue = "";
  if (storage === undefined) {
    try { storage = globalThis.localStorage; }
    catch { storage = null; storageIssue = "Almacenamiento local no disponible; exporta la ruta para conservarla."; }
  }
  if (!storage) storageIssue = "Almacenamiento local no disponible; exporta la ruta para conservarla.";
  let route = createRoute(), library = [], selected = -1, mode = "add";
  let view = { x: 0, y: 0, span: 10 }, size = { width: 600, height: 220 };
  let history = [], gesture = null, destroyed = false, revision = 0, importNumber = 0;
  const navigation = new NavigationRecorder();
  // Display history is separate from fresh measurements/X capture. Only the
  // explicit bounded local-view reset API may zero a displayed raw baseline.
  let posePresentation = null;
  let alignPending = false, viewReference = null, pursuitLocked = false;
  const listeners = [], urls = new Set(), timers = new Set();
  const number = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 2 });
  const element = (tag, attributes = {}, text) => {
    const result = doc.createElement(tag);
    for (const [key, value] of Object.entries(attributes)) result.setAttribute(key, String(value));
    if (text !== undefined) result.textContent = text;
    return result;
  };
  const svgElement = (tag, attributes = {}, text) => {
    const result = doc.createElementNS(SVG, tag);
    for (const [key, value] of Object.entries(attributes)) result.setAttribute(key, String(value));
    if (text !== undefined) result.textContent = text;
    return result;
  };
  const button = (id, text, label = text) => element("button", { id, type: "button", "aria-label": label, title: label }, text);
  const listen = (target, event, callback, options) => {
    target.addEventListener(event, callback, options);
    listeners.push(() => target.removeEventListener(event, callback, options));
  };
  const row = className => element("div", { class: className });
  const name = element("input", { id: "wp-name", type: "text", maxlength: 80, "aria-label": "Nombre de la ruta", placeholder: "Nombre de ruta" });
  const save = button("wp-save", "Guardar", "Guardar ruta en este navegador");
  const routes = element("select", { id: "wp-routes", "aria-label": "Rutas guardadas" });
  const load = button("wp-load", "Cargar", "Cargar la ruta seleccionada");
  const importButton = button("wp-import", "Importar", "Importar ruta JSON");
  const exportButton = button("wp-export", "Exportar", "Exportar ruta JSON");
  const file = element("input", { id: "wp-file", type: "file", accept: ".json,application/json", hidden: "", "aria-label": "Archivo de ruta JSON" });
  const storageRow = row("waypoint-storage");
  storageRow.append(name, save, routes, load, importButton, exportButton, file);
  const tools = row("waypoint-tools");
  const modeButtons = Object.fromEntries([["add", "Añadir"], ["move", "Mover"], ["delete", "Borrar"], ["pan", "Mapa"]].map(([key, text]) => {
    const result = button(`wp-mode-${key}`, text, key === "pan" ? "Desplazar el mapa" : `${text} puntos`);
    result.className = "waypoint-mode";
    tools.append(result);
    return [key, result];
  }));
  const undo = button("wp-undo", "↶", "Deshacer cambio");
  const clear = button("wp-clear", "Vaciar", "Vaciar borrador; se puede deshacer");
  const zoomIn = button("wp-zoom-in", "+", "Acercar mapa");
  const zoomOut = button("wp-zoom-out", "−", "Alejar mapa");
  const fit = button("wp-fit", "Ajustar", "Ver la ruta completa");
  const center = button("wp-center", "Origen", "Centrar mapa en el origen");
  const record = button("wp-record", "Grabar X", "Grabar la posición actual del carrito al pulsar X en Xbox");
  record.setAttribute("aria-pressed", "false"); record.disabled = true;
  const align = button("wp-align", "Alinear origen", "Confirmar la alineación del borrador con el origen actual del carrito");
  align.hidden = true;
  tools.append(undo, clear, zoomIn, zoomOut, fit, center, record, align);
  const canvas = row("waypoint-canvas");
  const svg = svgElement("svg", { id: "wp-map", role: "application", tabindex: 0,
    "aria-label": "Editor de waypoints en metros", "aria-describedby": "wp-status" });
  const carLayer = svgElement("g", { "pointer-events": "none" });
  let mapSnapshot = null, carMarker = null, carTransform = null;
  canvas.append(svg);
  const selection = row("waypoint-selection");
  const pointSelect = element("select", { id: "wp-point", "aria-label": "Punto seleccionado" });
  const x = element("input", { id: "wp-x", type: "number", step: ".01", "aria-label": "Coordenada X de vista en metros" });
  const y = element("input", { id: "wp-y", type: "number", step: ".01", "aria-label": "Coordenada Y de vista en metros" });
  const xLabel = element("label", { for: "wp-x" }, "X");
  const yLabel = element("label", { for: "wp-y" }, "Y");
  const apply = button("wp-apply", "Aplicar", "Aplicar coordenadas del punto");
  const earlier = button("wp-earlier", "↑", "Adelantar punto en la ruta");
  const later = button("wp-later", "↓", "Retrasar punto en la ruta");
  const remove = button("wp-remove", "Quitar", "Borrar el punto seleccionado");
  selection.append(pointSelect, xLabel, x, yLabel, y, apply, earlier, later, remove);
  const footer = row("waypoint-footer");
  const summary = element("span", { id: "wp-summary" });
  const cursor = element("span", { id: "wp-cursor" }, "X → · Y ↑ · metros");
  const status = element("span", { id: "wp-status", role: "status", "aria-live": "polite" });
  const poseCaption = element("span", { id: "wp-pose", class: "waypoint-pose" }, "Sin posición válida del carrito · X no graba");
  const pursuitContainer = element("div", { id: "wp-pursuit", class: "pursuit-controls", "aria-label": "Recorrido autónomo de ida y vuelta" });
  footer.append(summary, cursor, poseCaption, status, pursuitContainer);
  container.classList.add("waypoint-editor");
  container.replaceChildren(storageRow, tools, canvas, selection, footer);

  function message(text, error = false) {
    status.textContent = text;
    status.dataset.state = error ? "error" : "info";
  }
  function storageRead(key) {
    if (!storage) return null;
    try { return storage.getItem(key); }
    catch { storageIssue = "Almacenamiento local bloqueado; usa Exportar para conservar la ruta."; return null; }
  }
  function storageWrite(key, value) {
    if (!storage) return false;
    try { storage.setItem(key, value); return true; }
    catch { storageIssue = "No se pudo guardar en el navegador; usa Exportar para conservar la ruta."; return false; }
  }
  function draft() {
    const text = storageRead(ROUTE_DRAFT_KEY);
    if (!text) return;
    try { route = parseRoute(text, { allowDraft: true }); selected = route.points.length - 1; }
    catch { storageIssue = "El borrador guardado no es válido. Puedes crear o importar otra ruta."; }
  }
  function readLibrary() {
    const text = storageRead(ROUTE_LIBRARY_KEY);
    if (!text) return;
    try {
      if (text.length > 1024 * 1024) throw new Error();
      const value = JSON.parse(text);
      if (!value || value.version !== 1 || !Array.isArray(value.routes) || value.routes.length > MAX_SAVED_ROUTES) throw new Error();
      const parsed = value.routes.map(item => validateRoute(item));
      if (new Set(parsed.map(item => item.name)).size !== parsed.length) throw new Error();
      library = parsed;
    } catch { storageIssue = "La biblioteca local no es válida. Las nuevas rutas se pueden exportar."; }
  }
  function saveDraft() {
    const persisted = storageWrite(ROUTE_DRAFT_KEY, serializeRoute(route, { allowDraft: true }));
    if (!persisted) message(storageIssue, true);
  }
  function remember() {
    history.push(serializeRoute(route, { allowDraft: true }));
    if (history.length > 50) history.shift();
  }
  function commit(next, notice, { keepHistory = true, fromCapture = false } = {}) {
    if (pursuitLocked) throw new Error("La ruta está bloqueada durante la carga o el recorrido autónomo; pulsa Detener antes de editar.");
    const valid = validateRoute(next, { allowDraft: true });
    const paused = !fromCapture && navigation.pause();
    if (!fromCapture) alignPending = false;
    if (keepHistory) remember();
    route = valid; revision++;
    selected = Math.min(selected, route.points.length - 1);
    name.value = route.name;
    render();
    message(paused ? `Grabación X pausada. ${notice}` : notice);
    saveDraft();
    onChange(validateRoute(route, { allowDraft: true }));
  }
  function attempt(action) {
    try { action(); }
    catch (error) { message(error.message || "No se pudo actualizar la ruta.", true); }
  }
  function withName(allowDraft = true) {
    return validateRoute({ ...route, name: name.value }, { allowDraft });
  }
  function updateLibrary(selectedName = routes.value) {
    routes.replaceChildren(element("option", { value: "" }, library.length ? "Rutas guardadas…" : "Sin rutas guardadas"));
    for (const item of library) routes.append(element("option", { value: item.name }, item.name));
    routes.value = selectedName;
    load.disabled = !routes.value;
    save.textContent = library.some(item => item.name === name.value.trim()) ? "Actualizar" : "Guardar";
  }
  function gridStep(scale) {
    const desired = 55 / scale;
    const power = 10 ** Math.floor(Math.log10(desired));
    return [1, 2, 5, 10].find(value => value * power >= desired) * power;
  }
  function sameOrigin(pose) {
    const origin = route.frame.pose_origin;
    return Boolean(pose && origin && origin.boot_id === pose.boot_id && origin.frame_seq === pose.frame_seq);
  }
  function displayedPoint(point) { return rawToView(point, viewReference); }
  function displayedPoints() { return route.points.map(displayedPoint); }
  function getDisplayedReferenceSample(now = clock()) {
    if (!posePresentation || posePresentation.record !== navigation.pose || navigation.pose?.valid !== 1 ||
        !Number.isFinite(now) || !Number.isFinite(posePresentation.expiresAt) || navigation.expiresAt === null) return null;
    const ageMs = POSE_MAX_AGE_MS + now - posePresentation.expiresAt;
    if (!Number.isFinite(ageMs) || ageMs < 0 || ageMs >= PRESENTATION_MAX_AGE_MS) return null;
    return { pose: { ...posePresentation.pose }, source: navigation.source, ageMs, expiresAt: posePresentation.expiresAt };
  }
  function getPosePresentation() {
    if (!posePresentation) return null;
    const now = clock(), { pose, expiresAt } = posePresentation;
    const ageMs = Math.max(0, POSE_MAX_AGE_MS + now - expiresAt);
    if (ageMs >= PRESENTATION_MAX_AGE_MS) { posePresentation = null; return null; }
    return { pose: { ...pose }, ageMs,
      fresh: navigation.fresh(now) && now < expiresAt && navigation.pose === posePresentation.record };
  }
  function updatePosePresentation(result) {
    if (result.kind === "replay") return;
    if (["invalid", "disconnected", "frame", "source", "geometry"].includes(result.kind)) posePresentation = null;
    if (result.kind === "invalid" || result.kind === "disconnected" || navigation.pose?.valid !== 1 || navigation.expiresAt === null) {
      posePresentation = null; return;
    }
    // A duplicate can shorten an existing display deadline, never recreate a
    // display cleared by a disconnect/reset or extend the sample's age.
    if (result.pose) posePresentation = { pose: { ...navigation.pose }, record: navigation.pose, expiresAt: navigation.expiresAt };
    else if (posePresentation?.record === navigation.pose) posePresentation.expiresAt = Math.min(posePresentation.expiresAt, navigation.expiresAt);
  }
  function clearPosePresentation() {
    posePresentation = null; renderNavigation(); renderMap();
  }
  function resetReference() {
    const hadReference = viewReference !== null;
    if (gesture?.kind === "point" && gesture.changed) { route = gesture.original; history.pop(); revision++; saveDraft(); }
    if (gesture && svg.hasPointerCapture?.(gesture.pointer)) svg.releasePointerCapture(gesture.pointer);
    gesture = null; importNumber++;
    viewReference = null; navigation.pause(); alignPending = false;
    if (posePresentation && !getPosePresentation()?.fresh) posePresentation = null;
    render();
    return hadReference;
  }
  function canZeroReference() {
    const pose = navigation.currentPose(clock());
    return Boolean(!destroyed && pose && (!route.points.length || sameOrigin(pose)));
  }
  function zeroReference() {
    let nextReference, restoredRoute;
    try {
      const pose = navigation.currentPose(clock());
      if (destroyed || !pose) throw new Error("Espera una posición vigente del carrito antes de fijar el cero.");
      if (route.points.length && !sameOrigin(pose)) throw new Error("Alinea el origen de la ruta o vacía el borrador antes de fijar el cero.");
      nextReference = createViewReference(pose);
      restoredRoute = gesture?.kind === "point" && gesture.changed ? validateRoute(gesture.original, { allowDraft: true }) : route;
      for (const point of restoredRoute.points) {
        const displayed = rawToView(point, nextReference);
        if (![displayed.x, displayed.y].every(Number.isFinite)) throw new Error("La ruta no permite fijar esta referencia.");
      }
    } catch (error) { return { ok: false, message: error.message || "No se pudo fijar el cero de vista." }; }
    return commitViewReference(nextReference, restoredRoute);
  }
  function commitViewReference(nextReference, restoredRoute) {
    if (gesture?.kind === "point" && gesture.changed) { route = restoredRoute; history.pop(); }
    if (gesture && svg.hasPointerCapture?.(gesture.pointer)) svg.releasePointerCapture(gesture.pointer);
    gesture = null; importNumber++; revision++;
    viewReference = nextReference; view = { x: 0, y: 0, span: 10 };
    navigation.pause(); alignPending = false;
    const notice = "Cero de vista fijado. Ruta y JSON conservan coordenadas originales; vuelve a habilitar Grabar X.";
    render(); message(notice); saveDraft();
    return { ok: true, message: notice };
  }
  function prepareDisplayedReferenceZero(now = clock()) {
    const sample = getDisplayedReferenceSample(now);
    if (destroyed || !sample) return { ok: false, message: "Espera una posición mostrada de menos de cinco segundos." };
    let nextReference, restoredRoute;
    try {
      if (route.points.length && !sameOrigin(sample.pose)) throw new Error("Alinea el origen de la ruta o vacía el borrador antes de fijar el cero.");
      nextReference = createViewReference(sample.pose);
      restoredRoute = gesture?.kind === "point" && gesture.changed ? validateRoute(gesture.original, { allowDraft: true }) : route;
      for (const point of restoredRoute.points) {
        const displayed = rawToView(point, nextReference);
        if (![displayed.x, displayed.y].every(Number.isFinite)) throw new Error("La ruta no permite fijar esta referencia.");
      }
    } catch (error) { return { ok: false, message: error.message || "No se pudo fijar el cero de vista." }; }
    const record = navigation.pose, deadline = navigation.expiresAt, source = navigation.source;
    const expectedRevision = revision, expectedRoute = route, expectedGesture = gesture;
    const previousState = { history: [...history], importNumber, revision, route, viewReference, view,
      recording: navigation.recording, armPose: navigation.armPose, alignPending };
    let committed = false;
    const ready = () => !committed && !destroyed && navigation.pose === record && navigation.expiresAt === deadline &&
      navigation.source === source && posePresentation?.record === record && revision === expectedRevision && route === expectedRoute && gesture === expectedGesture;
    return { ok: true, ...sample, ready,
      commit() {
        if (!ready()) return { ok: false, message: "Las lecturas cambiaron; vuelve a pulsar Reset." };
        // The validated model commit performs no rendering, storage or event
        // callbacks. The caller can commit IMU/wheel offsets atomically first.
        committed = true;
        if (gesture?.kind === "point" && gesture.changed) { route = restoredRoute; history.pop(); }
        gesture = null; importNumber++; revision++;
        viewReference = nextReference; view = { x: 0, y: 0, span: 10 };
        navigation.pause(); alignPending = false;
        return { ok: true };
      },
      rollback() {
        if (!committed) return;
        ({ importNumber, revision, route, viewReference, view, alignPending } = previousState);
        history = [...previousState.history]; gesture = expectedGesture;
        navigation.recording = previousState.recording; navigation.armPose = previousState.armPose;
        committed = false;
      },
      render() {
        if (!committed) return;
        if (expectedGesture && svg.hasPointerCapture?.(expectedGesture.pointer)) svg.releasePointerCapture(expectedGesture.pointer);
        render(); message("Cero de vista fijado. Ruta y JSON conservan coordenadas originales; vuelve a habilitar Grabar X."); saveDraft();
      },
    };
  }
  function renderNavigation() {
    const pose = navigation.currentPose(clock());
    const recordingPose = navigation.currentRecordingPose(clock());
    record.disabled = pursuitLocked || (!navigation.recording && !recordingPose);
    record.textContent = navigation.recording ? "Grabando X" : "Grabar X";
    record.setAttribute("aria-pressed", String(navigation.recording));
    align.hidden = !pose || !route.points.length || (sameOrigin(pose) && !alignPending);
    align.textContent = alignPending ? "Confirmar origen" : "Alinear origen";
    align.disabled = pursuitLocked;
    const presentation = getPosePresentation(), shown = presentation?.pose;
    const point = shown ? displayedPoint({ x: shown.x_mm / 1000, y: shown.y_mm / 1000 }) : null;
    poseCaption.textContent = shown
      ? `Última posición P1${viewReference ? " · vista relativa" : ""} · X ${number.format(point.x)} · Y ${number.format(point.y)} m · giro ${number.format(rawHeadingToView(shown.heading_mdeg / 1000, viewReference))}° · edad ${presentationAge(presentation.ageMs)}${route.points.length && !sameOrigin(shown) ? " · origen sin alinear" : ""}${navigation.recording && !presentation.fresh ? " · grabación X activa; solo capturas validadas" : ""}`
      : navigation.recording ? "Sin posición visible · grabación X activa; solo capturas validadas" : "Sin actualización de posición · X no graba";
    poseCaption.dataset.state = shown ? presentation.fresh ? "live" : "stale" : "waiting";
  }
  function renderCar() {
    const presentation = getPosePresentation(), pose = presentation?.pose;
    if (!pose || (route.points.length && !sameOrigin(pose))) {
      carMarker?.remove(); carMarker = null; carTransform = null; return;
    }
    if (!carMarker) {
      carMarker = svgElement("g", { id: "wp-car", role: "img", "aria-label": "Posición y rumbo estimados del carrito" });
      carMarker.append(svgElement("path", { d: "M13 0 -8 -7 -5 0 -8 7Z", fill: "#2c6cb0", stroke: "#fff", "stroke-width": 1.5 }));
      carMarker.append(svgElement("circle", { cx: 0, cy: 0, r: 2, fill: "#fff" }));
      carLayer.append(carMarker);
    }
    const point = worldToScreen(displayedPoint({ x: pose.x_mm / 1000, y: pose.y_mm / 1000 }), view, size);
    const transform = `translate(${point.x} ${point.y}) rotate(${-rawHeadingToView(pose.heading_mdeg / 1000, viewReference)})`;
    if (transform !== carTransform) { carMarker.setAttribute("transform", transform); carTransform = transform; }
    carMarker.setAttribute("opacity", "1");
    carMarker.setAttribute("aria-label", `Última posición y rumbo estimados del carrito, edad ${presentationAge(presentation.ageMs)}`);
  }
  function renderMap() {
    const snapshot = [route, viewReference, view.x, view.y, view.span, size.width, size.height, selected, mode];
    if (mapSnapshot && snapshot.every((value, index) => value === mapSnapshot[index])) { renderCar(); return; }
    mapSnapshot = snapshot;
    svg.setAttribute("viewBox", `0 0 ${size.width} ${size.height}`);
    const scale = size.width / view.span;
    const left = view.x - view.span / 2, right = view.x + view.span / 2;
    const top = view.y + size.height / (2 * scale), bottom = view.y - size.height / (2 * scale);
    const step = gridStep(scale), grid = svgElement("g", { class: "waypoint-grid", "aria-hidden": "true" });
    for (let value = Math.ceil(left / step) * step, count = 0; value <= right && count < 100; value += step, count++) {
      const p = worldToScreen({ x: value, y: 0 }, view, size);
      grid.append(svgElement("line", { x1: p.x, y1: 0, x2: p.x, y2: size.height, stroke: "#dce5ed", "stroke-width": 1 }));
      grid.append(svgElement("text", { x: p.x + 3, y: size.height - 5, fill: "#52647a", "font-size": 10 }, number.format(rounded(value))));
    }
    for (let value = Math.ceil(bottom / step) * step, count = 0; value <= top && count < 100; value += step, count++) {
      const p = worldToScreen({ x: 0, y: value }, view, size);
      grid.append(svgElement("line", { x1: 0, y1: p.y, x2: size.width, y2: p.y, stroke: "#dce5ed", "stroke-width": 1 }));
      if (p.y > 12 && p.y < size.height - 14) grid.append(svgElement("text", { x: 4, y: p.y - 3, fill: "#52647a", "font-size": 10 }, number.format(rounded(value))));
    }
    const origin = worldToScreen({ x: 0, y: 0 }, view, size);
    if (origin.x >= 0 && origin.x <= size.width) grid.append(svgElement("line", { x1: origin.x, y1: 0, x2: origin.x, y2: size.height, stroke: "#9badbf", "stroke-width": 1.5 }));
    if (origin.y >= 0 && origin.y <= size.height) grid.append(svgElement("line", { x1: 0, y1: origin.y, x2: size.width, y2: origin.y, stroke: "#9badbf", "stroke-width": 1.5 }));
    const path = svgElement("polyline", { class: "waypoint-path", fill: "none", stroke: "#08735d", "stroke-width": 2.5,
      points: displayedPoints().map(point => { const p = worldToScreen(point, view, size); return `${p.x},${p.y}`; }).join(" "), "pointer-events": "none" });
    const nodes = svgElement("g");
    route.points.forEach((point, index) => {
      const displayed = displayedPoint(point), p = worldToScreen(displayed, view, size);
      const node = svgElement("g", { class: "waypoint-node", "data-index": index,
        role: "button", "aria-pressed": String(index === selected),
        "aria-label": `Punto ${index + 1}: X ${rounded(displayed.x)}, Y ${rounded(displayed.y)} metros de vista`, tabindex: -1 });
      node.append(svgElement("circle", { cx: p.x, cy: p.y, r: 15, fill: "transparent" }));
      node.append(svgElement("circle", { cx: p.x, cy: p.y, r: index === selected ? 9 : 7,
        fill: index === selected ? "#08735d" : "#fff", stroke: "#08735d", "stroke-width": 2 }));
      node.append(svgElement("text", { x: p.x, y: p.y + 3.5, "text-anchor": "middle", "font-size": 10,
        "font-weight": 700, fill: index === selected ? "#fff" : "#08735d", "pointer-events": "none" }, index + 1));
      nodes.append(node);
    });
    const frame = svgElement("text", { x: size.width - 7, y: 13, "text-anchor": "end", fill: "#52647a", "font-size": 10, "pointer-events": "none" }, viewReference ? "Vista relativa · JSON original · m" : "Mapa local · m");
    svg.replaceChildren(grid, path, nodes, carLayer, frame);
    renderCar();
    svg.style.cursor = mode === "pan" ? "grab" : mode === "delete" ? "not-allowed" : mode === "move" ? "move" : "crosshair";
  }
  function render() {
    renderMap();
    pointSelect.replaceChildren(element("option", { value: -1 }, route.points.length ? "Selecciona punto" : "Sin puntos"));
    route.points.forEach((_, index) => pointSelect.append(element("option", { value: index }, `Punto ${index + 1}`)));
    pointSelect.value = String(selected);
    const point = route.points[selected] ? displayedPoint(route.points[selected]) : null;
    x.value = point ? String(rounded(point.x)) : ""; y.value = point ? String(rounded(point.y)) : "";
    for (const input of [x, y, apply, remove]) input.disabled = pursuitLocked || !point;
    earlier.disabled = pursuitLocked || !point || selected === 0;
    later.disabled = pursuitLocked || !point || selected === route.points.length - 1;
    undo.disabled = pursuitLocked || !history.length; clear.disabled = pursuitLocked || !route.points.length;
    name.disabled = pursuitLocked; importButton.disabled = pursuitLocked;
    for (const [key, button] of Object.entries(modeButtons)) button.setAttribute("aria-pressed", String(key === mode));
    summary.textContent = `${route.points.length} puntos · ${number.format(routeLength(route))} m · edición local`;
    updateLibrary();
    load.disabled = pursuitLocked || !routes.value;
    renderNavigation();
  }
  function resize() {
    if (destroyed) return;
    const bounds = svg.getBoundingClientRect();
    if (bounds.width > 0 && bounds.height > 0) size = { width: bounds.width, height: bounds.height };
    renderMap();
  }
  function coordinates(event) {
    const bounds = svg.getBoundingClientRect();
    const point = screenToWorld({ x: (event.clientX - bounds.left) * size.width / Math.max(1, bounds.width),
      y: (event.clientY - bounds.top) * size.height / Math.max(1, bounds.height) }, view, size);
    return { x: rounded(point.x), y: rounded(point.y) };
  }
  function select(index) { selected = index; render(); }
  function deleteSelected() {
    if (selected < 0) return;
    commit(removePoint(withName(), selected), "Punto eliminado. Puedes deshacer el cambio.");
  }
  function changeMode(next) {
    mode = next; render();
    message({ add: "Clic para añadir; arrastra un punto para moverlo.", move: "Selecciona y arrastra un punto, o edita X/Y.", delete: "Toca un punto para borrarlo. Deshacer recupera el cambio.", pan: "Arrastra el mapa para desplazar la vista." }[mode]);
  }
  function pausedNavigation(reason) {
    navigation.pause(); alignPending = false;
    renderNavigation(); renderMap();
    message(reason, true);
  }
  function navigationPoseResult(result, wasRecording) {
    if (["frame", "source", "geometry"].includes(result.kind)) {
      resetReference();
      alignPending = false;
      if (wasRecording || (route.points.length && !sameOrigin(navigation.currentPose(clock())))) {
        message("Grabación X pausada: cambió la referencia, conexión o geometría. Comprueba el origen y vuelve a habilitar.", true);
      }
    } else if (["stale", "disconnected"].includes(result.kind) && wasRecording && !navigation.recording) {
      message("Grabación X pausada: falta una posición vigente del carrito.", true);
    }
  }
  function consumeCapture(result) {
    if (result.kind === "point") {
      try {
        if (pursuitLocked) { navigation.pause(); return; }
        if (gesture?.kind === "point" || !sameOrigin(result.event)) {
          pausedNavigation("Grabación X pausada: termina la edición y confirma el origen."); return;
        }
        const next = addPoint(route, result.point); selected = next.points.length - 1;
        if (selected === 0) next.frame.home_heading_deg = result.event.heading_mdeg / 1000;
        commit(next, `X guardó el punto ${selected + 1} en la posición del carrito.`, { fromCapture: true });
      } catch (error) { message(`X no añadió un punto: ${error.message}`, true); }
    } else if (result.kind === "rejected" || result.kind === "baseline" && result.message)
      message(`X no añadió un punto: ${result.message}. Repite X antes de mover el carrito. Último punto guardado: ${route.points.length}.`, true);
    else if (result.kind === "baseline" && result.event?.accepted)
      message(`X no se guardó porque la grabación no estaba activa. Activa Grabar X y repite la pulsación antes de mover el carrito. Último punto guardado: ${route.points.length}.`, true);
    else if (result.kind === "gap") pausedNavigation("Grabación X pausada: faltan eventos entre pulsaciones. Revisa la ruta antes de continuar.");
    else if (result.kind === "late") message(`X descartada: espera una muestra posterior y repite X antes de mover el carrito. Último punto guardado: ${route.points.length}.`, true);
    else if (["frame", "session", "stale"].includes(result.kind)) {
      pausedNavigation("Grabación X pausada: cambió el arranque o falta posición vigente. Comprueba el origen y vuelve a habilitar.");
    }
  }
  function acceptPose(value, ageMs = 0, options = {}) {
    const wasRecording = navigation.recording;
    const result = navigation.acceptPose(value, options.observedAt ?? clock(), ageMs, options.source || "usb");
    navigationPoseResult(result, wasRecording); updatePosePresentation(result); renderNavigation(); renderMap();
    return result;
  }
  function acceptCapture(value, options = {}) {
    const result = navigation.acceptCapture(value, options.observedAt ?? clock());
    consumeCapture(result); renderNavigation(); renderMap();
    return result;
  }
  function acceptNavigation(value, options = {}) {
    const wasRecording = navigation.recording;
    const result = navigation.acceptNavigation(value, options.observedAt ?? clock(), options);
    navigationPoseResult(result.pose, wasRecording);
    updatePosePresentation(result.pose);
    for (const event of result.events) consumeCapture(event);
    if (result.pausedForDrop) message("Grabación X pausada: se perdieron eventos. Revisa la ruta antes de continuar.", true);
    renderNavigation(); renderMap(); return result;
  }
  function onSourceDisconnect() {
    resetReference();
    const wasRecording = navigation.disconnect(); alignPending = false;
    posePresentation = null;
    if (wasRecording) message("Grabación X pausada: conexión interrumpida. Vuelve a habilitar con posición vigente.", true);
    renderNavigation(); renderMap();
  }
  function acceptDrops(value) {
    const result = navigation.acceptDrops(value);
    if (result.pausedForDrop) message("Grabación X pausada: se perdieron eventos. Revisa la ruta antes de continuar.", true);
    renderNavigation(); return result;
  }
  for (const [key, result] of Object.entries(modeButtons)) listen(result, "click", () => changeMode(key));
  listen(record, "click", () => attempt(() => {
    if (pursuitLocked) throw new Error("Detén el recorrido autónomo antes de grabar puntos con X.");
    if (navigation.recording) { navigation.pause(); renderNavigation(); message("Grabación X desactivada."); return; }
    const pose = navigation.currentRecordingPose(clock());
    if (!pose) throw new Error("Se necesita posición y geometría vigentes del carrito para grabar X.");
    if (gesture) throw new Error("Termina la edición del mapa antes de grabar X.");
    if (route.points.length && !sameOrigin(pose)) throw new Error("Confirma Alinear origen o vacía el borrador antes de grabar X.");
    if (!route.points.length && !sameOrigin(pose)) {
      commit({ ...route, frame: { ...route.frame, pose_origin: { boot_id: pose.boot_id, frame_seq: pose.frame_seq } } }, "Origen actual del carrito vinculado al borrador.", { keepHistory: false, fromCapture: true });
    }
    if (!navigation.enable(clock())) throw new Error("La última posición tiene más de cinco segundos; espera otra muestra.");
    renderNavigation();
    message(storageIssue || "Grabación activa: espera la siguiente muestra y pulsa X para guardar la posición del carrito, no la del cursor.", Boolean(storageIssue));
  }));
  listen(align, "click", () => attempt(() => {
    if (pursuitLocked) throw new Error("Detén el recorrido antes de cambiar el origen de la ruta.");
    const pose = navigation.currentPose(clock());
    if (!pose) throw new Error("Espera una posición vigente antes de alinear el origen.");
    if (!alignPending) {
      alignPending = true; renderNavigation();
      message("Confirma que los puntos y el carrito comparten el mismo origen y orientación. Esta acción no transforma coordenadas ni mueve el carro.");
      return;
    }
    commit({ ...withName(), frame: { ...route.frame, pose_origin: { boot_id: pose.boot_id, frame_seq: pose.frame_seq } } }, "Origen confirmado. Pulsa Grabar X para comenzar.");
  }));
  listen(name, "change", () => attempt(() => commit(withName(), "Nombre actualizado.")));
  listen(name, "input", () => {
    if (navigation.pause()) { renderNavigation(); message("Grabación X pausada para editar el borrador."); }
    save.textContent = library.some(item => item.name === name.value.trim()) ? "Actualizar" : "Guardar";
  });
  for (const input of [x, y]) listen(input, "input", () => {
    if (navigation.pause()) { renderNavigation(); message("Grabación X pausada para editar coordenadas."); }
  });
  listen(routes, "change", () => { load.disabled = pursuitLocked || !routes.value; });
  listen(save, "click", () => attempt(() => {
    const next = withName(false), index = library.findIndex(item => item.name === next.name);
    if (index < 0 && library.length >= MAX_SAVED_ROUTES) throw new Error("La biblioteca admite 32 rutas. Exporta una copia antes de reemplazar una ruta existente.");
    if (index < 0) library.push(next); else library[index] = next;
    const persisted = storageWrite(ROUTE_LIBRARY_KEY, JSON.stringify({ version: 1, routes: library }));
    route = validateRoute(next, { allowDraft: true }); name.value = route.name;
    updateLibrary(next.name); saveDraft();
    message(persisted ? `Ruta «${next.name}» guardada en este navegador.` : `Ruta disponible solo en esta sesión. ${storageIssue}`, !persisted);
  }));
  listen(load, "click", () => attempt(() => {
    const saved = library.find(item => item.name === routes.value);
    if (!saved) throw new Error("Selecciona una ruta guardada.");
    selected = -1; commit(saved, `Ruta «${saved.name}» cargada como borrador.`);
    view = fitViewport(displayedPoints(), size); renderMap();
  }));
  listen(importButton, "click", () => file.click());
  listen(file, "change", async () => {
    const chosen = file.files?.[0]; file.value = "";
    if (!chosen) return;
    const request = ++importNumber, startingRevision = revision;
    try {
      if (chosen.size > MAX_ROUTE_FILE_BYTES) throw new Error("El archivo supera el límite de 256 KiB.");
      if (gesture?.kind === "point") throw new Error("Termina de mover el punto antes de importar otra ruta.");
      const text = await chosen.text();
      if (destroyed || request !== importNumber) return;
      const next = parseRoute(text);
      if (revision !== startingRevision || gesture?.kind === "point") throw new Error("La ruta cambió durante la lectura. Vuelve a importar el archivo.");
      selected = -1; commit(next, `Ruta «${next.name}» importada. Alinea el origen antes de usarla.`);
      view = fitViewport(displayedPoints(), size); renderMap();
    } catch (error) { if (!destroyed && request === importNumber) message(error.message || "No se pudo importar el archivo.", true); }
  });
  listen(exportButton, "click", () => attempt(() => {
    const next = withName(false), blob = new Blob([serializeRoute(next)], { type: "application/json" });
    const url = URL.createObjectURL(blob); urls.add(url);
    const anchor = element("a", { href: url, download: `${next.name.replace(/[^\p{L}\p{N}._-]+/gu, "_") || "ruta"}.json` });
    doc.body.append(anchor); anchor.click(); anchor.remove();
    const timer = setTimeout(() => { URL.revokeObjectURL(url); urls.delete(url); timers.delete(timer); }, 1000); timers.add(timer);
    message("JSON exportado en coordenadas originales. El cero de vista no cambia la ruta ni activa el carrito.");
  }));
  listen(pointSelect, "change", () => select(Number(pointSelect.value)));
  listen(apply, "click", () => attempt(() => {
    if (!x.value.trim() || !y.value.trim()) throw new Error("Introduce las dos coordenadas en metros.");
    commit(movePoint(withName(), selected, viewToRaw({ x: Number(x.value), y: Number(y.value) }, viewReference)), "Coordenadas actualizadas.");
  }));
  listen(remove, "click", () => attempt(deleteSelected));
  for (const [result, delta] of [[earlier, -1], [later, 1]]) listen(result, "click", () => attempt(() => {
    const next = reorderPoint(withName(), selected, delta); selected += delta;
    commit(next, "Orden de la ruta actualizado.");
  }));
  listen(undo, "click", () => attempt(() => {
    if (!history.length) return;
    const previous = parseRoute(history.pop(), { allowDraft: true }); selected = -1;
    commit(previous, "Cambio deshecho.", { keepHistory: false });
  }));
  listen(clear, "click", () => attempt(() => { selected = -1; commit(createRoute(withName().name), "Borrador vaciado. Puedes deshacer el cambio."); }));
  const zoom = factor => {
    const maximum = Math.max(4000000, 2500 * size.width / Math.max(1, size.height));
    view.span = Math.max(.25, Math.min(maximum, view.span * factor)); renderMap();
  };
  listen(zoomIn, "click", () => zoom(.75)); listen(zoomOut, "click", () => zoom(1 / .75));
  listen(fit, "click", () => { view = fitViewport(displayedPoints(), size); renderMap(); });
  listen(center, "click", () => { view = { x: 0, y: 0, span: 10 }; renderMap(); });
  listen(svg, "pointerdown", event => {
    if (event.button !== 0 && event.button !== 1) return;
    event.preventDefault(); svg.focus();
    const node = event.target.closest?.("[data-index]"), index = node ? Number(node.getAttribute("data-index")) : -1;
    if (mode === "pan" || event.button === 1 || event.shiftKey) {
      gesture = { kind: "pan", pointer: event.pointerId, clientX: event.clientX, clientY: event.clientY, view: { ...view } };
    } else if (pursuitLocked) {
      message("Ruta bloqueada durante la carga o el recorrido; puedes desplazar y ampliar el mapa."); return;
    } else if (index >= 0) {
      select(index);
      if (mode === "delete") { attempt(deleteSelected); return; }
      if (navigation.pause()) { renderNavigation(); message("Grabación X pausada para editar el punto."); }
      gesture = { kind: "point", pointer: event.pointerId, index, original: validateRoute(route, { allowDraft: true }),
        clientX: event.clientX, clientY: event.clientY, changed: false };
    } else if (mode === "add") {
      attempt(() => { const next = addPoint(withName(), viewToRaw(coordinates(event), viewReference)); selected = next.points.length - 1; commit(next, `Punto ${selected + 1} añadido.`); });
      return;
    } else { message(mode === "delete" ? "Toca un punto para borrarlo." : "Selecciona un punto de la ruta."); return; }
    svg.setPointerCapture?.(event.pointerId);
  });
  listen(svg, "pointermove", event => {
    const point = coordinates(event); cursor.textContent = `X ${number.format(point.x)} · Y ${number.format(point.y)} m`;
    if (!gesture || gesture.pointer !== event.pointerId) return;
    if (gesture.kind === "pan") {
      const scale = size.width / view.span;
      view.x = gesture.view.x - (event.clientX - gesture.clientX) / scale;
      view.y = gesture.view.y + (event.clientY - gesture.clientY) / scale;
      renderMap(); return;
    }
    if (!gesture.changed && Math.hypot(event.clientX - gesture.clientX, event.clientY - gesture.clientY) < 3) return;
    attempt(() => {
      const next = movePoint(route, gesture.index, viewToRaw(point, viewReference));
      if (!gesture.changed) { remember(); gesture.changed = true; revision++; }
      route = next; selected = gesture.index; render();
      onChange(validateRoute(route, { allowDraft: true }));
    });
  });
  function endGesture(event, cancel = false) {
    if (!gesture || gesture.pointer !== event.pointerId) return;
    const active = gesture; gesture = null;
    if (active.kind === "point" && active.changed) {
      if (cancel) { route = active.original; history.pop(); }
      revision++; render(); message(cancel ? "Movimiento cancelado." : "Punto movido.");
      saveDraft();
      onChange(validateRoute(route, { allowDraft: true }));
    }
    if (svg.hasPointerCapture?.(event.pointerId)) svg.releasePointerCapture(event.pointerId);
  }
  listen(svg, "pointerup", event => endGesture(event));
  listen(svg, "pointercancel", event => endGesture(event, true));
  listen(svg, "keydown", event => {
    if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); attempt(deleteSelected); }
    if (event.key === "Escape") { selected = -1; render(); }
    const offsets = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
    if (selected >= 0 && offsets[event.key]) {
      event.preventDefault(); const offset = offsets[event.key], point = displayedPoint(route.points[selected]), step = event.shiftKey ? .5 : .05;
      attempt(() => commit(movePoint(withName(), selected, viewToRaw({ x: rounded(point.x + offset[0] * step),
        y: rounded(point.y + offset[1] * step) }, viewReference)), "Punto desplazado con el teclado."));
    }
  });
  readLibrary(); draft(); name.value = route.name;
  if (route.points.length) view = fitViewport(route.points, size);
  render(); message(storageIssue || "Clic para añadir puntos. Arrastra para mover; Borrar elimina el punto tocado.", Boolean(storageIssue));
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
  observer?.observe(canvas); listen(globalThis, "resize", resize); resize();
  const navigationTimer = setInterval(() => {
    if (navigation.tick(clock())) message("Grabación X pausada: la posición del carrito dejó de estar vigente.", true);
    renderNavigation();
    if (navigation.pose) renderMap();
  }, 100);
  return {
    resize,
    pursuitContainer,
    captureHomeHeading() {
      if (pursuitLocked) throw new Error("Detén el recorrido antes de fijar la orientación inicial.");
      const pose = navigation.currentPose(clock()), first = route.points[0];
      if (!pose || !first || !sameOrigin(pose)) throw new Error("Espera una posición vigente y confirma el origen de la ruta.");
      if (Math.hypot(first.x - pose.x_mm / 1000, first.y - pose.y_mm / 1000) > .15)
        throw new Error("Coloca el carrito en el primer punto para registrar su orientación de regreso.");
      commit({ ...route, frame: { ...route.frame, home_heading_deg: pose.heading_mdeg / 1000 } }, "Orientación inicial registrada; la ruta regresará a este punto y ángulo.");
    },
    setPursuitState({ locked = false } = {}) {
      const next = Boolean(locked); if (next === pursuitLocked) return;
      if (next) {
        navigation.pause(); alignPending = false;
        if (gesture?.kind === "point") endGesture({ pointerId: gesture.pointer }, true);
      }
      pursuitLocked = next; render();
    },
    getRoute: () => validateRoute(route, { allowDraft: true }),
    getCurrentRawPose: () => navigation.currentPose(clock()),
    getPosePresentation,
    getDisplayedReferenceSample,
    prepareDisplayedReferenceZero,
    clearPosePresentation,
    canZeroReference,
    zeroReference,
    resetReference,
    acceptPose,
    acceptCapture,
    acceptNavigation,
    acceptDrops,
    onSourceDisconnect,
    destroy() {
      destroyed = true; importNumber++; observer?.disconnect(); clearInterval(navigationTimer); navigation.disconnect();
      for (const remove of listeners) remove();
      for (const timer of timers) clearTimeout(timer);
      for (const url of urls) URL.revokeObjectURL(url);
    },
  };
}
