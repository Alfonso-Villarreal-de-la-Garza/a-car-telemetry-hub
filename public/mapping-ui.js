import { LiveLidarMap, parseLidarMap, serializeLidarMap, MAP_MAX_FILE_BYTES, lidarMapPointToView } from "./lidar-map.js";
import { MIN_MAP_RADIUS, MAX_MAP_RADIUS, mapPlotGeometry, zoomMapViewport, panMapViewport, fitMapViewport } from "./map-viewport.js";

const LOCAL_MAP_KEY = "acar.lidar-map.last.v1";
const normalizeDegrees = angle => ((angle + 180) % 360 + 360) % 360 - 180;

// The map controls operate only on browser data. Acquiring a fresh scan still
// uses the existing gated LiDAR diagnostic buttons; this module sends no wire command.
export function mountMappingView(container, { clock = () => performance.now(), storage } = {}) {
  if (!container) throw new Error("Falta el panel de mapas LiDAR.");
  const doc = container.ownerDocument || document;
  if (storage === undefined) {
    try { storage = globalThis.localStorage; } catch { storage = null; }
  }
  const model = new LiveLidarMap();
  const nodes = new Map(), listeners = [], urls = new Set();
  let rawPose = null, lastScanAt = null, lastScanKey = null, lastScanBoot = null;
  let statusMessage = "Conecta USB y pulsa Escanear 60 s; después crea una referencia.";
  let statusError = false, messageUntil = 0, destroyed = false, importToken = 0;
  let width = 600, height = 180, rasterKey = null;
  let viewport = { x: 0, y: 0, radius: 2 }, panGesture = null;
  const raster = doc.createElement("canvas"), rasterContext = raster.getContext("2d");
  const number = new Intl.NumberFormat("es-MX", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const percent = new Intl.NumberFormat("es-MX", { maximumFractionDigits: 1 });
  const make = (tag, id, text, attributes = {}) => {
    const node = doc.createElement(tag);
    if (id) { node.id = id; nodes.set(id, node); }
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const get = id => nodes.get(id);
  const listen = (node, type, callback, options) => { node.addEventListener(type, callback, options); listeners.push(() => node.removeEventListener(type, callback, options)); };
  const button = (id, text, title) => make("button", id, text, { type: "button", ...(title ? { title } : {}) });
  const tools = make("div", null, undefined, { class: "mapping-tools" });
  const create = button("map-create", "Crear mapa", "Acumular escaneos nuevos como referencia");
  const finish = button("map-finish", "Finalizar", "Congelar la referencia sin detener físicamente el LiDAR");
  const save = button("map-save", "Guardar mapa", "Descargar JSON y conservar una copia en este navegador");
  const load = button("map-load", "Cargar mapa");
  const compare = button("map-compare", "Comparar", "Comparar mediciones posteriores sin cambiar la referencia");
  compare.setAttribute("aria-pressed", "false");
  const rangeLabel = make("label", null, "Radio ", { for: "map-range" });
  const range = make("select", "map-range", undefined, { "aria-label": "Radio visible del mapa" });
  for (const metres of [1, 2, 4, 8, 12]) range.append(make("option", null, `${metres} m`, { value: metres }));
  const customRange = make("option", null, "Zoom libre", { value: "custom", disabled: true }); range.append(customRange);
  range.value = "2"; rangeLabel.append(range);
  tools.append(create, finish, save, load, compare, rangeLabel);

  const position = make("div", null, undefined, { class: "mapping-position" });
  const xLabel = make("span", null, "X "), x = make("strong", "map-x", "—");
  const yLabel = make("span", null, "Y "), y = make("strong", "map-y", "—");
  xLabel.append(x); yLabel.append(y);
  const originLabel = make("span", null, "desde inicio/reset · odometría", { class: "map-origin-label" });
  const reset = button("map-reset-xy", "Reset X/Y", "Poner posición y ejes de visualización en cero; conserva mapa y rutas");
  const align = button("map-align-start", "Ubicar inicio", "Confirmar físicamente la pose inicial de un mapa cargado");
  const settings = button("map-settings", "Montaje", "Configurar posición y orientación del LiDAR respecto al carrito");
  position.append(xLabel, yLabel, originLabel, reset, align, settings);

  const stage = make("div", null, undefined, { class: "mapping-stage" });
  const canvas = make("canvas", "map-canvas", undefined, { role: "img", tabindex: "0", "aria-label": "Mapa de ocupación, posición del carrito y comparación LiDAR en metros", "aria-describedby": "map-gesture-hint" });
  const zoomTools = make("div", null, undefined, { class: "mapping-zoom-tools", role: "group", "aria-label": "Zoom y posición de la vista del mapa" });
  const zoomOut = button("map-zoom-out", "−", "Alejar mapa"), zoomIn = button("map-zoom-in", "+", "Acercar mapa");
  zoomOut.setAttribute("aria-label", "Alejar mapa"); zoomIn.setAttribute("aria-label", "Acercar mapa");
  const fit = button("map-fit", "Ajustar", "Mostrar todo el mapa observado"), center = button("map-center", "Origen", "Centrar la vista en cero sin cambiar X/Y ni la escala");
  zoomTools.append(zoomOut, zoomIn, fit, center);
  const gestureHint = make("span", "map-gesture-hint", "Rueda: zoom · arrastrar: mover · +/− y flechas", { class: "mapping-gesture-hint" });
  stage.append(canvas, zoomTools, gestureHint);
  const context = canvas.getContext("2d");
  const legend = make("div", null, undefined, { class: "mapping-legend", "aria-label": "Leyenda del mapa" });
  for (const [label, color] of [["Ocupado", "#263d4a"], ["Libre", "#fff"], ["Desconocido", "#e8edf1"], ["Coincide", "#08735d"], ["Difiere", "#cd721b"], ["Sin referencia", "#98a6b0"]]) {
    const item = make("span", null), swatch = make("i", null);
    swatch.style.background = color;
    if (label === "Libre") swatch.style.outline = "1px solid #c4d1da";
    item.append(swatch, doc.createTextNode(label)); legend.append(item);
  }
  const summary = make("div", null, undefined, { class: "mapping-summary" });
  const state = make("span", "map-state", "Sin mapa");
  const coverage = make("span", "map-coverage", "Cobertura —"), support = make("span", "map-support", "Coincidencia total —"), distance = make("span", "map-distance", "Distancia —");
  coverage.title = "Puntos en celdas conocidas / todos los puntos válidos";
  support.title = "Puntos conocidos a no más de 20 cm de una celda ocupada / todos los puntos válidos; los desconocidos no se califican como errores";
  distance.title = "Distancia mediana al centro de la celda ocupada más cercana; no equivale a precisión del sensor";
  const status = make("p", "map-status", statusMessage, { role: "status", "aria-live": "polite" });
  summary.append(state, coverage, support, distance, status);
  container.classList.add("mapping-panel");
  container.replaceChildren(tools, position, stage, legend, summary);

  function dialog(id, title) {
    const node = make("dialog", id, undefined, { class: "mapping-dialog", "aria-labelledby": `${id}-title` });
    node.append(make("h2", `${id}-title`, title)); doc.body.append(node); return node;
  }
  const setupDialog = dialog("map-setup-dialog", "Crear referencia LiDAR");
  setupDialog.append(make("p", null, "Mantén el carrito quieto para el primer ensayo. Mide el montaje respecto a su centro: X adelante, Y izquierda; giro positivo antihorario. Los valores de cero son una suposición hasta verificarlos."));
  const nameLabel = make("label", null, "Nombre del mapa", { for: "map-name" });
  const name = make("input", "map-name", undefined, { type: "text", maxlength: "64", value: "Zona de pruebas" }); nameLabel.append(name); setupDialog.append(nameLabel);
  const fields = make("div", null, undefined, { class: "mount-fields" });
  for (const [id, label, minimum, maximum, step] of [["map-mount-x", "X · metros", -2, 2, .01], ["map-mount-y", "Y · metros", -2, 2, .01], ["map-mount-yaw", "Giro · grados", -180, 180, 1]]) {
    const labelNode = make("label", null, label, { for: id });
    labelNode.append(make("input", id, undefined, { type: "number", min: minimum, max: maximum, step, value: 0 })); fields.append(labelNode);
  }
  setupDialog.append(fields);
  const confirmLabel = make("label", null, undefined, { class: "mount-confirm", for: "map-mount-confirm" });
  const confirmed = make("input", "map-mount-confirm", undefined, { type: "checkbox" });
  confirmLabel.append(confirmed, doc.createTextNode("Verifiqué este montaje para el ensayo. Cambiar valores exige volver a confirmarlo.")); setupDialog.append(confirmLabel);
  const setupNote = make("p", "map-setup-note", "Crear requiere posición y escaneo USB recientes. La referencia nueva sustituye la que está abierta; guarda primero la anterior.");
  setupDialog.append(setupNote);
  const setupFooter = make("footer", null), setupClose = button("map-setup-close", "Cancelar"), setupStart = button("map-setup-start", "Crear mapa");
  setupStart.classList.add("primary"); setupFooter.append(setupClose, setupStart); setupDialog.append(setupFooter);

  const loadDialog = dialog("map-load-dialog", "Cargar referencia");
  loadDialog.append(make("p", null, "El archivo conserva el mapa y su origen. Si cambió el arranque del carrito, coloca el vehículo en la marca inicial y usa Ubicar inicio antes de comparar."));
  const loadFooter = make("footer", null), loadClose = button("map-load-close", "Cancelar"), loadLocal = button("map-load-local", "Último guardado"), loadFile = button("map-load-file", "Archivo JSON");
  loadFooter.append(loadClose, loadLocal, loadFile); loadDialog.append(loadFooter);
  const file = make("input", "map-file", undefined, { type: "file", accept: ".json,application/json", hidden: true }); loadDialog.append(file);

  const alignDialog = dialog("map-align-dialog", "Ubicar el carrito en el inicio");
  alignDialog.append(make("p", null, "Coloca físicamente el centro del carrito en la posición donde creaste este mapa y con la misma orientación. Confirmar relaciona la odometría actual con ese inicio; no mueve el vehículo ni cambia el mapa."));
  const alignFooter = make("footer", null), alignClose = button("map-align-close", "Cancelar"), alignConfirm = button("map-align-confirm", "Está en el inicio");
  alignFooter.append(alignClose, alignConfirm); alignDialog.append(alignFooter);

  function message(text, error = false, duration = 5000) {
    statusMessage = text; statusError = error; messageUntil = clock() + duration;
    status.textContent = text; status.dataset.state = error ? "error" : "info";
  }
  function attempt(action) {
    try { return action(); }
    catch (error) { message(error.message || "No se pudo actualizar el mapa.", true); return null; }
    finally { render(); }
  }
  function readLocal() { try { return storage?.getItem(LOCAL_MAP_KEY) || null; } catch { return null; } }
  function currentSnapshot(now = clock()) { return model.snapshot(now); }
  function scanFresh(now, snap) { return lastScanAt !== null && now >= lastScanAt && now - lastScanAt < 500 && rawPose?.boot_id === lastScanBoot && snap.poseFresh; }
  function openSetup() { setupDialog.showModal(); render(); }
  listen(create, "click", openSetup); listen(settings, "click", openSetup);
  listen(setupClose, "click", () => setupDialog.close());
  listen(confirmed, "change", () => render());
  for (const id of ["map-mount-x", "map-mount-y", "map-mount-yaw"]) listen(get(id), "input", () => { confirmed.checked = false; render(); });
  listen(name, "input", () => render());
  listen(setupStart, "click", () => attempt(() => {
    const now = clock(), snap = currentSnapshot(now);
    if (!confirmed.checked || !scanFresh(now, snap)) throw new Error("Confirma el montaje y espera posición y escaneo recientes.");
    for (const id of ["map-mount-x", "map-mount-y", "map-mount-yaw"]) if (!get(id).checkValidity() || get(id).value === "") throw new Error("Revisa los valores del montaje.");
    importToken++;
    model.create(rawPose, { name: name.value.trim(), mount: { x_m: Number(get("map-mount-x").value), y_m: Number(get("map-mount-y").value), yaw_deg_ccw: Number(get("map-mount-yaw").value), confirmed: true } }, now);
    rasterKey = null; cancelPan(); setupDialog.close();
    message("Creando referencia con escaneos nuevos. Pulsa Finalizar para congelarla.");
  }));
  listen(finish, "click", () => attempt(() => { importToken++; model.stop(); message("Referencia congelada. Guarda el mapa o activa Comparar con mediciones nuevas."); }));
  listen(compare, "click", () => attempt(() => {
    const now = clock(), snap = currentSnapshot(now);
    if (snap.state !== "comparing" && !scanFresh(now, snap)) throw new Error("Inicia Escanear 60 s y espera una nube reciente antes de comparar.");
    importToken++; model.setComparing(snap.state !== "comparing", now);
    message(currentSnapshot(now).state === "comparing" ? "Comparando nubes nuevas; la referencia permanece fija." : "Comparación pausada; referencia conservada.");
  }));
  listen(reset, "click", () => resetView());
  listen(align, "click", () => alignDialog.showModal());
  listen(alignClose, "click", () => alignDialog.close());
  listen(alignConfirm, "click", () => attempt(() => {
    if (!currentSnapshot().poseFresh) throw new Error("Espera una posición actual del carrito.");
    importToken++; model.alignAtStart(rawPose, clock()); fitCurrentMap(); alignDialog.close();
    message("Inicio del mapa relacionado con la posición actual confirmada.");
  }));
  listen(save, "click", () => attempt(() => {
    const saved = model.exportMap(), encoded = serializeLidarMap(saved);
    let localSaved = false;
    try { if (storage) { storage.setItem(LOCAL_MAP_KEY, encoded); localSaved = true; } } catch { /* JSON download remains available when local storage is full. */ }
    const blob = new Blob([encoded], { type: "application/json" }), url = URL.createObjectURL(blob), link = make("a", null);
    urls.add(url); link.href = url;
    link.download = `${(saved.name || "mapa-lidar").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 50) || "mapa-lidar"}.json`;
    doc.body.append(link); link.click(); link.remove();
    setTimeout(() => { URL.revokeObjectURL(url); urls.delete(url); }, 1000);
    message(localSaved ? "Mapa descargado y copia guardada en este navegador." : "Mapa descargado. No fue posible conservar una copia en este navegador.");
  }));
  function install(value) {
    model.loadMap(value, currentSnapshot().poseFresh ? rawPose : null, clock()); importToken++; rasterKey = null; fitCurrentMap(); loadDialog.close();
    const snap = currentSnapshot();
    message(snap.aligned ? "Mapa cargado con su origen compatible; activa Comparar." : "Mapa cargado. Coloca el carrito en su marca y confirma Ubicar inicio.");
  }
  listen(load, "click", () => { loadLocal.disabled = !readLocal(); loadDialog.showModal(); });
  listen(loadClose, "click", () => { importToken++; loadDialog.close(); });
  listen(loadDialog, "cancel", () => { importToken++; });
  listen(loadFile, "click", () => { file.value = ""; file.click(); });
  listen(loadLocal, "click", () => attempt(() => {
    const text = readLocal(); if (!text) throw new Error("No hay un mapa guardado en este navegador.");
    install(parseLidarMap(text));
  }));
  listen(file, "change", async () => {
    const token = ++importToken, selected = file.files?.[0]; if (!selected) return;
    if (selected.size > MAP_MAX_FILE_BYTES) { message("El archivo de mapa excede el tamaño permitido.", true); return; }
    try {
      const parsed = parseLidarMap(await selected.text());
      if (destroyed || token !== importToken) return;
      install(parsed);
    } catch (error) { message(error.message || "El archivo no contiene un mapa válido.", true); }
    finally { file.value = ""; render(); }
  });
  listen(range, "change", () => {
    if (range.value !== "custom") { cancelPan(); viewport = { ...viewport, radius: Number(range.value) }; }
    render();
  });

  function cancelPan() {
    const active = panGesture; panGesture = null; canvas.dataset.dragging = "false";
    if (active && canvas.hasPointerCapture?.(active.id)) canvas.releasePointerCapture(active.id);
  }
  function zoom(factor, anchor = { x: width / 2, y: height / 2 }) {
    viewport = zoomMapViewport(viewport, factor, anchor, { width, height }); render();
  }
  function fitCurrentMap() {
    cancelPan();
    const snap = currentSnapshot(), points = [], grid = snap.map?.grid;
    if (grid) for (let index = 0; index < grid.data.length; index++) if (grid.data[index] !== -1) {
      const point = { x: grid.origin_m[0] + (index % grid.width + .5) * grid.resolution_m,
        y: grid.origin_m[1] + (Math.floor(index / grid.width) + .5) * grid.resolution_m };
      points.push(lidarMapPointToView(point, snap.viewReference));
    }
    for (const point of snap.points) points.push(lidarMapPointToView(point, snap.viewReference));
    if (snap.pose) points.push(lidarMapPointToView(snap.pose, snap.viewReference));
    if (points.length) points.push({ x: 0, y: 0 });
    viewport = fitMapViewport(points, { width, height });
  }
  listen(zoomIn, "click", () => zoom(1.5));
  listen(zoomOut, "click", () => zoom(1 / 1.5));
  listen(fit, "click", () => { fitCurrentMap(); render(); });
  listen(center, "click", () => { cancelPan(); viewport = { ...viewport, x: 0, y: 0 }; render(); });
  const canvasPoint = event => {
    const bounds = canvas.getBoundingClientRect();
    return { x: (event.clientX - bounds.left) * width / Math.max(1, bounds.width),
      y: (event.clientY - bounds.top) * height / Math.max(1, bounds.height) };
  };
  listen(canvas, "wheel", event => {
    event.preventDefault(); cancelPan();
    const plot = mapPlotGeometry(width, height), point = canvasPoint(event);
    const inside = point.x >= plot.left && point.x <= plot.left + plot.size && point.y >= plot.top && point.y <= plot.top + plot.size;
    const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1);
    zoom(Math.exp(-Math.max(-200, Math.min(200, pixels)) * .002), inside ? point : undefined);
  }, { passive: false });
  listen(canvas, "pointerdown", event => {
    if (event.button !== 0 || panGesture) return;
    event.preventDefault(); canvas.focus();
    panGesture = { id: event.pointerId, point: canvasPoint(event) };
    canvas.setPointerCapture?.(event.pointerId); canvas.dataset.dragging = "true";
  });
  listen(canvas, "pointermove", event => {
    if (!panGesture || event.pointerId !== panGesture.id) return;
    const point = canvasPoint(event);
    viewport = panMapViewport(viewport, { x: point.x - panGesture.point.x, y: point.y - panGesture.point.y }, { width, height });
    panGesture.point = point; render();
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) listen(canvas, type, event => {
    if (panGesture?.id === event.pointerId) cancelPan();
  });
  listen(canvas, "keydown", event => {
    if (["+", "=", "-", "Home", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) event.preventDefault();
    else return;
    cancelPan();
    if (event.key === "+" || event.key === "=") zoom(1.5);
    else if (event.key === "-") zoom(1 / 1.5);
    else if (event.key === "Home") { fitCurrentMap(); render(); }
    else {
      const offsets = { ArrowLeft: [35, 0], ArrowRight: [-35, 0], ArrowUp: [0, 35], ArrowDown: [0, -35] };
      viewport = panMapViewport(viewport, { x: offsets[event.key][0], y: offsets[event.key][1] }, { width, height }); render();
    }
  });

  function updateRaster(snap) {
    const map = snap.map;
    if (!map) { rasterKey = null; return; }
    const key = `${map.id}:${map.scan_count}`;
    if (key === rasterKey) return;
    const grid = map.grid; raster.width = grid.width; raster.height = grid.height;
    const image = rasterContext.createImageData(grid.width, grid.height);
    for (let index = 0; index < grid.data.length; index++) {
      const color = grid.data[index] === 100 ? [38, 61, 74] : grid.data[index] === 0 ? [255, 255, 255] : [232, 237, 241];
      image.data.set([...color, 255], index * 4);
    }
    rasterContext.putImageData(image, 0, 0); rasterKey = key;
  }
  function draw(snap) {
    if (!context || width < 1 || height < 1) return;
    updateRaster(snap);
    const radius = viewport.radius, plot = mapPlotGeometry(width, height), scale = plot.size / (radius * 2);
    const lowX = viewport.x - radius, highX = viewport.x + radius, lowY = viewport.y - radius, highY = viewport.y + radius;
    const cx = width / 2, cy = height / 2;
    const reference = snap.viewReference || { x: 0, y: 0, heading_deg: 0 };
    const angle = (reference.heading_deg || 0) * Math.PI / 180, cosine = Math.cos(angle), sine = Math.sin(angle);
    const view = point => ({ x: cosine * (point.x - reference.x) + sine * (point.y - reference.y), y: -sine * (point.x - reference.x) + cosine * (point.y - reference.y) });
    const sx = value => cx + (value - viewport.x) * scale, sy = value => cy - (value - viewport.y) * scale;
    context.clearRect(0, 0, width, height); context.fillStyle = "#fff"; context.fillRect(0, 0, width, height);
    context.save(); context.beginPath(); context.rect(plot.left, plot.top, plot.size, plot.size); context.clip();
    if (snap.map) {
      context.fillStyle = "#e8edf1"; context.fillRect(plot.left, plot.top, plot.size, plot.size);
      const grid = snap.map.grid;
      context.save(); context.translate(cx, cy); context.scale(scale, -scale); context.translate(-viewport.x, -viewport.y); context.rotate(-angle); context.translate(-reference.x, -reference.y);
      context.imageSmoothingEnabled = false;
      context.drawImage(raster, grid.origin_m[0], grid.origin_m[1], grid.width * grid.resolution_m, grid.height * grid.resolution_m);
      context.restore();
    } else { context.fillStyle = "#f8fafc"; context.fillRect(plot.left, plot.top, plot.size, plot.size); }
    const targetStep = radius / 4, power = 10 ** Math.floor(Math.log10(targetStep));
    const step = [1, 2, 5, 10].find(value => value * power >= targetStep) * power;
    const ticksX = [], ticksY = [];
    for (let tick = Math.ceil(lowX / step) * step; tick <= highX + step * .00001; tick += step) ticksX.push(tick);
    for (let tick = Math.ceil(lowY / step) * step; tick <= highY + step * .00001; tick += step) ticksY.push(tick);
    context.strokeStyle = "#d7e1ec88"; context.lineWidth = 1;
    for (const tick of ticksX) { context.beginPath(); context.moveTo(sx(tick), sy(lowY)); context.lineTo(sx(tick), sy(highY)); context.stroke(); }
    for (const tick of ticksY) { context.beginPath(); context.moveTo(sx(lowX), sy(tick)); context.lineTo(sx(highX), sy(tick)); context.stroke(); }
    context.strokeStyle = "#91a7b6";
    context.beginPath(); context.moveTo(sx(lowX), sy(0)); context.lineTo(sx(highX), sy(0)); context.moveTo(sx(0), sy(lowY)); context.lineTo(sx(0), sy(highY)); context.stroke();
    for (const point of snap.points || []) {
      const shown = view(point);
      context.fillStyle = point.classification === "match" ? "#08735d" : point.classification === "different" ? "#cd721b" : "#98a6b0";
      context.beginPath(); context.arc(sx(shown.x), sy(shown.y), 2, 0, 2 * Math.PI); context.fill();
    }
    if (snap.pose && (!snap.map || snap.aligned)) {
      const shown = view(snap.pose), yaw = normalizeDegrees(snap.pose.heading_deg - reference.heading_deg) * Math.PI / 180;
      context.save(); context.translate(sx(shown.x), sy(shown.y)); context.rotate(-yaw);
      context.fillStyle = snap.poseFresh ? "#236d91" : "#815412"; context.strokeStyle = "#fff"; context.lineWidth = 1.2;
      context.beginPath(); context.moveTo(11, 0); context.lineTo(-7, -6); context.lineTo(-4, 0); context.lineTo(-7, 6); context.closePath(); context.fill(); context.stroke(); context.restore();
    }
    context.restore(); context.strokeStyle = "#c4d1da"; context.lineWidth = 1;
    context.strokeRect(plot.left, plot.top, plot.size, plot.size);
    context.fillStyle = "#52647a"; context.font = "10px system-ui, sans-serif"; context.textAlign = "center";
    const tickLabel = tick => `${Math.abs(tick) < step * .00001 ? 0 : Number(tick.toFixed(3))}`;
    for (const tick of ticksX) context.fillText(tickLabel(tick), sx(tick), plot.top + plot.size + 13);
    context.textAlign = "right";
    for (const tick of ticksY) context.fillText(tickLabel(tick), plot.left - 6, sy(tick) + 3);
    context.textAlign = "left"; context.fillText("Y · izquierda ↑", 7, 12);
    context.textAlign = "right"; context.fillText("X · avance → · m", width - 7, height - 4);
    if (!snap.map) { context.textAlign = "center"; context.fillText("Crea o carga una referencia", cx, cy + 25); }
    canvas.dataset.state = snap.state; canvas.dataset.scanCount = String(snap.map?.scan_count || 0);
    canvas.dataset.livePointCount = String(snap.points?.length || 0);
    canvas.dataset.poseX = snap.displayPose ? String(snap.displayPose.x) : "";
    canvas.dataset.poseY = snap.displayPose ? String(snap.displayPose.y) : "";
    canvas.dataset.radius = String(radius); canvas.dataset.viewX = String(viewport.x); canvas.dataset.viewY = String(viewport.y);
  }
  function render(now = clock()) {
    if (destroyed) return;
    const snap = currentSnapshot(now), available = scanFresh(now, snap), shownPose = snap.displayPose;
    const preset = [1, 2, 4, 8, 12].find(value => Math.abs(value - viewport.radius) < 1e-9);
    customRange.textContent = `${number.format(viewport.radius)} m · libre`;
    range.value = preset ? String(preset) : "custom";
    zoomIn.disabled = viewport.radius <= MIN_MAP_RADIUS; zoomOut.disabled = viewport.radius >= MAX_MAP_RADIUS;
    x.textContent = shownPose ? `${number.format(shownPose.x)} m` : "—";
    y.textContent = shownPose ? `${number.format(shownPose.y)} m` : "—";
    x.dataset.state = y.dataset.state = shownPose ? snap.poseFresh ? "live" : "stale" : "waiting";
    x.title = y.title = shownPose ? `Odometría desde inicio/reset; edad ${Math.max(0, Math.floor((snap.poseAgeMs || 0) / 1000))} s` : "En espera de posición válida";
    create.disabled = !available;
    finish.disabled = snap.state !== "building";
    save.disabled = !snap.map || snap.state === "building" || snap.map.scan_count < 3;
    compare.disabled = snap.state !== "comparing" && (!snap.map || snap.state === "building" || !snap.aligned || !available || snap.map.scan_count < 3);
    compare.textContent = snap.state === "comparing" ? "Pausar comparación" : "Comparar";
    compare.setAttribute("aria-pressed", String(snap.state === "comparing"));
    reset.disabled = !snap.poseFresh;
    align.hidden = !snap.map || snap.aligned;
    align.disabled = !snap.poseFresh;
    alignConfirm.disabled = !snap.poseFresh;
    setupStart.disabled = !confirmed.checked || !available || !name.value.trim();
    state.textContent = snap.map ? `${snap.map.name} · ${snap.map.scan_count} nubes · ${snap.state === "building" ? "creando" : snap.state === "comparing" ? "comparando" : "referencia fija"}` : "Sin mapa · celdas de 10 cm";
    const result = snap.comparison;
    coverage.textContent = `Cobertura ${result ? `${percent.format(result.coverage_percent)} %` : "—"}`;
    support.textContent = `Coincide ≤20 cm ${result ? `${percent.format(result.support_percent)} %` : "—"}`;
    distance.textContent = `Distancia ${Number.isFinite(result?.median_distance_m) ? `${percent.format(result.median_distance_m * 100)} cm` : "—"}`;
    const age = snap.scanAgeMs;
    const freshness = Number.isFinite(age) ? age < 500 ? "medición reciente" : `última nube · ${Math.floor(age / 1000)} s` : "sin nube reciente";
    const base = now < messageUntil ? statusMessage : snap.status || "Espera posición y escaneo recientes.";
    const caution = result && !result.overlap_sufficient ? " · cobertura insuficiente" : "";
    status.textContent = `${base}${snap.map ? ` · ${freshness}${caution}` : ""}`;
    status.dataset.state = now < messageUntil && statusError ? "error" : "info";
    setupNote.textContent = available ? "Posición y escaneo disponibles. Crear sustituye el mapa abierto; guarda primero la referencia anterior." : "Crear requiere posición y escaneo USB recientes. Pulsa Escanear 60 s y espera datos.";
    draw(snap);
  }
  function resize() {
    const bounds = canvas.getBoundingClientRect();
    if (bounds.width < 1 || bounds.height < 1) return;
    width = bounds.width; height = bounds.height;
    const ratio = globalThis.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0); render();
  }
  function setPose(pose, now = clock(), options = {}) {
    const result = model.setPose(pose, now, options);
    if (!["invalid", "replay"].includes(result?.kind)) rawPose = pose ? { ...pose } : null;
    if (result?.kind === "frame") fitCurrentMap();
    render(now); return result;
  }
  function acceptScan(scan, now = clock(), options = {}) {
    const key = scan ? `${scan.boot_id}:${scan.probe}:${scan.seq}:${scan.time_ms}` : null;
    const age = options.ageMs || 0;
    if (key && key !== lastScanKey && Number.isFinite(age) && age >= 0) { lastScanKey = key; lastScanAt = now - age; lastScanBoot = scan.boot_id; }
    const result = model.ingestScan(scan, now, options);
    if (result?.kind === "rejected") message(result.reason || "Nube no compatible con la posición actual.", true, 1500);
    render(now); return result;
  }
  function resetView() {
    return attempt(() => {
      importToken++; model.resetView(null, clock());
      cancelPan(); viewport = { ...viewport, x: 0, y: 0 };
      message("X/Y y ejes de vista en cero. Referencia guardada y rutas conservadas.");
      return true;
    });
  }
  const mapTab = doc.getElementById("map-view-tab"), waypointTab = doc.getElementById("waypoint-view-tab"), editor = doc.getElementById("waypoint-editor");
  if (mapTab && waypointTab && editor) {
    const choose = showMap => {
      container.hidden = !showMap; editor.hidden = showMap;
      mapTab.setAttribute("aria-selected", String(showMap)); waypointTab.setAttribute("aria-selected", String(!showMap));
      globalThis.dispatchEvent(new Event("resize")); if (showMap) resize();
    };
    listen(mapTab, "click", () => choose(true)); listen(waypointTab, "click", () => choose(false));
  }
  const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
  observer?.observe(stage); listen(globalThis, "resize", resize); resize(); render();
  return {
    setPose, acceptScan, render, resetView, resize,
    pauseScanInput() {
      // A normal-driving identity cannot acquire LiDAR through this transport,
      // but its P1 position and the browser's display zero remain authoritative.
      // Repeated identities must also leave an in-progress JSON import alone.
      const active = ["building", "comparing"].includes(currentSnapshot().state);
      model.stop(); lastScanAt = lastScanKey = lastScanBoot = null;
      if (active) message("Adquisición LiDAR pausada; posición y referencia conservadas.");
      render();
    },
    disconnect() { importToken++; model.clearConnection(); rawPose = null; lastScanAt = lastScanKey = lastScanBoot = null; fitCurrentMap(); render(); },
    destroy() {
      destroyed = true; importToken++; cancelPan(); observer?.disconnect();
      for (const remove of listeners) remove();
      for (const url of urls) URL.revokeObjectURL(url);
      for (const node of [setupDialog, loadDialog, alignDialog]) node.remove();
    },
  };
}
