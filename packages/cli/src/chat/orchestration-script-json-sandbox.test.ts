import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileOmegaDurableTaskJournalStore,
  type JsonObject,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ORCHESTRATION_ENGINE_PROTOCOL,
  ORCHESTRATION_EXPECTED_REALM_REPORT,
} from "./orchestration-script-engine.js";
import {
  createChildProcessInterpreterHost,
  type OrchestrationInterpreterHost,
} from "./orchestration-script-host.js";
import { createInlineInterpreterHost } from "./orchestration-script-inline-host.test-helper.js";
import { orchestrationPageLines } from "./orchestration-script-ipc.js";
import {
  orchestrationArgsHash,
  orchestrationJournalPath,
  orchestrationRunHeaderRecord,
  orchestrationScriptHash,
} from "./orchestration-script-journal.js";
import { ORCHESTRATION_DOCKER_IMAGE } from "./orchestration-script-launcher-docker.js";
import { resolveOrchestrationScriptLimits } from "./orchestration-script-limits.js";
import { FakeLaneLauncher, RUN_A, TEST_ROSTER } from "./orchestration-script.test-helper.js";
import { createOrchestrationRunRegistry } from "./orchestration-script-registry.js";
import { createOrchestrationScriptSlashCommands } from "./orchestration-script-slash.js";
import { createOrchestrationScriptTool } from "./orchestration-script-tool.js";

const seam = vi.hoisted(() => ({ launcher: vi.fn(), spawn: vi.fn() }));
vi.mock("./orchestration-script-launcher.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./orchestration-script-launcher.js")>()),
  resolveOrchestrationLauncher: seam.launcher,
  spawnOrchestrationLaunch: seam.spawn,
}));

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

function fakeDocker(probe: "blocked" | "connected") {
  seam.launcher.mockResolvedValue({
    ok: true,
    launcher: { kind: "docker", command: () => ({}) },
    tried: ["bwrap: /private/fixture", "docker: probe passed"],
  });
  seam.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    });
    let id = 0;
    const send = (reply: unknown) => {
      for (const line of orchestrationPageLines(id, JSON.stringify(reply)))
        child.stdout.write(`${line}\n`);
      id += 1;
    };
    child.stdin.on("data", (chunk: Buffer) => {
      const message = JSON.parse(JSON.parse(chunk.toString()).data);
      // Reply after the host has written the page and yielded.
      queueMicrotask(() => {
        if (message.op === "probe")
          send({ op: "probe", tcp: probe, home: "blocked", unix: "blocked" });
        if (message.op === "start")
          send({ op: "state", state: { status: "done", requests: [], logs: [], result: 42 } });
      });
    });
    queueMicrotask(() =>
      send({
        op: "ready",
        v: ORCHESTRATION_ENGINE_PROTOCOL,
        node: "22.18.0",
        permission: {
          fsRead: false,
          fsWrite: false,
          childProcess: false,
          worker: false,
          addon: false,
          hostCodegen: false,
        },
        realm: ORCHESTRATION_EXPECTED_REALM_REPORT,
      }),
    );
    return child;
  });
}

function capture() {
  let text = "";
  return {
    io: {
      stdout: {
        write: (chunk: string) => {
          text += chunk;
          return true;
        },
      },
    } as never,
    text: () => text,
  };
}

function workspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-ome74-sandbox-"));
  roots.push(root);
  return root;
}

const context = { sessionId: "ome74", userId: "fixture" } as ToolExecutionContext;

function buildTool(root: string, host: OrchestrationInterpreterHost) {
  return createOrchestrationScriptTool({
    permissionMode: () => "full-access",
    getLauncher: () => new FakeLaneLauncher(),
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId) =>
      new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, runId)),
    journalPath: (runId) => orchestrationJournalPath(root, runId),
    host,
    env: {},
    runs: createOrchestrationRunRegistry(),
    newRunId: () => RUN_A,
  });
}

async function inspect(root: string, json: boolean): Promise<string> {
  const out = capture();
  const [command] = createOrchestrationScriptSlashCommands({
    io: out.io,
    json,
    workspaceRoot: root,
    getRuns: () => undefined,
  });
  await command!.run(`/scripts inspect ${RUN_A}`, {});
  return out.text();
}

function inspectAttempts(json: string): Array<{ sandbox?: JsonObject }> {
  return JSON.parse(json).scripts.run.attempts;
}

describe("/scripts JSON and sandbox receipt", () => {
  it("prints the complete JSON envelope on one line in JSON mode", async () => {
    const root = workspace();
    const out = capture();
    const [command] = createOrchestrationScriptSlashCommands({
      io: out.io,
      json: false,
      workspaceRoot: root,
      getRuns: () => undefined,
    });

    await command!.run("/scripts list --json", {});

    expect(out.text().split("\n")).toEqual([
      expect.stringContaining('"protocol":"omega-chat-orchestration-scripts/v0"'),
      "",
    ]);
    expect(() => JSON.parse(out.text())).not.toThrow();
  });

  it("records and displays a sandbox receipt for every attempt", async () => {
    const root = workspace();
    const tool = buildTool(root, createInlineInterpreterHost());
    const script = "return 42;";
    await expect(tool.execute({ script }, context)).resolves.toMatchObject({ status: "done" });
    await expect(tool.execute({ script, runId: RUN_A }, context)).resolves.toMatchObject({
      status: "done",
      attempt: 2,
    });

    const receipts = (await inspect(root, false))
      .split("\n")
      .filter((line) => line.startsWith("Sandbox:"));
    expect(receipts).toEqual([
      expect.stringContaining("Sandbox: inline · image none · network none · probe inline"),
    ]);
    const json = await inspect(root, true);
    expect(json.split("\n")).toHaveLength(2);
    const receipt = { backend: "inline", image: null, network: "none", probe: "inline" };
    expect(inspectAttempts(json).map((attempt) => attempt.sandbox)).toEqual([receipt, receipt]);
  });

  it("uses the selected Docker launcher and reports the probe result without its diagnostics", async () => {
    vi.stubEnv("OMEGA_ORCHESTRATION_SCRIPTS", "1");
    const root = workspace();
    const tool = buildTool(root, createChildProcessInterpreterHost({ nodeVersion: "22.18.0" }));
    const script = "return 42;";
    fakeDocker("blocked");
    await expect(tool.execute({ script }, context)).resolves.toMatchObject({ status: "done" });

    const receipt = {
      backend: "docker",
      image: ORCHESTRATION_DOCKER_IMAGE,
      network: "none",
      probe: "ok",
    };
    expect.soft(inspectAttempts(await inspect(root, true))[0]?.sandbox).toEqual(receipt);
    const human = await inspect(root, false);
    expect
      .soft(human)
      .toContain(
        `Sandbox: ${receipt.backend} · ${receipt.image.slice(0, "node@sha256:".length + 12)} · network none · probe ok`,
      );
    expect(human).not.toContain(ORCHESTRATION_DOCKER_IMAGE);

    fakeDocker("connected");
    await expect(tool.execute({ script, runId: RUN_A }, context)).resolves.toMatchObject({
      status: "failed",
      reason: "sandbox_unavailable",
    });
    const failure = await inspect(root, true);
    expect
      .soft(inspectAttempts(failure)[1]?.sandbox)
      .toEqual({ ...receipt, network: null, probe: "failed" });
    expect(failure).not.toContain("/private/fixture");
  });

  it("inspects a legacy journal with no sandbox receipt", async () => {
    const root = workspace();
    await new FileOmegaDurableTaskJournalStore(orchestrationJournalPath(root, RUN_A)).save(
      orchestrationRunHeaderRecord({
        runId: RUN_A,
        attempt: 1,
        scriptHash: orchestrationScriptHash("return 1;"),
        argsHash: orchestrationArgsHash(null),
        limits: resolveOrchestrationScriptLimits({}),
        rosterIds: [],
      }),
    );
    expect(await inspect(root, false)).not.toContain("Sandbox:");
    expect(inspectAttempts(await inspect(root, true))).toMatchObject([
      { attempt: 1, scriptHash: orchestrationScriptHash("return 1;") },
    ]);
    expect(inspectAttempts(await inspect(root, true))[0]).not.toHaveProperty("sandbox");
  });
});
