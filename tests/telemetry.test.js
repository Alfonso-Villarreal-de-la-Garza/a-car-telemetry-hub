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

test("Serial fragmentation preserves legacy, control and PID boundaries", () => {
  const lines = [];
  const accept = lineReader(line => lines.push(line.trim()));
  const input = `${control}\r\n${pid}\r\n`;
  for (let index = 0; index < input.length; index += 7) accept(input.slice(index, index + 7));
  assert.equal(parseControlFrame(lines[0]).readings.lf.rpm, 80);
  assert.equal(parsePidFrame(lines[1]).readings.lb.reference, -30);
});
