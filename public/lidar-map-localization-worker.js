import { LidarMapLocalizer } from './lidar-map-localization.js';

const core = new LidarMapLocalizer();
const absoluteNow = () => performance.timeOrigin + performance.now();
let generation = 0;
self.onmessage = event => {
  const message = event.data;
  if (!message || !['map', 'relocalize', 'clear', 'scan'].includes(message.type)) return;
  const delay = Math.max(0, absoluteNow() - message.sentAbs);
  const started = performance.now(), now = message.now + delay;
  let result;
  try {
    if (message.type !== 'scan') {
      generation = message.generation;
      if (message.type === 'map') result = core.setMap(message.map, now);
      else if (message.type === 'clear') result = core.clearConnection();
      else result = core.requestRelocalization();
    } else {
      if (message.generation !== generation) return;
      result = core.acceptScan(message.scan, now, { ageMs: message.ageMs + delay, source: message.source });
    }
    const elapsed = performance.now() - started, asOf = now + elapsed;
    // A completed but expired global job must not count toward acquisition
    // confidence. The next fresh scan starts a new consensus against the map.
    if (message.type === 'scan' && message.ageMs + delay + elapsed >= 500) {
      core.requestRelocalization(); result = { kind: 'expired' };
    }
    self.postMessage({ type: message.type === 'scan' ? 'result' : 'ack',
      generation, jobId: message.jobId, result, asOf, snapshot: core.view(asOf) });
  } catch (error) {
    core.requestRelocalization();
    self.postMessage({ type: message.type === 'scan' ? 'result' : 'ack', generation,
      jobId: message.jobId, asOf: now, snapshot: { state: 'lost', reason: error.message || 'No se pudo localizar el LiDAR.',
        pose: null, sensorPose: null, robotPose: null, scan: null, ageMs: null, fresh: false, held: false,
        mappedSource: 'lidar-map', canRelocalize: false } });
  }
};
