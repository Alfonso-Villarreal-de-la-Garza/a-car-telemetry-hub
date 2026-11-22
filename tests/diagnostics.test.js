import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { DiagnosticHistory, diagnosticCaption, parseDiagnostic, parseDiagnosticFrame } from "../public/diagnostics.js";
import { lineReader } from "../public/telemetry.js";

const wire = readFileSync(new URL("./fixtures/diagnostic_wire.txt", import.meta.url), "utf8").trimEnd().split(/\r?\n/);
const example = { boot_id: 91, reset_flags: 0x00fe0000, event_seq: 4, present: 1,
  event_ms: 1000, source: 1, manual_reason: 12, faults: 128, drivers: 0,
  bad_feedback: 0, no_response: 12, ref_milli: [330000, 330000, 330000, 330000],
  rpm_milli: [328607, 339208, -5300, 0], duty_milli: [991, 980, 1000, 1000],
  live_drivers: 0, current_valid: 15, recovery_ready: 1 };

// Independent bit-by-bit CRC lets field validation be tested with valid CRCs.
function frame(fields) {
  const payload = fields.join(",");
  let crc = 0xffff;
  for (const byte of Buffer.from(payload, "ascii")) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = ((crc << 1) ^ ((crc & 0x8000) ? 0x1021 : 0)) & 0xffff;
  }
  return `@${payload}*${crc.toString(16).padStart(4, "0")}\n`;
}

const fields = wire[0].slice(1, wire[0].indexOf("*")).split(",");
const changed = (index, value) => frame(fields.map((old, offset) => offset === index ? value : old));

test("D1 accepts actual C-formatted event, empty boot and integer boundary fixtures", () => {
  assert.equal(wire.length, 3);
  assert.deepEqual(parseDiagnosticFrame(wire[0]), example);
  const empty = parseDiagnosticFrame(wire[1] + "\r\n");
  assert.equal(empty.boot_id, 92);
  assert.equal(empty.present, 0);
  assert.equal(empty.current_valid, 15);
  const limits = parseDiagnosticFrame(wire[2]);
  assert.equal(limits.boot_id, 0xffffffff);
  assert.equal(limits.manual_reason, 255);
  assert.deepEqual(limits.ref_milli, [-2147483648, 2147483647, -330000, 330000]);
  assert.deepEqual(limits.duty_milli, [0, 1, 999, 1000]);
  assert.equal(parseDiagnosticFrame(frame(fields)).event_seq, 4);
  assert.deepEqual(parseDiagnostic(JSON.parse(JSON.stringify(example))), example);
});

test("CRC rejects corruption, truncation, injected lines and wrong field counts", () => {
  for (let index = 0; index < wire[0].length; index++) {
    const bad = wire[0].slice(0, index) + String.fromCharCode(wire[0].charCodeAt(index) ^ 1) + wire[0].slice(index + 1);
    assert.equal(parseDiagnosticFrame(bad), null);
  }
  for (let length = 0; length < wire[0].length; length++) assert.equal(parseDiagnosticFrame(wire[0].slice(0, length)), null);
  for (const bad of [wire[0] + "\ncontrol state=0", "x".repeat(320), frame(fields.slice(0, -1)), frame([...fields, "0"])]) {
    assert.equal(parseDiagnosticFrame(bad), null);
  }
  const received = [];
  const accept = lineReader(line => received.push(parseDiagnosticFrame(line)));
  const fragmented = wire.slice(0, 2).join("\r\n") + "\r\n";
  for (let offset = 0; offset < fragmented.length; offset += 7) accept(fragmented.slice(offset, offset + 7));
  assert.equal(received.length, 2);
  assert.equal(received[0].no_response, 12);
  assert.equal(received[1].present, 0);
});

test("unsigned indices reject negative zero and signed limits match the C wire domain", () => {
  for (let index = 1; index < 27; index++) {
    if (index >= 12 && index <= 19) continue;
    assert.equal(parseDiagnosticFrame(changed(index, "-0")), null, `unsigned field ${index}`);
    assert.equal(parseDiagnosticFrame(changed(index, "4294967296")), null, `overflow field ${index}`);
  }
  for (let index = 12; index <= 19; index++) {
    assert.ok(parseDiagnosticFrame(changed(index, "-2147483648")));
    assert.ok(parseDiagnosticFrame(changed(index, "2147483647")));
    assert.equal(parseDiagnosticFrame(changed(index, "-2147483649")), null);
    assert.equal(parseDiagnosticFrame(changed(index, "2147483648")), null);
  }
  for (const [index, value] of [[0, "D2"], [4, "2"], [6, "7"], [7, "256"], [9, "16"], [10, "16"], [11, "16"], [20, "1001"], [24, "16"], [25, "16"], [26, "2"], [3, "+1"], [5, "1.0"]]) {
    assert.equal(parseDiagnosticFrame(changed(index, value)), null);
  }
  assert.equal(parseDiagnostic({ ...example, age_ms: -1 }), null);
  assert.equal(parseDiagnostic({ ...example, age_ms: "0" }), null);
  assert.equal(parseDiagnostic({ ...example, age_ms: 0xffffffff }).age_ms, 0xffffffff);
  assert.equal(parseDiagnostic({ ...example, present: 0 }), null);
  assert.equal(parseDiagnostic({ ...example, source: 0 }), null);
});

test("bounded history updates current observations without rewriting saved event evidence", () => {
  const history = new DiagnosticHistory(2);
  const first = parseDiagnostic(example);
  assert.equal(history.accept(first, "usb", 100), true);
  first.rpm_milli[0] = 999;
  history.current.rpm_milli[0] = 888;
  assert.equal(history.latest().record.rpm_milli[0], 328607);
  assert.equal(history.accept({ ...example, live_drivers: 4, recovery_ready: 0 }, "usb", 200), false);
  assert.equal(history.current.live_drivers, 4);
  assert.equal(history.latest().record.live_drivers, 0);
  const exported = history.export();
  exported[0].rpm_milli[0] = 777;
  history.latest().record.rpm_milli[0] = 666;
  assert.equal(history.latest().record.rpm_milli[0], 328607);
  assert.equal(history.export()[0].observedAt, 100);
  const empty = parseDiagnosticFrame(wire[1]);
  assert.equal(history.accept(empty, "usb", 300), false);
  assert.equal(history.current.boot_id, 92);
  assert.equal(history.latest().record.boot_id, 91);
  history.accept({ ...example, boot_id: 92, event_seq: 0xffffffff }, "wifi", 400);
  history.accept({ ...example, boot_id: 92, event_seq: 0 }, "wifi", 500);
  assert.equal(history.entries.length, 2);
  assert.deepEqual(history.export().map(entry => entry.event_seq), [0, 0xffffffff]);
  assert.equal(history.accept({ malformed: true }, "wifi", 600), false);
  assert.equal(history.current.event_seq, 0);
  assert.equal(new DiagnosticHistory().entries.length, 0); // No persistence across page instances.
});

test("captions never turn saved faults into current fault or recovery authorization", () => {
  assert.equal(diagnosticCaption(example).state, "history");
  assert.match(diagnosticCaption(example).detail, /no autoriza movimiento/);
  assert.equal(diagnosticCaption(example, { faults: 0 }).state, "history");
  assert.equal(diagnosticCaption(example, { faults: 128 }).state, "error");
  assert.match(diagnosticCaption({ ...example, live_drivers: 4 }, { faults: 128 }).detail, /trasera izquierda/);
  assert.match(diagnosticCaption(parseDiagnosticFrame(wire[1])).detail, /arranque anterior/);
});
