import assert from "node:assert/strict";
import test from "node:test";
import { parseWirelessSnapshot, WirelessSnapshotTracker, wirelessManualCaption } from "../public/wireless.js";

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
