import assert from "node:assert/strict";
import test from "node:test";
import { HeadingRun, mountHeadingView, parseHeadingFrame } from "../public/heading-ui.js";
import { RemoteCommandClient, REMOTE_OP, encodeHeadingReference, encodeRemoteCommand, float32Bits, remoteWire, validateHeadingGains } from "../public/remote-control.js";

const n1 = (changes = {}) => remoteWire(`N1,${Object.values({ bootId: 42, frameSequence: 1, sequence: 1, timeMs: 1000, state: 0, reason: 0, flags: 63,
  x: 0, y: 0, yaw: 0, goal: 1000, progress: 0, lateral: 0, headingError: 0, left: 0, right: 0, remaining: 1000, ...changes }).join(",")}`).trim();
const h1 = (changes = {}) => remoteWire(`H1,${Object.values({ bootId: 42, frameSequence: 1, sequence: 1, timeMs: 1000, mode: 0,
  target: 0, error: 0, rate: 0, omega: 0, integral: 0, kp: float32Bits(.3), ki: 0, kd: float32Bits(.04), settled: 0, ...changes }).join(",")}`).trim();
const context = (changes = {}) => ({ source: "espnow", connected: true, carSession: 12, bootId: 42, telemetrySequence: 1, ageMs: 0, receivedAt: 0,
  control: { state: 0, faults: 0, valid: 15, readings: Object.fromEntries(["lf", "rf", "lb", "rb"].map(wheel => [wheel, { rpm: 0, dutyMilli: 0 }])) }, ...changes });
function harness() {
  const clock = { now: 0 }, writes = [], timers = new Map(), intervals = new Map(); let next = 0;
  const client = new RemoteCommandClient({ clientSession: 7, clock: () => clock.now, write: async wire => { writes.push(wire); },
    setTimeoutImpl(callback, delay) { const id = ++next; timers.set(id, { due: clock.now + delay, callback }); return id; }, clearTimeoutImpl(id) { timers.delete(id); } });
  client.setContext(context());
  const run = new HeadingRun(client, { clock: () => clock.now,
    setIntervalImpl(callback, delay) { assert.equal(delay, 100); const id = ++next; intervals.set(id, callback); return id; }, clearIntervalImpl(id) { intervals.delete(id); } });
  run.accept(n1()); run.acceptHeading(h1());
  const ack = (request, op, status = 0) => client.acceptAck(remoteWire(`A1,7,${request},${op},${status},42,0`).trim());
  const advance = now => { clock.now = now; for (const [id, timer] of [...timers]) if (timer.due <= now) { timers.delete(id); timer.callback(); } };
  return { run, client, writes, timers, intervals, clock, ack, advance };
}

test("heading references encode negative, zero and positive angles without changing the navigation origin", () => {
  for (const [degrees, encoded] of [[-180, 0], [-15, 165000], [0, 180000], [45, 225000], [180, 360000]]) {
    assert.equal(encodeHeadingReference(degrees), encoded);
    const wire = encodeRemoteCommand({ clientSession: 7, request: 1, carSession: 12, bootId: 42, telemetrySequence: 1, op: REMOTE_OP.HEADING_START, a: encoded });
    assert.match(wire, new RegExp(`,7,0,${encoded},0,0\\*`));
  }
  for (const bad of [-181, 181, NaN, Infinity, "0", null]) assert.throws(() => encodeHeadingReference(bad));
  for (const changes of [{ a: 360001 }, { a: -1 }, { b: 1 }, { c: 1 }, { wheel: 1 }])
    assert.throws(() => encodeRemoteCommand({ clientSession: 7, request: 1, carSession: 12, bootId: 42, telemetrySequence: 1, op: 7, a: 180000, ...changes }));
});

test("H1 validates CRC, exact field count, gains and physical bounds in both distance and heading modes", () => {
  assert.equal(parseHeadingFrame(h1()).mode, 0); assert.equal(parseHeadingFrame(h1({ mode: 1, settled: 1 })).settled, 1);
  assert.equal(parseHeadingFrame(h1()).gains.kp, Math.fround(.3));
  for (const changes of [{ bootId: 0 }, { frameSequence: 0 }, { mode: 2 }, { settled: 2 }, { target: -180001 }, { error: 180001 },
    { rate: 500001 }, { omega: -1001 }, { integral: 1001 }, { kp: float32Bits(10) + 1 }, { ki: float32Bits(3.1) }, { kd: float32Bits(3.1) }]) assert.equal(parseHeadingFrame(h1(changes)), null);
  assert.equal(parseHeadingFrame(h1().replace(/.$/, "Z")), null);
  assert.equal(parseHeadingFrame(remoteWire("H1,42,1,1,1000,0,0,0,0,0,0,0,0,0,0,0")), null);
});

test("angular PID has separate Ki/Kd limits and requires accepted ACK plus fresh H1 readback, never wheel PID", async () => {
  assert.equal(validateHeadingGains({ kp: 10, ki: 3, kd: 3 }).valid, true);
  assert.equal(validateHeadingGains({ kp: .001, ki: 0, kd: 0 }).valid, true);
  for (const values of [{ kp: 0, ki: 1, kd: 0 }, { kp: .00099, ki: 0, kd: 0 }, { kp: 10.01, ki: 0, kd: 0 }, { kp: .3, ki: 3.01, kd: 0 }, { kp: .3, ki: 0, kd: 3.01 }]) {
    assert.equal(validateHeadingGains(values).valid, false);
    const h = harness(); await assert.rejects(h.run.applyGains(values)); assert.equal(h.writes.length, 0);
  }
  const h = harness(), gains = { kp: .4, ki: .1, kd: .2 }, pending = h.run.applyGains(gains);
  const request = [...h.client.pending.values()][0].command;
  assert.equal(request.op, 8); assert.equal(h.run.heading.gains.kp, Math.fround(.3));
  h.advance(10); h.ack(request.request, 8); assert.equal(h.client.pending.size, 1);
  h.client.acceptPid({ readings: Object.fromEntries(["lf", "rf", "lb", "rb"].map(wheel => [wheel, gains])) });
  assert.equal(h.client.pending.size, 1);
  assert.equal(h.run.acceptHeading(h1({ sequence: 2, kp: float32Bits(.4), ki: float32Bits(.1), kd: float32Bits(.2) })), true);
  assert.equal((await pending).verified, true); assert.equal(h.client.pending.size, 0);
});

test("heading start at zero sends only START7 and owns the shared heartbeat lease until hidden or stopped", async () => {
  const h = harness(), pending = h.run.start(0), command = [...h.client.pending.values()][0].command;
  assert.equal(command.op, 7); assert.equal(command.a, 180000); assert.equal(h.writes.length, 1);
  assert.equal(h.writes.some(wire => /,6,0,/.test(wire)), false, "no implicit NAV_ZERO command");
  h.ack(command.request, 7); await pending;
  h.advance(100); h.run.accept(n1({ sequence: 2, state: 1, flags: 23 })); h.run.acceptHeading(h1({ sequence: 2, mode: 1 }));
  await h.run.heartbeat(); assert.match(h.writes.at(-1), /,4,0,0,0,0\*/);
  assert.equal(h.run.active, true); assert.equal(h.client.ownsHeartbeat(), true);
  h.run.setHidden(true); assert.equal(h.run.active, false); assert.equal(h.client.ownsHeartbeat(), false); assert.match(h.writes.at(-1), /,3,0,0,0,0\*/);
  h.run.setHidden(false); assert.equal(h.run.active, false, "visibility never restarts control");
});

test("stale H1 stops owned control even while visual values are retained; duplicate and stale origins never revive it", async () => {
  const h = harness(), pending = h.run.start(90), command = [...h.client.pending.values()][0].command;
  h.ack(command.request, 7); await pending;
  h.run.accept(n1({ sequence: 2, state: 1 })); h.run.acceptHeading(h1({ sequence: 2, mode: 1, target: 90000, error: 90000 }));
  h.advance(600); h.run.accept(n1({ sequence: 3, state: 1 }));
  assert.ok(h.run.headingPresentation()); assert.equal(h.run.headingFresh(), false);
  await h.run.heartbeat(); assert.equal(h.run.active, false); assert.match(h.writes.at(-1), /,3,0,0,0,0\*/);
  assert.equal(h.run.acceptHeading(h1({ sequence: 2, mode: 1 })), false);
  h.advance(1500); assert.equal(h.run.headingPresentation().held, true);
  h.advance(5000); assert.equal(h.run.headingPresentation(), null);
  h.run.accept(n1({ sequence: 4, frameSequence: 2 }));
  assert.equal(h.run.acceptHeading(h1({ sequence: 3, frameSequence: 1 })), false);
  h.client.setContext(context({ telemetrySequence: 2, bootId: 43, receivedAt: 5000 }));
  assert.equal(h.run.headingPresentation(), null);
});

test("external running heading is displayed without adopting its lease and START7 is never queued", async () => {
  const h = harness();
  h.run.accept(n1({ sequence: 2, state: 1 })); h.run.acceptHeading(h1({ sequence: 2, mode: 1, settled: 1 }));
  assert.equal(h.run.active, false); assert.equal(h.client.ownsHeartbeat(), false);
  await h.run.heartbeat(); assert.equal(h.writes.length, 0);
  await assert.rejects(h.run.start(0), /activa/);
  await assert.rejects(h.client.requestConfiguration(7, { a: 180000 }), /configuración/);
  const idle = harness(); idle.advance(600);
  await assert.rejects(idle.run.start(0), /600 ms/); assert.equal(idle.writes.length, 0); assert.equal(idle.client.busy, false);
});

test("heading gains may explicitly wait 1500 ms for fresh context but never bypass a changed boot", async () => {
  const h = harness(); h.advance(600);
  const pending = h.run.applyGains({ kp: .2, ki: .1, kd: .02 });
  assert.equal(h.writes.length, 0); assert.equal(h.client.busy, true);
  h.client.setContext(context({ bootId: 43, telemetrySequence: 2, receivedAt: 600 }));
  await assert.rejects(pending, /arranque/); assert.equal(h.writes.length, 0);
});

test("angular gain confirmation rejects stale H1 and stale N1 even after ACK", async () => {
  const h = harness(), gains = { kp: .4, ki: 0, kd: 0 }, pending = h.run.applyGains(gains);
  const command = [...h.client.pending.values()][0].command; h.ack(command.request, 8);
  h.advance(600); h.client.setContext(context({ telemetrySequence: 2, receivedAt: 600 }));
  h.run.acceptHeading(h1({ sequence: 2, kp: float32Bits(.4) }), 600);
  assert.equal(h.client.pending.size, 1);
  h.run.acceptHeading(h1({ sequence: 3, kp: float32Bits(.4) }));
  assert.equal(h.client.pending.size, 1, "N1 must also be fresh");
  h.run.accept(n1({ sequence: 2 }));
  assert.equal(h.run.acceptHeading(h1({ sequence: 3, kp: float32Bits(.4) })), false, "repeated H1 cannot renew readback freshness");
  h.run.acceptHeading(h1({ sequence: 4, kp: float32Bits(.4), kd: 0 }));
  assert.equal((await pending).verified, true);
});

test("angle panel shows actual gain readback and stable retained measurements; zero target activation never calls navigation zero", async () => {
  class Element {
    constructor() { this.children = new Map(); this.handlers = new Map(); this.attributes = new Map(); this.dataset = {}; this.value = ""; this.textContent = ""; }
    querySelector(selector) { if (!this.children.has(selector)) this.children.set(selector, new Element()); return this.children.get(selector); }
    querySelectorAll(selector) { return selector === "[data-heading-gain]" ? ["kp", "ki", "kd"].map(key => this.querySelector(`[data-heading-gain="${key}"]`)) : []; }
    addEventListener(name, callback) { this.handlers.set(name, callback); }
    getAttribute(key) { return this.attributes.get(key) ?? null; }
    setAttribute(key, value) { this.attributes.set(key, value); }
  }
  const saved = globalThis.document;
  globalThis.document = { getElementById: () => ({}), createElement: () => new Element(), head: { append() {} } };
  try {
    const h = harness(), root = new Element(); let zeroCalls = 0;
    const view = mountHeadingView(root, { run: h.run, zero: () => { zeroCalls++; } });
    const initialNotice = root.querySelector("[data-heading-notice]").textContent;
    const gainText = root.querySelector("[data-heading-actual-gains]").textContent;
    assert.match(gainText, /Kp 0\.3000/);
    assert.match(root.innerHTML, /positivo = izquierda/);
    assert.match(root.innerHTML, /min="-180" max="180"/);
    assert.match(root.innerHTML, /data-heading-gain="kp" type="number" min="0\.001" max="10"/);
    assert.match(root.innerHTML, /Azul: objetivo/); assert.match(root.innerHTML, /Verde: medición/);
    for (const [index, age] of [500, 700, 550, 800].entries()) {
      h.advance((index + 1) * 100);
      h.run.accept(n1({ sequence: index + 2 }), age); h.run.acceptHeading(h1({ sequence: index + 2 }), age);
      view.render();
      assert.equal(root.querySelector("[data-heading-notice]").textContent, initialNotice);
      assert.equal(root.querySelector("[data-heading-actual-gains]").textContent, gainText);
      assert.notEqual(root.querySelector('[data-heading-value="target"]').textContent, "—");
    }
    h.advance(1000); h.client.setContext(context({ telemetrySequence: 2, receivedAt: 1000 }));
    h.run.accept(n1({ sequence: 10 })); h.run.acceptHeading(h1({ sequence: 10 })); view.render();
    root.querySelector("[data-heading-target]").value = "0";
    const activated = root.querySelector("[data-heading-start]").handlers.get("click")();
    const command = [...h.client.pending.values()][0].command;
    assert.equal(command.op, 7); assert.equal(command.a, 180000); assert.equal(zeroCalls, 0);
    h.ack(command.request, 7); await activated;
    view.render(); assert.equal(root.querySelector("[data-heading-target]").disabled, true);
    assert.match(root.querySelector("[data-heading-target]").title, /Detén.*referencia angular/);
    await h.run.stop();
  } finally { if (saved === undefined) delete globalThis.document; else globalThis.document = saved; }
});
