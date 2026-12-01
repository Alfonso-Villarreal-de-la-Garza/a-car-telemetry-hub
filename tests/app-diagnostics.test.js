import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as telemetry from "../public/telemetry.js";
import * as diagnostics from "../public/diagnostics.js";
import { directWifiUrl, parseWirelessSnapshot, wirelessManualCaption, startWirelessTelemetry } from "../public/wireless.js";
import { NavigationRecorder, validatePose } from "../public/navigation.js";
import * as imuProtocol from "../public/imu.js";
import * as espNowProtocol from "../public/espnow.js";
import * as lidarProtocol from "../public/lidar.js";
import * as lidarRadioProtocol from "../public/espnow-lidar.js";
import * as remoteProtocol from "../public/remote-control.js";
import { AutonomyRun } from "../public/autonomy-ui.js";
import { PursuitRun } from "../public/pursuit-ui.js";
import { createViewReference, PRESENTATION_MAX_AGE_MS, presentationAge, rawHeadingToView, rawToView } from "../public/waypoints.js";

const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
const source = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
const wires = readFileSync(new URL("./fixtures/diagnostic_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
const event = diagnostics.parseDiagnosticFrame(wires[0]);
const lines = time => [
  `t=${time} LF=-1132 A/B=1/0 err=0 | RF=1132 A/B=0/1 err=0 | LB=0 A/B=0/1 err=0 | RB=0 A/B=0/0 err=0`,
  "control state=0 faults=0 drivers=0 valid=15 rpm_milli=0,0,0,0 duty_milli=0,0,0,0 cpr_milli=1132100,1132100,1132100,1132100 sign=-1,1,-1,1",
  `pid t=${time} ref_milli=0,0,0,0 ramp_milli=0,0,0,0 kp_bits=981668463,981668463,981668463,981668463 ki_bits=0,0,0,0 kd_bits=0,0,0,0`,
];

// Execute the actual app with its protocol modules and a small DOM surface.
// Only imports/graphics/transports are injected; application logic is unchanged.
function harness({ navigation = null, waypoint = null, imuCommitRejected = false } = {}) {
  const elements = new Map();
  const captures = { blob: null, wireless: null, stops: 0, navigation: [], pid: null, pidClears: 0,
    pidUpdates: 0, pidPresentation: null, pidRemote: null };
  const clock = { now: 0 };
  class Element {
    textContent = ""; value = ""; disabled = false; hidden = false; open = false;
    dataset = {}; attributes = {}; handlers = new Map(); children = [];
    style = { setProperty(name, value) { this[name] = value; } }; classList = { toggle() {} };
    addEventListener(name, callback) {
      if (!this.handlers.has(name)) this.handlers.set(name, []);
      this.handlers.get(name).push(callback);
    }
    click() { if (this.disabled) return; return this.handlers.get("click")?.at(-1)?.({}); }
    setAttribute(name, value) { this.attributes[name] = value; }
    toggleAttribute(name, enabled) { this.attributes[name] = enabled; if (name === "hidden") this.hidden = enabled; }
    replaceChildren(...children) { this.children = children; }
    append(...children) { this.children.push(...children); }
    remove() {}
    showModal() { this.open = true; }
    close() { this.open = false; }
  }
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) {
    assert.equal(elements.has(id), false, `duplicate HTML id ${id}`);
    elements.set(id, new Element());
  }
  const document = {
    getElementById(id) { assert.ok(elements.has(id), `missing real HTML element: ${id}`); return elements.get(id); },
    createElement() { return new Element(); }, body: new Element(),
  };
  let nextTimer = 1;
  const timers = new Map();
  const setTimer = (callback, delay = 0) => { const id = nextTimer++; timers.set(id, { callback, due: clock.now + delay }); return id; };
  const dependencies = {
    ...telemetry, ...diagnostics, ...imuProtocol, ...espNowProtocol, ...lidarProtocol, ...lidarRadioProtocol, ...remoteProtocol, AutonomyRun, PursuitRun,
    mountPursuitControls() { return { render() {} }; },
    mountAutonomyView() { return { render() {} }; },
    createViewReference, PRESENTATION_MAX_AGE_MS, presentationAge, rawHeadingToView, rawToView, directWifiUrl, wirelessManualCaption, parseWirelessSnapshot,
    mountLidarView() { return { render(view, range) { captures.lidar = { view, range }; } }; },
    mountMappingView() { return {
      render(now) { captures.mappingRenderedAt = now; },
      disconnect() { captures.mappingDisconnects = (captures.mappingDisconnects || 0) + 1; },
      pauseScanInput() { captures.mappingScanPauses = (captures.mappingScanPauses || 0) + 1; },
      resetView() { captures.mappingResets = (captures.mappingResets || 0) + 1; },
      setPose(pose, now, options) { captures.mappingPose = { pose, now, options }; },
      acceptScan(scan, now, options) { (captures.mappingScans ||= []).push({ scan, now, options }); },
    }; },
    mountPidView() { return {
      setPresentationState(value) { captures.pidPresentation = value; },
      setRemoteState(value) { captures.pidRemote = value; },
    }; },
    updatePidView(frame) { captures.pid = frame; captures.pidUpdates++; },
    clearPidView() { captures.pid = null; captures.pidPresentation = null; captures.pidClears++; },
    mountRouteViewer() {
      let presentationCleared = false, observedRoute = null;
      const displayedSample = (now = clock.now) => {
        const pose = waypoint ? validatePose(waypoint.pose) : navigation?.pose;
        const ageMs = waypoint ? (waypoint.ageMs ?? 0) + now - (waypoint.observedAt ?? 0)
          : navigation?.expiresAt === null ? NaN : 500 + now - navigation?.expiresAt;
        if (!pose?.valid || !Number.isFinite(ageMs) || ageMs < 0 || ageMs >= PRESENTATION_MAX_AGE_MS || (!waypoint && presentationCleared)) return null;
        return { pose: { ...pose }, ageMs, source: waypoint?.source ?? navigation?.source ?? (captures.wireless ? "wifi" : "usb"),
          expiresAt: now + 500 - ageMs };
      };
      const forward = navigation && {
        onSourceDisconnect: () => navigation.disconnect(),
        acceptPose: (value, age = 0, options = {}) => navigation.acceptPose(value, clock.now, age, options.source || "usb"),
        acceptCapture: value => navigation.acceptCapture(value, clock.now),
        acceptDrops: value => navigation.acceptDrops(value),
        acceptNavigation: (value, options = {}) => navigation.acceptNavigation(value, clock.now, options),
      };
      return { acceptRoute(...args) { (captures.routes ||= []).push(args); if (args[0] !== null) observedRoute = args[0]; },
        getRouteSnapshot: () => observedRoute,
        acceptPath(...args) { (captures.paths ||= []).push(args); },
        ...Object.fromEntries(["onSourceDisconnect", "acceptPose", "acceptCapture", "acceptDrops", "acceptNavigation"]
        .map(name => [name, (...args) => {
          captures.navigation.push({ name, args }); const result = forward?.[name](...args);
          const poseResult = result?.kind ? result : result?.pose;
          if (waypoint && name === "acceptNavigation") waypoint.source = args[1]?.source ?? waypoint.source;
          if (name === "onSourceDisconnect") presentationCleared = true;
          else if (poseResult?.pose?.valid === 1) presentationCleared = false;
          return result;
        }])),
        canZeroReference: () => waypoint?.allowed ?? false,
        getCurrentRawPose: () => waypoint ? waypoint.fresh && (displayedSample()?.ageMs ?? Infinity) < 500 ? { ...waypoint.pose } : null : navigation?.currentPose(clock.now) ?? null,
        getDisplayedReferenceSample: displayedSample,
        prepareDisplayedReferenceZero(now) {
          const sample = displayedSample(now);
          if (!sample || !waypoint?.allowed) return { ok: false, message: "Alinea el origen de la ruta." };
          const previousZeroed = waypoint.zeroed;
          return { ok: true, ...sample, ready: () => true, commit() {
            waypoint.calls++;
            if (!waypoint.commitAllowed) return { ok: false, message: "No se pudo alinear el mapa." };
            waypoint.zeroed = true;
            if (waypoint.commitThrows) throw new Error("Map model commit failed");
            return { ok: true };
          }, rollback() { waypoint.zeroed = previousZeroed; } };
        },
        getPosePresentation: () => {
          const sample = displayedSample();
          return sample ? { pose: sample.pose, ageMs: sample.ageMs, fresh: waypoint ? waypoint.fresh && sample.ageMs < 500 : navigation.fresh(clock.now) } : null;
        },
        clearPosePresentation() { presentationCleared = true; },
        zeroReference() {
          waypoint.calls++;
          if (!waypoint.commitAllowed) return { ok: false, message: "No se pudo alinear el mapa." };
          waypoint.zeroed = true; return { ok: true, message: "Cero de vista aplicado." };
        },
        resetReference() { if (waypoint) waypoint.zeroed = false; },
      };
    },
    startWirelessTelemetry(options) { captures.wireless = options; return { stop() { captures.stops++; } }; },
    startEspNowTelemetry(options) { return espNowProtocol.startEspNowTelemetry({ ...options,
      clock: () => clock.now, setTimeoutImpl: setTimer, clearTimeoutImpl: id => timers.delete(id) }); },
    document, window: { addEventListener() {}, open() { throw new Error("unexpected external navigation"); } },
    location: { hash: "", hostname: "192.168.4.1", protocol: "http:", search: "" }, navigator: {},
    performance: { now: () => clock.now },
    setTimeout: setTimer, setInterval: setTimer,
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
    URL: { createObjectURL(blob) { captures.blob = blob; return "blob:offline-evidence"; }, revokeObjectURL() {} },
    Blob,
  };
  if (imuCommitRejected) dependencies.ImuTracker = class extends imuProtocol.ImuTracker {
    prepareDisplayedReferenceZero(...args) { const plan = super.prepareDisplayedReferenceZero(...args); return plan.ok ? { ...plan, commit: () => false } : plan; }
  };
  const executable = source.replace(/^import [^\n]+\r?\n/gm, "") +
    "\nreturn { consume, setMode, clearReadings, connectSerial, connectEsp32, serialCapture, createSerialReceiver, showView, renderDiagnostics, renderOdometry, renderCurrentSensors, zeroReferences, updateZeroReferenceButton, renderLidar, sendLidarCommand, remoteClient, autonomyRun, applyPidGains, sendRemoteConfiguration, writeRemoteCommand, renderRemoteControls, routeCallbacks: snapshotCallbacks, prepareLidarPort: port => { setMode('serial'); serialPort = port; ++serialConnectionToken; }, getRawState: () => ({previous,lastControl,diagnosticTelemetryAt}), getReferenceState: () => ({wheelReference, imuReference:imu.reference, imuExpiresAt:imu.expiresAt, imuRecord:imu.record, imuFresh:imu.fresh(performance.now()), poseFresh:waypointEditor.getCurrentRawPose?.() !== null, wheel:lastWheelSnapshot}) };";
  const api = new Function(...Object.keys(dependencies), executable)(...Object.values(dependencies));
  const advanceTo = now => {
    for (;;) {
      const next = [...timers].filter(([, task]) => task.due <= now).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      clock.now = next[1].due; timers.delete(next[0]); next[1].callback();
    }
    clock.now = now;
  };
  return { api, clock, captures, advanceTo, location: dependencies.location, navigator: dependencies.navigator, get: id => document.getElementById(id) };
}

test("actual serial connection captures inbound logical lines before parsing, retains them after close and downloads without writes", async () => {
  const h = harness(); let reads = 0, closed = 0;
  const payload = 'gateway version=4 ready=1\r\n{"unrecognized":"actual receiver line"}\r\n';
  const port = { async open(options) { assert.equal(options.baudRate, 230400); }, async close() { closed++; },
    readable: { getReader() { return { async read() { return reads++ ? { done: true } : { value: new TextEncoder().encode(payload), done: false }; }, releaseLock() {} }; } },
    get writable() { throw new Error("read-only capture must not access a serial writer"); } };
  h.navigator.serial = { async requestPort() { return port; } };
  assert.equal(h.get("capture-save").disabled, true);
  await h.api.connectSerial();
  assert.equal(closed, 1);assert.equal(h.api.serialCapture.snapshot().state, "stopped");
  assert.equal(h.api.serialCapture.lines, 2);assert.equal(h.get("capture-save").disabled, false);
  assert.equal(h.get("capture-save").dataset.captureLines, "2");
  h.get("capture-save").click();
  const saved = await h.captures.blob.text();assert.ok(saved.endsWith(payload.replaceAll("\r\n", "\n")));
  assert.match(saved, /^# A-CAR serial capture\n# metadata /);
  assert.equal(h.api.serialCapture.lines, 2, "downloading preserves retained evidence");
  h.navigator.serial.requestPort = async () => { const error = new Error("cancelled");error.name = "NotFoundError";throw error; };
  await h.api.connectSerial();assert.equal(h.api.serialCapture.lines, 2, "cancelled selection preserves the previous capture");
  h.navigator.serial.requestPort = async () => port;
  await h.api.connectSerial();assert.equal(h.api.serialCapture.lines, 0, "a successful fresh connection starts a new capture");
  assert.equal(h.get("capture-save").disabled, true);
});

test("demo and Wi-Fi processing cannot populate the serial capture", () => {
  const h = harness();h.api.serialCapture.start();
  const accept = h.api.createSerialReceiver();
  for (const mode of ["demo", "esp32"]) {
    h.api.setMode(mode);accept('ignored logical serial line\n');h.api.consume('unrecognized demo or Wi-Fi line');
  }
  assert.equal(h.api.serialCapture.lines, 0);
  assert.equal(h.get("capture-save").disabled, true);
});

test("reaching the capture limit does not interrupt protocol processing or extend telemetry freshness", () => {
  const h = harness();h.api.prepareLidarPort({});h.api.serialCapture.start();h.api.serialCapture.maxLines = 1;
  h.api.createSerialReceiver()(lines(1000).join("\n") + "\n");
  assert.equal(h.api.serialCapture.lines, 1);assert.equal(h.api.serialCapture.snapshot().truncated, true);
  assert.equal(h.api.getRawState().lastControl.valid, 15);
  assert.equal(h.captures.pid.time, 1000);
  assert.equal(h.get("capture-save").dataset.captureTruncated, "true");
  assert.match(h.get("capture-save").textContent, /límite/);
  h.advanceTo(5000);assert.equal(h.captures.pid, null);
});

test("actual app only writes bounded LiDAR commands on a fresh direct diagnostic port", async () => {
  const h = harness(), writes = [];
  let locked = false;
  const port = { writable: { getWriter() {
    assert.equal(locked, false); locked = true;
    return { async write(bytes) { writes.push(new TextDecoder().decode(bytes)); }, releaseLock() { locked = false; } };
  } } };
  const identity = (profile = "LIDAR_C1_DIAGNOSTIC", target = "lidar-diagnostic") =>
    `identity t=1000 profile=${profile} target=${target} motor_mask=15 encoder_mask=15 output_enabled=0 driver_fault_mask=0 git_revision=abc git_dirty=1 source_sha256=${"a".repeat(64)}`;
  h.api.prepareLidarPort(port);
  lines(1000).forEach(h.api.consume);
  h.api.consume(identity("4DRV8874_MANUAL_IMU", "manual-imu"));
  h.api.renderLidar(); assert.equal(h.get("lidar-start").disabled, true);
  await h.api.sendLidarCommand("live"); assert.deepEqual(writes, []);
  h.api.consume(identity()); lines(1200).forEach(h.api.consume);
  h.api.renderLidar(); assert.equal(h.get("lidar-start").disabled, false);
  await Promise.all([h.api.sendLidarCommand("live"), h.api.sendLidarCommand("stop")]);
  assert.deepEqual(writes, ["LIDAR LIVE\n", "LIDAR STOP\n"]);
  await h.api.sendLidarCommand("ARM"); assert.equal(writes.length, 2);
  h.api.setMode("esp32"); await h.api.sendLidarCommand("live"); assert.equal(writes.length, 2);
  h.api.setMode("demo"); await h.api.sendLidarCommand("live"); assert.equal(writes.length, 2);
  h.api.setMode("idle"); await h.api.sendLidarCommand("stop"); assert.equal(writes.length, 2);
});

test("actual app sends gain C1 only through the current ESP-NOW USB receiver and confirms accepted A1 plus fresh PID readback", async () => {
  const h = harness(), writes = [];
  const port = { writable: { getWriter() { return { async write(bytes) { writes.push(new TextDecoder().decode(bytes)); }, releaseLock() {} }; } } };
  h.api.prepareLidarPort(port);
  await assert.rejects(h.api.applyPidGains("lf", { kp:.003, ki:.02, kd:.001 }), /ESP-NOW/);
  const accept = h.api.createSerialReceiver();
  const envelope = (sequence, time, gains = null, remote_ack = null) => {
    const value = { schema:1, session:42, sequence, age_ms:0, lines:lines(time), boot:{esp_session:42,stm_boot_id:91},
      manual:{ connected:false, ble_guard:true, permission:0, stm_state:0, faults:0, valid:15, reason:1, ack_age:0 }, remote_ack };
    if (gains) value.lines[2] = `pid t=${time} ref_milli=0,0,0,0 ramp_milli=0,0,0,0 kp_bits=${Array(4).fill(remoteProtocol.float32Bits(gains.kp)).join(",")} ki_bits=${Array(4).fill(remoteProtocol.float32Bits(gains.ki)).join(",")} kd_bits=${Array(4).fill(remoteProtocol.float32Bits(gains.kd)).join(",")}`;
    return JSON.stringify({bridge:"espnow",receiver_session:99,publication_sequence:sequence,transport_age_ms:0,snapshot:value})+"\n";
  };
  accept(envelope(1,1000)); assert.equal(h.api.remoteClient.problem({disarmed:true}),null);
  h.clock.now=20; const gains={kp:.003,ki:.02,kd:.001}, pending=h.api.applyPidGains("lf",gains);
  for(let i=0;i<5;i++) await Promise.resolve();
  assert.equal(writes.length,1); assert.match(writes[0],/^@C1,/); assert.match(writes[0],/,1,0,\d+,\d+,\d+\*/);
  assert.equal(h.captures.pid.readings.lf.ki,0,"gain table remains telemetry truth before acknowledgment/readback");
  const request=[...h.api.remoteClient.pending.values()][0].command;
  h.clock.now=100;
  accept(envelope(2,1100,gains,{wire:remoteProtocol.remoteWire(`A1,${request.clientSession},${request.request},1,0,91,0`).trim(),age_ms:0}));
  const result=await pending; assert.equal(result.verified,true); assert.equal(h.captures.pid.readings.lf.ki,Math.fround(.02));
  h.api.setMode("demo"); await assert.rejects(h.api.applyPidGains("lf",gains),/ESP-NOW/); assert.equal(writes.length,1);
});

function pidEnvelope(sequence, { time = 1000 + sequence * 200, age = 0, transportAge = 0, session = 42, bootId = 91 } = {}) {
  return JSON.stringify({ bridge: "espnow", receiver_session: 99, publication_sequence: sequence, transport_age_ms: transportAge,
    snapshot: { schema: 1, session, sequence, age_ms: age, lines: lines(time), boot: { esp_session: session, stm_boot_id: bootId },
      manual: { connected: false, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 0 } } }) + "\n";
}

test("actual app demultiplexes ESP-NOW LiDAR without renewing PID/core or latest displayed navigation", () => {
  const h = harness(), writes = [];
  h.api.prepareLidarPort({ writable: { getWriter() { return { async write(bytes) { writes.push(new TextDecoder().decode(bytes)); }, releaseLock() {} }; } } });
  const receive = h.api.createSerialReceiver(); h.clock.now = 1000;
  receive(pidEnvelope(50, { time: 1000 }));
  const before = h.api.remoteClient.context, pidUpdates = h.captures.pidUpdates;
  const navigationCalls = h.captures.navigation.length;
  const packet = { bridge: "espnow-lidar", receiver_session: 99, car_session: 42,
    publication_sequence: 1, transport_age_ms: 100,
    lidar: { kind: "status", wire: remoteProtocol.remoteWire("L4,91,1,1000,1,0,0,0,0").trim(), age_ms: 20 } };
  receive(JSON.stringify(packet) + "\n");
  assert.equal(h.get("lidar-start").disabled, false);
  assert.equal(h.get("lidar-start").textContent, "Escanear inalámbrico");
  packet.publication_sequence++;
  packet.lidar = { kind: "scan", age_ms: 20, parts: [0, 1, 2].map(part => remoteProtocol.remoteWire(
    `L2,91,1,1,950,100,${part},3,${part * 60},60,${"0FA0".repeat(60)}`).trim()),
    poses: [900, 950, 1000].map((time, index) => ({ wire: remoteProtocol.remoteWire(
      `P1,91,1,${10 + index},${time},1,0,0,0,68000,200000`).trim(), age_ms: 120 - 50 * index })) };
  receive(JSON.stringify(packet) + "\n");
  assert.equal(h.captures.mappingScans.length, 1);
  const observation = h.captures.mappingScans[0];
  assert.equal(observation.scan.time_ms, 950); assert.equal(observation.options.source, "espnow");
  assert.equal(observation.options.ageMs, 120);
  assert.deepEqual(observation.options.poseWitnesses.map(entry => entry.ageMs), [220, 170, 120]);
  assert.equal(h.api.remoteClient.context, before); assert.equal(h.captures.pidUpdates, pidUpdates);
  assert.equal(h.captures.navigation.length, navigationCalls);
  receive(JSON.stringify(packet) + "\n"); assert.equal(h.captures.mappingScans.length, 1);
  packet.receiver_session = 100; packet.publication_sequence = 1;
  receive(JSON.stringify(packet) + "\n"); assert.equal(h.captures.mappingScans.length, 2);
  packet.receiver_session = 99; packet.publication_sequence = 3;
  receive(JSON.stringify(packet) + "\n"); assert.equal(h.captures.mappingScans.length, 2, "display reset must not erase retired radio receiver history");
  assert.deepEqual(writes, []);
});

test("ESP-NOW PID presentation holds through waiting for exactly five source-aged seconds without reviving duplicates", () => {
  const h = harness(); h.api.prepareLidarPort({}); const receive = h.api.createSerialReceiver();
  receive(pidEnvelope(1, { time: 1000, age: 300, transportAge: 300 }));
  const frame = h.captures.pid, updates = h.captures.pidUpdates;
  assert.ok(frame); assert.deepEqual(h.captures.pidPresentation, { held: false, ageMs: 600 });
  h.advanceTo(1000);
  assert.equal(h.captures.pid, frame, "wheel watchdog cannot erase the PID presentation");
  h.advanceTo(3000); h.api.renderRemoteControls();
  assert.equal(h.captures.pid, frame); assert.deepEqual(h.captures.pidPresentation, { held: true, ageMs: 3600 });
  receive(pidEnvelope(2, { time: 1000 }));
  assert.equal(h.captures.pidUpdates, updates, "new transport publication with the same PID source time is not a new measurement");
  h.advanceTo(4399); assert.equal(h.captures.pid, frame);
  h.advanceTo(4400); assert.equal(h.captures.pid, null, "expiry includes the original 600 ms source age");
  receive(pidEnvelope(3, { time: 1000 }));
  assert.equal(h.captures.pid, null, "expired repeated source data cannot revive the table or chart");
  receive(pidEnvelope(4, { time: 1200 }));
  assert.ok(h.captures.pid); assert.equal(h.captures.pidPresentation.held, false);
});

test("normal ESP-NOW age jitter stays visually live while command freshness remains strict", () => {
  const h = harness(); h.api.prepareLidarPort({}); const receive = h.api.createSerialReceiver();
  let sequence = 0;
  for (const age of [500, 700, 550, 800]) {
    h.advanceTo(++sequence * 200);
    receive(pidEnvelope(sequence, { age }));
    assert.deepEqual(h.captures.pidPresentation, { held: false, ageMs: age });
    assert.equal(Boolean(h.api.remoteClient.problem()), age >= 600);
  }
  h.advanceTo(1499); h.api.renderRemoteControls();
  assert.deepEqual(h.captures.pidPresentation, { held: false, ageMs: 1499 });
  h.advanceTo(1500); h.api.renderRemoteControls();
  assert.deepEqual(h.captures.pidPresentation, { held: true, ageMs: 1500 });
});

test("PID retained display waits for a fresh configuration context without sending stale gains, then expires the request", async () => {
  const h = harness(), writes = [];
  const port = { writable: { getWriter() { return { async write(bytes) { writes.push(bytes); }, releaseLock() {} }; } } };
  h.api.prepareLidarPort(port); const receive = h.api.createSerialReceiver();
  receive(pidEnvelope(1));
  assert.equal(h.api.remoteClient.problem({ disarmed: true }), null);
  h.advanceTo(600); h.api.renderRemoteControls();
  assert.ok(h.captures.pid); assert.equal(h.captures.pidPresentation.held, false);
  assert.match(h.captures.pidRemote.problem, /600 ms/);
  const pending = h.api.applyPidGains("lf", { kp: .002, ki: 0, kd: 0 });
  assert.equal(writes.length, 0);
  assert.equal(h.api.remoteClient.busy, true);
  h.advanceTo(2099); assert.equal(writes.length, 0);
  h.advanceTo(2100);
  await assert.rejects(pending, /No llegó telemetría reciente/);
  assert.equal(writes.length, 0); assert.equal(h.api.remoteClient.busy, false);
  h.api.clearReadings(); assert.equal(h.captures.pid, null);
  receive(pidEnvelope(2)); assert.ok(h.captures.pid);
  h.api.setMode("idle"); assert.equal(h.captures.pid, null);
});

test("PID display hard clears session and boot changes even when the new source report time is unchanged", () => {
  const h = harness(); h.api.prepareLidarPort({}); const receive = h.api.createSerialReceiver();
  receive(pidEnvelope(1, { time: 1000 }));
  const first = h.captures.pid, clears = h.captures.pidClears;
  receive(pidEnvelope(2, { time: 1000, bootId: 92 }));
  assert.notEqual(h.captures.pid, first); assert.ok(h.captures.pidClears > clears);
  const second = h.captures.pid, secondClears = h.captures.pidClears;
  receive(pidEnvelope(3, { time: 1000, bootId: 92, session: 43 }));
  assert.notEqual(h.captures.pid, second); assert.ok(h.captures.pidClears > secondClears);
});

test("actual app reports fresh autonomous N1 instead of disarmed manual intent, preserves guards/faults and stops claiming autonomy at expiry", () => {
  const h = harness(); h.api.prepareLidarPort({}); const accept = h.api.createSerialReceiver();
  const send = (sequence, { autonomy = null, motorState = 2, motorFaults = 0, connected = true, guard = true } = {}) => {
    const sample = lines(1000 + sequence * 100);
    sample[1] = sample[1].replace("state=0 faults=0", `state=${motorState} faults=${motorFaults}`);
    const value = { schema:1, session:42, sequence, age_ms:0, lines:sample, boot:{esp_session:42,stm_boot_id:91},
      manual:{connected,ble_guard:guard,permission:0,stm_state:0,faults:0,valid:15,reason:0,ack_age:0},
      navigation:{autonomy} };
    accept(JSON.stringify({bridge:"espnow",receiver_session:99,publication_sequence:sequence,transport_age_ms:0,snapshot:value})+"\n");
  };
  const n1 = (sequence, state = 1) => ({ wire:remoteProtocol.remoteWire(`N1,91,1,${sequence},${1000+sequence*100},${state},0,23,100,0,0,1000,100,0,0,20000,20000,900`).trim(), age_ms:0 });
  send(1,{autonomy:n1(1)});
  assert.match(h.get("status").textContent,/Navegación autónoma activa/); assert.doesNotMatch(h.get("status").textContent,/Desarmado/);
  assert.equal(h.api.autonomyRun.active,false,"another client's running N1 is displayed without taking lease ownership");
  h.clock.now=100; send(2);
  assert.match(h.get("status").textContent,/Navegación autónoma activa/,"following manual and wheel snapshots cannot overwrite fresh N1 status");
  h.clock.now=600; h.api.renderRemoteControls();
  assert.doesNotMatch(h.get("status").textContent,/Navegación autónoma activa|Desarmado/,"periodic rendering removes the autonomous label at N1 expiry without requiring another packet");
  send(3);
  assert.doesNotMatch(h.get("status").textContent,/Navegación autónoma activa|Desarmado/);
  assert.match(h.get("status").textContent,/Motores activos.*sin estado autónomo reciente/);
  h.clock.now=700; send(4,{autonomy:n1(2,3),motorState:0}); assert.match(h.get("status").textContent,/Desarmado/);
  h.clock.now=800; send(5,{autonomy:n1(3),connected:false,guard:false});
  assert.match(h.get("status").textContent,/Navegación autónoma activa.*Xbox desconectado.*supervisión Xbox perdida/);
  assert.equal(h.get("status").dataset.state,"waiting");
  h.clock.now=900; send(6,{motorState:3,motorFaults:1});
  assert.match(h.get("status").textContent,/Falla de motores 0x1/); assert.equal(h.get("status").dataset.state,"error");
});

test("actual app publishes complete L1 scans separately from P1 and clears them at five seconds", () => {
  const h = harness(); h.api.setMode("serial");
  const make = part => {
    const payload = `L1,42,1,1,1000,${part},3,${part * 60},60,${"0FA0".repeat(60)}`;
    let crc = 0xffff;
    for (const c of payload) {
      crc ^= c.charCodeAt(0) << 8;
      for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
    }
    return `@${payload}*${crc.toString(16).padStart(4, "0")}`;
  };
  h.api.consume(make(0)); h.api.consume(make(1));
  assert.equal(h.captures.lidar.view.scan, null);
  assert.equal(h.captures.mappingScans, undefined);
  h.api.consume(make(2)); assert.equal(h.captures.lidar.view.scan.distances.length, 180);
  assert.equal(h.captures.mappingScans.length, 1);
  assert.equal(h.captures.mappingScans[0].options.source, "usb");
  assert.match(h.get("lidar-live-status").textContent, /180\/180 sectores/);
  assert.equal(h.captures.navigation.length, 1); // initial source reset only
  h.advanceTo(4999); h.api.renderLidar(); assert.ok(h.captures.lidar.view.scan);
  h.api.consume(make(0)); h.advanceTo(5000); h.api.renderLidar();
  assert.equal(h.captures.lidar.view.scan, null);
  assert.equal(h.captures.mappingScans.length, 1, "held/replayed scans never become new mapping input");
  h.api.setMode("idle"); assert.equal(h.captures.lidar.view.scan, null);
});

test("mapping receives source-aged P1 poses without reviving duplicate freshness", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation });
  h.api.setMode("serial");
  const wire = readFileSync(new URL("./fixtures/navigation_wire.txt", import.meta.url), "utf8").split(/\r?\n/)[0];
  h.clock.now = 100; h.api.consume(wire);
  assert.equal(h.captures.mappingPose.options.ageMs, 0);
  assert.equal(h.captures.mappingPose.options.source, "usb");
  h.clock.now = 350; h.api.consume(wire);
  assert.equal(h.captures.mappingPose.options.ageMs, 250);
  h.clock.now = 700; h.api.consume(wire);
  assert.equal(h.captures.mappingPose.options.ageMs, 600);
  h.clock.now = 5100; h.api.consume(wire);
  assert.equal(h.captures.mappingPose.pose, null);
});

test("normal firmware identity pauses mapping scans without resetting the X/Y connection origin", () => {
  const h = harness(); h.api.setMode("serial");
  const disconnects = h.captures.mappingDisconnects;
  for (const time of [1000, 2000]) h.api.consume(`identity t=${time} profile=4DRV8874_MANUAL_IMU target=manual-imu motor_mask=15 encoder_mask=15 output_enabled=1 driver_fault_mask=15 git_revision=abc git_dirty=0 source_sha256=${"a".repeat(64)}`);
  assert.equal(h.captures.mappingScanPauses, 2);
  assert.equal(h.captures.mappingDisconnects, disconnects, "normal identity must not establish a new position origin");
});

test("four top tabs select one pane and preserve the local Reset action", () => {
  const h = harness();
  for (const selected of ["odometry", "navigation", "lidar", "pid"]) {
    h.location.hash = `#${selected}`; h.get("more-menu").open = true; h.api.showView();
    for (const view of ["odometry", "navigation", "lidar", "pid"]) {
      assert.equal(h.get(`${view}-view`).hidden, view !== selected);
      assert.equal(h.get(`${view}-tab`).attributes["aria-selected"], String(view === selected));
    }
    assert.equal(h.get("more-menu").open, false);
  }
  h.location.hash = "#sensors"; h.api.showView();
  assert.equal(h.get("navigation-view").hidden, false);
  assert.equal(h.get("lidar-view").hidden, true);
  h.location.hash = "#telemetry"; h.api.showView();
  assert.equal(h.get("odometry-view").hidden, false);
  assert.match(html, /id="zero-reference"[^>]*title="Cero de vista/);
  assert.match(html, /id="zero-reference"[^>]*>Reset<\/button>/);
});

test("Waypoints mounts only the Xbox route viewer and forwards full snapshots without route commands", () => {
  assert.match(source, /mountRouteViewer\(document\.getElementById\("waypoint-editor"\)\)/);
  assert.doesNotMatch(source, /mountWaypointEditor\(|new PursuitRun\(|mountPursuitControls\(/);
  const h = harness(); h.api.connectEsp32();
  const route = { count: 32, points_mm: [[0, 0]] };
  h.captures.wireless.onRoute(route, 300, { carSession: 42 });
  assert.deepEqual(h.captures.routes, [[route, 300, { carSession: 42 }]]);
  assert.equal(h.api.remoteClient.requestNumber, 0);
});

test("global visual Reset is blocked while a fresh Xbox autonomous mission is active", () => {
  const h = harness({ waypoint: zeroWaypoint() }); h.api.setMode("serial"); h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
  h.api.autonomyRun.record = { state: 1 }; h.api.autonomyRun.expiresAt = 600;
  assert.equal(h.api.zeroReferences(), false); assert.match(h.get("status").textContent, /Detén y desarma/);
  assert.equal(h.api.getReferenceState().wheelReference, null); assert.equal(h.api.getReferenceState().imuReference, null);
  h.clock.now = 1000; assert.equal(h.api.zeroReferences(), false, "an expired active report cannot establish that Xbox navigation stopped");
});

test("global Reset cannot change the view reference of a stored or held Xbox route, including pending start", () => {
  const h = harness({ waypoint: zeroWaypoint() }); h.api.setMode("serial"); h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
  const callbacks = h.api.routeCallbacks("espnow");
  const initialReset = h.api.zeroReferences(); assert.equal(initialReset, true, h.get("status").textContent);
  const before = h.api.getReferenceState().imuReference;
  callbacks.onRoute({ count: 2, revision: 3 }, 0, { carSession: 42 });
  h.api.autonomyRun.record = { state: 3 }; h.api.autonomyRun.expiresAt = 600;
  assert.equal(h.get("zero-reference").disabled, true);
  assert.equal(h.api.zeroReferences(), false); assert.match(h.get("status").textContent, /View \+ X.*Menu/);
  assert.equal(h.api.getReferenceState().imuReference, before);
  callbacks.onRoute(null, 0, { carSession: 42 }); assert.equal(h.api.zeroReferences(), false, "an incomplete snapshot retains the same stored-route guard");
  callbacks.onRoute({ count: 0, revision: 4 }, 0, { carSession: 42 });
  assert.equal(h.api.zeroReferences(), true, "an authoritative clear restores normal visual Reset after the existing standstill guards");
});

test("actual GUI decodes fragmented ESP-NOW USB and expires wheel, diagnostic and IMU data independently", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation });
  h.api.setMode("serial"); const receive = h.api.createSerialReceiver();
  receive(wires[0] + "\n");
  assert.equal(h.get("diagnostic-transport").textContent, "USB ST-LINK");
  const first = name => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8").split(/\r?\n/)[0];
  const value = { bridge: "espnow", receiver_session: 99, publication_sequence: 7, transport_age_ms: 50,
    snapshot: { schema: 1, session: 42, sequence: 7, age_ms: 100, lines: lines(1234),
      manual: { connected: false, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 12 },
      diagnostic: { ...event, age_ms: 100 }, boot: { esp_session: 42, stm_boot_id: 91 },
      imu: { wire: first("imu_wire.txt"), age_ms: 100 },
      navigation: { pose: first("navigation_wire.txt"), pose_age_ms: 100, events: [], dropped: 0 },
    } };
  const json = JSON.stringify(value);
  for (let offset = 0; offset < json.length; offset += 23) receive(json.slice(offset, offset + 23));
  receive("\r\n");
  assert.equal(h.get("diagnostic-transport").textContent, "ESP-NOW · USB");
  assert.match(h.get("status").textContent, /^ESP-NOW · USB/);
  assert.equal(h.api.getRawState().diagnosticTelemetryAt, -150);
  assert.equal(h.get("lf-counts").textContent, "-1,132");
  assert.equal(h.get("imu-heading-error").textContent, "+90°");
  assert.equal(navigation.expiresAt, 350); assert.equal(navigation.source, "espnow");
  h.advanceTo(200);
  receive(json + "\n{bad}\n" + lines(1400).join("\n") + "\n");
  assert.equal(h.api.getRawState().diagnosticTelemetryAt, -150);
  h.advanceTo(334); assert.equal(h.get("sensor-car").hidden, false);
  h.advanceTo(335); assert.equal(h.get("sensor-car").hidden, false);
  assert.equal(h.get("sensor-car").dataset.state, "stale");
  h.advanceTo(850); assert.equal(h.get("lf-counts").textContent, "—");
  h.api.renderDiagnostics();
  assert.match(h.get("diagnostic-freshness").textContent, /sin actualización reciente/);
  assert.match(h.get("diagnostic-current-state").textContent, /Sin telemetría reciente/);
  h.advanceTo(900); assert.match(h.get("status").textContent, /ESP-NOW.*sin datos recientes/);
  value.receiver_session = 100; receive(JSON.stringify(value) + "\n");
  assert.equal(h.get("lf-counts").textContent, "—");
  assert.equal(h.get("sensor-car").hidden, true);
});

test("waiting ESP-NOW wheel snapshots preserve independently fresh P1 and IMU through the watchdog", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation });
  h.api.setMode("serial"); const receive = h.api.createSerialReceiver();
  const navWire = readFileSync(new URL("./fixtures/navigation_wire.txt", import.meta.url), "utf8").split(/\r?\n/)[0];
  const imuWire = readFileSync(new URL("./fixtures/imu_wire.txt", import.meta.url), "utf8").split(/\r?\n/)[1];
  receive(JSON.stringify({ bridge: "espnow", receiver_session: 99, publication_sequence: 1, transport_age_ms: 0,
    snapshot: { schema: 1, session: 42, sequence: 0, age_ms: 0, waiting_for_stm32: true,
      imu: { wire: imuWire, age_ms: 0 }, navigation: { pose: navWire, pose_age_ms: 0, events: [], dropped: 0 } } }) + "\n");
  for (const now of [0, 100, 400, 499]) {
    h.advanceTo(now); h.api.renderOdometry();
    assert.equal(h.get("imu-heading-error").textContent, "-90°");
    assert.equal(h.get("odometry-x").textContent, "1.50 m");
    assert.equal(h.get("odometry-y").textContent, "-2.00 m");
    assert.equal(h.get("odometry-speed").textContent, "—");
    assert.equal(h.get("lf-counts").textContent, "—");
  }
  h.advanceTo(500); h.api.renderOdometry();
  h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "-90°");
  assert.equal(h.get("sensor-car").dataset.state, "stale");
  assert.equal(h.get("odometry-x").textContent, "1.50 m");
  assert.equal(h.get("odometry-car").hidden, false);
  assert.match(h.get("odometry-status").textContent, /Última posición.*edad <1 s/);
  assert.equal(navigation.currentPose(500), null);
});

test("vehicle overview retains expired P1 and estimated speed with explicit stale state", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation }); h.api.setMode("serial");
  const wire = readFileSync(new URL("./fixtures/navigation_wire.txt", import.meta.url), "utf8").split(/\r?\n/)[0];
  h.api.consume(wire); h.api.consume(imuFrame({ yaw_mdeg: 45000 })); wheelLines().forEach(h.api.consume);
  assert.equal(h.get("odometry-x").textContent, "1.50 m");
  assert.equal(h.get("odometry-y").textContent, "-2.00 m");
  assert.equal(h.get("odometry-heading").textContent, "+45°");
  assert.equal(h.get("odometry-heading").textContent, h.get("imu-heading-error").textContent);
  assert.equal(h.get("odometry-car").style.transform, "rotate(45deg)");
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  assert.match(h.get("odometry-status").textContent, /Última posición P1.*Desarmado.*Giro IMU/);
  const reverse = wheelLines(1100).map(line => line.replace("rpm_milli=100000,100000,100000,100000", "rpm_milli=-100000,-100000,-100000,-100000"));
  reverse.forEach(h.api.consume); assert.equal(h.get("odometry-speed").textContent, "-0.36 m/s");
  const raw = wheelLines(1200).map(line => line.replace("sign=-1,1,-1,1", "sign=1,1,1,1")
    .replace("rpm_milli=100000,100000,100000,100000", "rpm_milli=-100000,100000,-100000,100000"));
  raw.forEach(h.api.consume); assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  const turn = wheelLines(1300).map(line => line.replace("rpm_milli=100000,100000,100000,100000", "rpm_milli=-100000,100000,-100000,100000"));
  turn.forEach(h.api.consume); assert.equal(h.get("odometry-speed").textContent, "0.00 m/s");
  h.advanceTo(500); h.api.renderOdometry();
  assert.equal(h.get("odometry-x").textContent, "1.50 m");
  assert.equal(h.get("odometry-heading").textContent, "+45°");
  assert.equal(h.get("odometry-speed").textContent, "0.00 m/s");
  assert.equal(h.get("odometry-speed").dataset.state, "stale");
  assert.match(h.get("odometry-status").textContent, /Última velocidad · edad <1 s/);
  assert.equal(h.get("odometry-car").hidden, false);
  assert.equal(h.get("odometry-car").dataset.state, "stale");
  assert.equal(navigation.currentPose(500), null);
});

test("actual GUI wires Wi-Fi callbacks, separates live fields, retains evidence through stale data and reboot", async () => {
  const h = harness();
  h.api.connectEsp32();
  const callbacks = h.captures.wireless;
  for (const name of ["onSnapshot", "onWaiting", "onDiagnostic", "onNetwork", "onTransport"]) assert.equal(typeof callbacks[name], "function");
  callbacks.onTransport("websocket");
  callbacks.onNetwork({ mode: "ap", connected: 1, ip: "192.168.4.1", stations: 2,
    disconnect_reason: 201, heap: 90000, http_stack_hwm_bytes: 4096,
    publisher_stack_hwm_bytes: 3000, sdk_version: "5.4.2", software_coexistence: 1 });
  callbacks.onDiagnostic({ ...event, age_ms: 50 }, { esp_session: 33, esp_reset_reason: 1, stm_boot_id: 91 });
  callbacks.onSnapshot({ lines: lines(1000), manual: { connected: true, ble_guard: true, permission: 0, stm_state: 0, faults: 0, ack_age: 5 } }, false);
  assert.match(h.get("diagnostic-transport").textContent, /WebSocket/);
  assert.match(h.get("diagnostic-network").textContent, /ap · 192\.168\.4\.1 · 2 clientes/);
  assert.match(h.get("diagnostic-network-runtime").textContent, /4096\/3000 bytes · SDK 5\.4\.2/);
  assert.match(h.get("diagnostic-current-state").textContent, /Desarmado · 0x00000000/);
  assert.equal(h.get("diagnostic-event-faults").textContent, "0x00000080");
  assert.equal(h.get("diagnostic-lb-rpm").textContent, "-5.30");
  h.get("diagnostic-open").click();
  assert.equal(h.get("diagnostic-dialog").open, true);
  assert.equal(h.get("odometry-view").hidden, false);
  callbacks.onDiagnostic({ ...event, age_ms: 0, live_drivers: 4, current_valid: 11, recovery_ready: 0 });
  assert.match(h.get("diagnostic-live-drivers").textContent, /trasera izquierda/);
  assert.match(h.get("diagnostic-current-valid").textContent, /trasera izquierda/);
  assert.equal(h.get("diagnostic-count").textContent, "1");
  h.clock.now = 2100;
  h.api.renderDiagnostics();
  assert.match(h.get("diagnostic-live-drivers").textContent, /sin dato reciente/);
  assert.match(h.get("diagnostic-current-state").textContent, /Sin telemetría reciente/);
  assert.equal(h.get("diagnostic-event-faults").textContent, "0x00000080");
  callbacks.onWaiting("Wi-Fi sin datos recientes");
  callbacks.onDiagnostic({ ...diagnostics.parseDiagnosticFrame(wires[1]), age_ms: 0 }, { esp_session: 34, stm_boot_id: 92 });
  assert.match(h.get("diagnostic-current-boot").textContent, /STM32 92 · ESP32 34/);
  assert.match(h.get("diagnostic-event-id").textContent, /Arranque 91/);
  callbacks.onTransport("polling");
  assert.match(h.get("diagnostic-transport").textContent, /HTTP/);
  await h.get("disconnect").click();
  assert.equal(h.captures.stops, 1);
  assert.match(h.get("diagnostic-freshness").textContent, /sin actualización reciente/);
  h.get("diagnostic-export").click();
  const exported = JSON.parse(await h.captures.blob.text());
  assert.equal(exported.current.mode, "idle");
  assert.equal(exported.current.diagnostic_fresh, false);
  assert.equal(exported.current.control, null);
  assert.equal(exported.current.diagnostic.boot_id, 92);
  assert.equal(exported.saved_events.length, 1);
  assert.equal(exported.saved_events[0].boot_id, 91);
  assert.equal(exported.saved_events[0].live_drivers, 0); // Original saved publication remains intact.
  assert.match(exported.scope, /Read-only/);
  assert.equal(harness().get("diagnostic-count").textContent, "0");
});

test("actual GUI consumes fragmented USB D1 without mixing it into PID or granting movement", async () => {
  const h = harness();
  h.api.setMode("serial");
  const accept = telemetry.lineReader(h.api.consume);
  const input = wires[0] + "\r\n";
  for (let offset = 0; offset < input.length; offset += 5) accept(input.slice(offset, offset + 5));
  assert.equal(h.get("diagnostic-count").textContent, "1");
  assert.match(h.get("diagnostic-transport").textContent, /USB ST-LINK/);
  assert.match(h.get("diagnostic-current-state").textContent, /Sin telemetría reciente/);
  assert.equal(h.get("lf-rpm").textContent, "—");
  assert.equal(h.get("diagnostic-open").dataset.state, "history");
  h.get("diagnostic-export").click();
  const evidence = JSON.parse(await h.captures.blob.text());
  assert.equal(evidence.saved_events[0].transport, "usb");
  assert.equal(evidence.saved_events[0].source, 1);
  assert.equal(evidence.current.transport, "usb");
  assert.equal(evidence.current.control, null);
  h.get("diagnostic-close").click();
  assert.equal(h.get("diagnostic-dialog").open, false);
  assert.match(html, /se pierde al reiniciarlo/);
  assert.match(html, /al cerrar o recargar la página/);
});

test("app forwards navigation metadata from USB and Wi-Fi and pauses it on disconnect", () => {
  const h = harness();
  h.api.setMode("serial");
  h.captures.navigation.length = 0;
  h.api.consume("@P1,fixture*0000");
  h.api.consume("@W1,fixture*0000");
  h.api.consume("nav_link dropped=2");
  assert.deepEqual(h.captures.navigation, [
    { name: "acceptPose", args: ["@P1,fixture*0000"] },
    { name: "acceptCapture", args: ["@W1,fixture*0000"] },
    { name: "acceptDrops", args: [2] },
  ]);
  assert.equal(h.get("lf-rpm").textContent, "—");
  h.api.connectEsp32();
  const navigation = { pose: null, pose_age_ms: 100, events: [], dropped: 0 };
  h.captures.wireless.onNavigation(navigation, 42);
  assert.deepEqual(h.captures.navigation.at(-1), { name: "acceptNavigation", args: [navigation, { source: "wifi", deliveryAgeMs: 42 }] });
  h.captures.wireless.onWaiting("Waiting");
  assert.equal(h.captures.navigation.at(-1).name, "acceptNavigation");
  h.api.setMode("idle");
  assert.equal(h.captures.navigation.at(-1).name, "onSourceDisconnect");
});

test("wheel telemetry waiting preserves independently fresh navigation while explicit disconnect revokes it", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation });
  h.api.connectEsp32();
  const callbacks = h.captures.wireless;
  const pose = { boot_id: 91, frame_seq: 1, seq: 10, time_ms: 1000, valid: 1,
    x_mm: 1500, y_mm: 0, heading_mdeg: 0, wheel_diameter_um: 68000, track_um: 200000 };
  callbacks.onNavigation({ pose, pose_age_ms: 0, events: [], dropped: 0 }, 20);
  assert.equal(navigation.enable(h.clock.now), true);
  callbacks.onWaiting("Esperando telemetría válida del STM32");
  assert.equal(navigation.fresh(h.clock.now), true);
  assert.equal(navigation.recording, true);
  h.clock.now = 200; h.api.clearReadings();
  assert.equal(navigation.recording, true);
  assert.equal(navigation.fresh(479), true);
  h.clock.now = 480;
  assert.equal(navigation.tick(480), false);
  assert.equal(navigation.recording, true);
  h.clock.now = 4980;
  assert.equal(navigation.tick(4980), true);
  assert.equal(navigation.recording, false);
  callbacks.onNavigation({ pose: { ...pose, seq: 11, time_ms: 1010 }, pose_age_ms: 0, events: [], dropped: 0 }, 0);
  assert.equal(navigation.enable(h.clock.now), true);
  h.api.setMode("idle");
  assert.equal(navigation.fresh(h.clock.now), false);
  assert.equal(navigation.recording, false);
});

test("actual GUI receives navigation drop metadata from fragmented STM USB CRLF output", () => {
  const h = harness(); h.api.setMode("serial"); h.captures.navigation.length = 0;
  const navigation = readFileSync(new URL("./fixtures/navigation_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
  const accept = telemetry.lineReader(h.api.consume);
  const input = `${navigation[0]}\r\nnav_link dropped=2\r\n${navigation[1]}\r\n`;
  for (let offset = 0; offset < input.length; offset += 3) accept(input.slice(offset, offset + 3));
  assert.deepEqual(h.captures.navigation, [
    { name: "acceptPose", args: [navigation[0]] },
    { name: "acceptDrops", args: [2] },
    { name: "acceptCapture", args: [navigation[1]] },
  ]);
  assert.equal(h.get("lf-rpm").textContent, "—");
  assert.equal(h.get("diagnostic-current-state").textContent.includes("Sin telemetría reciente"), true);
});

test("real wireless freshness expires wheels independently while retaining source-aged PID for five seconds", async () => {
  const h = harness(); h.api.connectEsp32();
  const tasks = new Map(); let nextTimer = 1, socket;
  class Socket {
    constructor() { socket = this; }
    close() {}
    message(value) { this.onmessage?.({ data: JSON.stringify(value) }); }
  }
  const connection = startWirelessTelemetry({ ...h.captures.wireless,
    webSocketImpl: Socket, fetchImpl: () => new Promise(() => {}),
    locationImpl: { href: "http://192.168.4.1/" }, clock: () => h.clock.now,
    setTimeoutImpl(callback, delay) {
      const id = nextTimer++; tasks.set(id, { callback, due: h.clock.now + delay }); return id;
    },
    clearTimeoutImpl(id) { tasks.delete(id); },
  });
  const advanceTo = async now => {
    for (;;) {
      const next = [...tasks].filter(([, task]) => task.due <= now).sort((a, b) => a[1].due - b[1].due)[0];
      if (!next) break;
      h.clock.now = next[1].due; tasks.delete(next[0]); next[1].callback();
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    }
    h.clock.now = now;
  };
  const packet = (sequence, age_ms = 100) => ({ schema: 1, session: 42, sequence, age_ms, lines: lines(1000 + sequence * 200),
    manual: { connected: false, ble_guard: false, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 0, ack_age: 10 } });
  const trialStartedAt = h.clock.now;
  for (let index = 0; index < 10; ++index) {
    socket.message(packet(Math.min(index, 6)));
    await advanceTo(trialStartedAt + (index + 1) * 200);
  }
  socket.message(packet(7)); // The source deadline remains 900 ms after this packet, not 1000 ms.
  const liveAt = h.clock.now;
  const advanceFromLive = elapsed => advanceTo(liveAt + elapsed);
  const values = () => [h.get("lf-counts").textContent, h.get("lf-rpm").textContent, h.get("lf-turns").textContent];
  const before = values(), pid = h.captures.pid, clears = h.captures.pidClears;
  assert.equal(before.every(value => value !== "—"), true);
  assert.ok(pid);
  await advanceFromLive(200); socket.message(packet(8, 0xffffffff));
  await advanceFromLive(400); socket.message(packet(6));
  await advanceFromLive(800); socket.message(packet(7, 0));
  await advanceFromLive(899);
  assert.deepEqual(values(), before);
  assert.equal(h.captures.pid, pid);
  assert.equal(h.captures.pidClears, clears);
  await advanceFromLive(900);
  assert.deepEqual(values(), ["—", "—", "—"]);
  assert.equal(h.captures.pid, pid);
  assert.equal(h.captures.pidPresentation.held, false);
  await advanceFromLive(4899);
  h.api.renderRemoteControls();
  assert.equal(h.captures.pid, pid);
  await advanceFromLive(4900);
  h.api.renderRemoteControls();
  assert.equal(h.captures.pid, null);
  connection.stop();
  assert.equal(tasks.size, 0);
});

test("USB I1 owns the relative heading without legacy placeholders renewing its deadline or clearing front range", () => {
  const imuWires = readFileSync(new URL("./fixtures/imu_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
  const h = harness(); h.api.setMode("serial");
  h.api.consume("sensor t=900 yaw=45.0 front=20");
  assert.match(h.get("imu-heading-error").textContent, /45/);
  const accept = telemetry.lineReader(h.api.consume);
  const input = imuWires[0] + "\r\n";
  for (let index = 0; index < input.length; index += 3) accept(input.slice(index, index + 3));
  assert.equal(h.get("imu-direction").textContent, "Derecha");
  assert.match(h.get("imu-heading-error").textContent, /90/);
  assert.equal(h.get("sensor-car").hidden, false);
  assert.equal(h.get("sensor-car").style["--heading-error"], "90deg");
  h.advanceTo(400);
  h.api.consume("sensor t=1400 yaw=0 front=25");
  assert.match(h.get("imu-heading-error").textContent, /90/);
  assert.match(h.get("ultrasonic-distance").textContent, /25/);
  h.advanceTo(485); // I1 source age15 means expiry is500-15, unchanged by legacy input.
  assert.equal(h.get("imu-heading-error").textContent, "+90°");
  assert.equal(h.get("sensor-car").dataset.state, "stale");
  assert.match(h.get("ultrasonic-distance").textContent, /25/);
  h.api.consume("sensor t=1500 yaw=0 front=30");
  assert.equal(h.get("imu-direction").textContent, "Derecha");
  h.api.setMode("idle"); h.api.setMode("serial");
  h.api.consume("sensor t=1600 yaw=-45 front=na");
  assert.equal(h.get("imu-direction").textContent, "Izquierda");
});

test("Wi-Fi IMU retains a labelled stale heading during wheel waiting and explicit null clears it", () => {
  const imuWires = readFileSync(new URL("./fixtures/imu_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
  const h = harness(); h.api.connectEsp32(); const callbacks = h.captures.wireless;
  callbacks.onImu({ wire: imuWires[0], age_ms: 42 }, 100);
  assert.equal(h.get("imu-direction").textContent, "Derecha");
  callbacks.onWaiting("Esperando ruedas");
  assert.equal(h.get("imu-direction").textContent, "Derecha");
  h.advanceTo(342); assert.equal(h.get("sensor-car").hidden, false);
  h.advanceTo(343); assert.equal(h.get("sensor-car").hidden, false);
  assert.equal(h.get("sensor-car").dataset.state, "stale");
  assert.match(h.get("sensor-status").textContent, /Último giro IMU.*edad <1 s/);
  callbacks.onImu({ wire: imuWires[1], age_ms: 42 }, 0);
  assert.equal(h.get("imu-direction").textContent, "Izquierda");
  callbacks.onImu(null, 0);
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.equal(h.get("imu-direction").textContent, "Sin rumbo");
  h.api.consume("sensor t=1700 yaw=0 front=na");
  assert.equal(h.get("imu-direction").textContent, "Sin rumbo");
});

test("calibration and faults replace the IMU angle with explicit status and disconnect hides it", () => {
  const imuWires = readFileSync(new URL("./fixtures/imu_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
  const h = harness(); h.api.setMode("serial");
  h.api.consume(imuWires[0]);
  h.api.consume(imuWires[3]);
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.match(h.get("sensor-status").textContent, /Calibrando/);
  h.api.consume(imuWires[4]);
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.match(h.get("sensor-status").textContent, /Falla/);
  h.api.consume(imuWires[6]);
  assert.equal(h.get("imu-direction").textContent, "Opuesto");
  h.api.setMode("idle");
  assert.equal(h.get("sensor-car").hidden, true);
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.match(html, /Giro relativo de la IMU/);
});

function imuFrame(changes = {}) {
  const sample = { boot_id: 91, origin_seq: 1, seq: 10, time_ms: 1000, age_ms: 15,
    flags: 31, calibration: 2, fault: 0, yaw_mdeg: 90000, rate_mdps: 0, ...changes };
  const payload = ["I1", ...Object.values(sample)].join(","); let crc = 0xffff;
  for (const byte of Buffer.from(payload, "ascii")) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return `@${payload}*${crc.toString(16).padStart(4, "0")}\n`;
}

test("held calibrated IMU ages without duplicate renewal and invalid or uncalibrated input clears it", () => {
  const h = harness(); h.api.setMode("serial");
  const valid = imuFrame(); h.api.consume(valid);
  h.advanceTo(600); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "+90°");
  assert.equal(h.get("sensor-car").dataset.state, "stale");
  assert.match(h.get("sensor-status").textContent, /edad <1 s/);
  h.api.consume(valid); h.api.renderCurrentSensors();
  assert.match(h.get("sensor-status").textContent, /edad <1 s/);
  h.api.consume(imuFrame({ seq: 11, time_ms: 1100, flags: 7, calibration: 0 }));
  assert.equal(h.get("imu-heading-error").textContent, "—");
  h.advanceTo(1500); h.api.renderCurrentSensors();
  assert.equal(h.get("sensor-car").hidden, true);
  h.api.consume(imuFrame({ seq: 12, time_ms: 1200 }));
  h.api.consume("@I1,bad CRC");
  h.advanceTo(2000); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "—");
  h.api.consume(imuFrame({ seq: 12, time_ms: 1200 })); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "—"); // A duplicate cannot recreate explicitly cleared history.
});

test("ESP-NOW can present an accepted calibrated heading already expired in transit, then session reset clears held views", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation });
  h.api.setMode("serial"); const receive = h.api.createSerialReceiver();
  const p1 = readFileSync(new URL("./fixtures/navigation_wire.txt", import.meta.url), "utf8").split(/\r?\n/)[0];
  const value = { bridge: "espnow", receiver_session: 99, publication_sequence: 1, transport_age_ms: 100,
    snapshot: { schema: 1, session: 42, sequence: 0, age_ms: 0, waiting_for_stm32: true,
      imu: { wire: imuFrame().trim(), age_ms: 400 }, navigation: { pose: p1, pose_age_ms: 400, events: [] } } };
  receive(JSON.stringify(value) + "\n"); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "+90°");
  assert.equal(h.get("sensor-car").dataset.state, "stale");
  assert.match(h.get("sensor-status").textContent, /edad <1 s/);
  assert.equal(navigation.currentPose(0), null);
  assert.equal(h.api.zeroReferences(), false);
  value.receiver_session = 100; receive(JSON.stringify(value) + "\n");
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.equal(h.get("odometry-x").textContent, "—");
  h.api.setMode("idle"); assert.equal(h.get("sensor-car").hidden, true);
});
const zeroWaypoint = () => ({ allowed: true, fresh: true, commitAllowed: true, calls: 0, zeroed: false,
  pose: { boot_id: 91, frame_seq: 1, seq: 10, time_ms: 1000, valid: 1,
    x_mm: 1500, y_mm: -2000, heading_mdeg: 90000, wheel_diameter_um: 68000, track_um: 200000 } });

test("local Reset zeros trusted 600 ms wireless baselines immediately without changing raw data, speed or expiry", () => {
  const waypoint = { ...zeroWaypoint(), source: "espnow", fresh: false, ageMs: 600,
    route: { points: [{ x: 1.5, y: -2 }, { x: 1.5, y: -1 }] } };
  const h = harness({ waypoint }); h.api.setMode("serial"); const receive = h.api.createSerialReceiver();
  const value = { bridge: "espnow", receiver_session: 99, publication_sequence: 1, transport_age_ms: 300,
    snapshot: { schema: 1, session: 42, sequence: 7, age_ms: 300, lines: wheelLines(),
      manual: { connected: false, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 12 },
      imu: { wire: imuFrame().trim(), age_ms: 285 }, navigation: { pose: waypoint.pose, pose_age_ms: 300, events: [] } } };
  const original = JSON.stringify(value), route = JSON.stringify(waypoint.route);
  receive(original + "\n");
  const before = h.api.getReferenceState(), raw = JSON.stringify(h.api.getRawState()), speed = h.get("odometry-speed").textContent, rpm = h.get("lf-rpm").textContent;
  assert.equal(before.imuFresh, false); assert.equal(before.poseFresh, false);
  assert.equal(before.imuExpiresAt, -100); assert.equal(before.wheel.receivedAt, -600);
  assert.equal(h.get("zero-reference").disabled, false);
  assert.equal(h.api.zeroReferences(), true);
  for (const field of ["x", "y"]) assert.equal(h.get(`odometry-${field}`).textContent, "0.00 m");
  for (const id of ["odometry-heading", "imu-heading-error"]) assert.equal(h.get(id).textContent, "0°");
  for (const channel of telemetry.channels) { assert.equal(h.get(`${channel}-counts`).textContent, "0"); assert.equal(h.get(`${channel}-turns`).textContent, "0.00"); }
  assert.equal(h.get("odometry-speed").textContent, speed); assert.equal(h.get("lf-rpm").textContent, rpm);
  assert.equal(JSON.stringify(h.api.getRawState()), raw); assert.equal(JSON.stringify(value), original); assert.equal(JSON.stringify(waypoint.route), route);
  assert.equal(h.api.getReferenceState().imuExpiresAt, before.imuExpiresAt);
  assert.equal(h.api.getReferenceState().wheel.receivedAt, before.wheel.receivedAt);
  assert.equal(h.api.getReferenceState().imuReference.yaw, 90000);
  h.advanceTo(200); assert.equal(h.api.zeroReferences(), true);
  assert.equal(h.get("imu-heading-error").textContent, "0°");
  assert.equal(h.api.getReferenceState().imuReference.yaw, 90000);
  assert.equal(h.api.getReferenceState().imuExpiresAt, -100);
  h.advanceTo(4400); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.equal(h.get("odometry-x").textContent, "—");
});

test("local displayed zero accepts independent sample ages without adding an inter-sensor skew gate", () => {
  const waypoint = { ...zeroWaypoint(), source: "espnow", fresh: false, ageMs: 2600 };
  const h = harness({ waypoint }); h.api.setMode("serial"); const receive = h.api.createSerialReceiver();
  const value = { bridge: "espnow", receiver_session: 99, publication_sequence: 1, transport_age_ms: 300,
    snapshot: { schema: 1, session: 42, sequence: 7, age_ms: 300, lines: wheelLines(3000),
      manual: { connected: false, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 12 },
      imu: { wire: imuFrame({ time_ms: 3000 }).trim(), age_ms: 285 }, navigation: { pose: waypoint.pose, pose_age_ms: 2300, events: [] } } };
  receive(JSON.stringify(value) + "\n");
  assert.equal(h.get("zero-reference").disabled, false);
  assert.equal(h.api.getReferenceState().imuFresh, false); assert.equal(h.api.getReferenceState().poseFresh, false);
  assert.equal(h.api.zeroReferences(), true);
  assert.equal(h.get("imu-heading-error").textContent, "0°"); assert.equal(h.get("odometry-x").textContent, "0.00 m");
  value.receiver_session = 100; receive(JSON.stringify(value) + "\n");
  assert.equal(h.api.zeroReferences(), false);
  assert.equal(h.api.getReferenceState().wheelReference, null); assert.equal(h.api.getReferenceState().imuReference, null);
});

test("local Reset waits for the currently displayed wheel/control pair and never uses a cached-only pair", () => {
  const h = harness({ waypoint: zeroWaypoint() }); h.api.setMode("serial");
  h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
  h.api.consume(wheelLines(1100, -2264)[0]);
  assert.equal(h.api.zeroReferences(), false); assert.equal(h.get("lf-counts").textContent, "-2,264");
  assert.equal(h.api.getReferenceState().imuReference, null);
  h.api.consume(wheelLines(1100)[1]); assert.equal(h.api.zeroReferences(), true);
  h.api.clearReadings(); h.api.updateZeroReferenceButton();
  const previousReference = h.api.getReferenceState().imuReference;
  assert.equal(h.get("zero-reference").disabled, true); assert.equal(h.api.zeroReferences(), false);
  assert.equal(h.get("lf-counts").textContent, "—");
  assert.equal(h.api.getReferenceState().imuReference, previousReference);
});

test("local Reset is atomic when either prepared IMU or map commit rejects or throws", () => {
  for (const failure of ["imu", "map", "exception"]) {
    const waypoint = zeroWaypoint();
    if (failure === "map") waypoint.commitAllowed = false;
    if (failure === "exception") waypoint.commitThrows = true;
    const h = harness({ waypoint, imuCommitRejected: failure === "imu" }); h.api.setMode("serial");
    h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
    const raw = JSON.stringify(h.api.getRawState());
    assert.equal(h.api.zeroReferences(), false);
    assert.equal(waypoint.zeroed, false); assert.equal(h.api.getReferenceState().imuReference, null);
    assert.equal(h.api.getReferenceState().wheelReference, null);
    assert.equal(JSON.stringify(h.api.getRawState()), raw);
    assert.equal(h.get("imu-heading-error").textContent, "+90°");
    assert.equal(h.get("lf-counts").textContent, "-1,132");
  }
});

test("Reset cannot resurrect an IMU hidden after an invalid frame, and only a new valid sample restores it", () => {
  const waypoint = zeroWaypoint(), h = harness({ waypoint }); h.api.setMode("serial");
  const wire = imuFrame(); h.api.consume(wire); wheelLines().forEach(h.api.consume);
  h.advanceTo(600); h.api.consume("@I1,bad CRC"); h.api.updateZeroReferenceButton();
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.equal(h.get("zero-reference").disabled, true);
  assert.equal(h.api.zeroReferences(), false);
  assert.equal(waypoint.zeroed, false); assert.equal(h.api.getReferenceState().wheelReference, null);
  assert.equal(h.api.getReferenceState().imuReference, null);
  h.api.consume(wire); h.api.updateZeroReferenceButton();
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.equal(h.api.zeroReferences(), false);
  h.api.consume(imuFrame({ seq: 11, time_ms: 1100, yaw_mdeg: 100000 })); h.api.updateZeroReferenceButton();
  assert.equal(h.get("imu-heading-error").textContent, "+100°");
  assert.equal(h.get("zero-reference").disabled, false);
  assert.equal(h.api.zeroReferences(), true);
  assert.equal(h.get("imu-heading-error").textContent, "0°");
});

test("held P1 epoch changes clear all local offsets, while bootstrap wheel metadata binds once", () => {
  const waypoint = { ...zeroWaypoint(), fresh: false, ageMs: 600 };
  const h = harness({ waypoint }); h.api.setMode("serial");
  // No trusted P1 epoch when the first coherent counts/control pair arrives.
  waypoint.ageMs = 5000; wheelLines().forEach(h.api.consume);
  assert.equal(h.api.getReferenceState().wheel.boot_id, null);
  waypoint.ageMs = 600; h.api.consume("@P1,fixture callback");
  h.api.consume(imuFrame());
  assert.equal(h.api.getReferenceState().wheel.boot_id, 91);
  assert.equal(h.api.zeroReferences(), true);
  waypoint.pose.frame_seq = 2; waypoint.pose.wheel_diameter_um = 70000;
  h.api.consume("@P1,new fixture epoch callback");
  assert.equal(waypoint.zeroed, false); assert.equal(h.api.getReferenceState().wheelReference, null);
  assert.equal(h.api.getReferenceState().imuReference, null);
  assert.equal(h.get("lf-counts").textContent, "-1,132");
  assert.equal(h.get("odometry-x").textContent, "1.50 m");
  assert.equal(h.api.zeroReferences(), false); // Known wheel epoch must not be rebound to a new P1 frame.
});
function wheelLines(time = 1000, count = -1132) {
  const value = lines(time);
  value[0] = value[0].replace("LF=-1132", `LF=${count}`);
  value[1] = value[1].replace("rpm_milli=0,0,0,0", "rpm_milli=100000,100000,100000,100000");
  return value;
}

test("derived speed remains numeric and source-aged after 500 ms without renewing duplicates", () => {
  const h = harness({ waypoint: zeroWaypoint() }); h.api.setMode("serial");
  h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
  assert.equal(h.get("zero-reference").disabled, false);
  h.advanceTo(500); h.api.renderOdometry(); h.api.updateZeroReferenceButton();
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  assert.equal(h.get("odometry-speed").dataset.state, "stale");
  assert.match(h.get("odometry-status").textContent, /Última velocidad · edad <1 s/);
  assert.equal(h.get("zero-reference").disabled, false);
  h.advanceTo(900); wheelLines().forEach(h.api.consume);
  assert.match(h.get("odometry-status").textContent, /Última velocidad · edad <1 s/);
  h.api.clearReadings();
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  h.api.consume("control malformed"); assert.equal(h.get("odometry-speed").textContent, "—");
  wheelLines().forEach(h.api.consume); assert.equal(h.get("odometry-speed").textContent, "—");
  wheelLines(1100).forEach(h.api.consume);
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  wheelLines(1200).map(line => line.replace("valid=15", "valid=14")).forEach(h.api.consume);
  assert.equal(h.get("odometry-speed").textContent, "—");
});

test("ESP-NOW derives speed from an accepted snapshot already past 500 ms, then invalid data and session reset clear it", () => {
  const h = harness({ waypoint: zeroWaypoint() }); h.api.setMode("serial"); const receive = h.api.createSerialReceiver();
  const value = { bridge: "espnow", receiver_session: 99, publication_sequence: 1, transport_age_ms: 50,
    snapshot: { schema: 1, session: 42, sequence: 7, age_ms: 550, lines: wheelLines(),
      manual: { connected: false, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 12 },
      imu: { wire: imuFrame().trim(), age_ms: 0 } } };
  receive(JSON.stringify(value) + "\n");
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  assert.equal(h.get("odometry-speed").dataset.state, "stale");
  assert.match(h.get("odometry-status").textContent, /Última velocidad · edad <1 s/);
  assert.equal(h.get("zero-reference").disabled, true); assert.equal(h.api.zeroReferences(), false);
  h.advanceTo(100); value.publication_sequence++; receive(JSON.stringify(value) + "\n");
  assert.match(h.get("odometry-status").textContent, /edad <1 s/);
  value.publication_sequence++;
  const auxiliary = JSON.parse(JSON.stringify(value)); delete auxiliary.snapshot.lines; delete auxiliary.snapshot.manual;
  auxiliary.snapshot.waiting_for_stm32 = true; receive(JSON.stringify(auxiliary) + "\n");
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  value.publication_sequence++; value.snapshot.sequence++; value.snapshot.lines[1] = "control malformed";
  receive(JSON.stringify(value) + "\n"); assert.equal(h.get("odometry-speed").textContent, "—");
  value.publication_sequence++; value.snapshot.sequence++; value.snapshot.lines = wheelLines(1100);
  receive(JSON.stringify(value) + "\n"); assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  value.receiver_session = 100; receive(JSON.stringify(value) + "\n");
  assert.equal(h.get("odometry-speed").textContent, "—");
});

test("Reset preserves derived speed age while mode changes clear its history", () => {
  const h = harness({ waypoint: zeroWaypoint() }); h.api.setMode("serial");
  h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
  assert.equal(h.api.zeroReferences(), true);
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  h.advanceTo(600); h.api.renderOdometry(); assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  wheelLines().forEach(h.api.consume); assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  wheelLines(1100).forEach(h.api.consume); h.advanceTo(1200); h.api.renderOdometry();
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  h.api.setMode("idle"); assert.equal(h.get("odometry-speed").textContent, "—");
  h.api.setMode("serial"); assert.equal(h.get("odometry-speed").textContent, "—");
});

test("P1, shared IMU heading and speed hold for five source-aged seconds, then erase without duplicate revival", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation }); h.api.setMode("serial");
  const p1 = readFileSync(new URL("./fixtures/navigation_wire.txt", import.meta.url), "utf8").split(/\r?\n/)[0];
  const i1 = imuFrame({ yaw_mdeg: 45000 });
  h.api.consume(p1); h.api.consume(i1); wheelLines().forEach(h.api.consume);
  h.advanceTo(500); h.api.renderCurrentSensors();
  assert.equal(navigation.currentPose(500), null);
  assert.equal(h.get("odometry-heading").textContent, h.get("imu-heading-error").textContent);
  assert.equal(h.get("odometry-heading").textContent, "+45°");
  assert.equal(h.get("odometry-car").style.transform, "rotate(45deg)");
  assert.doesNotMatch(h.get("odometry-status").textContent, /vencid/);
  assert.match(h.get("sensor-status").textContent, /edad <1 s/);
  assert.equal(h.get("zero-reference").disabled, true);
  h.advanceTo(4984); h.api.renderCurrentSensors();
  assert.equal(h.get("odometry-heading").textContent, "+45°");
  assert.match(h.get("sensor-status").textContent, /edad 4 s/);
  h.advanceTo(4985); h.api.renderCurrentSensors(); // I1 includes its 15 ms source age.
  assert.equal(h.get("odometry-heading").textContent, "—");
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.equal(h.get("odometry-car").hidden, true);
  assert.match(h.get("sensor-status").textContent, /Sin actualización/);
  h.advanceTo(4999); h.api.renderCurrentSensors();
  assert.equal(h.get("odometry-x").textContent, "1.50 m");
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  h.advanceTo(5000); h.api.renderCurrentSensors();
  assert.equal(h.get("odometry-x").textContent, "—");
  assert.equal(h.get("odometry-speed").textContent, "—");
  h.api.consume(p1); h.api.consume(i1); wheelLines().forEach(h.api.consume); h.api.renderCurrentSensors();
  for (const id of ["odometry-x", "odometry-y", "odometry-heading", "odometry-speed", "imu-heading-error"]) assert.equal(h.get(id).textContent, "—");
});

test("fresh wheels arriving before P1 keep speed history, while a later stale epoch change discards it", () => {
  const navigation = new NavigationRecorder(), h = harness({ navigation }); h.api.setMode("serial");
  wheelLines().forEach(h.api.consume);
  const pose = { boot_id: 91, frame_seq: 1, seq: 10, time_ms: 1000, valid: 1,
    x_mm: 1500, y_mm: -2000, heading_mdeg: 90000, wheel_diameter_um: 68000, track_um: 200000 };
  h.api.connectEsp32();
  // Re-prime in the new source mode, still with control before first P1.
  wheelLines(1100).forEach(h.api.consume);
  h.captures.wireless.onNavigation({ pose, pose_age_ms: 0, events: [] }, 0);
  h.advanceTo(600); h.api.renderOdometry();
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  h.captures.wireless.onNavigation({ pose: { ...pose, frame_seq: 2, seq: 11, time_ms: 1200 }, pose_age_ms: 0, events: [] }, 0);
  assert.equal(h.get("odometry-speed").textContent, "—");
});

test("ESP-NOW last-state caption keeps source ACK age while delivery age still applies to freshness", () => {
  const h = harness(); h.api.setMode("serial"); const receive = h.api.createSerialReceiver();
  const value = { bridge: "espnow", receiver_session: 99, publication_sequence: 1, transport_age_ms: 350,
    snapshot: { schema: 1, session: 42, sequence: 7, age_ms: 100, lines: wheelLines(),
      manual: { connected: false, ble_guard: true, permission: 0, stm_state: 0, faults: 0, valid: 15, reason: 1, ack_age: 194 } } };
  receive(JSON.stringify(value) + "\n");
  assert.match(h.get("status").textContent, /último estado recibido/);
  assert.doesNotMatch(h.get("status").textContent, /sin respuesta reciente del STM32/);
  assert.equal(h.api.getRawState().diagnosticTelemetryAt, -450);
  value.publication_sequence++; value.snapshot.manual.ack_age = 401;
  receive(JSON.stringify(value) + "\n");
  assert.match(h.get("status").textContent, /sin respuesta reciente del STM32/);
  h.advanceTo(600); assert.match(h.get("status").textContent, /sin datos recientes del carrito/);
});

test("local Reset rebuilds zeroed IMU history with its original age and expiry", () => {
  const h = harness({ waypoint: zeroWaypoint() }); h.api.setMode("serial");
  const wire = imuFrame(); h.api.consume(wire); wheelLines().forEach(h.api.consume);
  assert.equal(h.api.zeroReferences(), true);
  assert.equal(h.get("imu-heading-error").textContent, "0°");
  h.advanceTo(600); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "0°");
  h.api.consume(wire); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "0°");
  assert.equal(h.api.zeroReferences(), true);
  h.advanceTo(4985); h.api.renderCurrentSensors();
  assert.equal(h.get("imu-heading-error").textContent, "—");
});

test("Reset shares map view coordinates with vehicle odometry while preserving raw P1, routes and IMU sign", () => {
  const waypoint = zeroWaypoint(), canonicalRoute = { points: [{ x: 1.5, y: -2 }, { x: 1.5, y: -1 }] };
  waypoint.route = canonicalRoute;
  const rawRoute = JSON.stringify(canonicalRoute), originalPose = { ...waypoint.pose };
  const h = harness({ waypoint }); h.api.setMode("serial");
  h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
  assert.equal(h.get("odometry-x").textContent, "1.50 m");
  assert.equal(h.api.zeroReferences(), true);
  assert.equal(waypoint.zeroed, true);
  assert.equal(h.get("odometry-x").textContent, "0.00 m");
  assert.equal(h.get("odometry-y").textContent, "0.00 m");
  assert.equal(h.get("odometry-heading").textContent, "0°");
  assert.equal(h.get("odometry-speed").textContent, "0.36 m/s");
  assert.deepEqual(waypoint.pose, originalPose); assert.equal(JSON.stringify(canonicalRoute), rawRoute);
  h.clock.now = 200;
  Object.assign(waypoint.pose, { seq: 11, time_ms: 1200, y_mm: -1000, heading_mdeg: 180000 });
  h.api.consume(imuFrame({ seq: 11, time_ms: 1200, yaw_mdeg: 120000 }));
  wheelLines(1200, -2264).forEach(h.api.consume);
  assert.equal(h.get("odometry-x").textContent, "1.00 m");
  assert.equal(h.get("odometry-y").textContent, "0.00 m");
  assert.equal(h.get("odometry-heading").textContent, "+30°");
  assert.equal(h.get("imu-heading-error").textContent, "+30°");
  assert.equal(JSON.stringify(canonicalRoute), rawRoute);
  waypoint.pose.frame_seq = 2; h.api.consume("@P1,invalid"); h.api.renderOdometry();
  assert.equal(waypoint.zeroed, false);
  assert.equal(h.get("odometry-x").textContent, "1.50 m");
  assert.equal(h.get("odometry-y").textContent, "-1.00 m");
  assert.equal(JSON.stringify(canonicalRoute), rawRoute);
});

test("one local zero preserves raw wheel data, RPM, gains and freshness while repeated zeros use the current raw baseline", () => {
  const waypoint = zeroWaypoint(), h = harness({ waypoint }); h.api.setMode("serial");
  h.api.consume(imuFrame()); wheelLines().forEach(h.api.consume);
  const raw = h.api.getRawState(), pid = h.captures.pid;
  assert.equal(h.get("zero-reference").disabled, false);
  assert.equal(h.api.zeroReferences(), true);
  assert.equal(waypoint.zeroed, true);
  assert.equal(h.get("lf-counts").textContent, "0");
  assert.equal(h.get("lf-turns").textContent, "0.00");
  assert.equal(h.get("imu-heading-error").textContent, "0°");
  assert.equal(h.get("lf-rpm").textContent, "100.00");
  assert.equal(h.captures.pid, pid);
  assert.deepEqual(h.api.getRawState(), raw);
  h.clock.now = 200;
  h.api.consume(imuFrame({ seq: 11, time_ms: 1200, yaw_mdeg: 120000 }));
  wheelLines(1200, -2264).forEach(h.api.consume);
  assert.equal(h.get("lf-counts").textContent, "-1,132");
  assert.equal(h.get("lf-turns").textContent, "1.00");
  assert.equal(h.get("imu-heading-error").textContent, "+30°");
  assert.equal(h.api.zeroReferences(), true);
  assert.equal(h.get("lf-counts").textContent, "0");
  h.clock.now = 400;
  h.api.consume(imuFrame({ seq: 12, time_ms: 1400, yaw_mdeg: 130000 }));
  wheelLines(1400, -3396).forEach(h.api.consume);
  assert.equal(h.get("lf-turns").textContent, "1.00");
  assert.equal(h.get("imu-heading-error").textContent, "+10°");
});

test("missing, stale or mismatched sources and a rejected map zero leave every local reference unchanged", () => {
  const waypoint = zeroWaypoint(), h = harness({ waypoint });
  assert.equal(h.api.zeroReferences(), false);
  h.api.setMode("demo"); assert.equal(h.api.zeroReferences(), false);
  h.api.setMode("serial"); wheelLines().forEach(h.api.consume);
  assert.equal(h.api.zeroReferences(), false);
  h.api.consume(imuFrame()); waypoint.allowed = false;
  assert.equal(h.api.zeroReferences(), false); assert.equal(waypoint.calls, 0);
  waypoint.allowed = true; waypoint.commitAllowed = false;
  assert.equal(h.api.zeroReferences(), false);
  assert.match(h.get("imu-heading-error").textContent, /90/);
  assert.equal(h.get("lf-counts").textContent, "-1,132");
  waypoint.commitAllowed = true; waypoint.pose.boot_id = 92;
  assert.equal(h.api.zeroReferences(), false);
  waypoint.pose.boot_id = 91;
  h.advanceTo(5000); h.api.updateZeroReferenceButton();
  assert.equal(h.get("zero-reference").disabled, true);
  assert.equal(h.api.zeroReferences(), false);
  assert.equal(waypoint.zeroed, false);
});

test("transient wheel waiting preserves offsets, but metadata/source epochs and explicit disconnect clear them", () => {
  const waypoint = zeroWaypoint(), h = harness({ waypoint }); h.api.connectEsp32();
  const callbacks = h.captures.wireless, snapshot = time => ({ lines: wheelLines(time),
    manual: { connected: false, ble_guard: false, permission: 0, stm_state: 0, faults: 0, ack_age: 10 } });
  callbacks.onImu({ wire: imuFrame(), age_ms: 42 }, 0);
  callbacks.onSnapshot(snapshot(1000), false);
  assert.equal(h.api.zeroReferences(), true);
  callbacks.onWaiting("Esperando ruedas");
  assert.equal(h.get("imu-heading-error").textContent, "0°");
  h.clock.now = 200;
  callbacks.onImu({ wire: imuFrame({ seq: 11, time_ms: 1200, yaw_mdeg: 100000 }), age_ms: 42 }, 0);
  const next = snapshot(1200); next.lines = wheelLines(1200, -2264);
  callbacks.onSnapshot(next, false);
  assert.equal(h.get("lf-turns").textContent, "1.00");
  assert.equal(h.get("imu-heading-error").textContent, "+10°");
  const changed = snapshot(1400); changed.lines[1] = changed.lines[1].replace("sign=-1,1,-1,1", "sign=1,1,-1,1");
  callbacks.onSnapshot(changed, false);
  assert.equal(waypoint.zeroed, false);
  assert.match(h.get("imu-heading-error").textContent, /100/);
  assert.equal(h.get("lf-counts").textContent, "-1,132");
  h.api.setMode("idle");
  assert.equal(h.get("imu-heading-error").textContent, "—");
  assert.equal(h.get("zero-reference").disabled, true);
});

test("explicit I1 boot zero clears all local references while a transient null envelope preserves them", () => {
  const waypoint = zeroWaypoint(), h = harness({ waypoint }); h.api.connectEsp32();
  const callbacks = h.captures.wireless;
  callbacks.onImu({ wire: imuFrame(), age_ms: 42 }, 0);
  callbacks.onSnapshot({ lines: wheelLines(), manual: { connected: false, ble_guard: false,
    permission: 0, stm_state: 0, faults: 0, ack_age: 10 } }, false);
  assert.equal(h.api.zeroReferences(), true);
  callbacks.onImu(null, 0);
  assert.equal(waypoint.zeroed, true);
  assert.equal(h.get("lf-counts").textContent, "0");
  callbacks.onImu({ wire: imuFrame({ seq: 11, time_ms: 1010 }), age_ms: 42 }, 0);
  assert.equal(h.get("imu-heading-error").textContent, "0°");
  callbacks.onImu({ wire: imuFrame({ boot_id: 0, origin_seq: 0, seq: 12,
    time_ms: 1020, flags: 15, yaw_mdeg: 0 }), age_ms: 42 }, 0);
  assert.equal(waypoint.zeroed, false);
  assert.equal(h.get("lf-counts").textContent, "-1,132");
  assert.equal(h.get("imu-heading-error").textContent, "—");
  callbacks.onImu({ wire: imuFrame({ seq: 13, time_ms: 1030, yaw_mdeg: 100000 }), age_ms: 42 }, 0);
  assert.match(h.get("imu-heading-error").textContent, /100/);
  assert.equal(h.get("lf-counts").textContent, "-1,132");
});
