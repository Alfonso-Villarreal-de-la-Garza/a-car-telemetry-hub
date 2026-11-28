export const ROUTE_SCHEMA = "acar-route";
export const ROUTE_VERSION = 1;
export const MAX_WAYPOINTS = 256;
export const MAX_COORDINATE_METERS = 1000;
export const MAX_ROUTE_FILE_BYTES = 256 * 1024;

const frame = () => ({ id: "local-map", units: "m", origin: "start" });
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

function routeName(value) {
  if (typeof value !== "string") throw new Error("La ruta necesita un nombre.");
  const name = value.trim();
  if (!name || name.length > 80 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error("El nombre debe tener entre 1 y 80 caracteres de texto.");
  }
  return name;
}

function point(value) {
  if (!object(value) || ![value.x, value.y].every(coordinate =>
    typeof coordinate === "number" && Number.isFinite(coordinate) &&
    Math.abs(coordinate) <= MAX_COORDINATE_METERS)) {
    throw new Error(`Cada punto debe tener coordenadas numéricas entre −${MAX_COORDINATE_METERS} y ${MAX_COORDINATE_METERS} metros.`);
  }
  return { x: Object.is(value.x, -0) ? 0 : value.x, y: Object.is(value.y, -0) ? 0 : value.y };
}

export function createRoute(name = "Ruta 1") {
  return { schema: ROUTE_SCHEMA, version: ROUTE_VERSION, name: routeName(name), frame: frame(), points: [] };
}

// Return only supported fields and fresh nested objects. Imported names remain
// plain text: rendering must use textContent/value, never HTML interpolation.
export function validateRoute(value, { allowDraft = false } = {}) {
  if (!object(value) || value.schema !== ROUTE_SCHEMA || value.version !== ROUTE_VERSION) {
    throw new Error("El formato o la versión de la ruta no es compatible.");
  }
  if (!object(value.frame) || value.frame.id !== "local-map" ||
      value.frame.units !== "m" || value.frame.origin !== "start") {
    throw new Error("La ruta debe usar el mapa local en metros con origen en el inicio.");
  }
  if (!Array.isArray(value.points) || value.points.length > MAX_WAYPOINTS) {
    throw new Error(`La ruta admite como máximo ${MAX_WAYPOINTS} puntos.`);
  }
  const points = value.points.map(point);
  if (!allowDraft && points.length < 2) throw new Error("Añade al menos dos puntos distintos para guardar la ruta.");
  for (let index = 1; index < points.length; index++) {
    if (points[index].x === points[index - 1].x && points[index].y === points[index - 1].y) {
      throw new Error("Dos puntos consecutivos no pueden ocupar la misma posición.");
    }
  }
  const reference = frame();
  if (value.frame.pose_origin !== undefined) {
    const origin = value.frame.pose_origin;
    if (!object(origin) || ![origin.boot_id, origin.frame_seq].every(item =>
      Number.isInteger(item) && item > 0 && item <= 0xffffffff)) {
      throw new Error("La referencia de posición necesita identificadores de arranque y origen válidos.");
    }
    reference.pose_origin = { boot_id: origin.boot_id, frame_seq: origin.frame_seq };
  }
  if (value.frame.home_heading_deg !== undefined) {
    const heading = value.frame.home_heading_deg;
    if (typeof heading !== "number" || !Number.isFinite(heading) || Math.abs(heading) > 180)
      throw new Error("La orientación de regreso debe estar entre −180 y 180 grados.");
    reference.home_heading_deg = Object.is(heading, -0) ? 0 : heading;
  }
  return { schema: ROUTE_SCHEMA, version: ROUTE_VERSION, name: routeName(value.name), frame: reference, points };
}

export function parseRoute(text, options) {
  if (typeof text !== "string" || new TextEncoder().encode(text).byteLength > MAX_ROUTE_FILE_BYTES) {
    throw new Error("El archivo de ruta debe ser texto JSON de hasta 256 KiB.");
  }
  let value;
  try { value = JSON.parse(text); }
  catch { throw new Error("El archivo no contiene un JSON válido."); }
  return validateRoute(value, options);
}

export function serializeRoute(route, options) {
  return JSON.stringify(validateRoute(route, options), null, 2) + "\n";
}

export function routeLength(route) {
  const { points } = validateRoute(route, { allowDraft: true });
  return points.slice(1).reduce((sum, p, index) =>
    sum + Math.hypot(p.x - points[index].x, p.y - points[index].y), 0);
}

function selectedIndex(route, index) {
  if (!Number.isInteger(index) || index < 0 || index >= route.points.length) {
    throw new Error("Selecciona un punto válido de la ruta.");
  }
  return index;
}

export function addPoint(route, value) {
  const next = validateRoute(route, { allowDraft: true });
  next.points.push(point(value));
  return validateRoute(next, { allowDraft: true });
}

export function movePoint(route, index, value) {
  const next = validateRoute(route, { allowDraft: true });
  next.points[selectedIndex(next, index)] = point(value);
  return validateRoute(next, { allowDraft: true });
}

export function removePoint(route, index) {
  const next = validateRoute(route, { allowDraft: true });
  next.points.splice(selectedIndex(next, index), 1);
  return validateRoute(next, { allowDraft: true });
}

export function reorderPoint(route, index, delta) {
  const next = validateRoute(route, { allowDraft: true });
  selectedIndex(next, index);
  if (delta !== -1 && delta !== 1) throw new Error("El punto solo puede avanzar o retroceder una posición.");
  const target = index + delta;
  if (target < 0 || target >= next.points.length) return next;
  [next.points[index], next.points[target]] = [next.points[target], next.points[index]];
  return validateRoute(next, { allowDraft: true });
}
