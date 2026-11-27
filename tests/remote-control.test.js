import assert from "node:assert/strict";
import test from "node:test";
import { bitsFloat32, crc16Ccitt, encodeRemoteCommand, float32Bits, parseRemoteAck, RemoteCommandClient, REMOTE_OP, remoteContextProblem, remoteWire, validatePidGain, validatePidGains } from "../public/remote-control.js";
import { AutonomyRun, parseAutonomyFrame } from "../public/autonomy-ui.js";

const wheels = ["lf", "rf", "lb", "rb"];
const context = (overrides = {}) => ({ source: "espnow", connected: true, carSession: 12, bootId: 42, telemetrySequence: 1,
  receivedAt: 0, ageMs: 0, control: { state: 0, faults: 0, valid: 15, readings: Object.fromEntries(wheels.map(wheel => [wheel, { rpm: 0, dutyMilli: 0 }])) }, ...overrides });
const ack = (request, op, status = 0, client = 7, boot = 42) => remoteWire(`A1,${client},${request},${op},${status},${boot},0`).trim();
const n1 = (overrides = {}) => {
  const value = { bootId: 42, frameSequence: 1, sequence: 1, timeMs: 1000, state: 0, reason: 0, flags: 63,
    xMm: 0, yMm: 0, headingMdeg: 0, goalMm: 1000, progressMm: 0, lateralMm: 0, headingErrorMdeg: 0, leftRpmMilli: 0, rightRpmMilli: 0, remainingMm: 1000, ...overrides };
  return remoteWire(`N1,${Object.values(value).join(",")}`).trim();
};
function harness() {
  const clock = { now: 0 }, timers = new Map(), intervals = new Map(), writes = []; let next = 1;
  const client = new RemoteCommandClient({ clientSession: 7, clock: () => clock.now, write: async wire => { writes.push(wire); },
    setTimeoutImpl: (callback, delay) => { const id = next++; timers.set(id, { callback, due: clock.now + delay }); return id; },
    clearTimeoutImpl: id => timers.delete(id) });
  client.setContext(context());
  const run = new AutonomyRun(client, { clock: () => clock.now, setIntervalImpl: (callback, delay) => { assert.equal(delay, 100); const id = next++; intervals.set(id, callback); return id; }, clearIntervalImpl: id => intervals.delete(id) });
  const advance = now => { clock.now = now; for (const [id, timer] of [...timers]) if (timer.due <= now) { timers.delete(id); timer.callback(); } };
  return { client, run, clock, timers, intervals, writes, advance };
}

test("C1 uses bounded ASCII integers, CRC-CCITT FFFF and actual float32 gain bits", () => {
  assert.equal(crc16Ccitt("123456789"), 0x29b1);
  const line = encodeRemoteCommand({ clientSession: 7, request: 1, carSession: 12, bootId: 42, telemetrySequence: 0xffffffff,
    op: 1, wheel: 3, a: float32Bits(.002), b: float32Bits(.01), c: float32Bits(.0001) });
  assert.match(line, /^@C1,7,1,12,42,4294967295,1,3,\d+,\d+,\d+\*[A-F0-9]{4}\n$/);
  assert.ok(line.length <= 192); assert.equal(bitsFloat32(float32Bits(.002)), Math.fround(.002));
  for (const bad of [NaN, Infinity, -1, 10.001, "0.1"]) assert.throws(() => float32Bits(bad));
  assert.throws(() => encodeRemoteCommand({ clientSession: 0, request: 1, carSession: 12, bootId: 42, telemetrySequence: 1, op: 2 }));
  assert.throws(() => encodeRemoteCommand({ clientSession: 7, request: 1, carSession: 12, bootId: 42, telemetrySequence: 1, op: 2, wheel: 1 }));
});

test("A1 and N1 reject malformed CRC, extra fields, overflow and invalid states", () => {
  assert.equal(parseRemoteAck(ack(1, 1)).status, 0);
  assert.equal(parseRemoteAck(ack(1, 1).replace(/.$/, "Z")), null);
  assert.equal(parseRemoteAck(remoteWire("A1,7,1,1,0,42,0,0")), null);
  assert.equal(parseRemoteAck(remoteWire("A1,7,4294967296,1,0,42,0")), null);
  assert.equal(parseRemoteAck(remoteWire("A1,7,1,1,-0,42,0")), null);
  assert.equal(parseAutonomyFrame(n1()).goalMm, 1000);
  for (const overrides of [{ state: 5 }, { flags: 64 }, { reason: 11 }, { headingMdeg: 180001 }, { xMm: 2147483648 }, { bootId: 0 }]) assert.equal(parseAutonomyFrame(n1(overrides)), null);
});

test("remote command gates require real fresh source and current disarmed standstill for configuration", async () => {
  const h = harness();
  for (const source of ["usb", "wifi", "demo"]) assert.ok(remoteContextProblem(context({ source }), 0));
  assert.ok(remoteContextProblem(context(), 600)); assert.equal(remoteContextProblem(context(), 599), null);
  h.client.setContext({ ...context(), telemetrySequence: 2, control: { ...context().control, state: 2 } });
  await assert.rejects(h.client.request(REMOTE_OP.PID, { gains: { kp: .1, ki: .2, kd: .3 } }), /desarma/);
  assert.equal(h.writes.length, 0);
  h.advance(5000); await h.client.request(REMOTE_OP.STOP, {}, { track: false });
  assert.match(h.writes[0], /,3,0,0,0,0\*/);
});

test("PID gain limits include zero and ten, preserve small decimal gains and canonicalize negative zero", () => {
  assert.deepEqual(validatePidGains({kp:"0",ki:"10",kd:"1e-8"}).gains,{kp:0,ki:10,kd:1e-8});
  assert.equal(float32Bits(-0),0);
  assert.equal(validatePidGain(-0).value,0);
  assert.equal(validatePidGain(0).valid,true); assert.equal(validatePidGain(10).valid,true);
});

test("PID gain limits reject empty, nonfinite, out-of-range and unrepresentable values with a field-specific error", () => {
  for(const key of ["kp","ki","kd"]) for(const bad of [""," ",null,undefined,NaN,Infinity,-Infinity,-.0001,10.000001,"1e309",1e-50]) {
    const result=validatePidGains({kp:.001,ki:.02,kd:.0001,[key]:bad});
    assert.equal(result.valid,false,`${key}: ${String(bad)}`); assert.equal(result.key,key); assert.match(result.message,new RegExp(key,"i"));
  }
});

test("invalid PID gains never produce a C1 write even when the remote session is ready", async () => {
  const h=harness();
  for(const key of ["kp","ki","kd"]) for(const bad of [NaN,Infinity,-1,10.01,1e-50]) {
    await assert.rejects(h.client.request(REMOTE_OP.PID,{gains:{kp:.001,ki:0,kd:0,[key]:bad}}));
    assert.equal(h.writes.length,0); assert.equal(h.client.pending.size,0);
  }
});

test("gain application waits for matching accepted A1 and later actual readback, preserving Ki and Kd", async () => {
  const h = harness(), gains = { kp: .003, ki: .02, kd: .001 };
  h.clock.now = 20;
  const promise = h.client.request(1, { wheel: 2, gains });
  let settled = false; promise.then(() => { settled = true; });
  const entry = h.client.pending.get(1);
  assert.equal(bitsFloat32(entry.command.b), Math.fround(.02)); assert.equal(bitsFloat32(entry.command.c), Math.fround(.001));
  assert.equal(h.client.acceptAck(ack(1, 1, 0, 8)), false); assert.equal(h.client.acceptAck(ack(1, 1, 0, 7, 43)), false);
  assert.equal(h.client.acceptAck(ack(1, 1)), true); await Promise.resolve(); assert.equal(settled, false);
  const frame = { readings: { lb: { kp: Math.fround(.003), ki: Math.fround(.02), kd: Math.fround(.001) } } };
  h.client.acceptPid(frame, 10); assert.equal(h.client.pending.size, 1, "pre-command snapshot cannot confirm");
  h.clock.now = 100; h.client.acceptPid({ readings: { lb: { ...frame.readings.lb, ki: 0 } } }, 0); assert.equal(h.client.pending.size, 1);
  h.client.acceptPid(frame, 0); const result = await promise; assert.equal(result.verified, true); assert.equal(h.client.pending.size, 0);
});

test("readback may precede ACK but duplicates, rejection and lost ACK never optimistically succeed", async () => {
  const h = harness(), gains = { kp: .1, ki: .2, kd: .3 };
  const pending = h.client.request(1, { gains });
  await assert.rejects(h.client.request(1, { gains }), /anterior/);
  h.clock.now = 30; h.client.acceptPid({ readings: { lf: Object.fromEntries(Object.entries(gains).map(([key,value]) => [key, Math.fround(value)])) } }, 0);
  assert.equal(h.client.pending.size, 1); h.client.acceptAck(ack(1,1)); await pending;
  assert.equal(h.client.acceptAck(ack(1,1)), false);
  const rejected = h.client.request(5); h.client.acceptAck(ack(2,5,7)); await assert.rejects(rejected, /rechazada/);
  const timeout = h.client.request(6); h.advance(2600); await assert.rejects(timeout, /No llegó confirmación/);
  assert.equal(h.writes.length, 3, "commands are not retried automatically");
});

test("duplicate telemetry cannot renew remote freshness, reboot cancels pending and stale origins cannot return", async () => {
  const h = harness(); const pending = h.client.request(5);
  h.advance(400); h.client.setContext(context({ receivedAt: 400 })); assert.equal(h.client.context.receivedAt, 0);
  h.client.setContext(context({ bootId: 43, telemetrySequence: 1, receivedAt: 400 }));
  await assert.rejects(pending, /arranque/); assert.equal(h.client.context.bootId, 43);
  h.client.setContext(context({ telemetrySequence: 100, receivedAt: 450 })); assert.equal(h.client.context.bootId, 43);
  h.client.setContext(null); assert.ok(h.client.problem());
});

test("autonomous start requires fusion/calibration/freshness/standstill/Xbox guard and never auto-adopts another run", async () => {
  const h = harness(); assert.ok(h.run.startProblem());
  h.run.accept(n1({ flags: 15 })); assert.match(h.run.startProblem(), /RB/);
  h.run.accept(n1({ sequence: 2, flags: 63 })); assert.equal(h.run.startProblem(), null);
  h.advance(600); assert.ok(h.run.startProblem());
  await assert.rejects(h.run.start()); assert.equal(h.writes.length, 0);
  h.run.accept(n1({ sequence: 3, state: 1 }), 0); assert.equal(h.run.active, false); assert.equal(h.intervals.size, 0);
});

test("heartbeat starts while START is pending, at 100 ms intervals; accepted N1 produces numeric CSV evidence", async () => {
  const h = harness(); h.run.accept(n1());
  const promise = h.run.start(); assert.equal(h.run.active, true); assert.equal(h.intervals.size, 1);
  assert.match(h.writes[0], /,2,0,1000,100,0\*/);
  h.clock.now = 100; await h.run.heartbeat(); assert.match(h.writes[1], /,4,0,0,0,0\*/);
  assert.equal(h.client.pending.size, 1, "heartbeat acknowledgments do not replace pending START");
  h.client.acceptAck(ack(1,2)); await promise;
  h.run.acceptPid({ readings: Object.fromEntries(wheels.map(wheel => [wheel, { reference: 20, ramped: 19, measured: 18, valid: true, duty: .3 }])) }, 0);
  h.run.accept(n1({ sequence: 2, timeMs: 1100, state: 1, xMm: 100, progressMm: 100, remainingMm: 900, leftRpmMilli: 20000, rightRpmMilli: 20000 }));
  assert.match(h.run.csv(), /lf_reference_rpm/); assert.match(h.run.csv(), /0\.1,0\.9/);
  h.run.accept(n1({ sequence: 3, state: 2, progressMm: 1000, remainingMm: 0 }));
  assert.equal(h.run.active, false); assert.equal(h.intervals.size, 0); assert.match(h.run.notice, /regla/);
});

test("hide, expired telemetry, rejected start and explicit disconnect stop heartbeat without automatic restart", async () => {
  for (const trigger of ["hidden", "stale", "disconnect", "rejected"]) {
    const h = harness(); h.run.accept(n1()); const promise = h.run.start();
    if (trigger === "rejected") { h.client.acceptAck(ack(1,2,6)); await assert.rejects(promise); }
    else {
      h.client.acceptAck(ack(1,2)); await promise;
      if (trigger === "hidden") h.run.setHidden(true);
      if (trigger === "stale") { h.advance(600); await h.run.heartbeat(); }
      if (trigger === "disconnect") h.run.disconnect();
      await Promise.resolve();
    }
    assert.equal(h.run.active, false, trigger); assert.equal(h.intervals.size, 0, trigger);
    assert.ok(h.writes.some(wire => /,3,0,0,0,0\*/.test(wire)), trigger);
    h.run.setHidden(false); h.client.setContext(context({ telemetrySequence: 2, receivedAt: h.clock.now })); h.run.accept(n1({ sequence: 2 }));
    assert.equal(h.run.active, false, "restored telemetry never restarts motion");
  }
});

test("autonomous N1 duplicates preserve original deadline and changed navigation origin interrupts a local run", async () => {
  const h = harness(); h.run.accept(n1()); h.clock.now = 400;
  assert.equal(h.run.accept(n1()), false); assert.equal(h.run.expiresAt, 600);
  h.clock.now = 0; const promise = h.run.start(); h.client.acceptAck(ack(1,2)); await promise;
  h.run.accept(n1({ frameSequence: 2, sequence: 1 })); await Promise.resolve();
  assert.equal(h.run.active, false); assert.equal(h.run.accept(n1({ sequence: 100 })), false);
});

test("an owned heartbeat follows fresh running N1 even when the older atomic wheel/PID context has expired", async () => {
  const h = harness(); h.run.accept(n1()); const promise = h.run.start(); h.client.acceptAck(ack(1,2)); await promise;
  h.clock.now = 700;
  h.run.accept(n1({ sequence:2, timeMs:1700, state:1, progressMm:70, remainingMm:930 }));
  assert.ok(h.client.problem(), "wheel context is deliberately older than 600 ms"); assert.equal(h.client.ownsHeartbeat(), true);
  await h.run.heartbeat(); assert.equal(h.run.active,true); assert.match(h.writes.at(-1),/,4,0,0,0,0\*/);
  await assert.rejects(h.client.request(1,{gains:{kp:.1,ki:.2,kd:.3}}),/Detén/);
  h.clock.now = 1300; await h.run.heartbeat(); assert.equal(h.run.active,false); assert.match(h.writes.at(-1),/,3,0,0,0,0\*/);
});

test("a new client cannot send heartbeat, and lease ownership does not survive rejected START or changed session", async () => {
  const h = harness(); await assert.rejects(h.client.request(4,{}, {track:false}),/prueba propia/);
  const pending = h.client.request(2,{a:1000,b:100}); assert.equal(h.client.ownsHeartbeat(),true);
  h.client.acceptAck(ack(1,2,6)); await assert.rejects(pending); assert.equal(h.client.ownsHeartbeat(),false);
  await assert.rejects(h.client.request(4,{}, {track:false}),/prueba propia/);
});

test("a terminal N1 from the previous run cannot end heartbeat while repeat START is still arriving", async () => {
  const h = harness(); h.run.accept(n1({state:2,progressMm:1000,remainingMm:0}));
  const pending=h.run.start(); assert.equal(h.run.seenRunning,false);
  h.clock.now=100; h.run.accept(n1({sequence:2,state:2,progressMm:1000,remainingMm:0}));
  assert.equal(h.run.active,true); assert.equal(h.intervals.size,1); await h.run.heartbeat();
  h.client.acceptAck(ack(1,2)); await pending;
  h.clock.now=200; h.run.accept(n1({sequence:3,state:3,reason:1})); assert.equal(h.run.active,true);
  h.clock.now=300; h.run.accept(n1({sequence:4,state:1,progressMm:10,remainingMm:990})); assert.equal(h.run.seenRunning,true);
  h.clock.now=400; h.run.accept(n1({sequence:5,state:2,progressMm:1000,remainingMm:0})); assert.equal(h.run.active,false); assert.equal(h.intervals.size,0);
});

test("a confirmed START without any observed RUNNING state times out safely despite fresh terminal N1", async () => {
  const h=harness(); h.run.accept(n1({state:3})); const pending=h.run.start(); h.client.acceptAck(ack(1,2)); await pending;
  h.clock.now=2500; h.run.accept(n1({sequence:2,state:3})); await h.run.heartbeat();
  assert.equal(h.run.active,false); assert.equal(h.client.ownsHeartbeat(),false); assert.match(h.writes.at(-1),/,3,0,0,0,0\*/);
});
