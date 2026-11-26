export const channels = ["lf", "rf", "lb", "rb"];
export const countsPerTurn = 1132.1;

export function parsePidFrame(line) {
  const match = /^pid t=(\d+) ref_milli=(-?\d+(?:,-?\d+){3}) ramp_milli=(-?\d+(?:,-?\d+){3}) kp_bits=(\d+(?:,\d+){3}) ki_bits=(\d+(?:,\d+){3}) kd_bits=(\d+(?:,\d+){3})(?: groups=(\d+(?:,\d+){3}) feedback_milli=(-?\d+(?:,-?\d+){3}) feedback_valid=(\d+))?$/.exec(line.trim());
  if (!match) return null;
  const time = Number(match[1]);
  if (!Number.isInteger(time) || time > 0xffffffff) return null;
  const [reference, ramped, kp, ki, kd] = match.slice(2, 7).map(group => group.split(",").map(Number));
  const signed = value => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
  const unsigned = value => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
  if (!reference.every(signed) || !ramped.every(signed) ||
      ![kp, ki, kd].every(group => group.every(unsigned))) return null;
  const decode = bits => {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, bits, true);
    return view.getFloat32(0, true);
  };
  const gains = [kp, ki, kd].map(group => group.map(decode));
  if (!gains.every(group => group.every(value => Number.isFinite(value) && value >= 0))) return null;
  const frame = { time, readings: Object.fromEntries(channels.map((channel, index) => [
    channel, { reference: reference[index] / 1000, ramped: ramped[index] / 1000,
      kp: gains[0][index], ki: gains[1][index], kd: gains[2][index] },
  ])) };
  if (match[7] !== undefined) {
    const groups = match[7].split(",").map(Number);
    const feedback = match[8].split(",").map(Number);
    const valid = Number(match[9]);
    const rearValidity = valid & 12;
    if (!groups.every((group, index) => group === [0, 1, 2, 2][index]) ||
        ![reference, ramped, kp, ki, kd].every(values => values[2] === values[3]) ||
        !feedback.every(signed) || feedback[2] !== feedback[3] ||
        !unsigned(valid) || valid > 15 || (rearValidity !== 0 && rearValidity !== 12)) return null;
    frame.groups = groups;
    for (const [index, channel] of channels.entries()) {
      const feedbackValid = (valid & (1 << index)) !== 0;
      Object.assign(frame.readings[channel], {
        feedback: feedbackValid ? feedback[index] / 1000 : null,
        feedbackValid,
      });
    }
  }
  return frame;
}

export function parseControlFrame(line) {
  const match = /^control state=(\d+) faults=(\d+) drivers=(\d+) valid=(\d+) rpm_milli=(-?\d+(?:,-?\d+){3}) duty_milli=(\d+(?:,\d+){3}) cpr_milli=(\d+(?:,\d+){3}) sign=(-?\d+(?:,-?\d+){3})$/.exec(line.trim());
  if (!match) return null;
  const [state, faults, drivers, valid] = match.slice(1, 5).map(Number);
  const [rpmMilli, dutyMilli, cprMilli, signs] = match.slice(5).map((group) => group.split(",").map(Number));
  const unsigned = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
  if (![state, faults, drivers, valid].every(unsigned) || state > 3 || drivers > 15 || valid > 15 ||
      !rpmMilli.every((value) => Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) ||
      !dutyMilli.every((value) => unsigned(value) && value <= 1000) ||
      !cprMilli.every((value) => unsigned(value) && value >= 1000 && value <= 1000000000) ||
      !signs.every((value) => value === 1 || value === -1)) return null;
  const readings = Object.fromEntries(channels.map((channel, index) => [
    channel,
    {
      rpm: (valid & (1 << index)) !== 0 && cprMilli[index] > 0 ? rpmMilli[index] / 1000 : null,
      countsPerTurn: cprMilli[index] / 1000,
      sign: signs[index],
      dutyMilli: dutyMilli[index],
    },
  ]));
  return { state, faults, drivers, valid, readings };
}

export function parseSensorFrame(line) {
  const match = /^sensor t=(\d+) (?:yaw=(na|[+-]?\d+(?:\.\d+)?)|x=(?:na|-?\d+(?:\.\d+)?) y=(?:na|-?\d+(?:\.\d+)?)) front=(na|noecho|\d+(?:\.\d+)?)$/.exec(line.trim());
  if (!match || Number(match[1]) > 0xffffffff) return null;
  const yaw = !match[2] || match[2] === "na" ? null : Number(match[2]);
  const front = match[3] === "na" || match[3] === "noecho" ? match[3] : Number(match[3]);
  if ((yaw !== null && !Number.isFinite(yaw)) ||
      (typeof front === "number" && (!Number.isFinite(front) || front <= 0))) return null;
  const headingError = yaw === null ? null : ((yaw % 360 + 540) % 360) - 180;
  return { headingError, front };
}

export function parseFrame(line) {
  const prefix = /^(?:t=(\d+) )?(.*)$/.exec(line.trim());
  if (!prefix) return null;
  const time = prefix[1] === undefined ? null : Number(prefix[1]);
  if (time !== null && time > 0xffffffff) return null;

  const groups = prefix[2].split(" | ");
  if (groups.length !== channels.length) return null;
  const readings = {};
  for (const [index, channel] of channels.entries()) {
    const match = /^(LF|RF|LB|RB)=(-?\d+) A\/B=([01])\/([01]) err=(\d+)$/.exec(groups[index]);
    if (!match || match[1].toLowerCase() !== channel) return null;
    const counts = Number(match[2]);
    const errors = Number(match[5]);
    if (!Number.isSafeInteger(counts) || errors > 0xffffffff) return null;
    readings[channel] = { counts, ab: `${match[3]}/${match[4]}`, errors };
  }
  return { time, readings };
}

export function rpmBetween(previous, current, channel) {
  if (!previous || previous.time === null || current.time === null) return null;
  const elapsed = (current.time - previous.time) >>> 0;
  const before = previous.readings[channel];
  const after = current.readings[channel];
  if (elapsed === 0 || elapsed > 5000 || after.errors !== before.errors) return null;
  return (after.counts - before.counts) * 60000 / (countsPerTurn * elapsed);
}

export function lineReader(onLine, { maxLineBytes = 512 } = {}) {
  if (typeof onLine !== "function" || !Number.isInteger(maxLineBytes) || maxLineBytes < 1 || maxLineBytes > 65536)
    throw new TypeError("Invalid serial line reader bounds");
  const encoder = new TextEncoder();
  let pending = "";
  let discard = false;
  return (text) => {
    let offset = 0;
    while (offset < text.length) {
      const end = text.indexOf("\n", offset);
      const fragment = text.slice(offset, end < 0 ? text.length : end);
      if (!discard) {
        if (pending.length + fragment.length > maxLineBytes) discard = true;
        else {
          const candidate = pending + fragment;
          if (encoder.encode(candidate).length > maxLineBytes) discard = true;
          else pending = candidate;
        }
      }
      if (discard) pending = "";
      if (end < 0) break;
      if (!discard) onLine(pending.endsWith("\r") ? pending.slice(0, -1) : pending);
      pending = ""; discard = false; offset = end + 1;
    }
  };
}
