import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  OmegaRuntime,
  verifiablyDeleteMemories,
  type DurableRunRecord,
  type MemoryRecord,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type AgentSpec,
  type RunInput,
  type RunOutput,
  type ToolDefinition
} from "@omega/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { chatLaunchError } from "../chat-command/tui-routing.js";
import type { SocietyBrain } from "../society/brain.js";
import { CHAT_AGENT_ID, chatAgent, chatMemoryPolicy, resolveChatUserId } from "./agent-runtime.js";
import { createChatMemoryTools } from "./memory-tools.js";
import { chatSessionSummaries, resolveSessionRecord } from "./session-controls.js";
import { createSessionSearchTool, searchChatSessions } from "./session-search.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import { createToolCapableElasticMemberRunner, createToolCapableSocietyMemberRunner, type ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import type { TuiEventHandlers, TuiStatus } from "./tui/types.js";
import { buildChatWorkflowRunInput } from "./workflow-run-input.js";

// `omega chat --user <id>`: one user's memory and saved sessions inside one project. Evidence class:
// deterministic fixtures. A scripted model drives the real line-mode chatCommand and the real TUI live controller with
// injected in-memory or sealed file stores. No network, no live provider. Synthetic data only.
// The BASE literals in (vi) were captured from 8c31dd53 (the chat with no --user) and are compared byte for byte.

const PROJECT = "acme";
const FACT = "The user's dog is named Biscuit.";
const DANA_SAYS = "Please remember that I have a dog called Biscuit.";
const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' } as const;
const SIDE_AGENTS = ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"];
const FAST = { verifyAttempts: 1, verifyRetryDelayMs: 0 } as const;
/** The tool context a direct `execute` call passes; the memory and search tools read none of it. */
const NO_CONTEXT = {} as Parameters<ToolDefinition["execute"]>[1];

type ToolPlan = (userText: string) => { readonly name: string; readonly arguments: Record<string, string> } | undefined;

/** The scripted model: on a turn whose user text the plan names, it calls one tool, then replies `Noted.`. */
class ScriptedUserModel implements ModelProvider {
  readonly id = "fixture-user";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  readonly toolOutputs = new Map<string, string>();
  private calls = 0;
  constructor(private readonly plan: ToolPlan = () => undefined) {}
  private answer(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.includes(request.agent.id)) return SKEPTIC;
    if (request.messages.some((message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor"))) return SKEPTIC;
    this.requests.push({ ...request, messages: structuredClone(request.messages) });
    for (const message of request.messages) {
      if (message.role === "tool" && message.toolCallId !== undefined) this.toolOutputs.set(message.toolCallId, typeof message.content === "string" ? message.content : JSON.stringify(message.content));
    }
    const lastUser = request.messages.map((message) => message.role).lastIndexOf("user");
    const answered = request.messages.slice(lastUser + 1).some((message) => message.role === "tool");
    const userText = lastUser < 0 ? "" : String(request.messages[lastUser]!.content);
    const call = answered ? undefined : this.plan(userText);
    if (call === undefined) return { content: "Noted." };
    this.calls += 1;
    return { content: "", toolCalls: [{ id: `call-${call.name}-${this.calls}`, name: call.name, arguments: call.arguments }] };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  /** Every tool output the model was shown for this tool name. */
  outputsOf(name: string): string[] {
    return [...this.toolOutputs.entries()].filter(([id]) => id.startsWith(`call-${name}-`)).map(([, content]) => content);
  }
  /** Everything the model was shown, as one string. */
  seen(): string {
    return JSON.stringify(this.requests.map((request) => request.messages));
  }
}

const rememberPlan = (fact: string): ToolPlan => (text) => (text.includes("remember") || text.includes(fact) ? { name: "remember", arguments: { fact } } : undefined);
const recallPlan: ToolPlan = (text) => (text.includes("recall") ? { name: "recall", arguments: { query: "dog" } } : undefined);
const sessionSearchPlan: ToolPlan = (text) => (text.includes("search my sessions") ? { name: "session_search", arguments: { query: "Biscuit" } } : undefined);

const scratch = mkdtempSync(path.join(tmpdir(), "omega-ref1160-chat-user-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

interface Place {
  readonly workspace: string;
  readonly brain: string;
  readonly env: NodeJS.ProcessEnv;
}

/** A fresh git workspace and home; the env points the chat's home, OMEGA_HOME and society brain at them. */
function chatPlace(name: string): Place {
  const root = mkdtempSync(path.join(scratch, `${name}-`));
  const workspace = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(workspace);
  mkdirSync(home);
  execFileSync("git", ["-C", workspace, "init", "--quiet"], { stdio: "ignore" });
  const brain = path.join(root, "brain");
  return {
    workspace,
    brain,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: brain, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_NO_SLEEP_INHIBITOR: "1" }
  };
}

function stubPlaceEnv(place: Place): void {
  for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"] as const) vi.stubEnv(key, place.env[key]);
}

interface Stores {
  readonly memory: InMemoryMemoryStore | FileMemoryStore;
  readonly sessionStore: InMemoryDurableRunStore;
}

interface LineRun {
  readonly code: number;
  readonly text: string;
  readonly model: ScriptedUserModel;
  /** The RunInput of every chat-agent run, as the runtime received it. */
  readonly runInputs: RunInput[];
}

/** One line-mode chat (`--no-tui`, injected stdin/stdout, memory and session store) with the scripted model. */
async function lineChat(place: Place, stores: Stores, args: readonly string[], lines: readonly string[], plan?: ToolPlan): Promise<LineRun> {
  stubPlaceEnv(place);
  const model = new ScriptedUserModel(plan);
  const run = vi.spyOn(OmegaRuntime.prototype, "run");
  const chunks: string[] = [];
  try {
    const code = await chatCommand(["--no-tui", "--model", model.id, ...args], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      stdin: (async function* () { for (const line of lines) yield line; })(),
      isTty: false,
      color: false,
      env: place.env,
      workspace: place.workspace,
      provider: model,
      memory: stores.memory,
      sessionStore: stores.sessionStore
    });
    const runInputs = run.mock.calls.filter(([spec]) => spec.id === CHAT_AGENT_ID).map(([, input]) => structuredClone(input));
    return { code, text: chunks.join(""), model, runInputs };
  } finally {
    run.mockRestore();
    vi.unstubAllEnvs();
  }
}

function handlersInto(status: Partial<TuiStatus>[]): TuiEventHandlers {
  return {
    onMessage: () => {}, onStatus: (item) => { status.push(item); }, onStreamDelta: () => {}, onStreamEnd: () => {},
    onTool: () => {}, onThinking: () => {}, onApproval: () => {}, onModelOptions: () => {}, onSocietyTree: () => {}, onExit: () => {}
  };
}

interface TuiRun {
  readonly model: ScriptedUserModel;
  readonly runInputs: RunInput[];
  /** Every memory query the TUI and its runtime issued, as JSON. */
  readonly queries: string[];
}

/** One TUI turn on the real live controller with the scripted model; returns after the turn settles. */
async function tuiTurn(place: Place, stores: Stores, args: readonly string[], text: string, plan?: ToolPlan): Promise<TuiRun> {
  stubPlaceEnv(place);
  const model = new ScriptedUserModel(plan);
  const run = vi.spyOn(OmegaRuntime.prototype, "run");
  const search = vi.spyOn(stores.memory, "search");
  const status: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: { provider: model, memory: stores.memory, sessionStore: stores.sessionStore, workspace: place.workspace, env: place.env },
    args: ["--model", "fixture", "--brain-dir", place.brain, ...args],
    workspaceRoot: place.workspace
  });
  try {
    await controller.start(handlersInto(status));
    controller.setWorkflowMode?.("direct");
    controller.submit(text);
    await vi.waitFor(() => expect(status.some((item) => item.settledTurn === true)).toBe(true), { timeout: 30_000 });
    const runInputs = run.mock.calls.filter(([spec]) => spec.id === CHAT_AGENT_ID).map(([, input]) => structuredClone(input));
    const queries = search.mock.calls.map(([query]) => JSON.stringify(query));
    return { model, runInputs, queries };
  } finally {
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    run.mockRestore();
    search.mockRestore();
    vi.unstubAllEnvs();
  }
}

function filesUnder(dir: string): string[] {
  try {
    return readdirSync(dir).flatMap((name) => {
      const file = path.join(dir, name);
      return statSync(file).isDirectory() ? filesUnder(file) : [file];
    });
  } catch {
    return [];
  }
}

function sessionIdOf(record: DurableRunRecord): unknown {
  return record.metadata?.["chatSessionId"];
}

function transcriptOf(record: DurableRunRecord): string {
  return JSON.stringify(record.metadata?.["transcript"] ?? []);
}

/** A brain that records every contribution. */
function spyBrain(): SocietyBrain & { readonly contributions: unknown[] } {
  const contributions: unknown[] = [];
  return {
    dir: "/brain-spy",
    shared: false,
    contributions,
    recall: async () => ({ insights: [], verifiedSolutions: [], decompositions: [], toolNames: [] }),
    contribute: async (contribution) => {
      contributions.push(structuredClone(contribution));
      return { stored: false } as unknown as Awaited<ReturnType<SocietyBrain["contribute"]>>;
    }
  };
}

/** Pulls the parsed tool output object out of the tool message content. */
function toolResult(content: string): Record<string, unknown> {
  const parsed = JSON.parse(content) as unknown;
  return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
}

function withoutStoreFields(record: MemoryRecord): Record<string, unknown> {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = record as MemoryRecord & { createdAt?: unknown; updatedAt?: unknown };
  return rest;
}

const USER_ARGS = (user: string | undefined, session: string): string[] => [
  "--json", "--project", PROJECT, "--session", session, ...(user === undefined ? [] : ["--user", user])
];

describe("chat --user: dana and lee in one project (line mode)", () => {
  const place = chatPlace("shared");
  const stores: Stores = { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() };
  let dana: LineRun;

  beforeAll(async () => {
    dana = await lineChat(place, stores, USER_ARGS("dana", "dana-1"), [DANA_SAYS, "/exit"], rememberPlan(FACT));
  }, 60_000);

  it("(i) remember with --user dana --project acme stores ONE scope-user record, ownerId dana, workspaceId acme", async () => {
    expect(dana.code, dana.text).toBe(0);
    expect(dana.model.outputsOf("remember").map((content) => toolResult(content).ok)).toEqual([true]);
    const records = (await stores.memory.list()).filter((record) => record.content === FACT);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ scope: "user", ownerId: "dana", workspaceId: PROJECT });
  });

  it("(i) the remembered fact makes no brain contribution (no owner-less copy in the society brain)", () => {
    const held = filesUnder(place.brain).filter((file) => readFileSync(file, "utf8").includes(FACT));
    expect(held).toEqual([]);
  });

  it("(i) the remember tool with userId writes scope user + ownerId + workspaceId and does not contribute to the brain", async () => {
    const memory = new InMemoryMemoryStore();
    const brain = spyBrain();
    const tools = createChatMemoryTools({ memory, brain, workspaceId: PROJECT, agentId: CHAT_AGENT_ID, sessionId: "s-unit", autoEventTime: false, userId: "dana" });
    const result = await tools.find((tool) => tool.name === "remember")!.execute({ fact: FACT }, NO_CONTEXT);
    expect(result).toMatchObject({ ok: true, remembered: FACT });
    const records = await memory.list();
    expect(records.map(withoutStoreFields)).toEqual([
      expect.objectContaining({ scope: "user", ownerId: "dana", workspaceId: PROJECT, content: FACT })
    ]);
    expect(brain.contributions).toEqual([]);
  });

  it("(ii) a second chat --user lee --project acme recalls 0 records for \"dog\" and is shown nothing of dana's fact", async () => {
    const lee = await lineChat(place, stores, USER_ARGS("lee", "lee-1"), ["Please recall what you know about my pet.", "/exit"], recallPlan);
    expect(lee.code, lee.text).toBe(0);
    const outputs = lee.model.outputsOf("recall").map(toolResult);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({ ok: true, found: 0, memories: [] });
    expect(lee.model.seen()).not.toContain("Biscuit");
  }, 60_000);

  it("(ii) dana's own later chat (a new session) recalls the fact", async () => {
    const again = await lineChat(place, stores, USER_ARGS("dana", "dana-2"), ["Please recall what you know about my pet.", "/exit"], recallPlan);
    expect(again.code, again.text).toBe(0);
    const outputs = again.model.outputsOf("recall").map(toolResult);
    expect(outputs).toHaveLength(1);
    expect(outputs[0]!.memories).toContain(FACT);
  }, 60_000);

  it("(ii) the recall tool: lee finds 0, dana finds the fact, a chat with no user finds 0", async () => {
    const recall = (userId: string | undefined) => createChatMemoryTools({
      memory: stores.memory, workspaceId: PROJECT, agentId: CHAT_AGENT_ID, sessionId: "s-recall-unit", ...(userId !== undefined ? { userId } : {})
    }).find((tool) => tool.name === "recall")!.execute({ query: "dog" }, NO_CONTEXT) as Promise<{ found: number; memories: string[] }>;
    expect((await recall("lee")).memories).not.toContain(FACT);
    expect((await recall("lee")).found).toBe(0);
    expect((await recall("dana")).memories).toContain(FACT);
    expect((await recall(undefined)).memories).not.toContain(FACT);
  });

  it("(iii) dana's saved session record carries metadata userId dana", async () => {
    const records = (await stores.sessionStore.list()).filter((record) => sessionIdOf(record) === "dana-1");
    expect(records).toHaveLength(1);
    expect(records[0]!.metadata).toMatchObject({ chatSessionId: "dana-1", projectId: PROJECT, userId: "dana" });
    expect(transcriptOf(records[0]!)).toContain("Biscuit");
  });

  it("(iii) session list: lee and a chat with no --user list none of dana's sessions; dana lists hers", async () => {
    const records = await stores.sessionStore.list();
    const ids = (userId: string | undefined) => chatSessionSummaries(records, PROJECT, "", userId).map((summary) => summary.id);
    expect(ids("dana")).toContain("dana-1");
    expect(ids("lee")).not.toContain("dana-1");
    expect(ids(undefined)).not.toContain("dana-1");
  });

  it("(iii) session search: lee and a chat with no --user find none of dana's sessions; dana finds hers", async () => {
    const records = await stores.sessionStore.list();
    const hitIds = (options: { projectId?: string; userId?: string }) => searchChatSessions(records, "Biscuit", options).hits.map((hit) => hit.sessionId);
    expect(hitIds({ projectId: PROJECT, userId: "dana" })).toContain("dana-1");
    expect(hitIds({ projectId: PROJECT, userId: "lee" })).toEqual([]);
    expect(hitIds({ projectId: PROJECT })).toEqual([]);
    expect(hitIds({})).toEqual([]);
    const tool = createSessionSearchTool({ listRecords: () => records, getProjectId: () => PROJECT, userId: "lee" });
    expect(JSON.stringify(await tool.execute({ query: "Biscuit" }, NO_CONTEXT))).not.toContain("dana-1");
  });

  it("(iii) line mode /sessions and /history --all: lee sees none of dana's sessions, dana sees hers", async () => {
    const commands = ["/sessions --json", "/history --all Biscuit --json", "/exit"];
    const lee = await lineChat(place, stores, USER_ARGS("lee", "lee-2"), commands);
    const own = await lineChat(place, stores, USER_ARGS("dana", "dana-3"), commands);
    const plain = await lineChat(place, stores, USER_ARGS(undefined, "plain-1"), commands);
    expect([lee.code, own.code, plain.code]).toEqual([0, 0, 0]);
    expect(own.text).toContain("dana-1");
    expect(lee.text).not.toContain("dana-1");
    expect(plain.text).not.toContain("dana-1");
  }, 90_000);

  it("(iii) --user lee --session <dana's session id> restores none of dana's transcript and starts fresh under that id", async () => {
    const before = (await stores.sessionStore.list()).find((record) => sessionIdOf(record) === "dana-1")!;
    const lee = await lineChat(place, stores, USER_ARGS("lee", "dana-1"), ["What should I call my pet?", "/exit"]);
    expect(lee.code, lee.text).toBe(0);
    expect(lee.text).not.toContain("resumed session");
    expect(lee.model.seen()).not.toContain("Biscuit");
    expect(lee.model.seen()).not.toContain("dog called");
    const records = (await stores.sessionStore.list()).filter((record) => sessionIdOf(record) === "dana-1");
    // dana's record is untouched; lee's chat runs on a record of its own under that id.
    expect(transcriptOf(records.find((record) => record.id === before.id)!)).toBe(transcriptOf(before));
    expect(records.find((record) => record.id !== before.id)?.metadata).toMatchObject({ chatSessionId: "dana-1", userId: "lee" });
  }, 60_000);

  it("(iii) a chat with no --user and --session <dana's session id> restores none of dana's transcript", async () => {
    // Precondition: dana's saved session holds the transcript this chat must not restore.
    expect((await stores.sessionStore.list()).some((record) => sessionIdOf(record) === "dana-1" && transcriptOf(record).includes("Biscuit"))).toBe(true);
    const plain = await lineChat(place, stores, USER_ARGS(undefined, "dana-1"), ["What should I call my pet?", "/exit"]);
    expect(plain.code, plain.text).toBe(0);
    expect(plain.text).not.toContain("resumed session");
    expect(plain.model.seen()).not.toContain("Biscuit");
  }, 60_000);

  it("(iii) resolveSessionRecord does not match a record of another user, or a user record for a chat with no user", async () => {
    const agent = chatAgent("fixture", []).spec;
    const danaRecord = (await stores.sessionStore.list()).find((record) => sessionIdOf(record) === "dana-1" && record.metadata?.["userId"] === "dana")!;
    expect((await resolveSessionRecord(stores.sessionStore, agent, "dana-1", PROJECT, "dana")).id).toBe(danaRecord.id);
    const forLee = await resolveSessionRecord(stores.sessionStore, agent, "dana-1", PROJECT, "lee");
    expect(forLee.id).not.toBe(danaRecord.id);
    expect(transcriptOf(forLee)).not.toContain("Biscuit");
    const forNone = await resolveSessionRecord(stores.sessionStore, agent, "dana-1", PROJECT);
    expect(forNone.id).not.toBe(danaRecord.id);
    expect(transcriptOf(forNone)).not.toContain("Biscuit");
  });

  it("(iii) TUI session_search tool for --user lee finds none of dana's sessions", async () => {
    // Precondition: dana's saved session matches the query in the shared store.
    expect(searchChatSessions(await stores.sessionStore.list(), "Biscuit", { projectId: PROJECT, userId: "dana" }).hits.map((hit) => hit.sessionId)).toContain("dana-1");
    const lee = await tuiTurn(chatPlace("tui-search"), stores, ["--project", PROJECT, "--user", "lee", "--session", "lee-tui"], "Please search my sessions for the pet name.", sessionSearchPlan);
    const outputs = lee.model.outputsOf("session_search");
    expect(outputs).toHaveLength(1);
    expect(outputs[0]).not.toContain("dana-1");
    expect(toolResult(outputs[0]!)["hits"] ?? []).toEqual([]);
  }, 60_000);
});

describe("(iv) dedupe and erase-user on a sealed FileMemoryStore", () => {
  it("(iv) a dana turn \"My dog is Biscuit.\" whose model remembers the same sentence leaves ONE record; erasing ownerId dana verifies on the first pass", async () => {
    const place = chatPlace("erase");
    const file = path.join(place.workspace, ".omega", "chat-memory.json");
    const sentence = "My dog is Biscuit.";
    const run = await lineChat(place, { memory: new FileMemoryStore(file, { graph: true }), sessionStore: new InMemoryDurableRunStore() }, USER_ARGS("dana", "dana-iv"), [sentence, "/exit"], rememberPlan(sentence));
    expect(run.code, run.text).toBe(0);
    expect(run.model.outputsOf("remember").map((content) => toolResult(content).ok)).toEqual([true]);
    const records = await new FileMemoryStore(file, { graph: true }).list();
    const copies = records.filter((record) => record.content === sentence);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({ scope: "user", ownerId: "dana", workspaceId: PROJECT });
    // Every record holding the text names dana, so the ownerId selector reaches each copy.
    expect(records.filter((record) => record.content.includes("Biscuit")).map((record) => record.ownerId)).toEqual(records.filter((record) => record.content.includes("Biscuit")).map(() => "dana"));
    const ids = records.filter((record) => record.ownerId === "dana").map((record) => record.id);
    expect(ids.length).toBeGreaterThan(0);
    const receipts = await verifiablyDeleteMemories(new FileMemoryStore(file, { graph: true }), ids, FAST);
    expect(receipts.map((receipt) => ({ id: receipt.recordId, verified: receipt.verified }))).toEqual(ids.map((id) => ({ id, verified: true })));
    expect((await new FileMemoryStore(file, { graph: true }).list()).filter((record) => record.content.includes("Biscuit"))).toEqual([]);
  }, 60_000);
});

describe("(v) an invalid --user is refused at launch", () => {
  async function launch(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string; modelCalls: number }> {
    const place = chatPlace("refusal");
    stubPlaceEnv(place);
    const model = new ScriptedUserModel();
    const out: string[] = [];
    const err: string[] = [];
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (err.push(String(chunk)), true));
    try {
      const code = await chatCommand(["--no-tui", "--model", model.id, "--project", PROJECT, ...args], {
        stdout: { write: (value: string) => (out.push(value), true) },
        stdin: (async function* () { yield "hello"; yield "/exit"; })(),
        isTty: false, color: false, env: place.env, workspace: place.workspace, provider: model,
        memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore()
      });
      return { code, stdout: out.join(""), stderr: err.join(""), modelCalls: model.requests.length };
    } finally {
      stderr.mockRestore();
      vi.unstubAllEnvs();
    }
  }
  const words = (text: string) => text.trim().split(/\s+/u).length;

  it.each([
    ["--user \"\"", ["--user", ""], "--user"],
    ["--user \"a b\"", ["--user", "a b"], "--user"],
    ["--user-id \"\"", ["--user-id", ""], "--user-id"],
    ["--user=\"a b\"", ["--user=a b"], "--user"],
    ["bare --user", ["--user"], "--user"]
  ])("(v) %s: exit 2, stdout empty, stderr names the flag then one Next line, no model call", async (_label, args, flag) => {
    const result = await launch(args);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.modelCalls).toBe(0);
    const lines = result.stderr.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(flag);
    expect(lines[1]).toMatch(/^Next: /u);
  }, 30_000);

  it.each([
    ["--user \"\"", ["--user", ""]],
    ["--user \"a b\"", ["--user", "a b"]]
  ])("(v) --json %s prints one refusal envelope line to stdout (code, cause, next, kind)", async (_label, args) => {
    const result = await launch(["--json", ...args]);
    expect(result.code).toBe(2);
    expect(result.modelCalls).toBe(0);
    const lines = result.stdout.split("\n").filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
    const { refusal } = JSON.parse(lines[0]!) as { refusal: { code: string; cause: string; next: string; kind: string } };
    expect(Object.keys(refusal).sort()).toEqual(["cause", "code", "docs", "kind", "next", "retryable"]);
    expect(refusal).toMatchObject({ code: "MEMORY_CHAT_USER_ID_INVALID", kind: "input" });
    expect(words(refusal.cause)).toBeLessThanOrEqual(40);
    expect(words(refusal.next)).toBeLessThanOrEqual(40);
    expect(refusal.cause.length).toBeGreaterThan(0);
    expect(refusal.next.length).toBeGreaterThan(0);
  }, 30_000);

  it("(v) two different ids (--user dana --user-id lee) are refused with MEMORY_CHAT_USER_ID_CONFLICT", () => {
    expect(chatLaunchError(["--user", "dana", "--user-id", "lee"], {})).toMatchObject({ exitCode: 2, refusal: { code: "MEMORY_CHAT_USER_ID_CONFLICT", kind: "input" } });
  });

  it("(v) the shared launch gate (line mode and TUI) refuses --user \"\" and admits --user dana / --user=dana", () => {
    expect(chatLaunchError(["--tui", "--user", ""], {})).toMatchObject({ exitCode: 2, refusal: { code: "MEMORY_CHAT_USER_ID_INVALID" } });
    expect(chatLaunchError(["--user", "dana"], {})).toBeUndefined();
    expect(chatLaunchError(["--user=dana"], {})).toBeUndefined();
    expect(resolveChatUserId(["--user", " dana "])).toBe("dana");
    expect(resolveChatUserId(["--user-id", "dana"])).toBe("dana");
    expect(resolveChatUserId([])).toBeUndefined();
  });
});

// BASE (8c31dd53) literals: what the chat built with no user flag. A line or TUI turn's run input also carries
// memoryText (the text the turn recalls and stores, added after BASE); the saved session's input has none. A TUI
// session with no background task no longer writes empty backgroundArtifacts/backgroundTasks lists.
const BASE = {
  policyOff: '{"enabled":true,"scopes":["session","workspace"],"topK":8,"writeUserMessages":true,"writeAssistantMessages":true,"tags":["conversation"]}',
  policyFixed50: '{"enabled":true,"scopes":["session","workspace"],"topK":10,"contextBudget":2048,"retrieval":{"replyPromotion":true,"replyPromotionRadius":1,"selectionRerank":"deterministic-v1","selectionRerankPool":50,"answerTimeSelection":false},"writeUserMessages":true,"writeAssistantMessages":true,"tags":["conversation"]}',
  policyModel100: '{"enabled":true,"scopes":["session","workspace"],"topK":10,"contextBudget":2048,"retrieval":{"answerFromRecalledEvidence":true,"replyPromotion":true,"replyPromotionRadius":1,"selectionRerank":"off","answerTimeSelection":true,"selectionPool":100},"writeUserMessages":true,"writeAssistantMessages":true,"tags":["conversation"]}',
  rememberRecord: '{"scope":"workspace","agentId":"omega-chat","workspaceId":"acme","content":"The user\'s dog is named Biscuit.","tags":["user-fact","conversation"],"importance":0.9,"metadata":{"origin":"assistant-remember-tool","sessionId":"s-base"}}',
  rememberRecordKeys: "scope,agentId,workspaceId,content,tags,importance,metadata,id,createdAt,updatedAt",
  brainContribution: '{"goal":"user-stated fact","artifact":"The user\'s dog is named Biscuit.","executionVerified":false,"insight":"The user\'s dog is named Biscuit.","provenance":{"source":"assistant-remember-tool","sessionId":"s-base"}}',
  recallQuery: '{"text":"dog","scopes":["workspace","session"],"workspaceId":"acme","sessionId":"s-base"}',
  forgetQuery: '{"text":"zebra","retrieval":{"strategy":"off"},"scopes":["workspace","session"],"workspaceId":"acme","sessionId":"s-base"}',
  workflowRunInput: '{"input":"hello there","sessionId":"s-base","workspaceId":"acme"}',
  sessionMetadata: '{"chatSessionId":"s-base","transcript":[],"chatSessionProtocol":"omega-chat-session-transcript/v0","projectId":"acme"}',
  sessionInput: '{"input":"","sessionId":"s-base","workspaceId":"acme"}',
  lineRunInput: '{"input":"hello there","sessionId":"base-line","workspaceId":"acme","memoryText":"hello there"}',
  lineSessionInput: '{"input":"","sessionId":"base-line","workspaceId":"acme"}',
  lineSessionKeys: "chatSessionId,chatSessionProtocol,projectId,transcript,workflowReceipt",
  tuiRunInput: '{"input":"hello there","sessionId":"base-tui","workspaceId":"acme","memoryText":"hello there"}',
  tuiSessionInput: '{"input":"","sessionId":"base-tui","workspaceId":"acme"}',
  tuiPreSearch: '{"text":"hello there","scopes":["workspace"],"workspaceId":"acme"}',
  tuiRuntimeRecallPrefix: '{"text":"hello there","scopes":["session","workspace"],"workspaceId":"acme","agentId":"omega-chat","sessionId":"base-tui","retrieval":',
  tuiSessionKeys: "chatSessionId,chatSessionProtocol,executionCompositionAttestation,executionCompositionObservationHistory,projectId,transcript,workflowReceipt"
} as const;

describe("(vi) without --user the chat builds what BASE built (byte-compare)", () => {
  it("(vi) policy scopes: chatMemoryPolicy with no user equals BASE for every profile", () => {
    expect(JSON.stringify(chatMemoryPolicy())).toBe(BASE.policyOff);
    expect(JSON.stringify(chatMemoryPolicy("off", undefined, undefined))).toBe(BASE.policyOff);
    expect(JSON.stringify(chatMemoryPolicy("conversational-fixed50"))).toBe(BASE.policyFixed50);
    expect(JSON.stringify(chatMemoryPolicy("conversational-model100", true))).toBe(BASE.policyModel100);
  });

  it("(vi) remember record, brain contribution, recall and forget queries with no user equal BASE", async () => {
    const memory = new InMemoryMemoryStore();
    const queries: string[] = [];
    const search = memory.search.bind(memory);
    memory.search = (query) => { queries.push(JSON.stringify(query)); return search(query); };
    const brain = spyBrain();
    const tools = createChatMemoryTools({ memory, brain, workspaceId: PROJECT, agentId: CHAT_AGENT_ID, sessionId: "s-base", autoEventTime: false });
    const result = await tools.find((tool) => tool.name === "remember")!.execute({ fact: FACT }, NO_CONTEXT) as Record<string, unknown>;
    const records = await memory.list();
    expect(records.map((record) => JSON.stringify(withoutStoreFields(record)))).toEqual([BASE.rememberRecord]);
    expect(records.map((record) => Object.keys(record).join(","))).toEqual([BASE.rememberRecordKeys]);
    expect(Object.keys(result)).toEqual(["ok", "remembered", "id", "note"]);
    expect(brain.contributions.map((contribution) => JSON.stringify(contribution))).toEqual([BASE.brainContribution]);
    await tools.find((tool) => tool.name === "recall")!.execute({ query: "dog" }, NO_CONTEXT);
    expect(queries.splice(0)).toEqual([BASE.recallQuery]);
    await tools.find((tool) => tool.name === "forget")!.execute({ query: "zebra" }, NO_CONTEXT);
    expect(queries.splice(0)).toEqual([BASE.forgetQuery]);
  });

  it("(vi) run input: buildChatWorkflowRunInput with no user equals BASE", () => {
    const built = buildChatWorkflowRunInput({ input: "hello there", routeText: "hello there", history: [], sessionId: "s-base", workspaceId: PROJECT });
    expect(JSON.stringify(built.runInput)).toBe(BASE.workflowRunInput);
  });

  it("(vi) session metadata: resolveSessionRecord with no user equals BASE", async () => {
    const record = await resolveSessionRecord(new InMemoryDurableRunStore(), chatAgent("fixture", []).spec, "s-base", PROJECT);
    expect(JSON.stringify(record.metadata)).toBe(BASE.sessionMetadata);
    expect(JSON.stringify(record.input)).toBe(BASE.sessionInput);
  });

  it("(vi) line mode end to end: the run input and the saved session's metadata keys equal BASE", async () => {
    const stores: Stores = { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() };
    const run = await lineChat(chatPlace("base-line"), stores, USER_ARGS(undefined, "base-line"), ["hello there", "/exit"]);
    expect(run.code, run.text).toBe(0);
    expect(run.runInputs.map((input) => JSON.stringify(input))).toEqual([BASE.lineRunInput]);
    const sessions = await stores.sessionStore.list();
    expect(sessions.map((record) => Object.keys(record.metadata ?? {}).sort().join(","))).toEqual([BASE.lineSessionKeys]);
    expect(sessions.map((record) => JSON.stringify(record.input))).toEqual([BASE.lineSessionInput]);
  }, 60_000);

  it("(vi) TUI end to end: the turn's run input, the pre-search query, the runtime recall query and the session keys equal BASE", async () => {
    const stores: Stores = { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() };
    const run = await tuiTurn(chatPlace("base-tui"), stores, ["--project", PROJECT, "--session", "base-tui"], "hello there");
    expect(run.runInputs.map((input) => JSON.stringify(input))).toEqual([BASE.tuiRunInput]);
    expect(run.queries).toContain(BASE.tuiPreSearch);
    expect(run.queries.filter((query) => query.startsWith(BASE.tuiRuntimeRecallPrefix))).toHaveLength(1);
    expect(run.queries.join("\n")).not.toContain("ownerId");
    const sessions = await stores.sessionStore.list();
    // Read after the controller shut down, so its shutdown writes are in.
    expect(sessions.map((record) => Object.keys(record.metadata ?? {}).sort().join(","))).toEqual([BASE.tuiSessionKeys]);
    expect(sessions.map((record) => JSON.stringify(record.input))).toEqual([BASE.tuiSessionInput]);
  }, 60_000);
});

describe("(vii) with --user dana every RunInput the chat builds carries userId dana", () => {
  it("(vii) line mode: buildChatWorkflowRunInput carries userId dana", () => {
    const built = buildChatWorkflowRunInput({ input: "hello there", routeText: "hello there", history: [], sessionId: "s-base", workspaceId: PROJECT, userId: "dana" });
    expect(built.runInput).toEqual({ input: "hello there", sessionId: "s-base", workspaceId: PROJECT, userId: "dana" });
  });

  it("(vii) line mode end to end: the chat turn's RunInput carries userId dana", async () => {
    const run = await lineChat(chatPlace("vii-line"), { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() }, USER_ARGS("dana", "vii-line"), ["hello there", "/exit"]);
    expect(run.code, run.text).toBe(0);
    expect(run.runInputs.map((input) => input.userId)).toEqual(["dana"]);
  }, 60_000);

  describe("(vii) TUI turn with --user dana", () => {
    const stores: Stores = { memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore() };
    let run: TuiRun;
    beforeAll(async () => {
      run = await tuiTurn(chatPlace("vii-tui"), stores, ["--project", PROJECT, "--user", "dana", "--session", "vii-tui"], DANA_SAYS, rememberPlan(FACT));
    }, 60_000);

    it("(vii) the TUI turn's RunInput carries userId dana", () => {
      expect(run.runInputs.map((input) => input.userId)).toEqual(["dana"]);
    });

    it("(vii/d) the TUI per-turn pre-search reads scopes workspace + user with ownerId dana", () => {
      expect(run.queries.map((query) => JSON.parse(query) as unknown)).toContainEqual({ text: DANA_SAYS, scopes: ["workspace", "user"], workspaceId: PROJECT, ownerId: "dana" });
    });

    it("(vii/b) the runtime recall reads scopes session, user, workspace with ownerId dana", () => {
      const runtimeRecall = run.queries.map((query) => JSON.parse(query) as { scopes?: string[]; ownerId?: string; sessionId?: string }).filter((query) => query.sessionId === "vii-tui");
      expect(runtimeRecall.length).toBeGreaterThan(0);
      expect(runtimeRecall[0]).toMatchObject({ scopes: ["session", "user", "workspace"], ownerId: "dana" });
    });

    it("(vii/c) the TUI remember tool writes scope user with ownerId dana; the TUI session record carries userId dana", async () => {
      expect((await stores.memory.list()).filter((record) => record.content === FACT)).toEqual([
        expect.objectContaining({ scope: "user", ownerId: "dana", workspaceId: PROJECT })
      ]);
      expect((await stores.sessionStore.list()).map((record) => record.metadata?.["userId"])).toEqual(["dana"]);
    });
  });

  it("(vii/b) chatMemoryPolicy with a user reads session, user, workspace and keeps session first (no writeScope)", () => {
    const policy = chatMemoryPolicy("off", undefined, "dana");
    expect(policy.scopes).toEqual(["session", "user", "workspace"]);
    expect(policy).not.toHaveProperty("writeScope");
    expect({ ...policy, scopes: ["session", "workspace"] }).toEqual(JSON.parse(BASE.policyOff));
  });
});

describe("(vii) optional builders: society member runs carry userId dana", () => {
  const baseAgent: AgentSpec = { id: CHAT_AGENT_ID, name: "Omega Chat", instructions: "base", model: "fixture", tools: [] };
  function capturingRuntime(seen: RunInput[]): ToolCapableMemberRuntime {
    return {
      async run(agent, input) {
        seen.push(structuredClone(input));
        return { id: "run-1", agentId: agent.id, sessionId: input.sessionId ?? "session", content: "member done", messages: [], toolResults: [], learningItems: [], memoriesWritten: [], traceId: "trace-1" } satisfies RunOutput;
      }
    };
  }

  it.each([["dana"], [undefined]] as const)("(vii) elastic member runner (member bridge, delegate) RunInput userId with --user %s", async (userId) => {
    const seen: RunInput[] = [];
    const runner = createToolCapableElasticMemberRunner({ runtime: capturingRuntime(seen), baseAgent, tools: [], sessionId: "s-member", workspaceId: PROJECT, ...(userId !== undefined ? { userId } : {}) });
    await runner({ question: "compare files", unit: { id: "u0", subtask: "read the files" } });
    expect(seen.map((input) => Object.hasOwn(input, "userId") ? input.userId : "absent")).toEqual([userId ?? "absent"]);
  });

  it.each([["dana"], [undefined]] as const)("(vii) roster society member runner RunInput userId with --user %s", async (userId) => {
    const seen: RunInput[] = [];
    const runner = createToolCapableSocietyMemberRunner({ runtime: capturingRuntime(seen), baseAgent, tools: [], sessionId: "s-member", workspaceId: PROJECT, ...(userId !== undefined ? { userId } : {}) });
    await runner({
      societyId: "soc-1", assignee: "agent-1-researcher", subtaskId: "inspect", objective: "inspect the marker", meshInbox: "",
      context: { subtask: { id: "inspect", role: "researcher", successCriterion: "marker inspected", dependsOn: [] }, dependencyContext: "", recalledMemory: "", adoptedCapabilities: "" }
    });
    expect(seen.map((input) => Object.hasOwn(input, "userId") ? input.userId : "absent")).toEqual([userId ?? "absent"]);
  });
});
