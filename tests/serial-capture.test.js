import assert from 'node:assert/strict';
import test from 'node:test';
import { SerialCapture, SERIAL_CAPTURE_MAX_BYTES, SERIAL_CAPTURE_MAX_LINES } from '../public/telemetry.js';

const connection = { source: 'webserial', baudRate: 230400, maxLineBytes: 4352 };
const instant = '2026-11-29T04:25:06.789Z';

test('serial capture starts empty and records only after a new connection starts it', () => {
  const capture = new SerialCapture({ clock: () => new Date(instant) });
  const empty = capture.snapshot();
  assert.equal(empty.state, 'empty');
  assert.equal(empty.bytes, 0);
  assert.equal(empty.lines, 0);
  assert.equal(empty.maxBytes, SERIAL_CAPTURE_MAX_BYTES);
  assert.equal(empty.maxLines, SERIAL_CAPTURE_MAX_LINES);
  assert.equal(SERIAL_CAPTURE_MAX_BYTES, 32 * 1024 * 1024);
  assert.equal(SERIAL_CAPTURE_MAX_LINES, 250000);
  assert.equal(capture.appendLine('before connection'), false);
  capture.start(connection);
  const recording = capture.snapshot();
  assert.equal(recording.state, 'recording');
  assert.equal(recording.lines, 0, 'metadata does not count as a source line');
  assert.equal(recording.bytes, 0, 'metadata does not consume source-data capacity');
  assert.equal(recording.truncated, false);
  assert.equal(new Date(recording.startedAt).toISOString(), instant);
  assert.equal(capture.appendLine('actual source line'), true);
  assert.equal(capture.snapshot().lines, 1);
});

test('capture normalizes one trailing line ending, preserves blanks, and rejects embedded newlines', () => {
  const capture = new SerialCapture();capture.start(connection);
  for (const line of ['first\r\n', 'second\r', 'third\n', '']) assert.equal(capture.appendLine(line), true);
  const before = capture.snapshot();
  for (const line of ['one\ntwo', 'one\rtwo', 'one\r\ntwo', 'one\n\n'])
    assert.equal(capture.appendLine(line), false);
  assert.equal(capture.snapshot().lines, 4);
  assert.equal(capture.snapshot().bytes, Buffer.byteLength('first\nsecond\nthird\n\n', 'utf8'));
  assert.equal(capture.snapshot().bytes, before.bytes);
  const log = capture.log();
  assert.ok(log.startsWith('#'), 'download metadata uses comment headers');
  assert.ok(log.endsWith('first\nsecond\nthird\n\n'));
  assert.equal(log.includes('\r'), false);
});

test('UTF-8 source bytes enforce the exact byte limit and keep the accepted final line', () => {
  const capture = new SerialCapture({ maxBytes: 7, maxLines: 10 });capture.start(connection);
  assert.equal(capture.appendLine('á😊'), true);
  const snapshot = capture.snapshot();
  assert.equal(snapshot.bytes, 7, 'two UTF-8 bytes plus four UTF-8 bytes plus LF');
  assert.equal(snapshot.lines, 1);
  assert.equal(snapshot.state, 'truncated');
  assert.equal(snapshot.truncated, true);
  assert.equal(capture.appendLine('later'), false);
  assert.equal(capture.snapshot().bytes, 7);
  assert.ok(capture.log().endsWith('á😊\n'));
});

test('a line that would exceed the byte limit is rejected whole and earlier data remains available', () => {
  const capture = new SerialCapture({ maxBytes: 6, maxLines: 10 });capture.start(connection);
  assert.equal(capture.appendLine('a'), true);
  assert.equal(capture.appendLine('😊'), false);
  const snapshot = capture.snapshot();
  assert.equal(snapshot.state, 'truncated');
  assert.equal(snapshot.truncated, true);
  assert.equal(snapshot.bytes, 2);
  assert.equal(snapshot.lines, 1);
  assert.ok(capture.log().endsWith('a\n'));
  assert.equal(capture.log().includes('😊'), false);
});

test('line capacity includes blank source lines and stops at the accepted exact limit', () => {
  const capture = new SerialCapture({ maxBytes: 100, maxLines: 2 });capture.start(connection);
  assert.equal(capture.appendLine('hello'), true);
  assert.equal(capture.appendLine(''), true);
  assert.equal(capture.snapshot().bytes, 7);
  assert.equal(capture.snapshot().lines, 2);
  assert.equal(capture.snapshot().state, 'truncated');
  assert.equal(capture.appendLine('third'), false);
  assert.ok(capture.log().endsWith('hello\n\n'));
});

test('disconnect preserves captured data and a later connection starts a separate capture', () => {
  let now = new Date(instant);
  const capture = new SerialCapture({ clock: () => now });capture.start(connection);
  capture.appendLine('old connection');
  now = new Date('2026-11-29T04:26:00.000Z');capture.stop('disconnected');
  const stopped = capture.snapshot();
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.stopReason, 'disconnected');
  assert.equal(new Date(stopped.stoppedAt).toISOString(), now.toISOString());
  assert.equal(capture.appendLine('after disconnect'), false);
  assert.ok(capture.log().endsWith('old connection\n'));
  now = new Date('2026-11-29T04:27:00.000Z');capture.start(connection);
  const restarted = capture.snapshot();
  assert.equal(restarted.state, 'recording');
  assert.equal(restarted.lines, 0);
  assert.equal(restarted.bytes, 0);
  assert.equal(restarted.truncated, false);
  assert.equal(new Date(restarted.startedAt).toISOString(), now.toISOString());
  assert.equal(restarted.stoppedAt, null);
  assert.equal(capture.log().includes('old connection'), false);
  assert.equal(capture.appendLine('new connection'), true);
  assert.ok(capture.log().endsWith('new connection\n'));
});

test('export keeps raw protocol text unchanged and supplies a safe UTC log filename', () => {
  const capture = new SerialCapture({ clock: () => new Date(instant) });capture.start(connection);
  const source = '@N1,source-text-only*FFFF';
  assert.equal(capture.appendLine(source), true);
  assert.ok(capture.log().endsWith(`${source}\n`));
  const filename = capture.filename();
  assert.match(filename, /^A-CAR-capture-.*\.log$/);
  assert.match(filename, /2026/);
  assert.doesNotMatch(filename, /[<>:"/\\|?*]/);
  assert.doesNotMatch(capture.log(), /"bridge":"espnow"|"snapshot":/);
});
