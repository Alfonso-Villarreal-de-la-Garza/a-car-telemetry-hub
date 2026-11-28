// Presentation-only camera geometry. Canonical +X is forward, +Y is left.
// Display forward/0 degrees upward and left to the left; map/pose data is unchanged.
export const MIN_MAP_RADIUS = .25;
export const MAX_MAP_RADIUS = 25;
const MAX_CENTER = 100;
const clamp = (value, minimum, maximum) => Math.max(minimum, Math.min(maximum, value));
const finiteOr = (value, fallback) => Number.isFinite(value) ? value : fallback;
const cleanZero = value => value === 0 ? 0 : value;

function cameraLimits(options = {}) {
  const minRadius = options.minRadius ?? MIN_MAP_RADIUS, maxRadius = options.maxRadius ?? MAX_MAP_RADIUS, maxCenter = options.maxCenter ?? MAX_CENTER;
  if (![minRadius, maxRadius, maxCenter].every(Number.isFinite) || minRadius <= 0 || maxRadius < minRadius || maxCenter <= 0)
    throw new RangeError("Camera limits must be finite, positive and ordered.");
  return { minRadius, maxRadius, maxCenter };
}
export function clampMapViewport(value = {}, options = {}) {
  const limits = cameraLimits(options);
  return {
    x: cleanZero(clamp(finiteOr(value?.x, 0), -limits.maxCenter, limits.maxCenter)),
    y: cleanZero(clamp(finiteOr(value?.y, 0), -limits.maxCenter, limits.maxCenter)),
    radius: clamp(finiteOr(value?.radius, 2), limits.minRadius, limits.maxRadius),
  };
}

export function mapPlotGeometry(width, height) {
  if (![width, height].every(value => Number.isFinite(value) && value > 0))
    throw new RangeError("Map dimensions must be positive finite numbers.");
  const size = Math.min(Math.max(60, width - 62), Math.max(45, height - 45));
  return { left: (width - size) / 2, top: (height - size) / 2, size };
}

function validPoint(point) {
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y))
    throw new TypeError("Map coordinates must be finite numbers.");
  return point;
}

function geometry(size, radius) {
  const plot = mapPlotGeometry(size?.width, size?.height);
  return { ...plot, centerX: plot.left + plot.size / 2, centerY: plot.top + plot.size / 2,
    scale: plot.size / (2 * radius) };
}

export function mapScreenToView(pixel, viewport, size, limits = {}) {
  validPoint(pixel);
  const view = clampMapViewport(viewport, limits), plot = geometry(size, view.radius);
  return { x: view.x - (pixel.y - plot.centerY) / plot.scale,
    y: view.y - (pixel.x - plot.centerX) / plot.scale };
}

export function mapViewToScreen(point, viewport, size, limits = {}) {
  validPoint(point);
  const view = clampMapViewport(viewport, limits), plot = geometry(size, view.radius);
  return { x: plot.centerX - (point.y - view.y) * plot.scale,
    y: plot.centerY - (point.x - view.x) * plot.scale };
}

export function zoomMapViewport(viewport, factor, pixel, size, options = {}) {
  if (!Number.isFinite(factor) || factor <= 0) throw new RangeError("Zoom factor must be positive and finite.");
  validPoint(pixel);
  const limits = cameraLimits(options), view = clampMapViewport(viewport, limits), radius = clamp(view.radius / factor, limits.minRadius, limits.maxRadius);
  const anchor = mapScreenToView(pixel, view, size, limits);
  // Repeated wheel events at either limit must not pan the camera.
  if (radius === view.radius) return { ...view };
  const plot = geometry(size, radius);
  return clampMapViewport({ x: anchor.x + (pixel.y - plot.centerY) / plot.scale,
    y: anchor.y + (pixel.x - plot.centerX) / plot.scale, radius }, limits);
}

export function panMapViewport(viewport, deltaPx, size, limits = {}) {
  validPoint(deltaPx);
  const view = clampMapViewport(viewport, limits), plot = geometry(size, view.radius);
  return clampMapViewport({ x: view.x + deltaPx.y / plot.scale,
    y: view.y + deltaPx.x / plot.scale, radius: view.radius }, limits);
}

export function fitMapViewport(points, size, { padding = 1.15, minRadius = MIN_MAP_RADIUS, maxRadius, limits = {} } = {}) {
  const bounds = cameraLimits(limits); maxRadius ??= bounds.maxRadius;
  mapPlotGeometry(size?.width, size?.height);
  if (!Number.isFinite(padding) || padding < 1) throw new RangeError("Fit padding must be finite and at least one.");
  if (!Number.isFinite(minRadius) || !Number.isFinite(maxRadius) || minRadius <= 0 || maxRadius < minRadius)
    throw new RangeError("Map fit limits must be finite, positive and ordered.");
  const minimum = clamp(minRadius, bounds.minRadius, bounds.maxRadius), maximum = clamp(maxRadius, minimum, bounds.maxRadius);
  const valid = Array.isArray(points) ? points.filter(point => point && Number.isFinite(point.x) && Number.isFinite(point.y)) : [];
  if (!valid.length) return clampMapViewport({ x: 0, y: 0, radius: clamp(2, minimum, maximum) }, bounds);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const point of valid) {
    minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y);
  }
  return clampMapViewport({ x: minX + (maxX - minX) / 2, y: minY + (maxY - minY) / 2,
    radius: clamp(Math.max(maxX - minX, maxY - minY) * padding / 2, minimum, maximum) }, bounds);
}
