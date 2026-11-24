import assert from "node:assert/strict";
import test from "node:test";
import { createRoute, validateRoute, parseRoute, serializeRoute, routeLength, addPoint,
  movePoint, removePoint, reorderPoint, MAX_ROUTE_FILE_BYTES, MAX_WAYPOINTS } from "../public/routes.js";

const draft = () => createRoute("Ruta de prueba");
const example = () => ({ ...draft(), points: [{ x: 0, y: 0 }, { x: 3, y: 4 }, { x: 3, y: 8 }] });

test("routes round-trip metric coordinates and preserve order, origin and version", () => {
  const route = example();
  assert.deepEqual(parseRoute(serializeRoute(route)), route);
  assert.equal(routeLength(route), 9);
  assert.equal(serializeRoute(route).endsWith("\n"), true);
  assert.equal(route.frame.units, "m");
  assert.equal(route.frame.origin, "start");
  assert.equal(createRoute().name, "Ruta 1");
});

test("drafts can be empty or one point but saved routes require a usable path", () => {
  assert.throws(() => validateRoute(draft()), /dos puntos/);
  assert.throws(() => serializeRoute(addPoint(draft(), { x: 1, y: 1 })), /dos puntos/);
  assert.deepEqual(parseRoute(serializeRoute(draft(), { allowDraft: true }), { allowDraft: true }), draft());
  assert.equal(routeLength(draft()), 0);
  assert.equal(routeLength(addPoint(draft(), { x: 1, y: 1 })), 0);
  const two = addPoint(addPoint(draft(), { x: 1, y: 1 }), { x: 2, y: 1 });
  assert.equal(validateRoute(two).points.length, 2);
  assert.equal(removePoint(two, 0).points.length, 1);
});

test("route operations clone all objects and never mutate caller state", () => {
  const original = example(), originalJson = JSON.stringify(original);
  const moved = movePoint(original, 1, { x: 2, y: 4 });
  const added = addPoint(original, { x: 2, y: 9 });
  const removed = removePoint(original, 1);
  const reordered = reorderPoint(original, 1, -1);
  assert.equal(JSON.stringify(original), originalJson);
  assert.deepEqual(reordered.points, [{ x: 3, y: 4 }, { x: 0, y: 0 }, { x: 3, y: 8 }]);
  for (const candidate of [moved, added, removed, reordered, validateRoute(original)]) {
    assert.notEqual(candidate, original);
    assert.notEqual(candidate.frame, original.frame);
    assert.notEqual(candidate.points, original.points);
    candidate.points[0].x = 999;
    candidate.frame.id = "other";
    assert.equal(JSON.stringify(original), originalJson);
  }
  assert.deepEqual(reorderPoint(original, 0, -1), original);
  assert.notEqual(reorderPoint(original, 0, -1).points, original.points);
});

test("malformed routes, incompatible frames and unsupported versions fail explicitly", () => {
  for (const value of [null, [], 2, "route", {}, { ...example(), schema: "other" },
    { ...example(), version: 2 }, { ...example(), points: {} }]) assert.throws(() => validateRoute(value));
  for (const field of ["id", "units", "origin"]) {
    assert.throws(() => validateRoute({ ...example(), frame: { ...example().frame, [field]: "other" } }), /mapa local/);
  }
  for (const frame of [null, [], "m", {}]) assert.throws(() => validateRoute({ ...example(), frame }), /mapa local/);
});

test("coordinate validation rejects nonfinite, string, absent and out-of-map values", () => {
  for (const value of [NaN, Infinity, -Infinity, "2", null, undefined, 1000.001, -1000.001]) {
    for (const coordinate of ["x", "y"]) assert.throws(() => addPoint(draft(), { x: 0, y: 0, [coordinate]: value }), /coordenadas/);
  }
  for (const value of [null, [], 0, {}]) assert.throws(() => addPoint(draft(), value), /coordenadas/);
  const route = addPoint(addPoint(draft(), { x: -1000, y: 1000 }), { x: 1000, y: -1000 });
  assert.equal(validateRoute(route).points.length, 2);
  assert.equal(Object.is(addPoint(draft(), { x: -0, y: -0 }).points[0].x, -0), false);
});

test("zero-length consecutive segments are rejected after import and every mutation", () => {
  const two = addPoint(addPoint(draft(), { x: 0, y: 0 }), { x: 1, y: 0 });
  assert.throws(() => addPoint(two, { x: 1, y: 0 }), /consecutivos/);
  assert.throws(() => movePoint(two, 1, { x: 0, y: 0 }), /consecutivos/);
  assert.throws(() => validateRoute({ ...two, points: [{ x: 0, y: 0 }, { x: 0, y: 0 }] }), /consecutivos/);
  const returning = addPoint(two, { x: 0, y: 0 });
  assert.equal(routeLength(returning), 2); // A closed shape has no implicit repeat instruction.
  assert.throws(() => removePoint(returning, 1), /consecutivos/);
  assert.throws(() => reorderPoint(returning, 2, -1), /consecutivos/);
});

test("point count and index limits cannot silently discard or modify route data", () => {
  const route = { ...draft(), points: Array.from({ length: MAX_WAYPOINTS }, (_, index) => ({ x: index, y: 0 })) };
  assert.equal(validateRoute(route).points.length, 256);
  assert.throws(() => addPoint(route, { x: 256, y: 0 }), /máximo/);
  for (const index of [-1, 0.5, 3, NaN, "1"]) {
    assert.throws(() => movePoint(example(), index, { x: 2, y: 2 }), /Selecciona/);
    assert.throws(() => removePoint(example(), index), /Selecciona/);
    assert.throws(() => reorderPoint(example(), index, 1), /Selecciona/);
  }
  for (const delta of [0, 2, "1", NaN]) assert.throws(() => reorderPoint(example(), 1, delta), /posición/);
});

test("JSON import is bounded by UTF-8 bytes and never coerces malformed input", () => {
  for (const value of [null, {}, 4, "{", "undefined"]) assert.throws(() => parseRoute(value));
  assert.throws(() => parseRoute(" ".repeat(MAX_ROUTE_FILE_BYTES + 1)), /256 KiB/);
  assert.throws(() => parseRoute("é".repeat(MAX_ROUTE_FILE_BYTES / 2 + 1)), /256 KiB/);
  const padded = serializeRoute(example()).trimEnd();
  assert.equal(parseRoute(padded + " ".repeat(MAX_ROUTE_FILE_BYTES - new TextEncoder().encode(padded).byteLength)).points.length, 3);
});

test("names are bounded plain text, extra imported fields never enter canonical output", () => {
  for (const name of [null, "", " ", "a".repeat(81), "x\ny", "x\0y"]) assert.throws(() => createRoute(name), /nombre/);
  assert.equal(createRoute("  Circuito 1  ").name, "Circuito 1");
  const value = JSON.parse(JSON.stringify(example()));
  value.name = "<img src=x onerror=alert(1)>";
  value.execute = true;
  value.frame.remoteUrl = "https://invalid.test";
  value.points[0].command = "ARM";
  const imported = parseRoute(JSON.stringify(value));
  assert.equal(imported.name, value.name); // UI must render this string as plain text.
  assert.equal("execute" in imported, false);
  assert.equal("remoteUrl" in imported.frame, false);
  assert.equal("command" in imported.points[0], false);
});

test("optional pose origin is strict, deeply cloned and survives all route operations", () => {
  const route = example();
  route.frame.pose_origin = { boot_id: 43, frame_seq: 2 };
  const roundTrip = parseRoute(serializeRoute(route));
  assert.deepEqual(roundTrip.frame.pose_origin, route.frame.pose_origin);
  for (const copy of [roundTrip, validateRoute(route), addPoint(route, { x: 4, y: 9 }),
    movePoint(route, 1, { x: 2, y: 3 }), removePoint(route, 1), reorderPoint(route, 1, -1)]) {
    assert.deepEqual(copy.frame.pose_origin, { boot_id: 43, frame_seq: 2 });
    assert.notEqual(copy.frame.pose_origin, route.frame.pose_origin);
    copy.frame.pose_origin.boot_id = 99;
    assert.equal(route.frame.pose_origin.boot_id, 43);
  }
  for (const origin of [null, [], {}, { boot_id: 0, frame_seq: 1 }, { boot_id: 1, frame_seq: 0 },
    { boot_id: "1", frame_seq: 1 }, { boot_id: 1, frame_seq: 0x100000000 }]) {
    assert.throws(() => validateRoute({ ...example(), frame: { ...example().frame, pose_origin: origin } }), /referencia de posición/);
  }
});
