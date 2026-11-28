import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import test from "node:test";
import { createOfflineServer } from "../tools/offline-server.mjs";

test("offline server serves the full local module graph with UTF-8 MIME and no caching", async t => {
  const server = createOfflineServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(server.address().address, "127.0.0.1");
  const get = (path, method = "GET") => new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port: server.address().port, path, method }, response => {
      const chunks = []; response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject); req.end();
  });
  const home = await get("/");
  assert.equal(home.status, 200); assert.match(home.body, /A-CAR/);
  assert.match(home.headers["content-type"], /^text\/html; charset=utf-8$/);
  assert.equal(home.headers["cache-control"], "no-store");
  assert.equal(home.headers["x-content-type-options"], "nosniff");
  assert.doesNotMatch(home.body, /<(?:script|link)[^>]+(?:src|href)=["']https?:\/\//i);
  const pending = [...home.body.matchAll(/<script[^>]+src="([^"]+)"/g)].map(match => "/" + match[1]);
  pending.push('/lidar-map-localization-worker.js');
  const seen = new Set();
  while (pending.length) {
    const path = pending.pop(); if (seen.has(path)) continue; seen.add(path);
    const asset = await get(path + "?offline=1");
    assert.equal(asset.status, 200, path); assert.match(asset.headers["content-type"], /^text\/javascript; charset=utf-8$/);
    assert.equal(asset.headers["cache-control"], "no-store");
    for (const match of asset.body.matchAll(/from\s+["']([^"']+)["']/g)) {
      assert.ok(match[1].startsWith("./"), `external dependency in ${path}`);
      pending.push(new URL(match[1], "http://localhost" + path).pathname);
    }
  }
  for (const module of ["/app.js", "/espnow.js", "/wireless.js", "/imu.js", "/navigation.js", "/waypoints.js", "/route-viewer.js", "/remote-control.js", "/autonomy-ui.js", "/lidar-odometry.js", "/lidar-map-localization.js", "/lidar-map-localization-client.js", "/lidar-map-localization-worker.js"])
    assert.ok(seen.has(module), `offline module missing: ${module}`);
  const head = await get("/", "HEAD"); assert.equal(head.status, 200); assert.equal(head.body, "");
  assert.equal(head.headers["content-length"], home.headers["content-length"]);
  for (const path of ["/../package.json", "/%2e%2e/package.json", "/%2e%2e%2fpackage.json", "/%5c..%5cpackage.json", "/.git/config", "/app.js%00", "/%zz"])
    assert.equal((await get(path)).status, 400, path);
  assert.equal((await get("/not-present.js")).status, 404);
  assert.equal((await get("/api/telemetry")).status, 404);
  assert.equal((await get("/", "POST")).status, 405);
  const code = await readFile(new URL("../tools/offline-server.mjs", import.meta.url), "utf8");
  assert.match(code, /server\.listen\(8766, "127\.0\.0\.1"/);
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.scripts.offline, "node tools/offline-server.mjs");
});
