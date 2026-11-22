import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseWirelessSnapshot, WirelessSnapshotTracker, wirelessMaxAgeMs } from "../public/wireless.js";
import { channels, parseControlFrame, parsePidFrame } from "../public/telemetry.js";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const minimumFreshSamples = 10;
const minimumObservationMs = 5000;
const newerDelta = (next, previous) => (next - previous) >>> 0;

export function telemetryUrl(input = "http://192.168.4.1") {
  const url = new URL(input);
  const parts = url.hostname.split(".").map(Number);
  const ipv4 = /^\d+\.\d+\.\d+\.\d+$/.test(url.hostname) &&
    parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255);
  const privateAddress = ipv4 && (parts[0] === 10 || parts[0] === 127 ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
    (parts[0] === 192 && parts[1] === 168));
  if (url.protocol !== "http:" || url.username || url.password || url.search || url.hash ||
      !["/", "/api/telemetry"].includes(url.pathname) ||
      (!privateAddress && !["localhost", "[::1]"].includes(url.hostname))) {
    throw new Error("Use an HTTP private numeric address or localhost, without credentials, query or fragment.");
  }
  url.pathname = "/api/telemetry";
  return url.href;
}

function range(values) {
  const finite = values.filter(value => Number.isFinite(value));
  return finite.length ? { minimum: Math.min(...finite), maximum: Math.max(...finite) } : null;
}

function unique(values) { return [...new Set(values)]; }

// All verdicts derive from actual HTTP responses; motor movement and faults are observations.
export function summarizeRequests(requests) {
  const tracker = new WirelessSnapshotTracker();
  const parsed = [];
  const fresh = [];
  const outcomes = requests.map(request => {
    if (request.error || request.http_status !== 200) return { index: request.index, kind: "failed" };
    const snapshot = parseWirelessSnapshot(request.body);
    if (snapshot) parsed.push({ snapshot, request });
    const result = tracker.accept(request.body, request.elapsed_ms);
    if (result.kind === "fresh") fresh.push({ snapshot: result.snapshot, request });
    return { index: request.index, kind: result.kind, reason: result.reason ?? null };
  });
  const observationMs = fresh.length > 1
    ? fresh.at(-1).request.elapsed_ms - fresh[0].request.elapsed_ms : 0;
  const observedRateHz = observationMs > 0 ? (fresh.length - 1) * 1000 / observationMs : null;
  const freshGapsMs = fresh.slice(1).map((item, index) => item.request.elapsed_ms - fresh[index].request.elapsed_ms);
  const sessions = unique(parsed.map(item => item.snapshot.session));
  const timestampsProgress = fresh.length > 1 && fresh.slice(1).every((item, index) => {
    const delta = newerDelta(item.snapshot.time, fresh[index].snapshot.time);
    return delta > 0 && delta < 0x80000000;
  });
  const checks = {
    all_requests_successful_and_coherent: requests.length > 0 && parsed.length === requests.length &&
      outcomes.every(outcome => outcome.kind === "fresh" || outcome.kind === "same"),
    all_samples_within_age_limit: parsed.length > 0 && parsed.every(item => item.snapshot.ageMs <= wirelessMaxAgeMs),
    one_esp32_boot_session: sessions.length === 1,
    minimum_fresh_samples: fresh.length >= minimumFreshSamples,
    minimum_five_second_observation: observationMs >= minimumObservationMs,
    stm32_timestamps_progress: timestampsProgress,
    fresh_response_gaps_within_limit: freshGapsMs.length > 0 &&
      freshGapsMs.every(gap => gap <= wirelessMaxAgeMs),
  };
  const controls = parsed.map(item => parseControlFrame(item.snapshot.lines[1]));
  const pids = parsed.map(item => parsePidFrame(item.snapshot.lines[2]));
  const manuals = parsed.map(item => item.snapshot.manual);
  const sourceElapsedMs = fresh.length > 1 ? newerDelta(fresh.at(-1).snapshot.time, fresh[0].snapshot.time) : 0;
  const sourceSequenceDelta = fresh.length > 1
    ? newerDelta(fresh.at(-1).snapshot.sequence, fresh[0].snapshot.sequence) : 0;
  return {
    passed: Object.values(checks).every(Boolean), checks,
    failed_checks: Object.entries(checks).filter(([, passed]) => !passed).map(([name]) => name),
    request_count: requests.length,
    coherent_responses: parsed.length,
    fresh_samples: fresh.length,
    duplicate_samples: outcomes.filter(outcome => outcome.kind === "same").length,
    rejected_samples: outcomes.filter(outcome => outcome.kind === "waiting").length,
    failed_requests: outcomes.filter(outcome => outcome.kind === "failed").length,
    observation_ms: observationMs,
    observed_fresh_rate_hz: observedRateHz,
    fresh_response_gap_ms: range(freshGapsMs),
    source_sequence_delta: sourceSequenceDelta,
    source_elapsed_ms: sourceElapsedMs,
    source_sequence_rate_hz: sourceElapsedMs > 0 ? sourceSequenceDelta * 1000 / sourceElapsedMs : null,
    sample_age_ms: range(parsed.map(item => item.snapshot.ageMs)),
    request_duration_ms: range(requests.map(request => request.duration_ms)),
    esp32_sessions: sessions,
    observed: {
      control_states: unique(controls.map(control => control.state)),
      fault_masks: unique(controls.map(control => control.faults)),
      driver_fault_masks: unique(controls.map(control => control.drivers)),
      encoder_valid_masks: unique(controls.map(control => control.valid)),
      manual_states: unique(manuals.map(manual => manual.stm_state)),
      manual_fault_masks: unique(manuals.map(manual => manual.faults)),
      manual_permissions: unique(manuals.map(manual => manual.permission)),
      xbox_connected: unique(manuals.map(manual => manual.connected)),
      xbox_ble_guard: unique(manuals.map(manual => manual.ble_guard)),
      manual_ack_age_ms: range(manuals.map(manual => manual.ack_age)),
      wheels: Object.fromEntries(channels.map(channel => [channel, {
        rpm: range(controls.map(control => control.readings[channel].rpm)),
        duty_milli: range(controls.map(control => control.readings[channel].dutyMilli)),
        reference_rpm: range(pids.map(pid => pid.readings[channel].reference)),
      }])),
    },
    outcomes,
  };
}

export async function captureWireless({ url, samples = 24, intervalMs = 250, fetchImpl = fetch }) {
  const endpoint = telemetryUrl(url);
  const startedUtc = new Date().toISOString();
  const started = performance.now();
  const requests = [];
  for (let index = 0; index < samples; index++) {
    const attemptStart = performance.now();
    const request = { index, started_utc: new Date().toISOString(), elapsed_ms: 0, duration_ms: 0 };
    try {
      const response = await fetchImpl(endpoint, {
        method: "GET", cache: "no-store", redirect: "error",
        signal: AbortSignal.timeout(2000), headers: { Accept: "application/json" },
      });
      request.http_status = response.status;
      const text = await response.text();
      if (text.length > 16384) throw new Error("Telemetry response exceeds 16 KiB.");
      try { request.body = JSON.parse(text); }
      catch {
        request.raw_text = text;
        throw new Error("Telemetry response is not valid JSON.");
      }
      if (response.status !== 200) request.error = `HTTP ${response.status}`;
    } catch (error) {
      request.error = `${error.name}: ${error.message}`;
    }
    const received = performance.now();
    request.elapsed_ms = received - started;
    request.duration_ms = received - attemptStart;
    requests.push(request);
    if (index + 1 < samples) await delay(Math.max(0, intervalMs - (performance.now() - attemptStart)));
  }
  return {
    schema: 1,
    source: "HTTP GET /api/telemetry responses; no serial access or actuator commands",
    endpoint, started_utc: startedUtc, ended_utc: new Date().toISOString(),
    requested_samples: samples, requested_interval_ms: intervalMs, request_timeout_ms: 2000,
    acceptance: { minimum_fresh_samples: minimumFreshSamples, minimum_observation_ms: minimumObservationMs,
      maximum_age_ms: wirelessMaxAgeMs, maximum_fresh_response_gap_ms: wirelessMaxAgeMs,
      client_and_source_rates_are_diagnostic_only: true },
    commands_sent: [],
    summary: summarizeRequests(requests),
    requests,
  };
}

function fixture(sequence, time, overrides = {}) {
  return {
    schema: 1, session: 42, sequence, age_ms: 20,
    lines: [
      `t=${time} LF=1 A/B=1/0 err=0 | RF=2 A/B=0/1 err=0 | LB=3 A/B=1/1 err=0 | RB=4 A/B=0/0 err=0`,
      "control state=2 faults=1 drivers=2 valid=15 rpm_milli=1000,-2000,3000,-4000 duty_milli=10,20,30,40 cpr_milli=1132100,1132100,1132100,1132100 sign=-1,1,-1,1",
      `pid t=${time} ref_milli=10000,10000,10000,10000 ramp_milli=5000,5000,5000,5000 kp_bits=0,0,0,0 ki_bits=0,0,0,0 kd_bits=0,0,0,0`,
    ],
    manual: { connected: false, ble_guard: false, permission: 0, stm_state: 0,
      faults: 1, valid: 15, reason: 0, ack_age: 99 },
    ...overrides,
  };
}

function selfTest() {
  const request = (index, body) => ({ index, body, http_status: 200, elapsed_ms: index * 250, duration_ms: 10 });
  const live = Array.from({ length: 24 }, (_, index) => request(index, fixture(index, index * 250)));
  assert.equal(summarizeRequests(live).passed, true, "Moving motors, reported faults and absent Xbox are observations, not transport failures.");
  assert.deepEqual(summarizeRequests(live).observed.fault_masks, [1]);
  assert.equal(summarizeRequests(live).observed.wheels.rf.rpm.minimum, -2);
  const duplicates = live.map((row, index) => request(index, fixture(Math.floor(index / 2), Math.floor(index / 2) * 500)));
  assert.equal(summarizeRequests(duplicates).duplicate_samples, 12);
  assert.equal(summarizeRequests(duplicates).passed, true, "Two fresh responses per second remain valid when samples are current and gaps stay below one second.");
  const fast = Array.from({ length: 51 }, (_, index) => ({ ...request(index, fixture(index, index * 100)), elapsed_ms: index * 100 }));
  assert.equal(summarizeRequests(fast).passed, true, "Fast HTTP polling is not a transport failure.");
  const delayed = live.map((row, index) => ({ ...row, elapsed_ms: row.elapsed_ms + (index >= 12 ? 1001 : 0) }));
  assert.equal(summarizeRequests(delayed).checks.fresh_response_gaps_within_limit, false);
  const frozen = live.map((row, index) => request(index, fixture(0, 0)));
  assert.equal(summarizeRequests(frozen).passed, false);
  assert.equal(summarizeRequests(frozen).fresh_samples, 1);
  const stale = live.map((row, index) => index === 12 ? request(index, fixture(index, index * 250, { age_ms: 1001 })) : row);
  assert.equal(summarizeRequests(stale).checks.all_samples_within_age_limit, false);
  const restarted = live.map((row, index) => index >= 12 ? request(index, fixture(index, index * 250, { session: 43 })) : row);
  assert.equal(summarizeRequests(restarted).checks.one_esp32_boot_session, false);
  const partial = structuredClone(live);
  partial[12].body.lines.pop();
  assert.equal(summarizeRequests(partial).passed, false);
  const timestampReset = live.map((row, index) => request(index, fixture(index, (index % 12) * 250)));
  assert.equal(summarizeRequests(timestampReset).checks.stm32_timestamps_progress, false);
  const wrapped = live.map((row, index) => request(index, fixture((0xfffffff0 + index) >>> 0, (0xfffff000 + index * 250) >>> 0)));
  assert.equal(summarizeRequests(wrapped).passed, true);
  assert.equal(telemetryUrl(), "http://192.168.4.1/api/telemetry");
  assert.equal(telemetryUrl("http://localhost:8766"), "http://localhost:8766/api/telemetry");
  for (const unsafe of ["https://192.168.4.1", "http://example.com", "http://8.8.8.8", "http://user:pass@192.168.4.1", "http://192.168.4.1/?token=x"]) {
    assert.throws(() => telemetryUrl(unsafe));
  }
  process.stdout.write("verify-wireless self-test passed (fixtures only; no network requests).\n");
}

async function main(args) {
  if (args.includes("--self-test")) { selfTest(); return; }
  if (args.includes("--help")) {
    process.stdout.write("Usage: node tools/verify-wireless.mjs [http://192.168.4.1] [--samples 24] [--interval-ms 250] [--output file.json]\nRead-only real API verification; default output is ignored build/wireless-verification-<UTC>.json.\n");
    return;
  }
  let url = "http://192.168.4.1";
  let samples = 24;
  let intervalMs = 250;
  let output;
  for (let index = 0; index < args.length; index++) {
    const argument = args[index];
    if (argument === "--samples") samples = Number(args[++index]);
    else if (argument === "--interval-ms") intervalMs = Number(args[++index]);
    else if (argument === "--output") {
      output = args[++index];
      if (!output) throw new Error("--output requires a file path.");
    } else if (!argument.startsWith("-") && url === "http://192.168.4.1") url = argument;
    else throw new Error(`Unknown argument: ${argument}`);
  }
  telemetryUrl(url);
  if (!Number.isInteger(samples) || samples < 10 || samples > 240 ||
      !Number.isInteger(intervalMs) || intervalMs < 50 || intervalMs > 2000 ||
      (samples - 1) * intervalMs < minimumObservationMs) {
    throw new Error("Use 10..240 samples at 50..2000 ms, spanning at least five seconds; defaults are 24 at 250 ms.");
  }
  const report = await captureWireless({ url, samples, intervalMs });
  const outputPath = output ? path.resolve(output) : path.join(projectRoot, "build",
    `wireless-verification-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({ output: outputPath, endpoint: report.endpoint, ...report.summary }, null, 2)}\n`);
  if (!report.summary.passed) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 2;
  });
}
