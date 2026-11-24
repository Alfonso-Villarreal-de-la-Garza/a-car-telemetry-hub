import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as telemetry from "../public/telemetry.js";
import * as diagnostics from "../public/diagnostics.js";
import { directWifiUrl, wirelessManualCaption } from "../public/wireless.js";
import { NavigationRecorder } from "../public/navigation.js";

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
function harness({ navigation = null } = {}) {
  const elements = new Map();
  const captures = { blob: null, wireless: null, stops: 0, navigation: [] };
  const clock = { now: 0 };
  class Element {
    textContent = ""; value = ""; disabled = false; hidden = false; open = false;
    dataset = {}; attributes = {}; handlers = new Map(); children = [];
    style = { setProperty() {} }; classList = { toggle() {} };
    addEventListener(name, callback) {
      if (!this.handlers.has(name)) this.handlers.set(name, []);
      this.handlers.get(name).push(callback);
    }
    click() { if (this.disabled) return; return this.handlers.get("click")?.at(-1)?.({}); }
    setAttribute(name, value) { this.attributes[name] = value; }
    toggleAttribute(name, enabled) { this.attributes[name] = enabled; }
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
  const setTimer = callback => { const id = nextTimer++; timers.set(id, callback); return id; };
  const dependencies = {
    ...telemetry, ...diagnostics, directWifiUrl, wirelessManualCaption,
    mountPidView() {}, updatePidView() {}, clearPidView() {},
    mountWaypointEditor() {
      const forward = navigation && {
        onSourceDisconnect: () => navigation.disconnect(),
        acceptPose: (value, age = 0, options = {}) => navigation.acceptPose(value, clock.now, age, options.source || "usb"),
        acceptCapture: value => navigation.acceptCapture(value, clock.now),
        acceptDrops: value => navigation.acceptDrops(value),
        acceptNavigation: (value, options = {}) => navigation.acceptNavigation(value, clock.now, options),
      };
      return Object.fromEntries(["onSourceDisconnect", "acceptPose", "acceptCapture", "acceptDrops", "acceptNavigation"]
        .map(name => [name, (...args) => { captures.navigation.push({ name, args }); return forward?.[name](...args); }]));
    },
    startWirelessTelemetry(options) { captures.wireless = options; return { stop() { captures.stops++; } }; },
    document, window: { addEventListener() {}, open() { throw new Error("unexpected external navigation"); } },
    location: { hash: "", hostname: "192.168.4.1", protocol: "http:", search: "" }, navigator: {},
    performance: { now: () => clock.now },
    setTimeout: setTimer, setInterval: setTimer,
    clearTimeout: id => timers.delete(id), clearInterval: id => timers.delete(id),
    URL: { createObjectURL(blob) { captures.blob = blob; return "blob:offline-evidence"; }, revokeObjectURL() {} },
    Blob,
  };
  const executable = source.replace(/^import [^\n]+\r?\n/gm, "") +
    "\nreturn { consume, setMode, clearReadings, connectEsp32, renderDiagnostics };";
  const api = new Function(...Object.keys(dependencies), executable)(...Object.values(dependencies));
  return { api, clock, captures, get: id => document.getElementById(id) };
}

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
  assert.equal(h.get("telemetry-view").hidden, false);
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
  assert.equal(navigation.tick(480), true);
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
