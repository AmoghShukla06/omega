import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { leanProfile } from "./profiles.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createHarnessAgent TrajectDB flush & span ingest", () => {
  it("writes tool spans and flushes OMEGA_TRAJECTDB_URL before runTask resolves", async () => {
    const spans: Record<string, unknown>[] = [];
    let flushCount = 0;
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        if (req.url === "/api/v1/spans" && raw.length > 0) {
          spans.push(JSON.parse(raw) as Record<string, unknown>);
        } else if (req.url === "/api/v1/spans/batch" && raw.length > 0) {
          // The remote exporter sends its spans in batches ({ spans: [...] }), as core's trajectdb-runtime-sink test captures them.
          const batch = (JSON.parse(raw) as { spans?: unknown }).spans;
          if (Array.isArray(batch)) {
            for (const span of batch) if (span !== null && typeof span === "object") spans.push(span as Record<string, unknown>);
          }
        } else if (req.url === "/api/v1/admin/flush") {
          flushCount += 1;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const parent = resolve(process.cwd(), ".omega/trajectdb-flush-test");
    mkdirSync(parent, { recursive: true });
    const workdir = mkdtempSync(join(parent, "case-"));
    tempDirs.push(workdir);

    let turn = 0;
    const provider: ModelProvider = {
      id: "openrouter/openai/gpt-4o-mini",
      supports: ["text", "tools"],
      async generate(_request: ModelRequest): Promise<ModelResponse> {
        turn += 1;
        if (turn === 1) {
          return {
            content: "",
            toolCalls: [{ id: "tc-write-1", name: "file_write", arguments: { path: "hello.txt", content: "trajectdb" } }]
          };
        }
        if (turn === 2) {
          return {
            content: "",
            toolCalls: [{ id: "tc-read-2", name: "file_read", arguments: { path: "hello.txt" } }]
          };
        }
        return { content: "Wrote and read hello.txt containing trajectdb." };
      }
    };

    const agent = createHarnessAgent({
      profile: { ...leanProfile(), webSearch: false },
      provider,
      env: { ...process.env, OMEGA_TRAJECTDB_URL: baseUrl },
      sandboxKind: "local"
    });

    try {
      const result = await agent.runTask({
        taskId: "tdb-flush-case",
        goal: "Create hello.txt containing trajectdb and read it back.",
        workdir,
        maxTurns: 6,
        verifyGate: "off",
        allowedTools: ["file_write", "file_read"]
      });

      expect(result.status).toBe("completed");
      // Without any manual flushRemote() by the caller, runTask must have flushed both tool spans + run finish span!
      expect(flushCount).toBeGreaterThanOrEqual(1);
      expect(spans.some((s) => s["tool_name"] === "file_write" && s["status"] === "OK")).toBe(true);
      expect(spans.some((s) => s["tool_name"] === "file_read" && s["status"] === "OK")).toBe(true);
      expect(spans.some((s) => s["kind"] === "AGENT" && s["status"] === "OK")).toBe(true);
      expect(agent.trajectDb?.remoteSyncErrorCount).toBe(0);
    } finally {
      agent.trajectDb?.remoteClient?.close();
      server.closeAllConnections();
      await new Promise<void>((done, reject) => server.close((err) => (err ? reject(err) : done())));
    }
  });
});
