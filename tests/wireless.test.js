import assert from "node:assert/strict";
import test from "node:test";
import { parseWirelessSnapshot, WirelessSnapshotTracker, wirelessManualCaption, startWirelessTelemetry, startWirelessPolling } from "../public/wireless.js";

function sample(overrides = {}) {
  return {
    schema: 1, session: 42, sequence: 7, age_ms: 100,
    lines: [
      "t=1234 LF=-1132 A/B=1/0 err=0 | RF=1132 A/B=0/1 err=0 | LB=-2264 A/B=1/1 err=0 | RB=2264 A/B=0/0 err=0",
      "control state=2 faults=0 drivers=0 valid=15 rpm_milli=80000,79000,78000,77000 duty_milli=200,210,220,230 cpr_milli=1132100,1132100,1132100,1132100 sign=-1,1,-1,1",
      "pid t=1234 ref_milli=80000,80000,80000,80000 ramp_milli=80000,80000,80000,80000 kp_bits=981668463,981668463,981668463,981668463 ki_bits=0,0,0,0 kd_bits=0,0,0,0",
    ],
    manual: { connected: true, ble_guard: 1, permission: 2, stm_state: 2, faults: 0, valid: 15, reason: 0, ack_age: 12 },
    ...overrides,
  };
}

test("wireless validates a coherent encoder, control and PID snapshot", () => {
  const value = parseWirelessSnapshot(sample());
  assert.equal(value.sequence, 7);
  assert.equal(value.manual.ble_guard, true);
  assert.equal(value.lines.length, 3);
  assert.equal(parseWirelessSnapshot(sample({ lines: sample().lines.slice(0, 2) })), null);
  const lines = [...sample().lines];
  lines[2] = lines[2].replace("t=1234", "t=1235");
  assert.equal(parseWirelessSnapshot(sample({ lines })), null);
});

test("wireless rejects malformed fields and injected line boundaries", () => {
  for (const field of ["session", "sequence", "age_ms"]) {
    assert.equal(parseWirelessSnapshot(sample({ [field]: -1 })), null);
  }
  assert.equal(parseWirelessSnapshot(sample({ schema: 2 })), null);
  assert.equal(parseWirelessSnapshot(sample({ manual: { ...sample().manual, permission: 3 } })), null);
  assert.equal(parseWirelessSnapshot(sample({ manual: { ...sample().manual, connected: "false" } })), null);
  const lines = [...sample().lines];
  lines[0] += "\npid t=0";
  assert.equal(parseWirelessSnapshot(sample({ lines })), null);
});

test("stale cached snapshots never refresh a live stream", () => {
  const tracker = new WirelessSnapshotTracker();
  assert.equal(tracker.accept(sample(), 0).kind, "fresh");
  assert.equal(tracker.accept(sample(), 500).kind, "same");
  assert.equal(tracker.accept(sample(), 1001).kind, "waiting");
  assert.equal(tracker.accept(sample({ sequence: 8, age_ms: 1001 }), 1100).kind, "waiting");
  assert.equal(tracker.accept(sample({ sequence: 8, age_ms: 10 }), 1200).kind, "fresh");
});

test("sequence wrap is accepted, replay is rejected, ESP32 reboot starts a new stream", () => {
  const tracker = new WirelessSnapshotTracker();
  assert.equal(tracker.accept(sample({ sequence: 0xffffffff }), 0).kind, "fresh");
  assert.equal(tracker.accept(sample({ sequence: 0 }), 200).kind, "fresh");
  assert.equal(tracker.accept(sample({ sequence: 0xffffffff }), 400).kind, "waiting");
  const reboot = tracker.accept(sample({ session: 43, sequence: 0 }), 600);
  assert.equal(reboot.kind, "fresh");
  assert.equal(reboot.reset, true);
});

test("STM32 uptime restart clears history without treating normal uptime wrap as a restart", () => {
  const tracker = new WirelessSnapshotTracker();
  tracker.accept(sample(), 0);
  const lines = sample().lines.map(line => line.replace("t=1234", "t=0"));
  assert.equal(tracker.accept(sample({ sequence: 8, lines }), 200).reset, true);
  const wrapping = new WirelessSnapshotTracker();
  wrapping.accept(sample({ lines: sample().lines.map(line => line.replace("t=1234", "t=4294967290")) }), 0);
  assert.equal(wrapping.accept(sample({ sequence: 8, lines }), 200).reset, false);
});

test("manual caption never reports enabled motors from stale or unguarded status", () => {
  const manual = sample().manual;
  assert.match(wirelessManualCaption(manual).text, /Motores activos/);
  for (const state of [1, 2, 3]) {
    for (const override of [{ ack_age: 301 }, { connected: false }, { ble_guard: false }, { permission: 0 }]) {
      const caption = wirelessManualCaption({ ...manual, stm_state: state, ...override });
      assert.equal(caption.state, "waiting");
      assert.doesNotMatch(caption.text, /Habilitado|Motores activos|Esperando inversión/);
    }
  }
  assert.equal(wirelessManualCaption({ ...manual, faults: 1, ack_age: 301 }).state, "error");
  assert.match(wirelessManualCaption({ ...manual, faults: 1 }).text, /Falla 0x1/);
  assert.match(wirelessManualCaption({ ...manual, stm_state: 0, permission: 0 }).text, /Desarmado/);
});

test("source age and conservative HTTP delivery age set the absolute expiration", () => {
  const tracker = new WirelessSnapshotTracker();
  assert.equal(tracker.accept(sample({ age_ms: 800 }), 100, 100).kind, "fresh");
  assert.equal(tracker.expiresAt, 200);
  assert.equal(tracker.isFresh(199), true);
  assert.equal(tracker.isFresh(200), false);
  assert.equal(tracker.accept(sample({ age_ms: 0 }), 199).kind, "same");
  assert.equal(tracker.expiresAt, 200);
  assert.equal(tracker.accept(sample({ age_ms: 0 }), 201).kind, "waiting");
  assert.equal(tracker.accept(sample({ sequence: 8, age_ms: 500 }), 300, 500).kind, "waiting");
});

test("cached retired sessions cannot switch a rebooted stream back", () => {
  const tracker = new WirelessSnapshotTracker();
  tracker.accept(sample(), 0);
  tracker.accept(sample({ session: 43 }), 100);
  assert.equal(tracker.accept(sample({ session: 42, sequence: 8 }), 200).kind, "waiting");
  assert.equal(tracker.snapshot.session, 43);
});

class FakeClock {
  now = 0;
  nextId = 1;
  tasks = new Map();
  setTimeout = (callback, delay) => {
    const id = this.nextId++;
    this.tasks.set(id, { callback, due: this.now + delay });
    return id;
  };
  clearTimeout = id => this.tasks.delete(id);
  async flush() { for (let i = 0; i < 10; ++i) await Promise.resolve(); }
  async tick(delta) {
    const end = this.now + delta;
    await this.flush();
    for (;;) {
      const due = [...this.tasks].filter(([, task]) => task.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
      if (!due) break;
      this.now = due[1].due;
      this.tasks.delete(due[0]);
      due[1].callback();
      await this.flush();
    }
    this.now = end;
    await this.flush();
  }
}

function harness({ fetchImpl } = {}) {
  const time = new FakeClock();
  const sockets = [], snapshots = [], waiting = [], transports = [];
  let requests = 0;
  class Socket {
    constructor(url) { this.url = url; this.closed = false; this.createdAt = time.now; sockets.push(this); }
    message(value) { this.onmessage?.({ data: typeof value === "string" ? value : JSON.stringify(value) }); }
    fail() { this.onclose?.({}); }
    close() { this.closed = true; this.onclose?.({}); }
  }
  const options = {
    onSnapshot: (...args) => snapshots.push(args), onWaiting: text => waiting.push(text),
    onTransport: state => transports.push(state), clock: () => time.now,
    setTimeoutImpl: time.setTimeout, clearTimeoutImpl: time.clearTimeout,
    webSocketImpl: Socket, locationImpl: { href: "http://192.168.4.1/?source=esp32" },
    fetchImpl: (...args) => {
      ++requests;
      return fetchImpl ? fetchImpl(...args) : Promise.resolve({ ok: true, json: async () => sample({ sequence: 7 + requests }) });
    },
  };
  return { time, sockets, snapshots, waiting, transports, options, requests: () => requests };
}

async function establishLive(h, { sequence = 100, finalAgeMs = 100 } = {}) {
  const socket = h.sockets.at(-1);
  socket.message(sample({ sequence: sequence - 10 }));
  for (let index = 1; index <= 10; ++index) {
    if (index === 10) {
      await h.time.tick(199);
      assert.equal(h.transports.at(-1), "polling"); // 1999 ms with many advancing packets still cannot promote.
      await h.time.tick(1);
    } else await h.time.tick(200);
    socket.message(sample({ sequence: sequence - 10 + index, age_ms: index === 10 ? finalAgeMs : 100 }));
  }
  await h.time.flush();
  assert.equal(h.transports.at(-1), "websocket");
  return socket;
}

test("WebSocket proves continuous health before upgrading same-origin telemetry and cancelling polling", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  await h.time.flush();
  assert.equal(h.sockets[0].url, "ws://192.168.4.1/ws");
  await establishLive(h);
  const requests = h.requests();
  assert.ok(requests > 1);
  await h.time.tick(400);
  assert.deepEqual(h.transports, ["polling", "websocket"]);
  assert.equal(h.requests(), requests);
  assert.equal(h.snapshots.at(-1)[0].sequence, 100);
  connection.stop();
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.time.tasks.size, 0);
});

test("WebSocket failures fall back to HTTP and reconnect with bounded backoff", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  await h.time.flush();
  await establishLive(h);
  const requests = h.requests();
  h.sockets[0].fail();
  await h.time.tick(0);
  assert.deepEqual(h.transports, ["polling", "websocket", "polling"]);
  assert.equal(h.requests(), requests + 1);
  await h.time.tick(1000);
  assert.equal(h.sockets.length, 2);
  h.sockets[1].fail();
  await h.time.tick(1999);
  assert.equal(h.sockets.length, 2);
  await h.time.tick(1);
  assert.equal(h.sockets.length, 3);
  connection.stop();
});

test("a silent WebSocket expires source data then switches to polling", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  await h.time.flush();
  await establishLive(h, { finalAgeMs: 900 });
  await h.time.tick(100);
  assert.match(h.waiting.at(-1), /sin datos recientes/);
  await h.time.tick(1400);
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.transports.at(-1), "polling");
  connection.stop();
});

test("unsupported WebSocket handshake times out and keeps polling", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  await h.time.tick(2000);
  assert.equal(h.sockets[0].closed, true);
  assert.ok(h.requests() > 1);
  assert.equal(h.transports.includes("websocket"), false);
  connection.stop();
});

test("short WebSocket bursts keep HTTP active and retain exponential reconnect backoff", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  const attemptTimes = [0];
  for (const delay of [1000, 2000, 4000, 8000, 10000, 10000]) {
    h.sockets.at(-1).message(sample({ sequence: 1000 }));
    h.sockets.at(-1).fail();
    const count = h.sockets.length;
    await h.time.tick(delay - 1);
    assert.equal(h.sockets.length, count);
    await h.time.tick(1);
    attemptTimes.push(h.sockets.at(-1).createdAt);
  }
  assert.deepEqual(attemptTimes, [0, 1000, 3000, 7000, 15000, 25000, 35000]);
  assert.deepEqual(h.transports, ["polling"]);
  assert.ok(h.requests() > 20);
  connection.stop();
  assert.equal(h.time.tasks.size, 0);
});

test("only ten continuous healthy LIVE seconds reset reconnect backoff", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  h.sockets[0].fail();
  await h.time.tick(1000);
  let socket = await establishLive(h, { sequence: 1000 });
  for (let index = 1; index <= 49; ++index) {
    await h.time.tick(200);
    socket.message(sample({ sequence: 1000 + index }));
  }
  socket.fail(); // 9.8 seconds LIVE must retain the two-second retry.
  await h.time.tick(1999);
  assert.equal(h.sockets.length, 2);
  await h.time.tick(1);
  socket = await establishLive(h, { sequence: 2000 });
  for (let index = 1; index <= 50; ++index) {
    await h.time.tick(200);
    socket.message(sample({ sequence: 2000 + index }));
  }
  socket.fail();
  const count = h.sockets.length;
  await h.time.tick(999);
  assert.equal(h.sockets.length, count);
  await h.time.tick(1);
  assert.equal(h.sockets.length, count + 1);
  connection.stop();
});

test("first schema packet ends handshake wait but cannot renew the five-second probation limit", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  await h.time.tick(1900);
  const socket = h.sockets[0];
  socket.message({ schema: 1, error: "waiting_for_stm32" });
  for (let index = 0; index < 4; ++index) {
    await h.time.tick(1000);
    assert.equal(socket.closed, false);
    socket.message({ schema: 1, error: "waiting_for_stm32" });
  }
  await h.time.tick(999);
  assert.equal(socket.closed, false);
  await h.time.tick(1);
  assert.equal(socket.closed, true);
  assert.deepEqual(h.transports, ["polling"]);
  connection.stop();
  assert.equal(h.time.tasks.size, 0);
});

test("probation has a silence watchdog and stop cancels pending probation and retries", async () => {
  for (const stopDuringProbation of [false, true]) {
    const h = harness();
    const connection = startWirelessTelemetry(h.options);
    h.sockets[0].message(sample());
    if (stopDuringProbation) connection.stop();
    else {
      await h.time.tick(1499);
      assert.equal(h.sockets[0].closed, false);
      await h.time.tick(1);
      assert.equal(h.sockets[0].closed, true);
      connection.stop();
    }
    const count = h.sockets.length;
    assert.equal(h.time.tasks.size, 0);
    await h.time.tick(10000);
    assert.equal(h.sockets.length, count);
    assert.deepEqual(h.transports, ["polling"]);
  }
});

test("duplicates, stale, and replayed probation packets cannot promote or emit auxiliary data", async () => {
  for (const packet of [index => sample({ sequence: 1000 }),
    index => sample({ sequence: 1000 + index, age_ms: 1000 }),
    index => sample({ sequence: 1000 - index })]) {
    const h = harness();
    const auxiliary = [];
    const connection = startWirelessTelemetry({ ...h.options, onImu: value => auxiliary.push(value) });
    for (let index = 0; index <= 15; ++index) {
      h.sockets[0].message({ ...packet(index), imu: { age_ms: 0 } });
      await h.time.tick(200);
    }
    assert.deepEqual(h.transports, ["polling"]);
    assert.equal(auxiliary.length, 0);
    assert.ok(h.snapshots.every(([snapshot]) => snapshot.sequence < 1000));
    connection.stop();
  }
});

test("HTTP data overtaking probation prevents old WebSocket auxiliary callbacks and promotion", async () => {
  const h = harness();
  const auxiliary = [];
  const connection = startWirelessTelemetry({ ...h.options, onImu: value => auxiliary.push(value) });
  for (let index = 0; index <= 10; ++index) {
    h.sockets[0].message({ ...sample({ sequence: index }), imu: { age_ms: 0 } });
    if (index < 10) await h.time.tick(200);
  }
  assert.deepEqual(h.transports, ["polling"]);
  assert.equal(auxiliary.length, 0);
  assert.ok(h.snapshots.at(-1)[0].sequence > 10);
  h.sockets[0].message({ ...sample({ sequence: 1000 }), imu: { age_ms: 0 } });
  assert.deepEqual(h.transports, ["polling", "websocket"]);
  assert.equal(auxiliary.length, 1);
  assert.equal(h.snapshots.at(-1)[0].sequence, 1000);
  connection.stop();
});

test("fresh equal HTTP and probation sequences can promote without replaying the wheel snapshot", async () => {
  let h;
  h = harness({ fetchImpl: async () => ({ ok: true,
    json: async () => sample({ sequence: 100 + Math.floor(h.time.now / 200) }) }) });
  const connection = startWirelessTelemetry(h.options);
  await establishLive(h, { sequence: 110 });
  assert.equal(h.snapshots.at(-1)[0].sequence, 110);
  assert.equal(h.snapshots.filter(([snapshot]) => snapshot.sequence === 110).length, 1);
  connection.stop();
});

test("a freshness gap or source restart requires a new full probation interval", async () => {
  for (const change of ["expiry", "session", "stm-clock"]) {
    const h = harness({ fetchImpl: () => new Promise(() => {}) });
    const connection = startWirelessTelemetry(h.options);
    const socket = h.sockets[0];
    for (let index = 0; index <= 4; ++index) {
      socket.message(sample({ sequence: 1000 + index }));
      if (index < 4) await h.time.tick(200);
    }
    await h.time.tick(change === "expiry" ? 900 : 200);
    const packet = index => sample({ sequence: 1100 + index,
      ...(change === "session" ? { session: 43 } : {}),
      ...(change === "stm-clock" ? { lines: sample().lines.map(line => line.replace("t=1234", "t=0")) } : {}) });
    socket.message(packet(0));
    for (let index = 1; index <= 10; ++index) {
      await h.time.tick(200);
      socket.message(packet(index));
      assert.equal(h.transports.at(-1), index === 10 ? "websocket" : "polling", change);
    }
    connection.stop();
  }
});

test("invalid LIVE packets restart the ten-second health period before resetting backoff", async () => {
  const h = harness();
  const connection = startWirelessTelemetry(h.options);
  h.sockets[0].fail();
  await h.time.tick(1000);
  const socket = await establishLive(h, { sequence: 1000 });
  let sequence = 1000;
  for (let index = 0; index < 45; ++index) {
    await h.time.tick(200);
    socket.message(sample({ sequence: ++sequence }));
  }
  socket.message({ schema: 1, error: "waiting_for_stm32" });
  socket.message(sample({ sequence: ++sequence }));
  for (let index = 0; index < 45; ++index) {
    await h.time.tick(200);
    socket.message(sample({ sequence: ++sequence }));
  }
  socket.fail();
  await h.time.tick(1999);
  assert.equal(h.sockets.length, 2);
  await h.time.tick(1);
  assert.equal(h.sockets.length, 3);
  connection.stop();
});

test("oversized frames are dropped, stop ignores late responses and no callbacks survive", async () => {
  let resolveFetch;
  const h = harness({ fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  const connection = startWirelessTelemetry(h.options);
  h.sockets[0].message("x".repeat(8193));
  assert.equal(h.sockets[0].closed, true);
  connection.stop();
  resolveFetch({ ok: true, json: async () => sample() });
  await h.time.tick(5000);
  assert.equal(h.snapshots.length, 0);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.time.tasks.size, 0);
});

test("legacy polling has one request in flight and includes request duration in freshness", async () => {
  let resolveFetch;
  const h = harness({ fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  const connection = startWirelessPolling(h.options);
  await h.time.tick(600);
  assert.equal(h.requests(), 1);
  resolveFetch({ ok: true, json: async () => sample({ age_ms: 500 }) });
  await h.time.flush();
  assert.equal(h.snapshots.length, 0);
  assert.match(h.waiting.at(-1), /sin datos recientes/);
  assert.equal(h.sockets.length, 0);
  connection.stop();
});

function diagnostic(overrides = {}) {
  return { boot_id: 91, reset_flags: 0, event_seq: 4, event_ms: 1000, age_ms: 50,
    present: 1, source: 1, manual_reason: 0, faults: 2, drivers: 1,
    bad_feedback: 0, no_response: 0, ref_milli: [80000, 80000, 80000, 80000],
    rpm_milli: [0, 80000, 80000, 80000], duty_milli: [250, 240, 240, 240],
    live_drivers: 0, current_valid: 15, recovery_ready: 1, ...overrides };
}

test("optional diagnostic JSON remains compatible and tracks changing current observations", async () => {
  assert.equal(parseWirelessSnapshot(sample()).diagnostic, null);
  const parsed = parseWirelessSnapshot(sample({ diagnostic: diagnostic() }));
  assert.equal(parsed.diagnostic.boot_id, 91);
  assert.equal(parsed.diagnostic.recovery_ready, 1);
  assert.equal(parseWirelessSnapshot(sample({ diagnostic: { malformed: true } })).diagnostic, null);
  const h = harness();
  const records = [];
  const connection = startWirelessTelemetry({ ...h.options, onDiagnostic: value => records.push(value) });
  await establishLive(h);
  h.sockets[0].message({ schema: 1, error: "waiting_for_stm32", diagnostic: diagnostic() });
  h.sockets[0].message({ schema: 1, error: "waiting_for_stm32", diagnostic: diagnostic({ live_drivers: 1, recovery_ready: 0 }) });
  assert.equal(records.length, 2);
  assert.equal(records[0].event_seq, records[1].event_seq);
  assert.equal(records[1].live_drivers, 1);
  assert.equal(records[1].recovery_ready, 0);
  connection.stop();
});

test("navigation metadata survives missing wheel telemetry with conservative delivery age", async () => {
  const navigation = { pose: null, pose_age_ms: 20, events: [], dropped: 0 };
  const h = harness({ fetchImpl: async () => ({ ok: false, json: async () => ({ schema: 1, navigation }) }) });
  const records = [];
  const connection = startWirelessTelemetry({ ...h.options, onNavigation: (...args) => records.push(args) });
  await h.time.flush();
  assert.deepEqual(records[0], [navigation, 0]);
  await establishLive(h);
  const before = records.length;
  h.sockets[0].message({ schema: 1, error: "waiting_for_stm32", navigation });
  assert.deepEqual(records.at(-1), [navigation, 0]);
  assert.equal(records.length, before + 1);
  assert.equal(h.snapshots.length, 1);
  connection.stop();
  h.sockets[0].message({ schema: 1, navigation });
  assert.equal(records.length, before + 1);
});

test("an aborted HTTP response cannot overwrite a newer WebSocket snapshot", async () => {
  let resolveFetch;
  const h = harness({ fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  const connection = startWirelessTelemetry(h.options);
  await establishLive(h, { sequence: 100 });
  resolveFetch({ ok: true, json: async () => sample({ sequence: 101 }) });
  await h.time.flush();
  assert.equal(h.snapshots.length, 1);
  assert.equal(h.snapshots[0][0].sequence, 100);
  connection.stop();
});

test("polling request timeout aborts and retries without concurrent requests", async () => {
  let inFlight = 0, maximum = 0;
  const h = harness({ fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
    ++inFlight;
    maximum = Math.max(maximum, inFlight);
    signal.addEventListener("abort", () => { --inFlight; reject(Object.assign(new Error("abort"), { name: "AbortError" })); });
  }) });
  const connection = startWirelessPolling(h.options);
  await h.time.tick(1400);
  assert.equal(h.requests(), 2);
  assert.equal(maximum, 1);
  assert.match(h.waiting[0], /Sin respuesta/);
  connection.stop();
  await h.time.flush();
  assert.equal(inFlight, 0);
});

test("invalid or replayed responses preserve a prior fresh snapshot only until its original deadline", async () => {
  const h = harness({ fetchImpl: () => new Promise(() => {}) });
  const connection = startWirelessTelemetry(h.options);
  await establishLive(h, { sequence: 20 }); // Expires 900 ms after promotion.
  for (const value of [sample({ sequence: 21, age_ms: 0xffffffff }), sample({ sequence: 19 }),
    { schema: 1, error: "waiting_for_stm32" }]) {
    await h.time.tick(200);
    h.sockets[0].message(value);
    assert.equal(h.waiting.length, 0);
    assert.equal(h.snapshots.length, 1);
  }
  await h.time.tick(299);
  assert.equal(h.waiting.length, 0);
  await h.time.tick(1);
  assert.match(h.waiting.at(-1), /sin datos recientes/);
  assert.equal(h.snapshots.length, 1);
  connection.stop();
});

test("transient HTTP fallback failures do not blank fresh data and a new sample recovers before expiry", async () => {
  let requests = 0, recovered = false;
  const h = harness({ fetchImpl: () => {
    if (++requests === 1) return new Promise(() => {});
    return recovered ? Promise.resolve({ ok: true, json: async () => sample({ sequence: 21 }) })
      : Promise.reject(new Error("transient transport failure"));
  } });
  const connection = startWirelessTelemetry(h.options);
  await establishLive(h, { sequence: 20 });
  await h.time.tick(200);
  h.sockets[0].fail();
  await h.time.tick(200);
  assert.equal(h.transports.at(-1), "polling");
  assert.equal(h.waiting.length, 0);
  assert.equal(h.snapshots.length, 1);
  recovered = true;
  await h.time.tick(200);
  assert.equal(h.snapshots.at(-1)[0].sequence, 21);
  assert.equal(h.waiting.length, 0);
  await h.time.tick(899); // Cached repeats expire 900 ms after recovery.
  assert.equal(h.waiting.length, 0);
  await h.time.tick(1);
  assert.match(h.waiting.at(-1), /sin datos recientes|telemetría detenida/);
  connection.stop();
});

test("cached duplicate packets and invalid packets never postpone source expiration", async () => {
  const h = harness({ fetchImpl: () => new Promise(() => {}) });
  const connection = startWirelessTelemetry(h.options);
  await establishLive(h, { sequence: 20 });
  for (let index = 0; index < 4; index++) {
    await h.time.tick(200);
    h.sockets[0].message(sample({ sequence: 20, age_ms: 0 }));
    h.sockets[0].message(sample({ sequence: 21, age_ms: 1001 }));
  }
  assert.equal(h.waiting.length, 0);
  await h.time.tick(99);
  assert.equal(h.waiting.length, 0);
  await h.time.tick(1);
  assert.equal(h.waiting.length > 0, true);
  h.sockets[0].message(sample({ sequence: 20, age_ms: 0 }));
  assert.equal(h.snapshots.length, 1);
  h.sockets[0].message(sample({ sequence: 22, age_ms: 0 }));
  assert.equal(h.snapshots.length, 2);
  connection.stop();
});

test("startup failure reports waiting immediately and stopping suppresses late retry callbacks", async () => {
  const h = harness({ fetchImpl: async () => { throw new Error("offline at startup"); } });
  const connection = startWirelessTelemetry(h.options);
  await h.time.flush();
  assert.match(h.waiting[0], /Sin señal/);
  assert.equal(h.snapshots.length, 0);
  connection.stop();
  const notices = h.waiting.length;
  h.sockets[0].message(sample());
  await h.time.tick(5000);
  assert.equal(h.waiting.length, notices);
  assert.equal(h.snapshots.length, 0);
  assert.equal(h.time.tasks.size, 0);
});

test("optional IMU reaches its independent callback over HTTP and WebSocket without wheel data", async () => {
  const imu = { wire: "@I1,fixture*0000", age_ms: 42 }, records = [];
  let resolveFetch;
  const h = harness({ fetchImpl: () => new Promise(resolve => { resolveFetch = resolve; }) });
  const connection = startWirelessTelemetry({ ...h.options, onImu: (...args) => records.push(args) });
  await h.time.tick(100);
  resolveFetch({ ok: false, json: async () => ({ schema: 1, imu, error: "waiting_for_stm32" }) });
  await h.time.flush();
  assert.deepEqual(records[0], [imu, 100]);
  h.sockets[0].message({ schema: 1, imu, error: "waiting_for_stm32" });
  assert.equal(records.length, 1); // A trial socket cannot override HTTP auxiliary data.
  await establishLive(h);
  h.sockets[0].message({ schema: 1, imu, error: "waiting_for_stm32" });
  assert.deepEqual(records[1], [imu, 0]);
  h.sockets[0].message({ schema: 1, imu: null, error: "waiting_for_stm32" });
  assert.deepEqual(records[2], [null, 0]);
  h.sockets[0].message(sample());
  assert.equal(records.length, 3); // Older firmware without imu remains compatible.
  connection.stop();
  h.sockets[0].message({ schema: 1, imu });
  assert.equal(records.length, 3);
});
