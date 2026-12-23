import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveOmegaAcpProvider } from "./acp-server.js";
import { waitForHealth, HealthWaitError } from "./deploy/health-wait.js";
import { localDockerList } from "./deploy/local-docker-list.js";
import type { DockerRunner } from "./deploy/local-docker-process.js";
import {
  writeLocalRecord,
  reservePendingBootstrap,
  consumePendingBootstrap,
  reservePendingCutover,
  readLocalRecord,
  localRecordGeneration,
  LOCAL_RECORD_SCHEMA,
} from "./deploy/local-record.js";

describe("agent-server deploy and ACP regressions", () => {
  it("honors OMEGA_BACKEND=openrouter in ACP server provider resolution", () => {
    const provider = resolveOmegaAcpProvider({
      env: {
        OMEGA_BACKEND: "openrouter",
        OMEGA_MODEL: "openai/gpt-4o-mini",
        OPENROUTER_API_KEY: "test-openrouter-key",
      },
    });
    expect(provider.id).toBe("openrouter:openai/gpt-4o-mini");
  });

  // Groq shut down llama-3.3-70b-versatile and OpenRouter removed anthropic/claude-sonnet-4.
  it.each([
    ["groq", "GROQ_API_KEY", "groq:openai/gpt-oss-120b"],
    ["openrouter", "OPENROUTER_API_KEY", "openrouter:anthropic/claude-sonnet-4.6"],
  ])("defaults ACP on %s to a model the provider still serves", (backend, keyName, id) => {
    // A home with no saved logins, so only the key below decides.
    const env = { OMEGA_HOME: path.join(tmpdir(), "omega-acp-no-logins"), [keyName]: "test-key" };
    expect(resolveOmegaAcpProvider({ env }).id).toBe(id);
    expect(resolveOmegaAcpProvider({ env: { ...env, OMEGA_BACKEND: backend } }).id).toBe(id);
  });

  it("fails fast in waitForHealth when /health reports terminal entryDiagnostics (env_unreadable)", async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        hits += 1;
        res.statusCode = 503;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            status: "unavailable",
            worker: "ready",
            entryDiagnostics: [{ id: "main", code: "env_unreadable" }],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr !== null ? addr.port : 0;

    const startedAt = Date.now();
    let caught: unknown;
    try {
      await waitForHealth(`http://127.0.0.1:${port}`, {
        timeoutMs: 30_000,
        intervalMs: 100,
      });
    } catch (error) {
      caught = error;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const elapsedMs = Date.now() - startedAt;
    expect(caught).toBeInstanceOf(HealthWaitError);
    expect((caught as HealthWaitError).terminalEntryDiagnostics).toEqual([
      { id: "main", code: "env_unreadable" },
    ]);
    expect(hits).toBe(1);
    expect(elapsedMs).toBeLessThan(5_000);
  });

  it("never labels an unhealthy newer candidate container as liveRevision during an interrupted cutover", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ldl-unhealthy-"));
    try {
      const cid1 = "1".repeat(64);
      const cid2 = "2".repeat(64);
      const baseRecord = {
        schema: LOCAL_RECORD_SCHEMA,
        name: "qa-py-app",
        prefix: "oss-test",
        current: 1,
        port: 41001,
        revisions: [
          {
            revision: 1,
            status: "live" as const,
            image: "oss-test-qa-py-app:r1",
            container: "oss-test-qa-py-app-r1",
            containerId: cid1,
            port: 41001,
            createdAt: "2026-12-13T00:00:00.000Z",
          },
        ],
      };
      writeLocalRecord(dir, baseRecord);
      const gen0 = localRecordGeneration(readLocalRecord(dir, "qa-py-app"));
      reservePendingBootstrap(dir, baseRecord, gen0, {
        revision: 1,
        expectedAdmissionGeneration: 0,
        controlPort: 41991,
        candidateContainerId: cid1,
      });
      const gen1 = localRecordGeneration(readLocalRecord(dir, "qa-py-app"));
      consumePendingBootstrap(dir, "qa-py-app", gen1, {
        phase: "active",
        operationId: "bootstrap-inc-1",
        committedAdmissionGeneration: 1,
        runtime: {
          deploymentId: "qa-py-app",
          revision: 1,
          runtimeId: "rt-1",
          incarnation: "inc-1",
        },
      });
      const gen2 = localRecordGeneration(readLocalRecord(dir, "qa-py-app"));
      reservePendingCutover(
        dir,
        "qa-py-app",
        gen2,
        {
          operationId: "op-cutover-2",
          expectedAdmissionGeneration: 1,
          runtime: {
            deploymentId: "qa-py-app",
            revision: 2,
            runtimeId: "rt-2",
            incarnation: "inc-2",
          },
        },
        cid2,
        "http://127.0.0.1:41992",
      );

      const runner: DockerRunner = async () => ({
        code: 0,
        stdout: [
          "oss-test-qa-py-app-r2\toss-test\tqa-py-app\t2\trunning\t\t\tUp 7 minutes (unhealthy)",
          "oss-test-qa-py-app-r1\toss-test\tqa-py-app\t1\trunning\t127.0.0.1:41001->8080/tcp\t\tUp 14 minutes (healthy)",
        ].join("\n"),
        stderr: "",
      });

      const list = await localDockerList({ projectRoot: dir, docker: runner });
      expect(list).toHaveLength(1);
      expect(list[0]?.revision).toBe(1);
      expect(list[0]?.liveRevision).toBe(1);
      expect(list[0]?.pendingCutover).toMatchObject({
        fromRevision: 1,
        toRevision: 2,
        candidateHealth: "unhealthy",
      });
      expect(list[0]?.pendingCutover?.recoveryCommand).toContain(
        "omega deploy status --local-docker --name qa-py-app --prefix oss-test",
      );

      // Also verify that if committed r1 is not healthy during pending cutover, liveRevision is null (unknown), NEVER unhealthy r2.
      const runnerBothUnhealthy: DockerRunner = async () => ({
        code: 0,
        stdout: [
          "oss-test-qa-py-app-r2\toss-test\tqa-py-app\t2\trunning\t\t\tUp 7 minutes (unhealthy)",
          "oss-test-qa-py-app-r1\toss-test\tqa-py-app\t1\texited\t\t\tExited (1) 2 minutes ago",
        ].join("\n"),
        stderr: "",
      });
      const listUnknown = await localDockerList({ projectRoot: dir, docker: runnerBothUnhealthy });
      expect(listUnknown[0]?.liveRevision).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
