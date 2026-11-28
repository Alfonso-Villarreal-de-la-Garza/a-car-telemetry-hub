import assert from "node:assert/strict";
import test from "node:test";
import { MIN_MAP_RADIUS, MAX_MAP_RADIUS, clampMapViewport, mapPlotGeometry,
  mapScreenToView, mapViewToScreen, zoomMapViewport, panMapViewport, fitMapViewport } from "../public/map-viewport.js";

const size = { width: 1000, height: 600 };
const near = (actual, expected, message = "") => assert.ok(Math.abs(actual - expected) < 1e-10, `${message}: ${actual} vs ${expected}`);

test("camera bounds sanitize corrupt values without mutating the caller", () => {
  const value = { x: Infinity, y: -1000, radius: NaN };
  assert.deepEqual(clampMapViewport(value), { x: 0, y: -100, radius: 2 });
  assert.equal(value.y, -1000); assert.ok(Number.isNaN(value.radius));
  assert.deepEqual(clampMapViewport(null), { x: 0, y: 0, radius: 2 });
  assert.equal(clampMapViewport({ radius: 0 }).radius, MIN_MAP_RADIUS);
  assert.equal(clampMapViewport({ radius: 100 }).radius, MAX_MAP_RADIUS);
});

test("square plot preserves metric scale and screen/world transforms round-trip", () => {
  const plot = mapPlotGeometry(size.width, size.height);
  assert.deepEqual(plot, { left: 222.5, top: 22.5, size: 555 });
  for (const viewport of [{ x: 0, y: 0, radius: 2 }, { x: -4.2, y: 3, radius: .25 }, { x: 15, y: -10, radius: 25 }]) {
    for (const point of [{ x: 0, y: 0 }, { x: -2.5, y: .1 }, { x: 12, y: -10 }]) {
      const pixel = mapViewToScreen(point, viewport, size), back = mapScreenToView(pixel, viewport, size);
      near(back.x, point.x); near(back.y, point.y);
    }
    assert.deepEqual(mapViewToScreen(viewport, viewport, size), { x: 500, y: 300 });
  }
});

test("zoom keeps the world point under an off-centre cursor fixed", () => {
  const original = { x: -3, y: 1, radius: 8 }, cursor = { x: 671, y: 179 };
  const anchor = mapScreenToView(cursor, original, size);
  const zoomed = zoomMapViewport(original, 2.5, cursor, size);
  near(zoomed.radius, 3.2);
  const projected = mapViewToScreen(anchor, zoomed, size);
  near(projected.x, cursor.x); near(projected.y, cursor.y);
  const restored = zoomMapViewport(zoomed, 1 / 2.5, cursor, size);
  near(restored.x, original.x); near(restored.y, original.y); near(restored.radius, original.radius);
  assert.deepEqual(original, { x: -3, y: 1, radius: 8 });
});

test("forward/zero points up and positive left points left without changing canonical coordinates", () => {
  const viewport = { x: 2, y: -3, radius: 2 }, centre = mapViewToScreen(viewport, viewport, size);
  const forward = mapViewToScreen({ x: 3, y: -3 }, viewport, size);
  const left = mapViewToScreen({ x: 2, y: -2 }, viewport, size);
  const right = mapViewToScreen({ x: 2, y: -4 }, viewport, size);
  near(forward.x, centre.x); assert(forward.y < centre.y);
  near(left.y, centre.y); assert(left.x < centre.x);
  near(right.y, centre.y); assert(right.x > centre.x);
  near(centre.y - forward.y, centre.x - left.x, "equal metric scale on both rotated axes");
  assert.deepEqual(viewport, { x: 2, y: -3, radius: 2 });
});

test("LiDAR clockwise cardinal directions render 0 up, 90 right, 180 down and 270 left", () => {
  const viewport = { x: 0, y: 0, radius: 2 }, centre = mapViewToScreen(viewport, viewport, size);
  const pixelsPerMetre = mapPlotGeometry(size.width, size.height).size / (2 * viewport.radius);
  for (const [angle, point, direction] of [
    [0, { x: 1, y: 0 }, { x: 0, y: -1 }],
    [90, { x: 0, y: -1 }, { x: 1, y: 0 }],
    [180, { x: -1, y: 0 }, { x: 0, y: 1 }],
    [270, { x: 0, y: 1 }, { x: -1, y: 0 }],
  ]) {
    const pixel = mapViewToScreen(point, viewport, size);
    near(pixel.x - centre.x, direction.x * pixelsPerMetre, `${angle}° horizontal`);
    near(pixel.y - centre.y, direction.y * pixelsPerMetre, `${angle}° vertical`);
  }
});

test("button-centred zoom leaves camera centre unchanged and limit events never drift", () => {
  const centre = { x: size.width / 2, y: size.height / 2 };
  assert.deepEqual(zoomMapViewport({ x: 2, y: 3, radius: 4 }, 2, centre, size), { x: 2, y: 3, radius: 2 });
  for (const [radius, factor] of [[MIN_MAP_RADIUS, 10], [MAX_MAP_RADIUS, .1]]) {
    const view = { x: -2, y: 1, radius };
    let current = view;
    for (let index = 0; index < 100; index++) current = zoomMapViewport(current, factor, { x: 640, y: 160 }, size);
    assert.deepEqual(current, view);
  }
});

test("drag makes map content follow pointer motion with forward-up coordinates", () => {
  const viewport = { x: 2, y: -3, radius: 4 }, point = { x: 1.2, y: 2.4 }, delta = { x: 95, y: -53 };
  const before = mapViewToScreen(point, viewport, size);
  const after = mapViewToScreen(point, panMapViewport(viewport, delta, size), size);
  near(after.x - before.x, delta.x); near(after.y - before.y, delta.y);
  assert.deepEqual(viewport, { x: 2, y: -3, radius: 4 });
  const positiveDrag = panMapViewport(viewport, { x: 100, y: 50 }, size);
  assert(positiveDrag.x > viewport.x && positiveDrag.y > viewport.y);
});

test("fit includes every supplied observed point and ignores invalid observations", () => {
  const points = [{ x: -6, y: -9 }, { x: 1, y: 2 }, { x: 0, y: 0 }, { x: NaN, y: 1 }];
  const fitted = fitMapViewport(points, size), plot = mapPlotGeometry(size.width, size.height);
  near(fitted.x, -2.5); near(fitted.y, -3.5); near(fitted.radius, 6.325);
  for (const point of points.slice(0, 3)) {
    const pixel = mapViewToScreen(point, fitted, size);
    assert.ok(pixel.x >= plot.left && pixel.x <= plot.left + plot.size);
    assert.ok(pixel.y >= plot.top && pixel.y <= plot.top + plot.size);
  }
  assert.deepEqual(fitMapViewport([], size), { x: 0, y: 0, radius: 2 });
  assert.deepEqual(fitMapViewport([{ x: 5, y: 6 }], size), { x: 5, y: 6, radius: .25 });
});

test("invalid dimensions, coordinates and zoom factors cannot create nonfinite cameras", () => {
  for (const dimensions of [[0, 10], [10, NaN], [Infinity, 10], [-1, 2]]) assert.throws(() => mapPlotGeometry(...dimensions), RangeError);
  assert.throws(() => mapScreenToView({ x: NaN, y: 0 }, {}, size), TypeError);
  assert.throws(() => mapViewToScreen({ x: 0, y: Infinity }, {}, size), TypeError);
  for (const factor of [0, -1, NaN, Infinity]) assert.throws(() => zoomMapViewport({}, factor, { x: 1, y: 2 }, size), RangeError);
  assert.throws(() => fitMapViewport([], size, { padding: .5 }), RangeError);
  assert.throws(() => fitMapViewport([], size, { minRadius: 3, maxRadius: 1 }), RangeError);
});


test("extended waypoint camera bounds are opt-in and keep LiDAR default25m", () => {
  const limits = { minRadius: .25, maxRadius: 200, maxCenter: 250 };
  assert.equal(clampMapViewport({ radius: 180 }).radius, 25);
  assert.deepEqual(clampMapViewport({ x: 300, y: -300, radius: 300 }, limits), { x: 250, y: -250, radius: 200 });
  const view = fitMapViewport([{ x: -100, y: -100 }, { x: 100, y: 100 }], size, { limits });
  near(view.radius, 115);
  for (const point of [{ x: -100, y: -100 }, { x: 100, y: 100 }]) {
    const pixel = mapViewToScreen(point, view, size, limits), back = mapScreenToView(pixel, view, size, limits);
    near(back.x, point.x); near(back.y, point.y);
  }
  assert.equal(zoomMapViewport(view, .1, { x: 500, y: 300 }, size, limits).radius, 200);
  assert.equal(zoomMapViewport(view, .1, { x: 500, y: 300 }, size).radius, 25);
});
