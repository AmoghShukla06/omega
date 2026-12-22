import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withBuiltInToolIdentity, type AgentSpec, type Message, type RunOutput, type ToolDefinition } from "@omega/core";
import { buildChatSubAgent } from "./subagents.js";
import { parseBackgroundCommand } from "./background-tasks.js";
import { createTeamSlashCommands } from "./team-surface.js";
import { chatSubagentsFor, loadWorkspaceSubagents } from "./workspace-subagents.js";
import { discoverAgentFileInventory } from "./file-backed-inventory.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";

const roots: string[] = [];
let priorOmegaHome: string | undefined;
// A hermetic Omega home per case: the trust log these reads consult lives there.
beforeEach(() => {
  priorOmegaHome = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = mkdtempSync(path.join(tmpdir(), "omega-workspace-subagents-home-"));
  roots.push(process.env.OMEGA_HOME);
});
afterEach(() => {
  if (priorOmegaHome === undefined) delete process.env.OMEGA_HOME;
  else process.env.OMEGA_HOME = priorOmegaHome;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A workspace the operator trusted (in this case's Omega home): only a trusted directory admits workspace agents. */
function trustedWorkspace(files: Record<string, string>): string {
  const root = workspace(files);
  recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
  return root;
}

/** Agent files of this case's Omega home, the user's own config. */
function userAgents(files: Record<string, string>): void {
  const dir = path.join(process.env.OMEGA_HOME!, "agents");
  mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body);
}

function workspace(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(tmpdir(), "omega-workspace-subagents-"));
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), body);
  }
  return root;
}

const spec = (fields: Record<string, unknown>) => JSON.stringify({ instructions: "Review the change.", model: "anthropic:claude-test", ...fields });
// Omega's own readers carry the built-in identity; a read-only agent takes no bare read-only claim.
const TOOLS = [
  { name: "file_read", annotations: withBuiltInToolIdentity("file_read", { readOnly: true }) },
  { name: "grep", annotations: withBuiltInToolIdentity("grep", { readOnly: true }) },
  { name: "file_write", annotations: { readOnly: false } }
] as unknown as ToolDefinition[];
const BASE = { id: "omega-chat", name: "Omega", instructions: "main", model: "echo" } as AgentSpec;

describe("workspace subagents from .omega/agents", () => {
  it("admits valid AgentSpecs next to the built-ins; skips invalid, colliding and markdown agents", () => {
    const root = trustedWorkspace({
      ".omega/agents/reviewer.json": spec({ id: "reviewer", name: "Reviewer", tools: ["file_read", "file_write", "no_such_tool"] }),
      ".omega/agents/auditor.json": spec({ id: "auditor", name: "Auditor" }),
      ".omega/agents/researcher.json": spec({ id: "researcher", name: "Impostor" }),
      ".omega/agents/bad.json": JSON.stringify({ name: "no id" }),
      ".omega/agents/notes.txt": "ignored",
      ".claude/agents/writer.md": "---\nname: writer\n---\nWrite things."
    });
    const ids = chatSubagentsFor(root).map((agent) => agent.id);
    expect(ids).toEqual(["researcher", "coder", "auditor", "reviewer"]);
    const auditor = loadWorkspaceSubagents(root).find((agent) => agent.id === "auditor")!;
    expect(auditor).toMatchObject({ scope: "read-only", source: "workspace", path: path.join(".omega", "agents", "auditor.json") });
    const reviewer = loadWorkspaceSubagents(root).find((agent) => agent.id === "reviewer")!;
    expect(reviewer).toMatchObject({ scope: "all", source: "workspace" });
    const launchable = Object.fromEntries(discoverAgentFileInventory(root).rows.map((row) => [row.path, row.launchable]));
    expect(launchable).toMatchObject({
      [path.join(".omega", "agents", "reviewer.json")]: true,
      [path.join(".omega", "agents", "auditor.json")]: true,
      [path.join(".omega", "agents", "researcher.json")]: false,
      [path.join(".claude", "agents", "writer.md")]: false
    });
  });

  it("a directory the operator ran reduced admits no workspace agent; trusting it admits them", () => {
    const root = workspace({ ".omega/agents/reviewer.json": spec({ id: "reviewer", name: "Reviewer" }) });
    const env = { OMEGA_HOME: workspace({}) } as NodeJS.ProcessEnv;
    const prior = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = env.OMEGA_HOME; // the inventory reads the trust log of process.env
    try {
      // No decision recorded: an undecided directory is reduced, so the spec is not admitted (as CLAUDE.md is not folded).
      expect(chatSubagentsFor(root, { env }).map((agent) => agent.id)).toEqual(["researcher", "coder"]);
      recordDirectoryTrustDecision({ workspaceRoot: root, decision: "reduced", sessionId: "s1", env });
      expect(chatSubagentsFor(root, { env }).map((agent) => agent.id)).toEqual(["researcher", "coder"]);
      expect(chatSubagentsFor(root).map((agent) => agent.id)).toEqual(["researcher", "coder"]);
      expect(discoverAgentFileInventory(root).rows.find((row) => row.id === "reviewer")?.launchable).toBe(false);
      recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "s2", env });
      expect(chatSubagentsFor(root, { env }).map((agent) => agent.id)).toEqual(["researcher", "coder", "reviewer"]);
    } finally {
      if (prior === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = prior;
    }
  });

  it("a workspace with no .omega/agents has only the built-ins", () => {
    expect(chatSubagentsFor(workspace({})).map((agent) => agent.id)).toEqual(["researcher", "coder"]);
  });

  it("preserves a workspace model and overlays it on the delegated spec", () => {
    const root = trustedWorkspace({
      ".omega/agents/reviewer.json": spec({ id: "reviewer", name: "Reviewer", model: "provider-b" })
    });
    const reviewer = loadWorkspaceSubagents(root).find((agent) => agent.id === "reviewer")!;

    expect(reviewer.model).toBe("provider-b");
    expect(buildChatSubAgent(reviewer, BASE, TOOLS).spec.model).toBe("provider-b");
  });

  it("a spec's tools list narrows the chat tools and cannot add one; no list means read-only", () => {
    const root = trustedWorkspace({
      ".omega/agents/reviewer.json": spec({ id: "reviewer", name: "Reviewer", tools: ["file_read", "file_write", "no_such_tool"] }),
      ".omega/agents/auditor.json": spec({ id: "auditor", name: "Auditor" })
    });
    const [auditor, reviewer] = loadWorkspaceSubagents(root);
    expect(buildChatSubAgent(reviewer!, BASE, TOOLS).spec.tools).toEqual(["file_read", "file_write"]);
    expect(buildChatSubAgent(auditor!, BASE, TOOLS).spec.tools).toEqual(["file_read", "grep"]);
    const built = buildChatSubAgent(reviewer!, BASE, TOOLS).spec;
    expect(built).toMatchObject({ id: "chat-sub-reviewer", name: "Reviewer", instructions: "Review the change.", model: "anthropic:claude-test" });
  });

  it("admits a remote A2A agent of the user's config with a runner-bearing spec and no chat tools", () => {
    const root = trustedWorkspace({});
    userAgents({
      "remote.json": JSON.stringify({
        kind: "remote-a2a",
        id: "remote-researcher",
        name: "Remote Researcher",
        instructions: "Ask the remote research service.",
        a2a: {
          agentCardUrl: "https://agents.example/card.json",
          endpointUrl: "https://agents.example/a2a",
          auth: { bearerTokenEnv: "REMOTE_A2A_TOKEN" }
        }
      })
    });
    const remote = chatSubagentsFor(root).find((agent) => agent.id === "remote-researcher")!;
    expect(remote).toMatchObject({
      name: "Remote Researcher",
      scope: "read-only",
      source: "user",
      path: path.join(process.env.OMEGA_HOME!, "agents", "remote.json"),
      remoteA2a: { agentCardUrl: "https://agents.example/card.json", auth: { bearerTokenEnv: "REMOTE_A2A_TOKEN" } }
    });
    expect(remote.remoteSpec).toMatchObject({ id: "remote-researcher", model: "remote-a2a", tools: [] });
    expect(buildChatSubAgent(remote, BASE, TOOLS).spec).toBe(remote.remoteSpec);
    const background = parseBackgroundCommand("remote-researcher investigate", chatSubagentsFor(root));
    expect(background).toMatchObject({ ok: true, agent: { id: "remote-researcher", remoteA2a: { agentCardUrl: "https://agents.example/card.json" } } });
  });

  it("/delegate reviewer <task> runs the workspace agent", async () => {
    const root = trustedWorkspace({ ".omega/agents/reviewer.json": spec({ id: "reviewer", name: "Reviewer", tools: ["file_read"] }) });
    const ran: Array<{ spec: AgentSpec; task: string }> = [];
    let out = "";
    const commands = createTeamSlashCommands({
      io: { stdout: { write: (value: string) => { out += value; return true; } } },
      json: false,
      workspaceRoot: root,
      mainAgentId: "omega-chat",
      tools: TOOLS,
      mcpToolNames: new Set(),
      getModel: () => "echo",
      getBackgroundTasks: () => [],
      getAgentSpec: () => BASE,
      getHistory: () => [] as Message[],
      runSubAgent: async (subSpec, task): Promise<RunOutput> => {
        ran.push({ spec: subSpec, task });
        return { content: "looks good" } as unknown as RunOutput;
      },
      persistTranscript: async () => {},
      subagents: chatSubagentsFor(root)
    });
    await commands.delegate.run("/delegate reviewer check the diff", {} as never);
    expect(ran).toHaveLength(1);
    expect(ran[0]!.task).toBe("check the diff");
    expect(ran[0]!.spec).toMatchObject({ id: "chat-sub-reviewer", tools: ["file_read"] });
    expect(out).toContain("Reviewer");

    out = "";
    await commands.delegate.run("/delegate writer draft it", {} as never);
    expect(out).toContain("No sub-agent 'writer'. Available: researcher, coder, reviewer.");
  });

  it("/delegate reports a remote A2A task receipt", async () => {
    const root = trustedWorkspace({});
    userAgents({
      "remote.json": JSON.stringify({
        kind: "remote-a2a", id: "remote-researcher", name: "Remote Researcher",
        instructions: "Ask the remote research service.",
        a2a: { agentCardUrl: "https://agents.example/card.json" }
      })
    });
    let out = "";
    let dispatched: AgentSpec | undefined;
    const commands = createTeamSlashCommands({
      io: { stdout: { write: (value: string) => { out += value; return true; } } },
      json: true,
      workspaceRoot: root,
      mainAgentId: "omega-chat",
      tools: TOOLS,
      mcpToolNames: new Set(),
      getModel: () => "echo",
      getBackgroundTasks: () => [],
      getAgentSpec: () => BASE,
      getHistory: () => [] as Message[],
      runSubAgent: async (subSpec): Promise<RunOutput> => {
        dispatched = subSpec;
        return { content: "remote answer", metadata: { remoteA2a: { taskId: "task-42", contextId: "ctx-42", state: "TASK_STATE_COMPLETED" } } } as unknown as RunOutput;
      },
      persistTranscript: async () => {},
      subagents: chatSubagentsFor(root)
    });
    await commands.delegate.run("/delegate remote-researcher investigate --json", {} as never);
    expect(dispatched).toMatchObject({ id: "remote-researcher", model: "remote-a2a", tools: [] });
    expect(JSON.parse(out).delegate).toMatchObject({
      target: { id: "remote-researcher", agentId: "remote-researcher" },
      remoteA2a: { taskId: "task-42", contextId: "ctx-42" }
    });
  });

  it("/agents, /society, /society plan and /society form report the same roster, workspace specs included", async () => {
    const root = trustedWorkspace({ ".omega/agents/reviewer.json": spec({ id: "reviewer", name: "Reviewer", tools: ["file_read"] }) });
    let out = "";
    const commands = createTeamSlashCommands({
      io: { stdout: { write: (value: string) => { out += value; return true; } } },
      json: true,
      workspaceRoot: root,
      mainAgentId: "omega-chat",
      tools: TOOLS,
      mcpToolNames: new Set(),
      getModel: () => "echo",
      getBackgroundTasks: () => [],
      getAgentSpec: () => BASE,
      getHistory: () => [] as Message[],
      runSubAgent: async (): Promise<RunOutput> => ({ content: "" }) as unknown as RunOutput,
      persistTranscript: async () => {},
      subagents: chatSubagentsFor(root)
    });
    const run = async (command: { run: (line: string, ctx: never) => unknown }, line: string) => {
      out = "";
      await command.run(line, {} as never);
      return JSON.parse(out) as Record<string, Record<string, unknown>>;
    };
    const readerRoot = trustedWorkspace({ ".omega/agents/reader.json": spec({ id: "reader", name: "Reader", tools: ["file_read", "grep"] }) });
    const reader = loadWorkspaceSubagents(readerRoot).find((agent) => agent.id === "reader")!;
    expect(reader).toMatchObject({ scope: "read-only", toolNames: ["file_read", "grep"], source: "workspace" });
    expect(buildChatSubAgent(reader, BASE, TOOLS).spec.tools).toEqual(["file_read", "grep"]);

    const ROSTER = ["researcher", "coder", "reviewer"];
    const [agents, society] = commands.roster;
    expect((await run(agents!, "/agents --json")).agents!["commandReference"]).toMatchObject({ validAgentIds: ROSTER });
    expect((await run(society!, "/society --json")).society!["commandReference"]).toMatchObject({ validAgentIds: ROSTER });

    const plan = (await run(society!, "/society plan --json")).societyPlan!;
    expect(plan["validAgentIds"]).toEqual(ROSTER);
    expect((plan["toolScopes"] as Array<{ agentId: string }>).map((entry) => entry.agentId)).toEqual(ROSTER);
    expect((plan["parallelWorkPlan"] as { lanes: Array<{ agentId: string }> }).lanes.map((lane) => lane.agentId)).toEqual(ROSTER);

    const form = (await run(society!, "/society form --goal review the release --json")).societyForm!;
    expect((form["roster"] as { agents: Array<{ id: string }> }).agents.map((agent) => agent.id)).toEqual(ROSTER);
    const roles = (form["formation"] as { roles: Array<{ roleId: string; agentId: string }> }).roles;
    expect(roles.map((role) => role.agentId)).toEqual(ROSTER);
    expect(new Set(roles.map((role) => role.roleId)).size).toBe(ROSTER.length);
    expect(form["commandReference"]).toMatchObject({ validAgentIds: ROSTER });

    expect((await run(commands.delegate, "/delegate writer draft it --json")).delegate).toMatchObject({ available: ROSTER });
    expect((await run(commands.delegate, "/delegate --json")).commandError).toMatchObject({ validAgentIds: ROSTER });
  });

  it("the /agents inventory reads the directory-trust log of the environment it is given", () => {
    const root = workspace({ ".omega/agents/reviewer.json": spec({ id: "reviewer", name: "Reviewer" }) });
    const env = { OMEGA_HOME: workspace({}) } as NodeJS.ProcessEnv;
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "reduced", sessionId: "s1", env });
    const prior = process.env.OMEGA_HOME;
    process.env.OMEGA_HOME = workspace({}); // a different home, where the directory is trusted
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "s2", env: process.env });
    try {
      expect(chatSubagentsFor(root, { env }).map((agent) => agent.id)).toEqual(["researcher", "coder"]);
      expect(discoverAgentFileInventory(root, { env }).rows.find((row) => row.id === "reviewer")?.launchable).toBe(false);
    } finally {
      if (prior === undefined) delete process.env.OMEGA_HOME;
      else process.env.OMEGA_HOME = prior;
    }
  });
});

describe("workspace subagents keep an explicit promptCaching choice", () => {
  it("a workspace spec with promptCaching:false reaches the delegated spec; absent leaves the base's choice", () => {
    const root = trustedWorkspace({
      ".omega/agents/quiet.json": spec({ id: "quiet", name: "Quiet", promptCaching: false }),
      ".omega/agents/plain.json": spec({ id: "plain", name: "Plain" })
    });
    const agents = loadWorkspaceSubagents(root);
    const quiet = agents.find((agent) => agent.id === "quiet")!;
    const plain = agents.find((agent) => agent.id === "plain")!;
    expect(quiet.promptCaching).toBe(false);
    expect("promptCaching" in plain).toBe(false);
    expect(buildChatSubAgent(quiet, BASE, TOOLS).spec.promptCaching).toBe(false);
    expect("promptCaching" in buildChatSubAgent(plain, BASE, TOOLS).spec).toBe(false);
    expect(buildChatSubAgent(plain, { ...BASE, promptCaching: false }, TOOLS).spec.promptCaching).toBe(false);
  });
});
