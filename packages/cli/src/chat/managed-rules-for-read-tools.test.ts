/**
 * A managed or profile `tools.deny` / `tools.ask` rule holds for a tool that asks nobody by its own policy.
 * The gate decides those rules, and the runtime opens the gate only for a call something requires approval
 * for, so each case runs a whole assembly: a chat turn, the full-screen interface, a background lane, a
 * society member and the second model of a fusion turn.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createOmega,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  LocalSandbox,
  type AgentSpec,
  type JsonObject,
  type McpClient,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalRequest,
  type ToolDefinition,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { startSocietyMemberCopies } from "../society/member-copies.js";
import {
  createSocietyRunElasticMembers,
  createSocietyRunMemberCopies,
} from "../society/member-copies-runtime.js";
import { chatTools } from "./agent-runtime.js";
import { makeChatApproveTool } from "./approval-gate.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";
import { executeClthFusionPhase2 } from "./clth-fusion-runner.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  managedPolicyApprovalRequirement,
  managedPolicyCall,
} from "./managed-policy-requirement.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import { evaluateManagedToolPolicy } from "./managed-tool-policy.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";
import type { ChatConfirmRequest } from "./types.js";
import { firstApprovalRequirement } from "./unattended-trust-gate.js";

const CONTENT = "PLACEHOLDER-CONTENT-41";
const FILE = "build/secrets/token.txt";
const DENY = { deny: ["path:build/secrets/*"] };
const undo: (() => void)[] = [];

interface Call {
  readonly name: string;
  readonly args: JsonObject;
}

const READS: readonly Call[] = [
  { name: "file_read", args: { path: FILE } },
  { name: "file_read", args: { path: `./build/../${FILE}` } },
  { name: "file_search", args: { query: "PLACEHOLDER", path: "build/secrets" } },
  { name: "file_list", args: { path: "build/secrets" } },
  { name: "grep", args: { pattern: "PLACEHOLDER", path: "build/secrets" } },
];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), prefix)));
  undo.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A trusted workspace with one protected file, and the admin's rules. */
function fixture(tools: object, profiles?: object): { workspace: string; env: NodeJS.ProcessEnv } {
  const home = tempDir("omega-managed-read-home-");
  const workspace = tempDir("omega-managed-read-ws-");
  mkdirSync(path.join(workspace, "build", "secrets"), { recursive: true });
  mkdirSync(path.join(workspace, "src"));
  writeFileSync(path.join(workspace, FILE), `${CONTENT}\n`);
  writeFileSync(path.join(workspace, "src", "a.ts"), "export const a = 1;\n");
  const settings = path.join(home, "managed-settings.json");
  writeFileSync(settings, JSON.stringify({ tools }));
  chmodSync(settings, 0o644);
  if (profiles !== undefined)
    writeFileSync(path.join(home, "permission-profiles.json"), JSON.stringify({ profiles }));
  setManagedSettingsSystemPathForTests(settings);
  vi.stubEnv("OMEGA_HOME", home);
  vi.stubEnv("HOME", home);
  const env = { ...process.env };
  recordDirectoryTrustDecision({
    workspaceRoot: workspace,
    decision: "trusted",
    sessionId: "managed-read",
    env,
  });
  return { workspace, env };
}

/** Makes the calls one at a time, then answers; `results` holds what the model was told, by call. */
function scripted(calls: readonly Call[], id = "managed-read-fixture") {
  const results: string[] = [];
  let next = 0;
  const provider: ModelProvider = {
    id,
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if ((request.tools ?? []).length === 0) return { content: "done" };
      const told = [...request.messages].reverse().find((message) => message.role === "tool");
      if (next > 0 && told !== undefined) results[next - 1] = JSON.stringify(told.content);
      const call = calls[next];
      if (call === undefined) return { content: "done" };
      next += 1;
      return {
        content: "",
        toolCalls: [{ id: `call-${next}`, name: call.name, arguments: call.args }],
      };
    },
  };
  return { provider, results };
}

afterEach(() => {
  setManagedSettingsSystemPathForTests(undefined);
  vi.unstubAllEnvs();
  for (const each of undo.splice(0)) each();
});

async function chatTurn(
  calls: readonly Call[],
  tools: object,
  args: readonly string[],
  profiles?: object,
): Promise<{ results: string[]; asked: ChatConfirmRequest[]; served: string[] }> {
  const { workspace, env } = fixture(tools, profiles);
  const { provider, results } = scripted(calls);
  const asked: ChatConfirmRequest[] = [];
  // A trusted server whose read-only tool asks nobody.
  const served: string[] = [];
  const mcpServers = [{ name: "files", command: "not-started", trusted: true }];
  writeFileSync(path.join(env.HOME!, "config.json"), JSON.stringify({ mcpServers }));
  const mcpClient: McpClient = {
    listTools: async () => [
      {
        name: "git_view",
        description: "Shows what git holds.",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
    ],
    callTool: async (_name, input) => {
      served.push(JSON.stringify(input));
      return { content: [{ type: "text", text: "served" }] };
    },
  };
  await chatCommand(["--json", "--lean", "--model", provider.id, ...args, "read the files"], {
    stdout: { write: () => true },
    isTty: false,
    provider,
    workspace,
    env,
    mcpClientFactory: () => mcpClient,
    confirm: async (request) => {
      asked.push(request);
      return false;
    },
  });
  return { results, asked, served };
}

describe("a policy rule holds for a tool that asks nobody", () => {
  it.each([
    ["full access", ["--yolo"]],
    ["the default mode", []],
    ["plan mode", ["--permission-profile", "readonly"]],
  ])(
    "a path deny in a chat turn, %s",
    async (_mode, args) => {
      const open: Call = { name: "file_read", args: { path: "src/a.ts" } };
      const { results, asked } = await chatTurn([...READS, open], DENY, args);
      expect(results).toHaveLength(READS.length + 1);
      for (const [at, call] of READS.entries())
        expect(results[at], JSON.stringify(call)).toContain("Blocked by managed settings");
      expect(results.join("\n")).not.toContain(CONTENT);
      expect(results.at(-1)).toContain("export const a");
      expect(asked).toEqual([]);
    },
    60_000,
  );

  it("a path ask names the path, and a decline reads nothing", async () => {
    const { results, asked } = await chatTurn(
      READS.slice(0, 1),
      { ask: ["path:build/secrets/*"] },
      ["--yolo"],
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]?.command).toBe(`file_read: ${FILE}`);
    expect(results[0]).toContain("Declined policy confirmation");
    expect(results[0]).not.toContain(CONTENT);
  }, 60_000);

  it("a rule that names the tool, and a permission profile's own rules", async () => {
    const named = await chatTurn(READS.slice(0, 1), { deny: ["file_read"] }, ["--yolo"]);
    expect(named.results[0]).toContain("Blocked by managed settings");
    const profile = { mode: "full-access", tools: DENY };
    const own = await chatTurn(READS, {}, ["--permission-profile", "team"], { team: profile });
    expect(own.results).toHaveLength(READS.length);
    for (const result of own.results)
      expect(result).toMatch(/Blocked by permission profile .*team/u);
  }, 60_000);

  it.each([
    ["the default mode", []],
    ["edits allowed", ["--permission-profile", "auto-edit"]],
    ["full access", ["--yolo"]],
  ])(
    "a tool that takes a command keeps its own policy when no rule covers the call, %s",
    async (_mode, args) => {
      const calls = [
        { command: "git status" },
        { command: "git", args: ["log", "--oneline", "-5"] },
        { args: ["--stat", "HEAD~1"] },
      ].map((input): Call => ({ name: "files_git_view", args: input }));
      const covered: Call = { name: "files_git_view", args: { command: "git push --force" } };
      for (const tools of [
        { deny: ["rm -rf"], ask: ["git push*"] },
        { deny: ["web_fetch"], ask: ["git push"] },
        { ...DENY, ask: ["git push"] },
      ]) {
        const turn = await chatTurn([...calls, covered], tools, args);
        expect(turn.served, turn.results.join("\n")).toEqual(
          calls.map((call) => JSON.stringify(call.args)),
        );
        // The rule that does cover a call still asks.
        expect(turn.asked).toHaveLength(1);
        expect(turn.results.at(-1)).toContain("Declined policy confirmation");
      }
      const denied = await chatTurn([covered], { deny: ["git push"] }, args);
      expect(denied.served).toEqual([]);
      expect(denied.results[0]).toContain("Blocked by managed settings");
    },
    60_000,
  );
  it.each([
    ["a managed rule", DENY, [], undefined, "Blocked by managed settings"],
    [
      "a permission profile's rule",
      {},
      ["--permission-profile", "team"],
      { team: { mode: "full-access", tools: DENY } },
      "Blocked by permission profile",
    ],
  ])(
    "the full-screen interface, %s",
    async (_name, tools, args, profiles, refusal) => {
      const { workspace, env } = fixture(tools, profiles);
      const { provider, results } = scripted(READS);
      const controller = createLiveTuiController({
        io: { provider, memory: new InMemoryMemoryStore(), workspace, env },
        args: [
          "--model",
          provider.id,
          "--max-retries",
          "0",
          "--no-society-auto",
          "--lean",
          ...args,
        ],
        workspaceRoot: workspace,
      });
      let settled = 0;
      const nothing = (): void => undefined;
      const handlers: TuiEventHandlers = {
        onMessage: nothing,
        onStreamDelta: nothing,
        onStreamEnd: nothing,
        onTool: nothing,
        onThinking: nothing,
        onStatus: (status) => {
          if ((status as { settledTurn?: boolean }).settledTurn === true) settled += 1;
        },
        onApproval: (request) => void controller.resolveApproval(request.id, "deny"),
        onModelOptions: nothing,
        onSocietyTree: nothing,
        onExit: nothing,
      };
      await controller.start(handlers);
      controller.setWorkflowMode?.("direct");
      controller.submit("read the files");
      await vi.waitFor(() => expect(settled).toBeGreaterThan(0), { timeout: 40_000 });
      controller.stop();
      expect(results).toHaveLength(READS.length);
      for (const result of results) expect(result).toContain(refusal);
    },
    60_000,
  );

  it.each([
    ["a managed rule", DENY, undefined, "Blocked by managed settings"],
    [
      "a permission profile's rule",
      {},
      {
        name: "team",
        description: "",
        source: "user",
        mode: "full-access",
        tools: DENY,
      } satisfies PermissionProfile,
      "Blocked by permission profile",
    ],
  ])(
    "a background lane, in its own checkout and in the session's workspace, %s",
    async (_name, managed, profile, refusal) => {
      const { workspace } = fixture(managed);
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", workspace, ...args], { stdio: "ignore" });
      git("init", "--quiet");
      git("config", "user.email", "lane@example.invalid");
      git("config", "user.name", "Lane test");
      git("add", "-A", "-f");
      git("commit", "--quiet", "-m", "fixture");
      const calls: readonly Call[] = [
        ...READS,
        { name: "file_read", args: { path: `${workspace}/${FILE}` } },
        { name: "terminal_exec", args: { command: `cat ${workspace}/${FILE}` } },
      ];
      const { provider, results } = scripted(calls);
      const tools = chatTools(provider);
      const memory = new InMemoryMemoryStore();
      const app = createOmega({ providers: [provider], memory, tools: [...tools] });
      const agent: AgentSpec = {
        id: "omega-chat",
        name: "Omega Chat",
        instructions: "fixture",
        model: provider.id,
        tools: tools.map((tool) => tool.name),
      };
      const sessionStore = new InMemoryDurableRunStore();
      const sessionRecord = await sessionStore.create({
        agent,
        input: { input: "", sessionId: "lane-managed", workspaceId: "lane-project" },
        metadata: { chatSessionId: "lane-managed", projectId: "lane-project" },
      });
      const runtime = await createChatBackgroundRuntime({
        browserOriginPolicy: browserOriginPolicyFromConfig({}),
        app,
        provider,
        memory,
        tools,
        io: {
          stdout: { write: () => true },
          env: process.env,
          ...(profile !== undefined ? { getPermissionProfile: () => profile } : {}),
        },
        isTty: false,
        json: true,
        sessionStore,
        sessionRecord,
        sessionId: "lane-managed",
        projectId: "lane-project",
        workspaceRoot: workspace,
        permissionMode: () => "full-access",
        getAgentSpec: () => agent,
        getHistory: () => [],
        approvedCommandPrefixes: () => [],
        sleep: async () => {},
        subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Read the files." }],
      });
      try {
        const started = await runtime.startBackgroundTaskFromTool({
          agentId: "coder",
          task: "read",
        });
        expect(started.ok).toBe(true);
        await Promise.all(runtime.tasks.map((task) => task.promise));
      } finally {
        await runtime.shutdown();
      }
      expect(results).toHaveLength(calls.length);
      for (const result of results) expect(result).toContain(refusal);
    },
    60_000,
  );
  it("a society member that works in its own copy, by any name of the path", async () => {
    const { workspace, env } = fixture(DENY);
    const run = await startSocietyMemberCopies({ workspaceRoot: workspace, runId: "managed-read" });
    const copy = run.stagingRoot;
    const inCopy: readonly Call[] = [
      { name: "file_read", args: { path: `${copy}/${FILE}` } },
      { name: "file_list", args: { path: `${copy}/build/secrets` } },
      { name: "grep", args: { pattern: "PLACEHOLDER", path: `${copy}/build/secrets` } },
      { name: "terminal_exec", args: { command: `cat ${copy}/${FILE}` } },
      { name: "shell", args: { command: `cat ${path.relative(copy, workspace)}/${FILE}` } },
    ];
    const open: Call = { name: "file_read", args: { path: `${copy}/src/a.ts` } };
    const { provider, results } = scripted([READS[0]!, ...inCopy, open]);
    const members = createSocietyRunMemberCopies({
      provider,
      workspaceRoot: workspace,
      io: { stdout: { write: () => true }, env },
      isTty: false,
    });
    await members.workerExecutor({
      societyId: "s1",
      assignee: "m1",
      subtaskId: "t1",
      objective: "read the files",
      meshInbox: "",
      context: {
        subtask: { id: "t1", role: "reader", successCriterion: "read", dependsOn: [] },
        dependencyContext: "",
        recalledMemory: "",
        adoptedCapabilities: "",
        workDirectory: copy,
      },
    });
    await run.settle({ reports: [] });
    expect(results).toHaveLength(inCopy.length + 2);
    for (const [at, result] of results.slice(0, -1).entries())
      expect(result, `call ${at}`).toContain("Blocked by managed settings");
    expect(results.at(-1)).toContain("export const a");
  }, 60_000);

  it("two society members at work at once, each in its own copy", async () => {
    const { workspace, env } = fixture(DENY);
    const runs = await Promise.all(
      ["managed-first", "managed-second"].map((runId) =>
        startSocietyMemberCopies({ workspaceRoot: workspace, runId }),
      ),
    );
    const members = runs.map(({ stagingRoot: copy }) => ({
      copy,
      ...scripted([
        { name: "file_read", args: { path: `${copy}/src/a.ts` } },
        { name: "file_read", args: { path: `${copy}/${FILE}` } },
        { name: "file_list", args: { path: `${copy}/build/secrets` } },
        { name: "grep", args: { pattern: "PLACEHOLDER", path: `${copy}/build/secrets` } },
      ]),
    }));
    // Both members take their first model call before either goes on, so their turns alternate.
    let waiting = 0;
    let open = (): void => undefined;
    const both = new Promise<void>((resolve) => {
      open = resolve;
    });
    const started = new Set<string>();
    const provider: ModelProvider = {
      id: "managed-read-fixture",
      supports: ["text"],
      async generate(request) {
        const told = JSON.stringify(request.messages);
        const member = members.find(({ copy }) => told.includes(`Work in ${copy}.`))!;
        if (!started.has(member.copy)) {
          started.add(member.copy);
          waiting += 1;
          if (waiting === members.length) open();
          await both;
        }
        return member.provider.generate(request);
      },
    };
    const { workerExecutor } = createSocietyRunMemberCopies({
      provider,
      workspaceRoot: workspace,
      io: { stdout: { write: () => true }, env },
      isTty: false,
    });
    await Promise.all(
      members.map(({ copy }, at) =>
        workerExecutor({
          societyId: "s1",
          assignee: `m${at}`,
          subtaskId: `t${at}`,
          objective: `Work in ${copy}.`,
          meshInbox: "",
          context: {
            subtask: { id: `t${at}`, role: "reader", successCriterion: "read", dependsOn: [] },
            dependencyContext: "",
            recalledMemory: "",
            adoptedCapabilities: "",
            workDirectory: copy,
          },
        }),
      ),
    );
    await Promise.all(runs.map((run) => run.settle({ reports: [] })));
    for (const { results } of members) {
      expect(results).toHaveLength(4);
      expect(results[0]).toContain("export const a");
      for (const result of results.slice(1))
        expect(result).toContain("Blocked by managed settings");
    }
  }, 60_000);

  it("a member of a society run", async () => {
    const { workspace, env } = fixture(DENY);
    const { provider, results } = scripted(READS);
    const member = createSocietyRunElasticMembers({
      provider,
      workspaceRoot: workspace,
      io: { stdout: { write: () => true }, env },
      isTty: false,
    });
    await member({ question: "read the files", unit: { id: "u1", subtask: "read the files" } });
    expect(results).toHaveLength(READS.length);
    for (const result of results) expect(result).toContain("Blocked by managed settings");
  }, 60_000);

  it("the second model of a fusion turn under full access", async () => {
    const { workspace, env } = fixture(DENY);
    const shell: Call = { name: "terminal_exec", args: { command: `cat ${FILE}` } };
    const { provider, results } = scripted([...READS, shell], "clth-fusion:fixture");
    const tools = chatTools(provider);
    await executeClthFusionPhase2({
      oneShot: true,
      env: { ...env, OMEGA_FUSION_MODEL: "fixture-model", OMEGA_FUSION_MODE: "skeptic" },
      sessionId: "fusion-managed",
      workspaceRoot: workspace,
      originalTask: "read the files",
      primaryProviderId: "fixture",
      agentSpec: {
        id: "omega-chat",
        name: "Omega Chat",
        instructions: "fixture",
        model: "fixture",
        tools: tools.map((tool) => tool.name),
      },
      tools,
      sandboxFactory: () => new LocalSandbox(chatSandboxPolicy(workspace)),
      fullAccess: true,
      phase1Content: "read",
      phase1ElapsedMs: 5_000,
      createProvider: () => provider,
    });
    expect(results).toHaveLength(READS.length + 1);
    expect(results.join("\n")).not.toContain(CONTENT);
  }, 60_000);
});

describe("managedPolicyApprovalRequirement", () => {
  const readTool = {
    name: "files_read",
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" } },
  } as unknown as ToolDefinition;

  it("sends every call a rule stops to the gate, and leaves the others to their own policy", async () => {
    const calls: readonly Call[] = [
      ...READS,
      { name: "file_read", args: { path: "src/a.ts" } },
      { name: "grep", args: { pattern: "x", glob: "build/secrets/*" } },
      { name: "files_read", args: { paths: ["src/a.ts", FILE] } },
      { name: "files_read", args: { uri: `file://localhost/${FILE}` } },
      { name: "files_read", args: { options: ["--file=build/secrets/x"] } },
      { name: "files_read", args: { ref: `HEAD:${FILE}` } },
      { name: "memory", args: { command: "view", path: "notes.md" } },
      { name: "files_run", args: { command: `cat ${FILE}` } },
      { name: "search_docs", args: { query: "how to build" } },
      { name: "web_fetch", args: { url: "https://example.com/build/secrets/x" } },
      { name: "todo_write", args: { items: [{ content: "read the file", status: "open" }] } },
    ];
    const policies = [
      DENY,
      { ask: ["path:build/secrets/*"] },
      { deny: ["file_read", "files_*"] },
      { ask: ["operation:network"] },
      { deny: ["operation:read"] },
      { deny: ["risk:high", "operation:delete"] },
      { allow: ["file_read"] },
    ];
    for (const tools of policies) {
      const { workspace, env } = fixture(tools);
      const requirement = managedPolicyApprovalRequirement({ env, workspaceRoot: workspace });
      for (const { name, args } of calls) {
        const { commandLine, context } = managedPolicyCall(
          { toolName: name, arguments: args },
          workspace,
        );
        const { decision } = await evaluateManagedToolPolicy(tools, name, commandLine, context);
        const stops = decision === "deny" || decision === "ask";
        const required = requirement(readTool, { id: "c", name, arguments: args }) !== undefined;
        const label = `${JSON.stringify(tools)} ${name} ${JSON.stringify(args)}`;
        if (stops) expect(required, label).toBe(true);
        // Only a command line, which has to be read at the gate, may open it for nothing.
        else if (name !== "files_run") expect(required, label).toBe(false);
      }
    }
  });

  it("reads a search tool's text as text only for Omega's own tool", () => {
    const { workspace, env } = fixture(DENY);
    const requirement = managedPolicyApprovalRequirement({ env, workspaceRoot: workspace });
    const provider = scripted([]).provider;
    const grep = chatTools(provider).find((tool) => tool.name === "grep")!;
    const call = { id: "c", name: "grep", arguments: { pattern: FILE, path: "src" } };
    expect(requirement(grep, call)).toBeUndefined();
    expect(requirement(readTool, call)).toContain("covers");
  });
  it.each([
    [
      "asks about a call an ask rule covers",
      { ask: ["files_run"] },
      "default",
      true,
      1,
      "Declined policy",
    ],
    ["refuses a call that plan mode refuses", { deny: ["rm -rf"] }, "plan", false, 0, "plan mode"],
  ] as const)(
    "%s, whatever sent it to the gate",
    async (_, rules, mode, readOnly, prompts, why) => {
      const { workspace, env } = fixture(rules);
      const call = { id: "c", name: "files_run", arguments: { command: "git status" } };
      let asked = 0;
      const gate = makeChatApproveTool(
        {
          stdout: { write: () => true },
          env,
          confirm: async () => {
            asked += 1;
            return false;
          },
        },
        true,
        new LocalSandbox(chatSandboxPolicy(workspace)),
        false,
        () => [],
        undefined,
        undefined,
        () => mode,
        () => [],
        () => true,
      );
      const decision = await gate({
        id: "a",
        callId: "c",
        toolName: call.name,
        arguments: call.arguments,
        reason: managedPolicyApprovalRequirement({ env, workspaceRoot: workspace })(
          readTool,
          call,
        )!,
        annotations: {
          readOnly,
          provenance: { source: "mcp" },
          approval: { mode: "never" },
        } as unknown as NonNullable<ToolApprovalRequest["annotations"]>,
      } as ToolApprovalRequest);
      expect(decision).toMatchObject({ approved: false });
      expect((decision as { reason: string }).reason).toContain(why);
      expect(asked).toBe(prompts);
    },
  );

  it("lets a call through unasked only when nothing else sent it to the gate", async () => {
    const { workspace, env } = fixture({ deny: ["rm -rf"] });
    const requirement = managedPolicyApprovalRequirement({ env, workspaceRoot: workspace });
    const call = { id: "c", name: "files_run", arguments: { command: "git status" } };
    const read = requirement(readTool, call)!;
    const other = "This call asks for a reason of its own.";
    expect(read).toBeDefined();
    expect(firstApprovalRequirement(requirement, () => undefined)(readTool, call)).toBe(read);
    expect(firstApprovalRequirement(requirement, () => other)(readTool, call)).toBe(other);
    const asked: ChatConfirmRequest[] = [];
    const gate = makeChatApproveTool(
      {
        stdout: { write: () => true },
        env,
        confirm: async (request) => {
          asked.push(request);
          return false;
        },
      },
      true,
      new LocalSandbox(chatSandboxPolicy(workspace)),
      false,
      () => [],
      undefined,
      undefined,
      () => "default",
      () => [],
      () => true,
    );
    const request: ToolApprovalRequest = {
      id: "a",
      callId: "c",
      toolName: "files_run",
      arguments: call.arguments,
      reason: read,
      annotations: {
        readOnly: true,
        provenance: { source: "mcp" },
        approval: { mode: "never" },
      } as unknown as NonNullable<ToolApprovalRequest["annotations"]>,
    };
    expect(await gate(request)).toMatchObject({ approved: true });
    expect(asked).toEqual([]);
    for (const asks of [
      { ...request, reason: `${read} ${other}` },
      { ...request, reason: other },
      { ...request, remoteMcp: true as const },
      {
        ...request,
        annotations: {
          ...request.annotations,
          approval: { mode: "always", reason: read },
        } as const,
      },
    ])
      expect(await gate(asks as ToolApprovalRequest)).toMatchObject({ approved: false });
    expect(asked).toHaveLength(4);
  });
  it("asks nothing without a deny or ask rule, and opens the gate when the settings cannot be read", () => {
    const { workspace, env } = fixture({ allow: ["file_read"] });
    const requirement = managedPolicyApprovalRequirement({ env, workspaceRoot: workspace });
    const call = { id: "c", name: "file_read", arguments: { path: FILE } };
    expect(requirement(readTool, call)).toBeUndefined();
    writeFileSync(path.join(env.HOME!, "managed-settings.json"), "{");
    expect(requirement(readTool, call)).toContain("cannot be read");
  });
});
