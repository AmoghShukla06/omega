import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
} from "@omega/core";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserConsequentialConfirmer } from "./browser-approval-posture.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { callTool, CODER, reply, ScriptedProvider } from "./lane-runtime-fixture.test-helper.js";
import type { ChatConfirmRequest } from "./types.js";

const action = { tool: "browser_click", reason: "submit control", origin: "https://example.test" };
const card = {
  command: "browser_click on https://example.test: submit control",
  risk: "high",
  factor: "browser_consequential",
  grants: [],
};

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function temporaryDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function captureConfirm() {
  const asked: ChatConfirmRequest[] = [];
  const confirm = async (request: ChatConfirmRequest) => {
    asked.push(request);
    return true;
  };
  return { asked, confirm, confirmConsequential: browserConsequentialConfirmer(() => confirm) };
}

async function fixture(worktree: boolean, exposeApprovalChannel = true) {
  const root = temporaryDir("omega-browser-lane-");
  vi.stubEnv("OMEGA_HOME", temporaryDir("omega-browser-lane-home-"));
  if (worktree) {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=browser@example.invalid",
        "-c",
        "user.name=Fixture",
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "fixture",
      ],
      { cwd: root },
    );
  }
  const { asked, confirm, confirmConsequential } = captureConfirm();
  const tool = defineTool({
    name: action.tool,
    description: "Ask for approval of a synthetic browser action.",
    inputSchema: { type: "object" },
    annotations: { risk: "high", destructive: true, provenance: { kind: "local" } },
    execute: async () => ({ approved: await confirmConsequential(action) }),
  });
  const provider = new ScriptedProvider([callTool("click", tool.name), reply("fixture complete")]);
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools: [tool] });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [tool.name],
  };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "browser-lane", workspaceId: "browser-project" },
    metadata: { chatSessionId: "browser-lane", projectId: "browser-project" },
  });
  const io = { stdout: { write: () => true } };
  const runtime = await createChatBackgroundRuntime({
    app,
    provider,
    memory,
    tools: [tool],
    io,
    approvalIo: exposeApprovalChannel ? { ...io, confirm } : io,
    isTty: true,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "browser-lane",
    projectId: "browser-project",
    workspaceRoot: root,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    maxRetries: 0,
    sleep: async () => {},
    subagents: [CODER],
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
  });
  return { runtime, asked, confirmConsequential };
}

describe("browser consequential-action approval provenance", () => {
  it("names the workflow lane on its browser card", async () => {
    const { runtime, asked, confirmConsequential } = await fixture(false);
    try {
      const started = await runtime.startExternalLane({
        target: "workflow",
        task: "/test-form",
        run: async () => ({ status: (await confirmConsequential(action)) ? "done" : "failed" }),
      });
      expect(started).toEqual({ ok: true, id: "bg-1" });
      await runtime.tasks[0]!.promise;
      expect(runtime.tasks[0]?.status).toBe("done");
      expect(asked).toEqual([{ ...card, origin: "background lane bg-1 · workflow" }]);
    } finally {
      await runtime.shutdown();
    }
  });

  it("does not send a shared lane's browser card through the foreground fallback", async () => {
    const { runtime, asked, confirmConsequential } = await fixture(false, false);
    try {
      await runtime.startExternalLane({
        target: "workflow",
        task: "/test-form",
        run: async () => ({ status: (await confirmConsequential(action)) ? "done" : "failed" }),
      });
      await runtime.tasks[0]!.promise;
      expect(runtime.tasks[0]?.status).toBe("failed");
      expect(asked).toEqual([]);
    } finally {
      await runtime.shutdown();
    }
  });

  it("names the isolated worktree lane on both approvals for a browser action", async () => {
    const { runtime, asked } = await fixture(true);
    try {
      const started = await runtime.startBackgroundTaskFromTool({
        agentId: CODER.id,
        task: "Submit the fixture form",
      });
      expect(started).toMatchObject({ ok: true, worktree: expect.anything() });
      await runtime.tasks[0]!.promise;
      expect(runtime.tasks[0]?.status).toBe("done");
      expect(asked).toHaveLength(2);
      expect(asked[0]?.origin).toBe("background lane bg-1 · Coder");
      expect(asked[1]).toEqual({ ...card, origin: "background lane bg-1 · Coder" });
    } finally {
      await runtime.shutdown();
    }
  });

  it("keeps the foreground browser card text without adding a lane label", async () => {
    const { asked, confirmConsequential } = captureConfirm();
    await expect(confirmConsequential(action)).resolves.toBe(true);
    expect(asked).toEqual([card]);
  });
});
