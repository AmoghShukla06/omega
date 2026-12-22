import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AgentSpec, ModelProvider, ModelStreamEvent } from "@omega/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatMcpServerConfig } from "./config.js";
import type { ChatTuiController, TuiEventHandlers } from "./tui/types.js";

// Each refusal owns a fresh registry. Only transport IO is stubbed; real callers and disk stores run.
const originalEnv = process.env;
let root: string;
let core: typeof import("@omega/core");
let registry: typeof import("../connect/known-secret-values.js");
let config: typeof import("./config.js");
let sessions: typeof import("./session-store-v2.js");
let controls: typeof import("./session-controls.js");
let live: ChatTuiController | undefined;
let calls = 0;
let providerAction: (() => void) | undefined;
let busySeen = false;
let turnSettled = false;
let refusalShown = false;
const displayed: string[] = [];
const agent: AgentSpec = { id: "r9-agent", name: "Fixture", instructions: "fixture", model: "fixture" };
const synthetic = (): string => [String.fromCharCode(102, 105, 120, 116, 117, 114, 101), randomBytes(18).toString("hex")].join("_");
const refusalText = "omega: a held credential value was refused earlier. Full-screen chat turns are blocked for the rest of this process, as are saves that need the full credential list. Restart Omega to clear this state.";
function latched(): boolean {
  return (registry as typeof registry & { isHeldSecretAdmissionRefused?: () => boolean }).isHeldSecretAdmissionRefused?.() === true;
}
function fillRegistry(): void {
  const prefix = synthetic();
  registry.registerHeldSecretValues(Array.from({ length: 4096 }, (_, i) => `${prefix}_${i}`));
}
function refuse(value: unknown): unknown {
  try { registry.registerHeldSecretValues([value as string]); } catch (error) { return error; }
  return undefined;
}

beforeEach(async () => {
  vi.resetModules();
  root = await mkdtemp(path.join(tmpdir(), "omega-nt03-latch-"));
  process.env = { HOME: root, OMEGA_HOME: path.join(root, "home"), OMEGA_PROFILE: "default", OMEGA_FI_TRACING: "off" };
  core = await import("@omega/core");
  registry = await import("../connect/known-secret-values.js");
  config = await import("./config.js");
  sessions = await import("./session-store-v2.js");
  controls = await import("./session-controls.js");
  vi.spyOn(core.McpStdioClient.prototype, "listTools").mockResolvedValue([]);
  vi.spyOn(core.McpHttpClient.prototype, "listTools").mockResolvedValue([]);
  providerAction = undefined;
  calls = 0; busySeen = false; turnSettled = false; refusalShown = false; displayed.length = 0;
}, 60_000);
afterEach(async () => {
  try { await live?.shutdown?.(); } finally {
    live = undefined;
    vi.restoreAllMocks();
    process.env = originalEnv;
    await rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 });
  }
});
async function configFile(servers: readonly ChatMcpServerConfig[]): Promise<string> {
  const file = config.userChatConfigPath(process.env);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  return file;
}
class ReplyProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  async generate() { calls += 1; providerAction?.(); return { content: "ordinary answer" }; }
  async *stream(): AsyncIterable<ModelStreamEvent> {
    calls += 1;
    providerAction?.();
    yield { kind: "model.stream.completed", response: { content: "ordinary answer" } };
  }
}
async function openSinks() {
  const file = path.join(root, "sessions.json");
  const store = new sessions.ChatSessionStoreV2(file, { notify: () => undefined });
  const record = await store.create({ agent, input: { input: "ordinary prompt", sessionId: "r9-session", workspaceId: "r9-project" }, metadata: { chatSessionId: "r9-session", projectId: "r9-project" } });
  const recordsDir = path.join(sessions.chatSessionStoreV2Root(file), "records");
  const recordFile = path.join(recordsDir, sessions.chatSessionRecordFileName(record.id));
  const memoryFile = path.join(root, "memory.json");
  const memory = new core.FileMemoryStore(memoryFile, { graph: true, embedder: null, selector: null });
  const brainDir = path.join(root, "brain");
  const { createFileBrain } = await import("../society/brain-store.js");
  const brain = createFileBrain(brainDir, true);
  return { store, record, recordFile, recordsDir, memoryFile, memory, brainDir, brain, writes: 0 };
}
type Sinks = Awaited<ReturnType<typeof openSinks>>;
async function writeAll(s: Sinks, text: string): Promise<boolean[]> {
  const { checkpointCompletedTurn } = await import("./turn-checkpoint.js");
  // All operations are independent: an earlier refusal never skips a later sink.
  const outcomes: boolean[] = [];
  outcomes.push(await s.store.update(s.record.id, { metadata: { transcript: [{ role: "user", content: text }] } }).then(() => true, () => false));
  const memory = await checkpointCompletedTurn({ history: [], sessionStore: s.store, sessionRecordId: s.record.id,
    memory: s.memory, agentId: agent.id, projectId: "r9-project", sessionId: "r9-session", runId: `r9-run-${s.writes++}`,
    transcriptUserContent: "ordinary prompt", userInputForMemory: text, assistantContent: "Acknowledged." });
  outcomes.push(memory.memoryRecorded);
  outcomes.push((await s.brain.contribute({ goal: "orchard planning", artifact: text, insight: text, executionVerified: false, provenance: { source: "society-chat" } })).written);
  outcomes.push((await s.brain.contribute({ goal: "orchard planning", artifact: text, decomposition: [text], executionVerified: true, provenance: { source: "elastic-society-chat" } })).written);
  return outcomes;
}
async function bytes(s: Sinks): Promise<string[]> {
  const records = (await readdir(s.recordsDir)).filter((name) => name.endsWith(".json"));
  return Promise.all([...records.map((name) => path.join(s.recordsDir, name)), s.memoryFile,
    path.join(s.brainDir, "insights-brain.json"), path.join(s.brainDir, "verified-tree.json"), path.join(s.brainDir, "decompositions-tree.json")].map((file) => readFile(file, "utf8")));
}
async function start(s: Sinks): Promise<ChatTuiController> {
  const workspaceRoot = path.join(root, "workspace");
  await mkdir(workspaceRoot, { recursive: true });
  execFileSync("git", ["-C", workspaceRoot, "init", "--quiet"], { stdio: "ignore" });
  const { createLiveTuiController } = await import("./tui/live-controller.js");
  live = createLiveTuiController({ io: { provider: new ReplyProvider(), memory: s.memory, sessionStore: s.store, workspace: workspaceRoot, env: process.env },
    args: ["--model", "fixture", "--no-society-auto", "--session", "r9-live"], workspaceRoot });
  let ready = false;
  const handlers: TuiEventHandlers = {
    onMessage: (message) => { displayed.push(message.text); if (message.text === refusalText) { refusalShown = true; turnSettled = true; } },
    onStreamDelta: () => {}, onStreamEnd: () => {}, onTool: () => {}, onThinking: () => {},
    onStatus: (status) => { if (status.sessionReady === true) ready = true; if (status.busy === true) busySeen = true; if (status.busy === false && busySeen) turnSettled = true; },
    onApproval: () => {}, onModelOptions: () => {}, onExit: () => {}
  };
  await live.start(handlers);
  expect(ready, "case setup controller ready").toBe(true);
  return live;
}
async function laterTurn(controller: ChatTuiController, text: string): Promise<void> {
  busySeen = false; turnSettled = false; refusalShown = false;
  controller.submit(text);
  await vi.waitFor(() => expect(turnSettled, "case later turn settles or refuses").toBe(true), { timeout: 30_000, interval: 20 });
  await controller.shutdown?.();
  live = undefined;
}
async function warmed(): Promise<Sinks> {
  const s = await openSinks();
  const ok = await writeAll(s, "ordinary warmed content");
  expect(ok.every(Boolean), "case setup all four sinks warmed").toBe(true);
  return s;
}
async function refusalContinuation(kind: "reconnect" | "probe"): Promise<void> {
  await configFile([]);
  const s = await warmed();
  const controller = await start(s);
  const needle = synthetic();
  fillRegistry();
  const { safeTuiError, safeTuiText } = await import("./tui/error-safety.js");
  let caught = false;
  if (kind === "reconnect") {
    await configFile([{ name: "fixture", command: "never-spawned", enabled: false, env: { FI_API_KEY: needle } }]);
    // App.tsx:3198-3200, including its recoverable catch-and-display behavior.
    await controller.reconnectMcp!("fixture").then((res) => { displayed.push(safeTuiText(res.note)); })
      .catch(() => { caught = true; displayed.push(safeTuiError("TUI-MCP-004", "MCP reconnect")); });
  } else {
    // App.tsx:3172-3179. A rejected probe never reaches its bridge-offer continuation.
    await controller.probeAddMcpServer!({ name: "fixture", command: "never-spawned", env: { FI_API_KEY: needle } })
      .then((res) => { displayed.push(safeTuiText(res.note)); })
      .catch(() => { caught = true; displayed.push(safeTuiError("TUI-MCP-003", "MCP probe")); });
  }
  const before = calls;
  // Deliberately OUTSIDE the rejected await's try/catch: this is the continuation the real UI permits.
  await laterTurn(controller, `orchard ${needle} survives`);
  const persisted = await writeAll(s, `orchard ${needle} survives`);
  const finalBytes = await bytes(s);
  const leaked = finalBytes.some((text) => text.includes(needle));
  expect.soft(caught, "case refusal handled by UI-shaped catch").toBe(true);
  expect.soft(leaked, "case refused value absent from every final sink").toBe(false);
  expect.soft(persisted.some(Boolean), "case all four later writes refuse").toBe(false);
  expect.soft(calls === before, "case later real turn never dispatches provider").toBe(true);
  expect.soft(refusalShown, "case existing refusal text surfaced").toBe(true);
}
it("L1", async () => { await refusalContinuation("reconnect"); }, 90_000);
it("L2", async () => { await refusalContinuation("probe"); }, 90_000);
it("L3", async () => {
  const s = await warmed();
  const error = refuse(42);
  const needle = synthetic();
  const outcome = await writeAll(s, needle);
  const persisted = (await bytes(s)).some((text) => text.includes(needle));
  expect.soft(error instanceof TypeError, "case L3 type refusal retained").toBe(true);
  expect.soft(persisted, "case L3 refused value absent from checkpoint").toBe(false);
  expect.soft(outcome.some(Boolean), "case L3 no write after non-string refusal").toBe(false);
  expect.soft(latched(), "case L3 authoritative latch set").toBe(true);
});
it("L4", async () => {
  await configFile([]);
  const s = await warmed();
  const controller = await start(s);
  fillRegistry();
  const needle = synthetic();
  await configFile([{ name: "fixture", command: "never-spawned", enabled: false, env: { FI_API_KEY: needle } }]);
  let error: unknown;
  await controller.reconnectMcp!("fixture").catch((caught) => { error = caught; });
  expect(core.isMcpCredentialAdmissionError(error), "case L4 reconnect has shared nominal identity").toBe(true);
}, 90_000);
it("L5", async () => {
  const cached = await registry.knownSecretValues();
  const needle = synthetic();
  fillRegistry();
  refuse(needle);
  let serialized = false;
  try { registry.stringifyRedacted({ content: needle }, cached); serialized = true; } catch { /* Refusing cached use is required. */ }
  expect(serialized, "case L5 cached exact-value pass refuses after latch").toBe(false);
});
it("L5-1", async () => {
  const s = await warmed();
  const { probeMcpServer } = await import("./mcp-probe.js");
  const error = new Error("fixture admission refusal");
  core.markMcpCredentialAdmissionError(error);
  await probeMcpServer({ name: "fixture", command: "never-spawned" }, { mcpClientFactory: () => { throw error; } }).catch(() => undefined);
  const needle = synthetic();
  const outcome = await writeAll(s, needle);
  expect.soft(latched(), "case L5-1 external nominal refusal trips registry").toBe(true);
  expect.soft(outcome.some(Boolean), "case L5-1 later sinks fail closed").toBe(false);
});
// A collector can complete before the latch and resume its caller after it. The getter only
// schedules a real registry refusal; neither collection nor the sink is replaced by a test double.
for (const sink of [0, 1, 2, 3]) {
  it(`L5-${sink + 2}`, async () => {
    const s = await warmed();
    const needle = synthetic();
    let tripped = false;
    const arm = () => {
      let scheduled = false;
      Object.defineProperty(process.env, "R9_REFERENCE", { enumerable: true, configurable: true, get() {
        if (!scheduled) {
          scheduled = true;
          const trip = () => { tripped = true; refuse(42); };
          // The verified sink has another await after maskedForBrain; cross that boundary too.
          queueMicrotask(() => { if (sink === 3) queueMicrotask(trip); else trip(); });
        }
        return undefined;
      } });
    };
    if (sink === 1) {
      const updateFrom = s.store.updateFrom.bind(s.store); // the transcript save of a checkpoint
      vi.spyOn(s.store, "updateFrom").mockImplementation(async (...args) => { const result = await updateFrom(...args); arm(); return result; });
      const { checkpointCompletedTurn } = await import("./turn-checkpoint.js");
      await checkpointCompletedTurn({ history: [], sessionStore: s.store, sessionRecordId: s.record.id,
        memory: s.memory, agentId: agent.id, projectId: "r9-project", sessionId: "r9-session", runId: "late-memory",
        transcriptUserContent: "ordinary prompt", userInputForMemory: needle, assistantContent: "Acknowledged." });
    } else {
      arm();
      if (sink === 0) await s.store.update(s.record.id, { metadata: { transcript: [{ role: "user", content: needle }] } }).catch(() => undefined);
      else await s.brain.contribute({ goal: "orchard planning", artifact: needle,
        ...(sink === 2 ? { insight: needle } : { decomposition: [needle] }), executionVerified: sink === 3, provenance: { source: sink === 2 ? "society-chat" : "elastic-society-chat" } });
    }
    delete process.env.R9_REFERENCE;
    const persisted = (await bytes(s)).some((text) => text.includes(needle));
    expect.soft(tripped, "case L5 async control reaches real refusal").toBe(true);
    expect.soft(persisted, "case L5 async snapshot cannot bypass authoritative latch").toBe(false);
  });
}
it("L5-6", async () => {
  const cached = await registry.knownSecretValues();
  const needle = synthetic();
  let serialized = false;
  const input = { get content() { refuse(42); return needle; } };
  try { registry.stringifyRedacted(input, cached); serialized = true; } catch { /* The serializer must recheck after user code. */ }
  expect(serialized, "case L5-6 reentrant refusal cannot return serialized bytes").toBe(false);
});
it("C1", async () => {
  await configFile([]);
  const s = await warmed();
  const controller = await start(s);
  vi.mocked(core.McpStdioClient.prototype.listTools).mockRejectedValue(new Error("fixture transport unavailable"));
  const result = await controller.probeAddMcpServer!({ name: "fixture", command: "never-spawned" });
  const before = calls;
  await laterTurn(controller, "ordinary orchard question");
  const written = await writeAll(s, "ordinary content continues");
  expect(result.ok && !result.connected, "case C1 transport remains recoverable").toBe(true);
  expect(!latched(), "case C1 transport does not latch").toBe(true);
  expect(calls > before, "case C1 real turn still dispatches").toBe(true);
  expect(written.every(Boolean), "case C1 all sinks remain working").toBe(true);
}, 90_000);
it("C2", async () => {
  const s = await warmed();
  const text = "ordinary orchard content";
  const outcome = await writeAll(s, text);
  const stored = await s.store.get(s.record.id);
  // r8 writeJsonAtomic uses two-space JSON plus newline; ordinary values have no redaction transformations.
  const r8Bytes = `${JSON.stringify(stored, null, 2)}\n`;
  expect(await readFile(s.recordFile, "utf8") === r8Bytes, "case C2 session bytes match r8 serialization").toBe(true);
  const value = { content: text, values: [text] };
  expect(registry.stringifyRedacted(value, await registry.knownSecretValues(), 2) === JSON.stringify(value, null, 2), "case C2 exact-value pass is byte-identical without refusal").toBe(true);
  expect(outcome.every(Boolean), "case C2 all ordinary persistence remains enabled").toBe(true);
});
it("C3", async () => {
  await configFile([]);
  const s = await warmed();
  const controller = await start(s);
  const result = await controller.reconnectMcp!();
  expect(result.ok && result.note === "all configured MCP servers are already connected this session", "case C3 reconnect unchanged without new values").toBe(true);
  expect(!latched(), "case C3 reconnect does not latch").toBe(true);
  expect((await writeAll(s, "ordinary content after reconnect")).every(Boolean), "case C3 persistence unaffected").toBe(true);
}, 90_000);
it("C4", async () => {
  fillRegistry();
  const before = await registry.knownSecretValues();
  const needle = synthetic();
  const error = refuse(needle);
  expect(before.length === 4096, "case C4 existing bound accepts 4096 forms").toBe(true);
  expect(error instanceof Error, "case C4 overflow still refuses").toBe(true);
});

it("L6", async () => {
  await configFile([]);
  const s = await warmed();
  const controller = await start(s);
  const needle = synthetic();
  providerAction = () => { refuse(42); throw new Error("fixture transport unavailable"); };
  await laterTurn(controller, "ordinary orchard question");
  const outcome = await writeAll(s, needle);
  expect.soft(refusalShown, "case L6 in-flight refusal uses the shared restart message").toBe(true);
  expect.soft(calls === 1, "case L6 no further physical dispatch after refusal").toBe(true);
  expect.soft(outcome.some(Boolean), "case L6 subsequent writes still fail closed").toBe(false);
  expect.soft((await bytes(s)).some((text) => text.includes(needle)), "case L6 refused value absent from every final sink").toBe(false);
}, 90_000);
