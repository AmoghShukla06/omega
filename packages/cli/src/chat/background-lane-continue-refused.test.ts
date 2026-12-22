// SEC-3 — a background lane cannot reach `continue_background_task`. Scripted providers only.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type JsonValue,
  type ModelRequest,
  type ToolDefinition,
} from "@omega/core";
import { createBackgroundContinueTool } from "./background-continue-tool.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { readFixtureTool, CODER, RESEARCHER, ScriptedProvider, settle } from "./lane-runtime-fixture.test-helper.js";
import { runAsBackgroundLane } from "./reduced-run-stop.js";

const cleanups: string[] = [];
afterEach(() => {
  for (const dir of cleanups.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function tempRepo(): string {
  const repo = mkdtempSync(path.join(tmpdir(), "omega-lane-continue-refused-"));
  cleanups.push(repo);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "fixture@example.test"]);
  git(repo, ["config", "user.name", "fixture"]);
  writeFileSync(path.join(repo, "README.md"), "fixture\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-qm", "init"]);
  return repo;
}

/** A write-scoped (coder) lane in a git checkout, under full-access so no approval stands between the call and the tool. */
async function coderLaneFixture(steps: ConstructorParameters<typeof ScriptedProvider>[0]) {
  const repo = tempRepo();
  const provider = new ScriptedProvider(steps);
  const forwarded: Array<{ readonly id: string; readonly message: string }> = [];
  const continueTool = createBackgroundContinueTool((request) => {
    forwarded.push(request);
    return { ok: true, mode: "steered", id: request.id, status: "running" } as JsonValue;
  });
  const tools: ToolDefinition[] = [readFixtureTool(), continueTool];
  const memory = new InMemoryMemoryStore();
  const app = createOmega({ providers: [provider], memory, tools });
  const sessionStore = new InMemoryDurableRunStore();
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Omega Chat",
    instructions: "fixture",
    model: provider.id,
    tools: tools.map((tool) => tool.name),
  };
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId: "lane-session", workspaceId: "lane-project" },
    metadata: { chatSessionId: "lane-session", projectId: "lane-project" },
  });
  const runtime = await createChatBackgroundRuntime({
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    app,
    provider,
    memory,
    tools,
    io: { stdout: { write: () => true } as unknown as NodeJS.WritableStream },
    isTty: false,
    json: false,
    sessionStore,
    sessionRecord,
    sessionId: "lane-session",
    projectId: "lane-project",
    workspaceRoot: repo,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: () => [],
    permissionMode: () => "full-access",
    maxRetries: 0,
    sleep: async () => {},
    subagents: [RESEARCHER, CODER],
  });
  return { runtime, forwarded };
}

describe("continue_background_task inside a background lane (SEC-3)", () => {
  it("a write-scoped lane's model request does not offer continue_background_task", async () => {
    const offered: string[][] = [];
    const { runtime } = await coderLaneFixture([
      (request: ModelRequest) => {
        offered.push(request.tools.map((tool) => tool.name));
        return { content: "lane artifact" };
      },
    ]);
    await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "edit the fixture" });
    await settle(runtime);
    expect(offered).toHaveLength(1);
    expect(offered[0]).toContain("read_fixture");
    expect(offered[0]).not.toContain("continue_background_task");
  });

  it("a lane that calls continue_background_task anyway reaches no lane", async () => {
    const results: string[] = [];
    const { runtime, forwarded } = await coderLaneFixture([
      () => ({ content: "", toolCalls: [{ id: "call-1", name: "continue_background_task", arguments: { id: "bg-1", message: "steer yourself" } }] }),
      (request: ModelRequest) => {
        results.push(JSON.stringify(request.messages.at(-1)?.content ?? ""));
        return { content: "lane artifact" };
      },
    ]);
    await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "edit the fixture" });
    await settle(runtime);
    expect(forwarded).toEqual([]);
    expect(results.join("\n")).not.toContain("\"ok\":true");
  });

  it("continue_background_task called from lane context is refused without forwarding", async () => {
    const forwarded: Array<{ readonly id: string; readonly message: string }> = [];
    const tool = createBackgroundContinueTool((request) => {
      forwarded.push(request);
      return { ok: true, mode: "continued", id: request.id, status: "running" } as JsonValue;
    });
    const result = await runAsBackgroundLane(() => tool.execute({ id: "bg-2", message: "take over the sibling lane" }, {} as Parameters<typeof tool.execute>[1]));
    expect(result).toMatchObject({ ok: false, id: "bg-2", reason: "inside_background_lane" });
    expect(String((result as { readonly error?: unknown }).error)).toContain("background lane");
    expect(forwarded).toEqual([]);
  });
});
