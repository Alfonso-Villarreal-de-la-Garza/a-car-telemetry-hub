import { createServer } from "node:http";
import { readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const publicRoot = fileURLToPath(new URL("../public/", import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8" };
const inside = (root, target) => {
  const path = relative(root, target);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

export function createOfflineServer({ root = publicRoot } = {}) {
  const base = resolve(root);
  return createServer(async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    const fail = (code, text) => {
      response.writeHead(code, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : text);
    };
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.setHeader("Allow", "GET, HEAD"); fail(405, "Método no permitido"); return;
    }
    let pathname;
    try { pathname = decodeURIComponent((request.url ?? "").split(/[?#]/, 1)[0]); }
    catch { fail(400, "Ruta no válida"); return; }
    if (!pathname.startsWith("/") || /[\\\u0000]/.test(pathname) ||
        pathname.split("/").some(segment => segment.startsWith("."))) {
      fail(400, "Ruta no válida"); return;
    }
    const target = resolve(base, pathname === "/" ? "index.html" : pathname.slice(1));
    if (!inside(base, target)) { fail(403, "Ruta no permitida"); return; }
    try {
      const actual = await realpath(target), actualBase = await realpath(base);
      if (!inside(actualBase, actual)) { fail(403, "Ruta no permitida"); return; }
      const info = await stat(actual);
      if (!info.isFile()) { fail(404, "Archivo no encontrado"); return; }
      const bytes = request.method === "HEAD" ? null : await readFile(actual);
      response.writeHead(200, { "Content-Type": types[extname(actual).toLowerCase()] ?? "application/octet-stream",
        "Content-Length": bytes?.length ?? info.size });
      response.end(bytes ?? undefined);
    } catch (error) {
      fail(error.code === "ENOENT" || error.code === "ENOTDIR" ? 404 : 500, "Archivo no disponible");
    }
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createOfflineServer();
  server.on("error", error => { console.error(`No se pudo abrir el panel local: ${error.message}`); process.exitCode = 1; });
  server.listen(8766, "127.0.0.1", () => console.log("Panel local: http://127.0.0.1:8766 · Conectar USB"));
}
