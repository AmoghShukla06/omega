import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  LocalSandbox,
  withBuiltInToolIdentity,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
} from "@omega/core";
import { makeChatApproveTool, resolveConfirmChoice } from "./approval-gate.js";
import { loadApprovalRules, saveApprovalRule } from "./approval-rules.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import {
  createSavedWorkflowDecisionRegistry,
  createSavedWorkflowSlashCommand,
} from "./saved-workflow-lane.js";
import { directoryTrustAutoApprovalGate, recordDirectoryTrustDecision } from "./directory-trust.js";
import { loadSavedWorkflows } from "./saved-workflows.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const COMMAND = "chmod 777 fixture.txt";
const WORKFLOW = {
  id: "fixture-approval",
  name: "Fixture approval",
  entryNodeIds: ["draft"],
  outputNodeId: "output",
  nodes: [
    { id: "draft", kind: "agent", config: { input: "Run fixture" } },
    { id: "output", kind: "output", config: { inputFrom: "nodes.draft.content" } },
  ],
  edges: [{ id: "draft-output", source: "draft", target: "output" }],
};

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Surface =
  | "overlay"
  | "line"
  | "line-raw"
  | "headless"
  | "json"
  | "json-handler"
  | "auto-edit"
  | "full-access";
type Lane = "workflow" | "artifact";

async function fixture(surface: Surface, callCount = 1) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-lane-approval-"));
  roots.push(root);
  const env = { OMEGA_HOME: path.join(root, "home") };
  vi.stubEnv("OMEGA_HOME", env.OMEGA_HOME);
  // The operator trusted this workspace: an undecided directory runs reduced and admits no workflow or saved rule.
  recordDirectoryTrustDecision({
    workspaceRoot: root,
    decision: "trusted",
    sessionId: "fixture-trusted",
    env,
  });
  mkdirSync(path.join(root, ".omega/workflows"), { recursive: true });
  writeFileSync(
    path.join(root, ".omega/workflows/fixture-approval.workflow.json"),
    JSON.stringify(WORKFLOW),
  );
  writeFileSync(path.join(root, "fixture.txt"), "fixture\n");
  let answer = "deny";
  const confirm = vi.fn(async (request: ChatConfirmRequest) =>
    resolveConfirmChoice(answer, request),
  );
  const readControlLine = vi.fn(async () => answer);
  const readRawInput = vi.fn();
  const isTty =
    surface === "line" ||
    surface === "line-raw" ||
    surface === "overlay" ||
    surface === "auto-edit";
  const json = surface === "json" || surface === "json-handler";
  const handlesCards =
    surface === "overlay" || surface === "json-handler" || surface === "auto-edit";
  const io: ChatCommandIo = {
    stdout: { write: () => true },
    env,
    isTty,
    ...(handlesCards ? { confirm } : {}),
    ...(surface === "line" ? { readControlLine } : {}),
    ...(surface === "line-raw"
      ? {
          stdin: {
            async *[Symbol.asyncIterator]() {
              readRawInput();
              yield answer;
            },
          },
        }
      : {}),
  };
  const foregroundPrefixes: string[] = [];
  const readPrefixes = vi.fn(() => foregroundPrefixes);
  const readRules = vi.fn(() => {
    const snapshot = loadApprovalRules(root);
    return snapshot.chainOk ? snapshot.rules : [];
  });
  const ran = vi.fn(() => ({ exitCode: 0, stdout: "fixture", stderr: "" }));
  const terminal = defineTool({
    name: "terminal_exec",
    description: "Record a fixture invocation without spawning a process.",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
      },
      required: ["command"],
    },
    annotations: withBuiltInToolIdentity("terminal_exec", {
      readOnly: true,
      risk: "high",
      approval: { mode: "always" },
    }),
    execute: ran,
  });
  const provider: ModelProvider = {
    id: "fixture",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const seen = request.messages.filter((message) => message.role === "tool").length;
      if (request.toolChoice === "none" || seen >= callCount)
        return { content: "fixture completed" };
      return {
        content: "",
        toolCalls: [
          {
            id: `fixture-${seen}`,
            name: terminal.name,
            arguments: { command: "chmod", args: ["777", "fixture.txt"] },
          },
        ],
      };
    },
  };
  const mode = () => (surface === "auto-edit" || surface === "full-access" ? surface : "default");
  const sandbox = new LocalSandbox(root);
  const memory = new InMemoryMemoryStore();
  const app = createOmega({
    providers: [provider],
    memory,
    tools: [terminal],
    approveTool: makeChatApproveTool(
      io,
      isTty,
      sandbox,
      json,
      readPrefixes,
      undefined,
      (prefix) => foregroundPrefixes.push(prefix),
      mode,
      readRules,
      directoryTrustAutoApprovalGate({ workspaceRoot: root, env }),
    ),
  });
  const agent: AgentSpec = {
    id: "omega-chat",
    name: "Chat",
    instructions: "fixture",
    model: provider.id,
    tools: [terminal.name],
  };
  const sessionStore = new InMemoryDurableRunStore();
  const sessionId = "fixture-session";
  const projectId = "fixture-project";
  const sessionRecord = await sessionStore.create({
    agent,
    input: { input: "", sessionId, workspaceId: projectId },
  });
  const background = await createChatBackgroundRuntime({
    app,
    provider,
    memory,
    tools: [terminal],
    io,
    approvalIo: io,
    isTty,
    json,
    sessionStore,
    sessionRecord,
    sessionId,
    projectId,
    workspaceRoot: root,
    getAgentSpec: () => agent,
    getHistory: () => [],
    approvedCommandPrefixes: readPrefixes,
    sleep: async () => {},
    browserOriginPolicy: browserOriginPolicyFromConfig({}),
    permissionMode: mode,
    subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "fixture" }],
  });
  return {
    confirm,
    readControlLine,
    readRawInput,
    foregroundPrefixes,
    ran,
    handlesCards,
    readRules,
    readPrefixes,
    answer: (value: string) => {
      answer = value;
    },
    saveRule: () => saveApprovalRule({ workspaceRoot: root, pattern: COMMAND, sessionId }),
    foreground: () => app.runtime.run(agent, { input: "Foreground fixture" }),
    async launch(kind: Lane) {
      if (kind === "workflow") {
        const [descriptor] = loadSavedWorkflows(root, () => false, { env }).accepted;
        expect(descriptor).toBeDefined();
        const command = createSavedWorkflowSlashCommand(
          descriptor!,
          {
            workspaceRoot: root,
            env,
            io,
            json,
            backgroundRuntime: background,
            getRuntime: () => app.runtime,
            getAgentSpec: () => agent,
            getTools: () => [terminal],
            getSessionId: () => sessionId,
            projectId,
          },
          createSavedWorkflowDecisionRegistry(),
        );
        await command.run("/fixture-approval", {});
      } else {
        expect(
          await background.startBackgroundTaskFromTool({
            agentId: "coder",
            task: "Read-only fixture",
          }),
        ).toMatchObject({ ok: true, artifactOnly: true });
      }
      const task = background.getBackgroundTasks().at(-1);
      expect(task).toBeDefined();
      await task!.promise;
      expect(task!.status).toBe("done");
    },
  };
}

const surfaces = ["overlay", "line", "headless", "json", "json-handler", "auto-edit"] as const;

describe.each(["workflow", "artifact"] as const)("%s lane on the chat runtime", (kind) => {
  it.each(surfaces)("does not use a foreground saved rule in %s mode", async (surface) => {
    const f = await fixture(surface);
    f.saveRule();
    await f.launch(kind);
    expect(f.ran).not.toHaveBeenCalled();
    expect(f.readRules).not.toHaveBeenCalled();
    expect(f.readControlLine).toHaveBeenCalledTimes(surface === "line" ? 1 : 0);
    if (f.handlesCards)
      expect(f.confirm).toHaveBeenCalledWith(
        expect.objectContaining({ origin: expect.stringContaining("background lane bg-1") }),
      );
    else expect(f.confirm).not.toHaveBeenCalled();
    await f.foreground();
    expect(f.ran).toHaveBeenCalledTimes(1);
  });

  it.each(surfaces)("does not use foreground session prefixes in %s mode", async (surface) => {
    const f = await fixture(surface);
    f.foregroundPrefixes.push(COMMAND);
    await f.launch(kind);
    expect(f.ran).not.toHaveBeenCalled();
    expect(f.readPrefixes).not.toHaveBeenCalled();
    await f.foreground();
    expect(f.ran).toHaveBeenCalledTimes(1);
  });

  it.each(["overlay", "json-handler", "auto-edit"] as const)(
    "keeps a session choice inside its lane in %s mode",
    async (surface) => {
      const f = await fixture(surface, 2);
      f.answer("session");
      await f.launch(kind);
      expect(f.ran).toHaveBeenCalledTimes(2);
      expect(f.confirm).toHaveBeenCalledTimes(1);
      expect(f.foregroundPrefixes).toEqual([]);

      f.answer("deny");
      await f.foreground();
      await f.launch(kind);
      expect(f.ran).toHaveBeenCalledTimes(2);
      expect(f.confirm.mock.calls.map(([request]) => request.origin)).toEqual([
        expect.stringContaining("background lane bg-1"),
        undefined,
        undefined,
        expect.stringContaining("background lane bg-2"),
        expect.stringContaining("background lane bg-2"),
      ]);
    },
  );

  it("keeps a coordinated line session choice inside its lane", async () => {
    const f = await fixture("line", 2);
    f.answer("session");
    await f.launch(kind);
    expect(f.readControlLine).toHaveBeenCalledTimes(1);
    expect(f.ran).toHaveBeenCalledTimes(2);
    expect(f.foregroundPrefixes).toEqual([]);

    await f.foreground();
    await f.foreground();
    expect(f.readControlLine).toHaveBeenCalledTimes(2);
    expect(f.ran).toHaveBeenCalledTimes(6);
    expect(f.foregroundPrefixes).toEqual([COMMAND]);
  });

  it("does not create an uncoordinated terminal prompt", async () => {
    const f = await fixture("line-raw");
    f.answer("session");
    await f.launch(kind);
    expect(f.readRawInput).not.toHaveBeenCalled();
    expect(f.ran).not.toHaveBeenCalled();
  });

  it("keeps explicit full-access mode separate from remembered approval", async () => {
    const f = await fixture("full-access");
    await f.launch(kind);
    await f.foreground();
    expect(f.ran).toHaveBeenCalledTimes(2);
    expect(f.readPrefixes).not.toHaveBeenCalled();
    expect(f.readRules).not.toHaveBeenCalled();
    expect(f.foregroundPrefixes).toEqual([]);
  });
});
