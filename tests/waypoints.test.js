import assert from "node:assert/strict";
import test from "node:test";
import { worldToScreen, screenToWorld, fitViewport } from "../public/waypoints.js";

test("metric map uses equal X/Y scale with positive Y upwards", () => {
  const size = { width: 600, height: 200 }, view = { x: 0, y: 0, span: 10 };
  assert.deepEqual(worldToScreen({ x: 0, y: 0 }, view, size), { x: 300, y: 100 });
  assert.deepEqual(worldToScreen({ x: 1, y: 1 }, view, size), { x: 360, y: 40 });
  assert.deepEqual(screenToWorld({ x: 360, y: 40 }, view, size), { x: 1, y: 1 });
});

test("point conversion round trips after pan, zoom and viewport resizing", () => {
  for (const size of [{ width: 600, height: 200 }, { width: 300, height: 700 }, { width: 1440, height: 90 }]) {
    for (const view of [{ x: 0, y: 0, span: .25 }, { x: -17, y: 92, span: 400 }, { x: 1000, y: -1000, span: 20000 }]) {
      for (const point of [{ x: -4, y: 8 }, { x: 0, y: 0 }, { x: 999, y: -992 }]) {
        const restored = screenToWorld(worldToScreen(point, view, size), view, size);
        assert.ok(Math.abs(restored.x - point.x) < 1e-8);
        assert.ok(Math.abs(restored.y - point.y) < 1e-8);
      }
    }
  }
});

test("fit includes every point and margin in wide and tall map panels", () => {
  const points = [{ x: -1000, y: -1000 }, { x: 1000, y: 1000 }, { x: 400, y: -700 }];
  const original = structuredClone(points);
  for (const size of [{ width: 680, height: 110 }, { width: 300, height: 700 }, { width: 1000, height: 1 }]) {
    const view = fitViewport(points, size);
    assert.ok(Number.isFinite(view.span) && view.span > 0);
    for (const point of points) {
      const displayed = worldToScreen(point, view, size);
      assert.ok(displayed.x > 0 && displayed.x < size.width);
      assert.ok(displayed.y > 0 && displayed.y < size.height);
    }
  }
  assert.deepEqual(points, original);
});

test("empty and single point routes keep usable bounded views", () => {
  assert.deepEqual(fitViewport([], { width: 600, height: 200 }), { x: 0, y: 0, span: 10 });
  const view = fitViewport([{ x: 17, y: -9 }], { width: 600, height: 200 });
  assert.deepEqual(view, { x: 17, y: -9, span: 2 });
});
