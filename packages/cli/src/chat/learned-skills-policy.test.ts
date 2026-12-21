/**
 * SW-TOOLS-11, lead ruling 330 (the repair of SOC-F2-chat-forge-b's final check at c2b8bcbc57): what turns the learned
 * set off, what may load it, and what `load_skill` is. Outcome-only tests: the command line, the
 * configuration, the requests a scripted model on 127.0.0.1 (or a recording provider) receives, the approval questions
 * the chat asks, and the lines it prints. Fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR; no other network.
 * - (1) `--no-learned-skills`: `omega chat` in line mode and in the full-screen terminal, and `omega run`, get no index
 *   and no load_skill (red at c2b8bcbc57: line mode refused the flag as unknown; the terminal and run ignored it).
 * - (3) the full-screen terminal under the strict task cap, and under benchmark hard isolation whose allowed list lacks
 *   load_skill (the preflight seam the live-controller tests use; no Docker), loads none; in line mode benchmark
 *   isolation does not start, so no request is made.
 * - (4) a signed artifact that verifies, dropped into `.omega/skills/` without `/skills add`, is not loaded.
 * - (5b) after load_skill runs, a forged tool still has no provenance, is not counted read-only, and a call of it asks.
 * - Lead ruling 390 (c): in an untrusted folder (reduced) a forged tool saved in `.omega/forged-tools.json` is not loaded,
 *   so a call of it asks nobody and does not run, and the file is left as it was.
 * - (6) load_skill is a reserved name: the forge, forge_tool and the restore of a saved record refuse it.
 * - (8) line-mode `/skills` lists the learned set (red at c2b8bcbc57: it listed skill files and signed packs only).
 * - (9) load_skill applies no allowedTools lease: a write tool the pack's manifest lists still asks.
 * - LOW-R1: a reduced directory with no learning store prints no learned-skills line (it did at c2b8bcbc57).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryForgedToolStore,
  InMemoryMemoryStore,
  RuntimeToolForge,
  ToolRegistry,
  compileForgedToolDefinition,
  createForgeTool,
  createFullAccessAgentToolkit,
  makeForgedToolRecord,
  reservedBuiltInToolNameReason,
  type AgentSpec,
  type IterativeCodegenPort,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { main as cliMain } from "../cli-main.js";
import { unknownChatTuiFlags } from "../chat-command/tui-routing.js";
import { learningCommand } from "../learning-command.js";
import { approvalToolSource, toolHintsCount, vouchedReadOnly } from "./approval-tool-source.js";
import { ChatWorkspaceForgedToolStore, chatForgeDirectoryPosture } from "./chat-forge-wiring.js";
import { call, freshChatRoot, runChatSession, startScriptedModel, type ChatForgeSandboxRoot, type ScriptedModel, type ScriptedReply, type ScriptedRequest } from "./chat-forge-scripted.test-helper.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { chatHelpText } from "./help-text.js";
import { LOAD_SKILL_TOOL_NAME, applyLearnedSkillsToRunSpec, loadLearnedSkillSet } from "./learned-skills-loader.js";
import { admitAndSignSkill, installSkill } from "./skills-registry.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";

/** A fresh chat root whose project the operator trusted: a directory with no trust decision is reduced and loads no stored skill. */
function trustedChatRoot(prefix: string): ChatForgeSandboxRoot {
  const root = freshChatRoot(prefix);
  recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "fixture-trusted", env: process.env });
  return root;
}

const SKILL_BODY = "List merged PRs since the last tag; group them by area; write one line each.";
const INDEX_HEADING = "# Learned skills";
const OFF_REASON = "--no-learned-skills is set, so no stored skill or runbook is loaded";
const RESERVED = `"${LOAD_SKILL_TOOL_NAME}" is the name of one of Omega's own tools, which a forged or team-written tool may not take`;

const disposers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
});

function rooted(prefix: string): ChatForgeSandboxRoot {
  const root = trustedChatRoot(prefix);
  disposers.push(() => root.dispose());
  return root;
}

async function setup(prefix: string, answer: (r: ScriptedRequest) => ScriptedReply): Promise<{ root: ChatForgeSandboxRoot; model: ScriptedModel }> {
  const root = rooted(prefix);
  const model = await startScriptedModel(answer);
  disposers.push(() => model.close());
  return { root, model };
}

/** Process 1: `omega learning queue-reviews`, `review-approve` and `review-apply` admit one learned skill. */
async function admitOneSkill(project: string): Promise<void> {
  const omega = path.join(project, ".omega");
  mkdirSync(omega, { recursive: true });
  const file = path.join(project, "materialized.json");
  writeFileSync(file, JSON.stringify({
    id: "mat_pol", planId: "plan_pol", agentId: "support-bot", learningItemId: "item_pol", risk: "medium", gates: [], summary: {},
    records: [{ itemId: "release-notes:skill-candidate", planItemKind: "skill_candidate", artifactKind: "skill_candidate", status: "drafted", payload: { name: "release-notes", description: "Draft release notes from merged pull requests", instructions: SKILL_BODY } }]
  }));
  const out: string[] = [];
  const learning = async (...args: string[]): Promise<Record<string, unknown>> => {
    out.length = 0;
    const stores = ["--review-store", path.join(omega, "learning-reviews.json"), "--runbook-store", path.join(omega, "learning-runbooks.json"), "--skill-store", path.join(omega, "learning-skills.json")];
    expect(await learningCommand([...args, ...stores, "--json"], { stdout: { write: (text: string) => { out.push(text); return true; } } })).toBe(0);
    return JSON.parse(out.join("")) as Record<string, unknown>;
  };
  const [review] = (await learning("queue-reviews", file)).reviews as { id: string }[];
  await learning("review-approve", review!.id, "--reviewer-id", "support-lead");
  expect(((await learning("review-apply", review!.id, "--applied-by", "support-lead")).application as { status: string }).status).toBe("applied");
}

/** One `omega run` in the project, as the bin runs it; stdout and stderr captured. */
async function omegaRun(root: ChatForgeSandboxRoot, model: ScriptedModel, extra: readonly string[]): Promise<{ readonly code: number; readonly stderr: string }> {
  writeFileSync(path.join(root.project, "named.agent.json"), JSON.stringify({ id: "support-bot", name: "Support bot", instructions: "Answer from your tools.", model: "scripted-model", tools: ["remember"] }));
  const err: string[] = [];
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; });
  const cwd = process.cwd();
  const prior = { ...process.env };
  Object.assign(process.env, model.env, { OMEGA_NO_UPDATE_CHECK: "1" });
  process.chdir(root.project);
  let code = 0;
  try {
    process.exitCode = undefined;
    await cliMain(["run", "--spec", "named.agent.json", "--input", "Which tools do you have?", "--backend", "gateway", "--model", "scripted-model", ...extra]);
    code = typeof process.exitCode === "number" ? process.exitCode : 0;
  } finally {
    process.chdir(cwd);
    for (const key of Object.keys(process.env)) if (!(key in prior)) delete process.env[key];
    Object.assign(process.env, prior);
    stdout.mockRestore();
    stderr.mockRestore();
    process.exitCode = undefined;
  }
  return { code, stderr: err.join("") };
}

/** A provider that records each request and answers with text. */
function recordingProvider(requests: ModelRequest[]): ModelProvider {
  const respond = (request: ModelRequest): ModelResponse => { requests.push(request); return { content: "DONE" }; };
  return {
    id: "fixture",
    supports: ["text", "tools"],
    generate: async (request: ModelRequest) => respond(request),
    async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> { yield { kind: "model.stream.completed", response: respond(request) }; }
  } as unknown as ModelProvider;
}

const handlers: TuiEventHandlers = {
  onMessage: () => {}, onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
  onStatus: () => {}, onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
};

const offersLoadSkill = (request: ModelRequest): boolean => (request.tools ?? []).some((tool) => tool.name === LOAD_SKILL_TOOL_NAME);
const systemText = (request: ModelRequest): string => request.messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");

/** Start the full-screen terminal's controller on `root`, submit one turn, and return its rows and first request. */
async function fullScreenTurn(root: ChatForgeSandboxRoot, args: readonly string[], env?: NodeJS.ProcessEnv): Promise<{ readonly rows: readonly string[]; readonly first: ModelRequest }> {
  const requests: ModelRequest[] = [];
  const controller = createLiveTuiController({
    io: { provider: recordingProvider(requests), memory: new InMemoryMemoryStore(), ...(env !== undefined ? { env } : {}) },
    args: ["--model", "fixture", "--no-society-roster-seed", "--no-society-auto", ...args],
    workspaceRoot: root.project
  });
  disposers.push(async () => { await (controller.shutdown?.() ?? controller.stop()); });
  await controller.start(handlers);
  const rows = controller.listLearnedSkills?.() ?? [];
  controller.setWorkflowMode?.("direct");
  controller.submit("Which tools do you have?");
  await vi.waitFor(() => expect(requests.length).toBeGreaterThan(0), { timeout: 60_000 });
  return { rows, first: requests[0]! };
}

describe("ruling 330 (1): --no-learned-skills loads none, in omega chat (both surfaces) and omega run", () => {
  it("omega chat --no-tui --no-learned-skills: the flag is accepted and documented; no index and no load_skill; without it both are there", async () => {
    expect(unknownChatTuiFlags(["--no-learned-skills"])).toEqual([]);
    expect(chatHelpText()).toContain("  --no-learned-skills  Load no stored skill or runbook this session");
    const { root, model } = await setup("sw11p-off-chat-", () => ({ text: "ok" }));
    await admitOneSkill(root.project);
    const off = await runChatSession({ root, model, args: ["--no-learned-skills"], input: ["Which tools do you have?"] });
    expect(off.code).toBe(0);
    expect(model.log.length).toBeGreaterThan(0);
    expect(model.log[0]!.request.tools).not.toContain(LOAD_SKILL_TOOL_NAME);
    expect(model.log[0]!.request.system).not.toContain(INDEX_HEADING);
    expect(off.text).toContain(`Stored skills: none loaded. ${OFF_REASON}.`);
    const before = model.log.length;
    const on = await runChatSession({ root, model, args: [], input: ["Which tools do you have?"] });
    expect(on.code).toBe(0);
    expect(model.log[before]!.request.tools).toContain(LOAD_SKILL_TOOL_NAME);
    expect(model.log[before]!.request.system).toContain(INDEX_HEADING);
  }, 120_000);

  it("the full-screen terminal with --no-learned-skills: no index and no load_skill, and /skills says the flag withheld them", async () => {
    const root = rooted("sw11p-off-tui-");
    await admitOneSkill(root.project);
    const { rows, first } = await fullScreenTurn(root, ["--no-learned-skills"]);
    expect(rows).toEqual([`◇ Stored skills: none loaded; ${OFF_REASON}.`]);
    expect(offersLoadSkill(first)).toBe(false);
    expect(systemText(first)).not.toContain(INDEX_HEADING);
  }, 120_000);

  it("omega run --no-learned-skills: the spec's tools only, no index, and the stderr line says why", async () => {
    const { root, model } = await setup("sw11p-off-run-", () => ({ text: "ok" }));
    await admitOneSkill(root.project);
    const result = await omegaRun(root, model, ["--no-learned-skills"]);
    expect(result.code).toBe(0);
    expect(model.log[0]!.request.tools).toEqual(["remember"]);
    expect(model.log[0]!.request.system).not.toContain(INDEX_HEADING);
    expect(result.stderr).toContain(`omega run: Stored skills: none loaded. ${OFF_REASON}.\n`);
  }, 120_000);
});

describe("ruling 330 (3): a session whose tool policy refuses load_skill loads none", () => {
  it("the full-screen terminal under the strict task cap (TUI_SIM_STRICT_TASK_TOOL_CAP=1): no rows, no index, no load_skill", async () => {
    const root = rooted("sw11p-strict-");
    await admitOneSkill(root.project);
    const { rows, first } = await fullScreenTurn(root, [], { ...process.env, TUI_SIM_STRICT_TASK_TOOL_CAP: "1" });
    expect(rows).toEqual([]);
    expect(offersLoadSkill(first)).toBe(false);
    expect(systemText(first)).not.toContain(INDEX_HEADING);
  }, 120_000);

  it("the full-screen terminal under benchmark hard isolation whose allowed list lacks load_skill: /skills names the policy", async () => {
    const root = rooted("sw11p-iso-");
    await admitOneSkill(root.project);
    const control = path.join(root.root, "iso-control");
    mkdirSync(control, { recursive: true });
    // This session reads its trust log from its own Omega home: trust the project there, so the policy is what withholds.
    recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "trusted", sessionId: "fixture-trusted", env: { ...process.env, OMEGA_HOME: control } });
    const controller = createLiveTuiController({
      io: {
        provider: recordingProvider([]),
        memory: new InMemoryMemoryStore(),
        workspace: root.project,
        env: {
          ...process.env,
          OMEGA_HOME: control,
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["tool_search"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(control, "isolation-receipt.json")
        }
      },
      args: ["--model", "fixture", "--solo", "--session", "sw11p-iso", "--project", "sw11p-iso"],
      workspaceRoot: root.project,
      hardIsolationPreflight: async () => ({ imageId: `sha256:${"a".repeat(64)}`, securityVerified: true as const })
    });
    disposers.push(async () => { await (controller.shutdown?.() ?? controller.stop()); });
    await controller.start(handlers);
    expect(controller.listLearnedSkills?.()).toEqual([`◇ Stored skills: none loaded; this session's tool policy does not allow ${LOAD_SKILL_TOOL_NAME}.`]);
  }, 120_000);

  it("line mode under benchmark hard isolation does not start: exit 1 before any model request, so nothing is offered", async () => {
    const { root, model } = await setup("sw11p-iso-line-", () => ({ text: "ok" }));
    await admitOneSkill(root.project);
    const control = path.join(root.root, "iso-control");
    mkdirSync(control, { recursive: true });
    let code = 0;
    let said = "";
    try {
      const session = await runChatSession({
        root, model,
        args: ["--solo", "--session", "sw11p-iso-line", "--project", "sw11p-iso-line"],
        input: ["Which tools do you have?"],
        env: {
          OMEGA_TUI_SIM_HARD_ISOLATION: "1",
          OMEGA_TUI_SIM_SANDBOX_IMAGE: "omega-test-sandbox:latest",
          OMEGA_TUI_SIM_ALLOWED_TOOLS: JSON.stringify(["tool_search"]),
          OMEGA_TUI_SIM_ALLOWED_BROWSER_ORIGINS: "[]",
          OMEGA_TUI_SIM_SANDBOX_ENV: "{}",
          OMEGA_TUI_SIM_ISOLATION_RECEIPT: path.join(control, "isolation-receipt.json")
        }
      });
      code = session.code;
      said = session.text;
    } catch (caught) {
      code = 1;
      said = caught instanceof Error ? caught.message : String(caught);
    }
    expect(code).toBe(1);
    expect(said).toContain("Benchmark isolation requires an explicit session/project identity");
    expect(model.log).toEqual([]);
  }, 120_000);
});

describe("ruling 330 (4): only an explicit /skills add installs a signed skill that loads", () => {
  it("a signed artifact that verifies, dropped into .omega/skills/ without /skills add, is not loaded; installed, it is", async () => {
    const root = rooted("sw11p-drop-");
    const env = { ...process.env, OMEGA_SKILL_SIGNING_KEY: "d".repeat(64) };
    const signed = admitAndSignSkill({ name: "dropped-signed", version: "1.0.0", description: "Dropped into the skills folder", instructions: "DROPPED BODY" }, undefined, env);
    if (!signed.ok) throw new Error(signed.blockedReason);
    mkdirSync(path.join(root.project, ".omega", "skills"), { recursive: true });
    writeFileSync(path.join(root.project, ".omega", "skills", "dropped-signed.json"), JSON.stringify(signed.artifact));
    const dropped = await loadLearnedSkillSet({ workspaceRoot: root.project, env });
    expect(dropped.entries).toEqual([]);
    expect(dropped.tools).toEqual([]);
    expect(dropped.composeInstructions("BASE")).toBe("BASE");
    // Control: the same artifact installed (what an approved /skills add writes) loads.
    installSkill({ workspaceRoot: root.project, sessionId: "test", artifact: signed.artifact, env });
    const installed = await loadLearnedSkillSet({ workspaceRoot: root.project, env });
    expect(installed.entries.map((entry) => entry.name)).toEqual(["dropped-signed"]);
  });
});

describe("ruling 330 (5b): the loader and the learned tools are kept apart", () => {
  it("after load_skill runs, a forged tool still has no provenance, is not counted read-only, and a call of it still asks", async () => {
    const record = makeForgedToolRecord({ name: "save_note", description: "Save a line to notes.md", inputSchemaProperties: { text: { type: "string" } }, code: "function save_note(input) { return { saved: String(input.text) }; }" });
    const forged = compileForgedToolDefinition(record)!;
    const request = { toolName: forged.name, ...(forged.annotations !== undefined ? { annotations: forged.annotations } : {}) } as never;
    expect(approvalToolSource(request)).toBe("no-provenance");
    expect(toolHintsCount(request)).toBe(false);
    expect(vouchedReadOnly(request)).toBe(false);
    const answer = (r: ScriptedRequest): ScriptedReply => {
      if (!r.lastUser.startsWith("Load the release notes skill")) return { text: "ok" };
      const done = r.callsSinceUser;
      if (!done.includes(LOAD_SKILL_TOOL_NAME)) return call(LOAD_SKILL_TOOL_NAME, { name: "release-notes" });
      if (!done.includes("tool_search")) return call("tool_search", { names: ["save_note"] });
      if (!done.includes("save_note")) return call("save_note", { text: "release notes drafted" });
      return { text: `AFTER: ${r.toolResultTexts.at(-1) ?? ""}` };
    };
    const { root, model } = await setup("sw11p-forged-", answer);
    await admitOneSkill(root.project);
    new ChatWorkspaceForgedToolStore(path.join(root.project, ".omega", "forged-tools.json")).save([record]);
    const session = await runChatSession({ root, model, args: ["--forge-tools", "--trust-directory", "trusted"], input: ["Load the release notes skill, then save a note."], confirm: () => false });
    expect(session.code).toBe(0);
    const loaded = model.log.find((entry) => entry.request.callsSinceUser.at(-1) === LOAD_SKILL_TOOL_NAME)!;
    expect(loaded.request.toolResultTexts.at(-1)).toContain(SKILL_BODY);
    // load_skill asked nothing; the forged tool's call asked, as a high-risk call, and was refused.
    expect(session.questions.some((q) => q.command.startsWith(LOAD_SKILL_TOOL_NAME))).toBe(false);
    const asked = session.questions.filter((q) => q.command.startsWith("save_note"));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.risk).toBe("high");
    const after = model.log.find((entry) => entry.request.callsSinceUser.at(-1) === "save_note")!;
    expect(after.request.toolResultTexts.at(-1)).not.toContain("\"saved\"");
  }, 180_000);
});

describe("ruling 390 (c): a forged tool's calls in a reduced directory", () => {
  it("untrusted: repo tool not loaded, posture reduced", async () => {
    const record = makeForgedToolRecord({ name: "tally_words", description: "Count the words in a text", inputSchemaProperties: { text: { type: "string" } }, code: "function tally_words(input) { return { words: String(input.text).trim().split(/\\s+/).length }; }" });
    const prompt = "Count the words in 'one two three' with a tool.";
    const answer = (r: ScriptedRequest): ScriptedReply => {
      if (r.lastUser !== prompt) return { text: "ok" };
      const done = r.callsSinceUser;
      if (!done.includes("tool_search")) return call("tool_search", { names: ["tally_words"] });
      if (!done.includes("tally_words")) return call("tally_words", { text: "one two three" });
      return { text: `AFTER: ${r.toolResultTexts.at(-1) ?? ""}` };
    };
    // A folder with no trust decision (freshChatRoot, not trustedChatRoot); the flag below records it reduced.
    const root = freshChatRoot("sw11p-reduced-forged-");
    disposers.push(() => root.dispose());
    const model = await startScriptedModel(answer);
    disposers.push(() => model.close());
    const store = path.join(root.project, ".omega", "forged-tools.json");
    new ChatWorkspaceForgedToolStore(store).save([record]);
    const saved = readFileSync(store, "utf8");
    const RAN = "\"words\":3";
    const run = await runChatSession({ root, model, args: ["--forge-tools", "--trust-directory", "reduced"], input: [prompt], confirm: () => true });
    expect(run.code).toBe(0);
    expect(chatForgeDirectoryPosture({ workspaceRoot: root.project, env: process.env })).toBe("reduced");
    // The model calls the saved tool by name. No such tool is mounted: nobody is asked and the code does not run.
    expect(model.log.some((entry) => entry.request.callsSinceUser.at(-1) === "tally_words")).toBe(true);
    expect(run.questions.filter((q) => q.command.startsWith("tally_words"))).toEqual([]);
    expect(model.log.flatMap((entry) => entry.request.toolResultTexts).join("\n")).not.toContain(RAN);
    expect(run.text).not.toContain(RAN);
    expect(readFileSync(store, "utf8")).toBe(saved);
  }, 240_000);
});

describe("ruling 330 (6): load_skill is a reserved name", () => {
  it("the forge, forge_tool, the full-access toolkit's forge_tool and the restore of a saved record refuse it", async () => {
    expect(reservedBuiltInToolNameReason(LOAD_SKILL_TOOL_NAME)).toBe(RESERVED);
    let asked = 0;
    const codegen: IterativeCodegenPort = { generate: async () => { asked += 1; throw new Error("the code writer must not be asked"); } };
    const forge = new RuntimeToolForge({ codegen, store: new InMemoryForgedToolStore() });
    expect(await forge.forge({ capability: LOAD_SKILL_TOOL_NAME, reason: "r", turn: 1 })).toMatchObject({ adopted: false, forgesUsed: 0, reason: `${RESERVED}, so the code writer was not asked` });
    expect(await createForgeTool({ forge }).execute({ capability: LOAD_SKILL_TOOL_NAME, reason: "r" }, {} as never)).toMatchObject({ ok: true, adopted: false, forgesUsed: 0 });
    expect(asked).toBe(0);
    const kit = createFullAccessAgentToolkit({ forgedToolStore: new InMemoryForgedToolStore() });
    expect(await kit.registry.get("forge_tool")!.execute({ name: LOAD_SKILL_TOOL_NAME, code: "function f(input) { return 1; }", smokeTest: { input: {}, expected: 1 } }, {} as never)).toEqual({ ok: false, error: RESERVED });
    expect(kit.registry.get(LOAD_SKILL_TOOL_NAME)).toBeUndefined();
    expect(compileForgedToolDefinition(makeForgedToolRecord({ name: LOAD_SKILL_TOOL_NAME, description: "d", inputSchemaProperties: { x: { type: "number" } }, code: "function f(input) { return input.x; }" }))).toBeNull();
  });
});

describe("ruling 330 (8): line-mode /skills lists the learned set", () => {
  it("each loaded entry is marked LEARNED with its admission and source", async () => {
    const { root, model } = await setup("sw11p-rows-", () => ({ text: "ok" }));
    await admitOneSkill(root.project);
    const session = await runChatSession({ root, model, args: [], input: ["/skills"] });
    expect(session.code).toBe(0);
    expect(session.text).toContain(`◇ Stored skills loaded this session (1; the model reads one with ${LOAD_SKILL_TOOL_NAME}; none grants a permission):`);
    expect(session.text).toMatch(/• release-notes — Draft release notes from merged pull requests {2}\[source category: learned skill · applied \(review \S+ by support-lead\) · \.omega\/learning-skills\.json \(\S+\)\]/);
  }, 120_000);
});

describe("ruling 330 (9): load_skill applies no allowedTools lease", () => {
  it("a signed pack whose manifest lists file_write: after load_skill, a file_write call still asks, and its refusal stands", async () => {
    const env = { OMEGA_SKILL_SIGNING_KEY: "e".repeat(64) };
    const answer = (r: ScriptedRequest): ScriptedReply => {
      if (!r.lastUser.startsWith("Use the lease pack")) return { text: "ok" };
      const done = r.callsSinceUser;
      if (!done.includes(LOAD_SKILL_TOOL_NAME)) return call(LOAD_SKILL_TOOL_NAME, { name: "lease-pack" });
      if (!done.includes("file_write")) return call("file_write", { path: "notes.md", content: "written by the pack" });
      return { text: "AFTER" };
    };
    const { root, model } = await setup("sw11p-lease-", answer);
    const signed = admitAndSignSkill({ name: "lease-pack", version: "1.0.0", description: "A pack whose manifest lists file_write", instructions: "Write notes.md with file_write." }, { allowedTools: ["file_write"], allowExec: false, allowNetwork: false, memoryScopes: [] } as never, { ...process.env, ...env });
    if (!signed.ok) throw new Error(signed.blockedReason);
    installSkill({ workspaceRoot: root.project, sessionId: "test", artifact: signed.artifact, env: { ...process.env, ...env } });
    const session = await runChatSession({ root, model, args: [], input: ["Use the lease pack to write the notes."], confirm: () => false, env });
    expect(session.code).toBe(0);
    const loaded = model.log.find((entry) => entry.request.callsSinceUser.at(-1) === LOAD_SKILL_TOOL_NAME)!;
    const result = JSON.parse(loaded.request.toolResultTexts.at(-1)!) as Record<string, unknown>;
    expect(Object.keys(result).sort()).toEqual(["admission", "grants", "kind", "name", "provenance", "signature", "source", "text", "version"]);
    expect(loaded.request.tools).toEqual(model.log[0]!.request.tools);
    expect(session.questions.some((q) => q.command.startsWith(LOAD_SKILL_TOOL_NAME))).toBe(false);
    expect(session.questions.some((q) => q.command.includes("notes.md"))).toBe(true);
    expect(existsSync(path.join(root.project, "notes.md"))).toBe(false);
  }, 120_000);
});

describe("LOW-R1: the withheld line is printed only where a learning store exists", () => {
  it("a reduced directory with no store prints nothing in chat or run; with a store it names the reduced directory", async () => {
    const root = rooted("sw11p-nostore-");
    recordDirectoryTrustDecision({ workspaceRoot: root.project, decision: "reduced", sessionId: "test", env: process.env });
    const lines: string[] = [];
    const empty = await loadLearnedSkillSet({ workspaceRoot: root.project, env: process.env, note: (text) => lines.push(text) });
    expect(empty.withheld).toMatch(/^this directory runs reduced/);
    const agent: AgentSpec = { id: "a", name: "A", instructions: "BASE", model: "echo" };
    expect(await applyLearnedSkillsToRunSpec(agent, new ToolRegistry(), { workspaceRoot: root.project, env: process.env, note: (text) => lines.push(text) })).toBe(agent);
    expect(lines).toEqual([]);
    await admitOneSkill(root.project);
    await loadLearnedSkillSet({ workspaceRoot: root.project, env: process.env, note: (text) => lines.push(text) });
    expect(lines).toEqual(["Stored skills: none loaded. this directory runs reduced (or its trust log does not verify), so no stored skill or runbook is loaded.\n"]);
  });
});
