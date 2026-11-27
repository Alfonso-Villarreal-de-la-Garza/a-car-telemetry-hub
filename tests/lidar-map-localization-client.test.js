import test from 'node:test';
import assert from 'node:assert/strict';
import { LidarMapLocalizationClient } from '../public/lidar-map-localization-client.js';

function setup() {
  let now = 0, updates = 0;
  const messages = [], worker = { postMessage: message => messages.push(message), terminate() { this.terminated = true; } };
  const client = new LidarMapLocalizationClient({ clock: () => now, onUpdate: () => updates++, workerFactory: () => worker });
  const scan = seq => ({ boot_id: 1, probe: 2, seq, time_ms: seq * 200, distances: Array(180).fill(8000) });
  const pose = { x_m: 1.4, y_m: .55, yaw_deg_ccw: 37 };
  const reply = (job, overrides = {}) => worker.onmessage({ data: { type: 'result', jobId: job.jobId, generation: job.generation,
    asOf: now, snapshot: { state: 'tracking', fresh: true, held: false, mapId: 'a', pose, sensorPose: pose, robotPose: pose,
      scan: job.scan, ageMs: now - job.now + job.ageMs, canRelocalize: true }, ...overrides } });
  return { client, worker, messages, scan, reply, time: value => { now = value; }, updates: () => updates };
}

test('worker scheduling has one active job and replaces pending scans with only the newest', () => {
  const h = setup(); h.client.setMap({ id: 'a' });
  const original = h.scan(1); h.client.acceptScan(original); original.distances[0] = 1;
  h.time(100); h.client.acceptScan(h.scan(2)); h.time(200); h.client.acceptScan(h.scan(3));
  assert.equal(h.messages.filter(x => x.type === 'scan').length, 1);
  const first = h.messages.at(-1); assert.equal(first.scan.distances[0], 8000);
  h.reply(first); assert.equal(h.messages.at(-1).scan.seq, 3);
  assert.equal(h.messages.filter(x => x.type === 'scan').length, 2);
  assert.equal(h.messages.at(-1).ageMs, 0);
});

test('late replies age from original observation, hold for five seconds and cannot be replayed', () => {
  const h = setup(); h.client.setMap({ id: 'a' }); h.client.acceptScan(h.scan(1), 0, { ageMs: 100 });
  const job = h.messages.at(-1); h.time(250); h.reply(job);
  assert.equal(h.client.view().ageMs, 350); assert.equal(h.client.view().fresh, true);
  h.time(400); assert.equal(h.client.view().state, 'stale'); assert.equal(h.client.view().held, true);
  h.time(4800); h.reply(job); assert.equal(h.client.view().ageMs, 4900);
  h.time(4900); assert.equal(h.client.view().pose, null); assert.equal(h.client.view().scan, null);
  assert.equal(h.updates(), 1);
});

test('old-map result cannot publish after map replacement, but releases the worker for the new map', () => {
  const h = setup(); h.client.setMap({ id: 'a' }); h.client.acceptScan(h.scan(1)); const old = h.messages.at(-1);
  h.time(100); h.client.setMap({ id: 'b' }); h.client.acceptScan(h.scan(2)); h.reply(old);
  assert.equal(h.client.view().mapId, 'b'); assert.equal(h.client.view().pose, null); assert.equal(h.updates(), 0);
  assert.equal(h.messages.at(-1).scan.seq, 2); assert.notEqual(h.messages.at(-1).generation, old.generation);
});

test('expired pending data is dropped and clearing the source invalidates an in-flight pose', () => {
  const h = setup(); h.client.setMap({ id: 'a' }); h.client.acceptScan(h.scan(1)); const old = h.messages.at(-1);
  h.time(100); h.client.acceptScan(h.scan(2)); h.time(700); h.reply(old);
  assert.equal(h.messages.filter(x => x.type === 'scan').length, 1);
  h.client.clearConnection(); assert.equal(h.client.view().pose, null); h.reply(old); assert.equal(h.client.view().pose, null);
});

test('worker failure stays unavailable across map commands and terminates its worker', async () => {
  const h = setup(); h.worker.onerror(); h.client.setMap({ id: 'a' }); h.client.requestRelocalization();
  await Promise.resolve(); assert.equal(h.worker.terminated, true); assert.equal(h.client.view().state, 'unavailable');
  assert.equal(h.client.view().canRelocalize, false); assert.equal(h.client.acceptScan(h.scan(1)).kind, 'invalid');
});

test('constructor failure notifies asynchronously and destruction prevents late callbacks or messages', async () => {
  let ready = false, updates = 0;
  const client = new LidarMapLocalizationClient({ workerFactory: () => { throw Error('unsupported'); }, onUpdate: () => { assert.equal(ready, true); updates++; } });
  ready = true; assert.equal(updates, 0); await Promise.resolve(); assert.equal(updates, 1);
  const h = setup(); h.client.setMap({ id: 'a' }); h.client.acceptScan(h.scan(1)); const old = h.messages.at(-1);
  h.client.destroy(); h.reply(old); h.client.setMap({ id: 'b' }); assert.equal(h.updates(), 0); assert.equal(h.worker.terminated, true);
});
