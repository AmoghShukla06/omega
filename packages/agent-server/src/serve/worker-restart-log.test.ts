// A serve whose project worker keeps exiting says so in its log, answers with the reason, and starts the worker again by
// itself after a wait. Real agent server and real forked worker; only the kill signals come from the test.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";
import { serveWorkerLine } from "./worker-log.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let handle: AgentServerHandle | undefined;
let dir: string | undefined;
afterEach(async () => {
  await handle?.close();
  handle = undefined;
  vi.restoreAllMocks();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
});

async function until(done: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("omega serve when its worker keeps exiting", () => {
  it("logs every exit, every restart and the wait, and a refused run names the reason", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-serve-worker-log-"));
    const token = mintServeToken();
    handle = await startAgentServer({
      projectPath: FIXTURE,
      port: 0,
      token,
      storePath: path.join(dir, "studio.sqlite"),
      studio: false,
    });
    let log = "";
    vi.spyOn(process.stderr, "write").mockImplementation((text) => {
      log += String(text);
      return true;
    });
    const pids: number[] = [];
    for (let kill = 1; kill <= 3; kill += 1) {
      const { worker } = handle;
      await until(() => worker.info().state === "ready", `worker ${kill}`);
      pids.push(worker.info().pid!);
      process.kill(worker.info().pid!, "SIGKILL");
      await until(() => worker.info().pid !== pids.at(-1), `the exit of worker ${kill}`);
    }
    await until(() => handle!.worker.info().state === "failed", "the wait");
    for (const pid of pids)
      expect(log).toContain(
        `omega serve: the project's worker (pid ${pid}) exited on its own (SIGKILL)\n`,
      );
    expect(log.match(/the project's worker is running again \(pid \d+\)/g)).toHaveLength(2);
    expect(log).toContain(
      "omega serve: the project's worker is not running: the worker exited on its own 3 times within 30 s (the next start is after 30 s). " +
        "Runs are refused and /health answers 503 until it runs\n",
    );

    const refused = await fetch(`${handle.url}/studio/v1/runs`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "greet", input: "Ada" }),
    });
    expect(refused.status).toBe(503);
    const { error } = (await refused.json()) as { error: { code: string; message: string } };
    expect(error.code).toBe("worker_unavailable");
    expect(error.message).toBe(
      "The server's worker is not running: the worker exited on its own 3 times within 30 s (the next start is after 30 s). Retry later, or see the server's log.",
    );
  }, 90_000);

  it("names the runs an exit interrupted and a project that no longer loads", () => {
    const at = "2026-01-01T00:00:00.000Z";
    expect(
      serveWorkerLine({
        kind: "studio.worker.exited",
        at,
        generation: 1,
        pid: 7,
        code: 3,
        signal: null,
        inFlight: 2,
      }),
    ).toBe(
      "the project's worker (pid 7) exited on its own (code 3); 2 run(s) it was executing are interrupted and can be continued",
    );
    expect(
      serveWorkerLine({
        kind: "studio.worker.failed",
        at,
        generation: 2,
        failure: "load",
        problem: "bad JSON (the next start is after 60 s)",
      }),
    ).toBe(
      "the project's worker could not load the project: bad JSON (the next start is after 60 s). Runs are refused and /health answers 503 until it runs",
    );
    expect(
      serveWorkerLine({
        kind: "studio.worker.reloading",
        at,
        files: [],
        inFlight: 0,
        graceMs: null,
      }),
    ).toBeUndefined();
  });
});
