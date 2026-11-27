import { LiveLidarMap, parseLidarMap, serializeLidarMap, MAP_MAX_FILE_BYTES } from "./lidar-map.js";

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
  const listen = (node, type, callback) => { node.addEventListener(type, callback); listeners.push(() => node.removeEventListener(type, callback)); };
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
  const canvas = make("canvas", "map-canvas", undefined, { role: "img", "aria-label": "Mapa de ocupación, posición del carrito y comparación LiDAR en metros" });
  stage.append(canvas);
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
    rasterKey = null; setupDialog.close();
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
    importToken++; model.alignAtStart(rawPose, clock()); alignDialog.close();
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
    model.loadMap(value, currentSnapshot().poseFresh ? rawPose : null, clock()); importToken++; rasterKey = null; loadDialog.close();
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
  listen(range, "change", () => render());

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
    const radius = Number(range.value), scale = Math.min(Math.max(60, width - 62), Math.max(45, height - 45)) / (radius * 2);
    const cx = width / 2, cy = height / 2;
    const reference = snap.viewReference || { x: 0, y: 0, heading_deg: 0 };
    const angle = (reference.heading_deg || 0) * Math.PI / 180, cosine = Math.cos(angle), sine = Math.sin(angle);
    const view = point => ({ x: cosine * (point.x - reference.x) + sine * (point.y - reference.y), y: -sine * (point.x - reference.x) + cosine * (point.y - reference.y) });
    const sx = value => cx + value * scale, sy = value => cy - value * scale;
    context.clearRect(0, 0, width, height); context.fillStyle = "#fff"; context.fillRect(0, 0, width, height);
    context.save(); context.beginPath(); context.rect(sx(-radius), sy(radius), radius * 2 * scale, radius * 2 * scale); context.clip();
    if (snap.map) {
      const grid = snap.map.grid;
      context.save(); context.translate(cx, cy); context.scale(scale, -scale); context.rotate(-angle); context.translate(-reference.x, -reference.y);
      context.imageSmoothingEnabled = false;
      context.drawImage(raster, grid.origin_m[0], grid.origin_m[1], grid.width * grid.resolution_m, grid.height * grid.resolution_m);
      context.restore();
    } else { context.fillStyle = "#f8fafc"; context.fillRect(sx(-radius), sy(radius), radius * 2 * scale, radius * 2 * scale); }
    const step = radius <= 1 ? .25 : radius <= 2 ? .5 : radius <= 4 ? 1 : 2;
    context.strokeStyle = "#d7e1ec88"; context.lineWidth = 1;
    for (let tick = Math.ceil(-radius / step) * step; tick <= radius + .0001; tick += step) {
      context.beginPath(); context.moveTo(sx(tick), sy(-radius)); context.lineTo(sx(tick), sy(radius)); context.moveTo(sx(-radius), sy(tick)); context.lineTo(sx(radius), sy(tick)); context.stroke();
    }
    context.strokeStyle = "#91a7b6";
    context.beginPath(); context.moveTo(sx(-radius), cy); context.lineTo(sx(radius), cy); context.moveTo(cx, sy(-radius)); context.lineTo(cx, sy(radius)); context.stroke();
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
    context.strokeRect(sx(-radius), sy(radius), radius * 2 * scale, radius * 2 * scale);
    context.fillStyle = "#52647a"; context.font = "10px system-ui, sans-serif"; context.textAlign = "center";
    for (let tick = Math.ceil(-radius / step) * step; tick <= radius + .0001; tick += step) {
      const label = Math.abs(tick) < .00001 ? "0" : `${tick}`;
      context.fillText(label, sx(tick), sy(-radius) + 13); context.textAlign = "right"; context.fillText(label, sx(-radius) - 6, sy(tick) + 3); context.textAlign = "center";
    }
    context.textAlign = "left"; context.fillText("Y · izquierda ↑", 7, 12);
    context.textAlign = "right"; context.fillText("X · avance → · m", width - 7, height - 4);
    if (!snap.map) { context.textAlign = "center"; context.fillText("Crea o carga una referencia", cx, cy + 25); }
    canvas.dataset.state = snap.state; canvas.dataset.scanCount = String(snap.map?.scan_count || 0);
    canvas.dataset.livePointCount = String(snap.points?.length || 0);
    canvas.dataset.poseX = snap.displayPose ? String(snap.displayPose.x) : "";
    canvas.dataset.poseY = snap.displayPose ? String(snap.displayPose.y) : "";
  }
  function render(now = clock()) {
    if (destroyed) return;
    const snap = currentSnapshot(now), available = scanFresh(now, snap), shownPose = snap.displayPose;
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
    const bounds = stage.getBoundingClientRect();
    if (bounds.width < 1 || bounds.height < 1) return;
    width = bounds.width; height = bounds.height;
    const ratio = globalThis.devicePixelRatio || 1;
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    context.setTransform(ratio, 0, 0, ratio, 0, 0); render();
  }
  function setPose(pose, now = clock(), options = {}) {
    const result = model.setPose(pose, now, options);
    if (!["invalid", "replay"].includes(result?.kind)) rawPose = pose ? { ...pose } : null;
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
    disconnect() { importToken++; model.clearConnection(); rawPose = null; lastScanAt = lastScanKey = lastScanBoot = null; render(); },
    destroy() {
      destroyed = true; importToken++; observer?.disconnect();
      for (const remove of listeners) remove();
      for (const url of urls) URL.revokeObjectURL(url);
      for (const node of [setupDialog, loadDialog, alignDialog]) node.remove();
    },
  };
}
