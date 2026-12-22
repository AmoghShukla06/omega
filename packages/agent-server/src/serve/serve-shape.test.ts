// The protocol's `shape` conformance suite against `omega serve` (the real agent server, front server and worker)
// on the Studio fixture project: every operation on every entry, each declared error status, threads, runs,
// policies, chat, presets and datasets, each response checked against the serve-mode OpenAPI document the server
// says it serves (/info names omega serve). Function models, deterministic.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { runStudioShapeSuite, STUDIO_OPERATIONS } from "@omega/studio-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const STUDIO_FIXTURE = fileURLToPath(new URL("../../../studio/fixtures/studio-fixture", import.meta.url));
let dir: string;
let handle: AgentServerHandle;
let token: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-serve-shape-"));
  token = mintServeToken();
  handle = await startAgentServer({
    projectPath: STUDIO_FIXTURE, port: 0, token, storePath: path.join(dir, "serve.sqlite"), studio: true,
    env: { ...process.env, OMEGA_DEPLOY_NAME: "shape", OMEGA_DEPLOY_REVISION: "2" }
  });
}, 60_000);
afterAll(async () => { await handle?.close(); await rm(dir, { recursive: true, force: true }); });

describe("the shape conformance suite on omega serve", () => {
  it("passes against the serve-mode document: every response matches, nothing left unexercised", async () => {
    const report = await runStudioShapeSuite({ baseUrl: handle.url, token, pendingCronKey(key) {
      // Only the pending state is simulated; all checks still go through the real HTTP and SQLite path.
      const db = new DatabaseSync(path.join(dir, "serve.sqlite"));
      try { db.prepare(`INSERT INTO studio_write_keys (key, fingerprint, created_at, expires_at)
        SELECT ?, fingerprint, created_at, expires_at FROM studio_write_keys WHERE key = ?`).run(`${key}.pending`, key); }
      finally { db.close(); }
      return `${key}.pending`;
    } });
    for (const op of STUDIO_OPERATIONS.filter(op => ["createCron", "createThreadCron", "deleteCron"].includes(op.operationId))) {
      const seen = new Set(report.checks.filter(check => check.ok && check.operationId === op.operationId).map(check => String(check.status)));
      expect([...seen].sort(), op.operationId).toEqual(Object.keys(op.responses).sort());
    }
    expect(report.checks.filter((check) => !check.ok).map((check) => `${check.method} ${check.url} ${check.status} ${JSON.stringify(check.violations)}`)).toEqual([]);
    expect(report.uncovered).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.checks.length).toBeGreaterThan(100);
  }, 240_000);
});
