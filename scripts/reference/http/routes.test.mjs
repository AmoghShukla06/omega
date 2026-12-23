import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readExternalOpenApi, webOpenApi } from "./openapi.mjs";
import { readWebRoutes } from "./routes.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

test("omega web: the 17 routes of the source, with methods, handlers and bodies", () => {
  const { routes } = readWebRoutes(REPO);
  assert.deepEqual(
    routes.map((r) => `${r.method} ${r.path}`).sort(),
    [
      "GET /", "GET /api/capabilities", "GET /api/learning", "GET /api/memory", "GET /api/organs", "GET /api/overview", "GET /api/posture",
      "GET /api/ship", "GET /api/surface-parity", "GET /api/tools", "GET /api/traces", "GET /manifest.webmanifest", "GET /service-worker.js",
      "POST /api/chat", "POST /api/chat/stream", "POST /api/eval", "POST /api/speech/transcribe"
    ]
  );
  const chat = routes.find((r) => r.path === "/api/chat");
  assert.deepEqual(chat.requestBody.map((f) => f.name), ["message", "sessionId", "image"]);
  assert.deepEqual(chat.responses.map((r) => r.status), ["200", "400", "429", "500", "502", "503", "504"]);
  assert.deepEqual(chat.responses.at(-1).keys.map((k) => k.name), ["error"]);
  assert.deepEqual(routes.find((r) => r.path === "/api/eval").responses.map((r) => r.status), ["200", "400", "503"]);
  assert.deepEqual(chat.responses[0].keys.filter((k) => !k.optional).map((k) => k.name), ["reply", "runId"]);
  assert.equal(routes.find((r) => r.path === "/").responses[0].contentType, "text/html");
  assert.match(routes.find((r) => r.path === "/api/tools").summary, /^The Tools tab's data/);
});

test("a fixture server: a new branch becomes a route, nothing else does", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ref-http-"));
  try {
    mkdirSync(path.join(dir, "packages/cli/src"), { recursive: true });
    writeFileSync(
      path.join(dir, "packages/cli/src/web-command.ts"),
      `/** GET /api/x — the X data. */
function handleX(res: any) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ x: 1, y: 2 })); }
const s = (req: any, res: any, url: any) => {
  if (req.method === "GET" && url.pathname === "/api/x") { handleX(res); return; }
  if (req.method === "DELETE") { return; }
};`
    );
    const { routes } = readWebRoutes(dir);
    assert.deepEqual(routes.map((r) => [r.method, r.path, r.summary]), [["GET", "/api/x", "The X data."]]);
    assert.deepEqual(routes[0].responses[0].keys.map((k) => k.name), ["x", "y"]);
    const doc = webOpenApi({ routes, version: "1.0.0" });
    assert.equal(doc.paths["/api/x"].get.operationId, "webGetApiX");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the omega-ee bridge reads a file you pass and rejects anything that is not OpenAPI", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ref-ee-"));
  try {
    const good = path.join(dir, "ee.json");
    writeFileSync(good, JSON.stringify({ openapi: "3.0.3", info: {}, paths: { "/a": { get: {}, post: {} }, "/b": { get: {} } } }));
    assert.deepEqual({ ...readExternalOpenApi(good), document: undefined }, { document: undefined, paths: 2, operations: 3 });
    const bad = path.join(dir, "bad.json");
    writeFileSync(bad, JSON.stringify({ hello: 1 }));
    assert.throws(() => readExternalOpenApi(bad), /not an OpenAPI 3 JSON document/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
