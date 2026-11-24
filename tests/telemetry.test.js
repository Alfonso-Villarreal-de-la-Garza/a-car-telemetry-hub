import assert from "node:assert/strict";
import test from "node:test";
import { parsePidFrame, parseControlFrame, lineReader } from "../public/telemetry.js";

function bits(value) {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, value, true);
  return view.getUint32(0, true);
}

const gains = value => Array(4).fill(bits(value)).join(",");
const pid = `pid t=1234 ref_milli=100000,0,-30000,0 ramp_milli=80000,0,-20000,0 kp_bits=${gains(0.002)} ki_bits=${gains(0)} kd_bits=${gains(1e-7)}`;
const control = "control state=2 faults=0 drivers=0 valid=15 rpm_milli=80000,0,-25000,0 duty_milli=200,0,100,0 cpr_milli=1132100,1132100,1132100,1132100 sign=1,1,-1,1";
const groupedPid = `${pid.replace("100000,0,-30000,0", "100000,0,-30000,-30000")
  .replace("80000,0,-20000,0", "80000,0,-20000,-20000")} groups=0,1,2,2 feedback_milli=80000,0,-27000,-27000 feedback_valid=15`;

test("PID preserves tiny derivative gains and signed references", () => {
  const frame = parsePidFrame(pid);
  assert.equal(frame.time, 1234);
  assert.equal(frame.readings.lf.reference, 100);
  assert.equal(frame.readings.lb.ramped, -20);
  assert.ok(Math.abs(frame.readings.lf.kd - 1e-7) < 1e-14);
  assert.equal(frame.readings.lf.ki, 0);
  assert.equal(frame.readings.lf.reference - parseControlFrame(control).readings.lf.rpm, 20);
});

test("PID rejects invalid gain bits and malformed arrays", () => {
  assert.equal(parsePidFrame(pid.replace(gains(1e-7), gains(NaN))), null);
  assert.equal(parsePidFrame(pid.replace("100000,0,-30000,0", "100000,0,-30000")), null);
  assert.equal(parsePidFrame(pid.replace("t=1234", "t=4294967296")), null);
});

test("Grouped PID carries the explicit rear feedback while preserving legacy frames", () => {
  const frame = parsePidFrame(groupedPid);
  assert.deepEqual(frame.groups, [0, 1, 2, 2]);
  assert.equal(frame.readings.lf.feedback, 80);
  assert.equal(frame.readings.lb.feedback, -27);
  assert.equal(frame.readings.rb.feedback, -27);
  assert.equal(frame.readings.lb.feedbackValid, true);
  assert.equal(frame.readings.lb.reference - frame.readings.lb.feedback, -3);
  assert.equal(parseControlFrame(control).readings.lb.rpm, -25);
  assert.equal("groups" in parsePidFrame(pid), false);
  assert.equal("feedback" in parsePidFrame(pid).readings.lb, false);
});

test("Grouped PID requires both rear encoders to validate their shared feedback", () => {
  const invalidRear = parsePidFrame(groupedPid.replace("feedback_valid=15", "feedback_valid=3"));
  assert.equal(invalidRear.readings.lf.feedbackValid, true);
  assert.equal(invalidRear.readings.lb.feedbackValid, false);
  assert.equal(invalidRear.readings.rb.feedbackValid, false);
  assert.equal(invalidRear.readings.lb.feedback, null);
  assert.equal(parsePidFrame(groupedPid.replace("feedback_valid=15", "feedback_valid=7")), null);
  assert.equal(parsePidFrame(groupedPid.replace("feedback_valid=15", "feedback_valid=11")), null);
});

test("Grouped PID rejects unsupported groups, invalid feedback and partial metadata", () => {
  assert.equal(parsePidFrame(groupedPid.replace("groups=0,1,2,2", "groups=0,1,2,3")), null);
  assert.equal(parsePidFrame(groupedPid.replace("100000,0,-30000,-30000", "100000,0,-30000,0")), null);
  assert.equal(parsePidFrame(groupedPid.replace("80000,0,-20000,-20000", "80000,0,-20000,0")), null);
  assert.equal(parsePidFrame(groupedPid.replace(`kd_bits=${gains(1e-7)}`,
    `kd_bits=${bits(1e-7)},${bits(1e-7)},${bits(1e-7)},0`)), null);
  assert.equal(parsePidFrame(groupedPid.replace("feedback_valid=15", "feedback_valid=16")), null);
  assert.equal(parsePidFrame(groupedPid.replace("80000,0,-27000,-27000", "2147483648,0,-27000,-27000")), null);
  assert.equal(parsePidFrame(groupedPid.replace("80000,0,-27000,-27000", "80000,0,NaN,NaN")), null);
  assert.equal(parsePidFrame(groupedPid.replace("80000,0,-27000,-27000", "80000,0,-27000,-26000")), null);
  assert.equal(parsePidFrame(groupedPid.replace("80000,0,-27000,-27000", "80000,0,-27000")), null);
  assert.equal(parsePidFrame(`${pid} groups=0,1,2,2`), null);
  assert.equal(parsePidFrame(`${pid} feedback_valid=15`), null);
});

test("Serial fragmentation preserves legacy, control and PID boundaries", () => {
  const lines = [];
  const accept = lineReader(line => lines.push(line.trim()));
  const input = `${control}\r\n${pid}\r\n${groupedPid}\r\n`;
  for (let index = 0; index < input.length; index += 7) accept(input.slice(index, index + 7));
  assert.equal(parseControlFrame(lines[0]).readings.lf.rpm, 80);
  assert.equal(parsePidFrame(lines[1]).readings.lb.reference, -30);
  assert.equal(parsePidFrame(lines[2]).readings.lb.feedback, -27);
});

test("Serial lines normalize CRLF only at a completed boundary across fragmented chunks", () => {
  const lines = [], accept = lineReader(line => lines.push(line));
  accept("in\rside\r");
  assert.deepEqual(lines, []);
  accept("\nLF\nbare\r");
  assert.deepEqual(lines, ["in\rside", "LF"]);
  accept("x\n\r\n");
  assert.deepEqual(lines, ["in\rside", "LF", "bare\rx", ""]);
});

test("Serial CRLF normalization preserves the input bound and recovers after oversized records", () => {
  const lines = [], accept = lineReader(line => lines.push(line));
  accept("a".repeat(511) + "\r"); accept("\n");
  accept("b".repeat(512) + "\r\n");
  accept("c".repeat(513)); accept("continued\r\nnav_link dropped=2\r"); accept("\n");
  assert.deepEqual(lines, ["a".repeat(511), "nav_link dropped=2"]);
});
