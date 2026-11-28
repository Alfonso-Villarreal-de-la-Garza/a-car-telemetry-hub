import assert from "node:assert/strict";
import test from "node:test";
import { configurePidCanvas } from "../public/pid.js";

function canvasFixture() {
  let width = 300, height = 150;
  const changes = [], transforms = [];
  const context = {
    transform: [1, 0, 0, 1, 0, 0],
    setTransform(...values) { this.transform = values; transforms.push(values); },
  };
  const reset = () => { context.transform = [1, 0, 0, 1, 0, 0]; };
  const canvas = {
    get width() { return width; },
    set width(value) { width = value; changes.push(["width", value]); reset(); },
    get height() { return height; },
    set height(value) { height = value; changes.push(["height", value]); reset(); },
    getContext(kind) { assert.equal(kind, "2d"); return context; },
  };
  return { canvas, context, changes, transforms };
}

test("repeated PID draws preserve the canvas backing store and replace rather than accumulate transforms", () => {
  const fixture = canvasFixture();
  const { canvas, context, changes, transforms } = fixture;
  assert.equal(configurePidCanvas(canvas, 240, 120, 1), context);
  assert.deepEqual(changes, [["width", 240], ["height", 120]]);
  context.transform = [4, 0, 0, 4, 10, 20];
  for (let draw = 0; draw < 10; draw++) configurePidCanvas(canvas, 240, 120, 1);
  assert.equal(changes.length, 2, "unchanged geometry must not clear the bitmap by resizing");
  assert.equal(transforms.length, 11);
  assert.deepEqual(context.transform, [1, 0, 0, 1, 0, 0]);
});

test("actual layout and pixel-ratio changes resize only changed backing dimensions with DPR capped at two", () => {
  const { canvas, context, changes, transforms } = canvasFixture();
  configurePidCanvas(canvas, 240, 120, 1);
  changes.length = 0;
  configurePidCanvas(canvas, 240, 120, 3);
  assert.deepEqual(changes, [["width", 480], ["height", 240]]);
  assert.deepEqual(context.transform, [2, 0, 0, 2, 0, 0]);
  changes.length = 0;
  configurePidCanvas(canvas, 240, 120, 3);
  configurePidCanvas(canvas, 240, 120, 2);
  assert.deepEqual(changes, [], "DPR three and two share the same capped backing size");
  configurePidCanvas(canvas, 241, 120, 3);
  assert.deepEqual(changes, [["width", 482]], "a width-only layout change must preserve backing height");
  changes.length = 0;
  configurePidCanvas(canvas, 241, 121, 3);
  assert.deepEqual(changes, [["height", 242]]);
  changes.length = 0;
  configurePidCanvas(canvas, 241, 121, 1);
  assert.deepEqual(changes, [["width", 241], ["height", 121]]);
  assert.deepEqual(context.transform, [1, 0, 0, 1, 0, 0]);
  assert.equal(transforms.length, 7);
});
