// creation-time author on each chat user turn so `omega memory erase --transcripts` counts another
// user's shared-chat copy as derived without inventing authors or matching unauthored / independent turns.
// Evidence class: deterministic fixtures through the public CLI entries (chatCommand, createLiveTuiController,
// createForkedSession, restoreTranscript, memoryCommand) with scripted models and temp/in-memory stores.
// No network, no live provider. Synthetic data only.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type AgentSpec,
  type DurableRunRecord,
  type JsonValue,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { CHAT_SESSION_DERIVED_HOLDER_REASON } from "../chat-session-erasure.js";
import { memoryCommand, type MemoryCommandIo } from "../memory-command.js";
import * as sessionControls from "./session-controls.js";
import { ChatSessionStoreV2, chatSessionRecordFileName, chatSessionStoreV2Root } from "./session-store-v2.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers, TuiStatus } from "./tui/types.js";

const PROJECT = "synth-proj-1300";
const DANA_TURN = "SYNTH-dana-turn-1300 my locker combination is 42-19-88";
const DANA_OTHER = "SYNTH-dana-second-1300 my bike shed key is synthetic";
const LEE_OWN = "SYNTH-lee-turn-1300 lee wrote this independently";
const QUIET = (): void => undefined;
const AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "Chat.", model: "fixture" };
const SKEPTIC = {
  content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
} as const;
const SIDE_AGENTS = ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"];

const scratch = mkdtempSync(path.join(tmpdir(), "omega-ref1300-turn-author-"));
const tempDirs: string[] = [];
afterAll(async () => {
  rmSync(scratch, { recursive: true, force: true });
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Place {
  readonly workspace: string;
  readonly brain: string;
  readonly env: NodeJS.ProcessEnv;
}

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
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: brain,
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_NO_SLEEP_INHIBITOR: "1"
    }
  };
}

function stubPlaceEnv(place: Place): void {
  for (const key of ["HOME", "OMEGA_HOME", "OMEGA_BRAIN_DIR"] as const) vi.stubEnv(key, place.env[key]);
}

class ScriptedTurnModel implements ModelProvider {
  readonly id = "fixture-turn-author";
  readonly supports = ["text"] as const;
  private answer(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.includes(request.agent.id)) return SKEPTIC;
    if (request.messages.some((message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor"))) return SKEPTIC;
    if (request.messages.some((message) => typeof message.content === "string" && message.content.includes("Summarize the conversation so far"))) {
      return { content: "Short summary of earlier turns." };
    }
    return { content: "Noted." };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.answer(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.answer(request);
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function lineChat(
  place: Place,
  sessionStore: InMemoryDurableRunStore,
  args: readonly string[],
  lines: readonly string[]
): Promise<{ readonly code: number; readonly text: string }> {
  stubPlaceEnv(place);
  const model = new ScriptedTurnModel();
  const chunks: string[] = [];
  try {
    const code = await chatCommand(["--no-tui", "--json", "--no-auto-compact", "--model", model.id, "--project", PROJECT, ...args], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      stdin: (async function* () { for (const line of lines) yield line; })(),
      isTty: false,
      color: false,
      env: place.env,
      workspace: place.workspace,
      provider: model,
      memory: new InMemoryMemoryStore(),
      sessionStore
    });
    return { code, text: chunks.join("") };
  } finally {
    vi.unstubAllEnvs();
  }
}

function tuiHandlers(status: Partial<TuiStatus>[]): TuiEventHandlers {
  return {
    onMessage: () => {},
    onStatus: (item) => { status.push(item); },
    onStreamDelta: () => {},
    onStreamEnd: () => {},
    onTool: () => {},
    onThinking: () => {},
    onApproval: () => {},
    onModelOptions: () => {},
    onSocietyTree: () => {},
    onExit: () => {}
  };
}

async function tuiTurn(
  place: Place,
  sessionStore: InMemoryDurableRunStore,
  args: readonly string[],
  text: string
): Promise<void> {
  stubPlaceEnv(place);
  const model = new ScriptedTurnModel();
  const status: Partial<TuiStatus>[] = [];
  const controller = createLiveTuiController({
    io: {
      provider: model,
      memory: new InMemoryMemoryStore(),
      sessionStore,
      workspace: place.workspace,
      env: place.env
    },
    args: ["--model", model.id, "--project", PROJECT, "--brain-dir", place.brain, ...args],
    workspaceRoot: place.workspace
  });
  try {
    await controller.start(tuiHandlers(status));
    controller.setWorkflowMode?.("direct");
    controller.submit(text);
    await vi.waitFor(() => expect(status.some((item) => item.settledTurn === true)).toBe(true), { timeout: 30_000 });
  } finally {
    await (controller.shutdown?.() ?? Promise.resolve(controller.stop()));
    vi.unstubAllEnvs();
  }
}

interface PersistedEntry {
  readonly role?: unknown;
  readonly content?: unknown;
  readonly author?: unknown;
  readonly compactedTurns?: unknown;
}

function rawTranscript(record: DurableRunRecord): PersistedEntry[] {
  const entries = record.metadata?.[sessionControls.CHAT_TRANSCRIPT_METADATA_KEY];
  return Array.isArray(entries) ? (entries as PersistedEntry[]) : [];
}

function authorMetadataKey(): string {
  const key: unknown = Reflect.get(sessionControls, "CHAT_TURN_AUTHOR_METADATA_KEY");
  expect(typeof key).toBe("string");
  expect((key as string).length).toBeGreaterThan(0);
  return key as string;
}

interface EraseFixture {
  readonly memory: string;
  readonly sessions: string;
  readonly receipts: string;
  readonly danaRecordId: string;
  readonly leeRecordId: string;
}

async function seedEraseFixture(
  danaTranscript: readonly Record<string, JsonValue>[],
  leeTranscript: readonly Record<string, JsonValue>[]
): Promise<EraseFixture> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1300-erase-"));
  tempDirs.push(dir);
  const memory = path.join(dir, "memory.json");
  const sessions = path.join(dir, "chat-sessions.json");
  const receipts = path.join(dir, "receipts");
  await new FileMemoryStore(memory).put({
    scope: "user",
    ownerId: "dana",
    content: "Dana record SYNTH-1300",
    tags: [],
    importance: 0.5,
    metadata: {}
  } as Parameters<FileMemoryStore["put"]>[0]);
  const store = new ChatSessionStoreV2(sessions, { notify: QUIET });
  const dana = await sessionControls.resolveSessionRecord(store, AGENT, "dana-1", PROJECT, "dana");
  await store.update(dana.id, { metadata: { [sessionControls.CHAT_TRANSCRIPT_METADATA_KEY]: [...danaTranscript] } });
  const lee = await sessionControls.resolveSessionRecord(store, AGENT, "lee-1", PROJECT, "lee");
  await store.update(lee.id, { metadata: { [sessionControls.CHAT_TRANSCRIPT_METADATA_KEY]: [...leeTranscript] } });
  return { memory, sessions, receipts, danaRecordId: dana.id, leeRecordId: lee.id };
}

async function runMemoryErase(
  fixture: EraseFixture,
  extraArgs: readonly string[] = []
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stdin: (async function* () {})()
  };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    const code = await memoryCommand(
      ["erase", "--user", "dana", "--transcripts", "--store", fixture.memory, "--session-store", fixture.sessions, "--receipt-dir", fixture.receipts, ...extraArgs],
      io
    );
    return { code, stdout: out.join(""), stderr };
  } finally {
    spy.mockRestore();
  }
}

async function readAllReceipts(receiptsDir: string): Promise<string> {
  const names = await readdir(receiptsDir);
  return (await Promise.all(names.map((name) => readFile(path.join(receiptsDir, name), "utf8")))).join("\n");
}

describe("creation-time chat turn author", () => {
  it("(a) a --user dana chat turn is persisted with author dana (line mode and TUI); assistant turns and userless chats carry no author", async () => {
    const lineStore = new InMemoryDurableRunStore();
    const danaLine = await lineChat(chatPlace("a-line-dana"), lineStore, ["--user", "dana", "--session", "dana-line"], [DANA_TURN, "/exit"]);
    expect(danaLine.code, danaLine.text).toBe(0);

    const danaLineRecord = (await lineStore.list()).find((record) => record.metadata?.["chatSessionId"] === "dana-line");
    expect(danaLineRecord).toBeDefined();
    const lineEntries = rawTranscript(danaLineRecord!);
    expect(lineEntries).toEqual([
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Noted." }
    ]);
    expect(Object.hasOwn(lineEntries[1]!, "author")).toBe(false);

    const key = authorMetadataKey();
    const restoredLine = sessionControls.restoreTranscript(danaLineRecord!);
    expect(restoredLine[0]?.metadata?.[key]).toBe("dana");
    expect(restoredLine[1]?.metadata).toBeUndefined();

    const plainStore = new InMemoryDurableRunStore();
    const plainLine = await lineChat(chatPlace("a-line-plain"), plainStore, ["--session", "plain-line"], [DANA_TURN, "/exit"]);
    expect(plainLine.code, plainLine.text).toBe(0);
    const plainRecord = (await plainStore.list()).find((record) => record.metadata?.["chatSessionId"] === "plain-line");
    expect(rawTranscript(plainRecord!)).toEqual([
      { role: "user", content: DANA_TURN },
      { role: "assistant", content: "Noted." }
    ]);

    const tuiStore = new InMemoryDurableRunStore();
    await tuiTurn(chatPlace("a-tui-dana"), tuiStore, ["--user", "dana", "--session", "dana-tui"], DANA_TURN);
    const danaTuiRecord = (await tuiStore.list()).find((record) => record.metadata?.["chatSessionId"] === "dana-tui");
    expect(danaTuiRecord).toBeDefined();
    const tuiEntries = rawTranscript(danaTuiRecord!);
    expect(tuiEntries).toEqual([
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Noted." }
    ]);
    expect(Object.hasOwn(tuiEntries[1]!, "author")).toBe(false);
    expect(sessionControls.restoreTranscript(danaTuiRecord!)[0]?.metadata?.[key]).toBe("dana");
  }, 90_000);

  it("(b) after /compact the kept turns still carry their authors when saved, and the compaction summary invents no author", async () => {
    const store = new InMemoryDurableRunStore();
    const olderTurn1 = `SYNTH-dana-fold-1 ${"first milestone staging checklist detail ".repeat(60).trim()}`;
    const olderTurn2 = `SYNTH-dana-fold-2 ${"second milestone verification rollout note ".repeat(60).trim()}`;
    const keptTurn = "SYNTH-dana-kept-turn-1300 keep this recent turn authored by dana";

    const run = await lineChat(
      chatPlace("b-compact"),
      store,
      ["--user", "dana", "--session", "dana-compact"],
      [olderTurn1, olderTurn2, keptTurn, "/compact --keep-recent 1 --json", "/exit"]
    );
    expect(run.code, run.text).toBe(0);

    const compactLine = run.text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((entry) => entry["compact"] !== undefined);
    expect(compactLine?.["compact"]).toMatchObject({ status: "compacted" });

    const record = (await store.list()).find((item) => item.metadata?.["chatSessionId"] === "dana-compact");
    expect(record).toBeDefined();
    const entries = rawTranscript(record!);
    expect(entries).toHaveLength(3);
    // [0] compaction summary: model-written, must not invent an author
    expect(entries[0]?.role).toBe("user");
    expect(entries[0]?.compactedTurns).toBe(2);
    expect(Object.hasOwn(entries[0]!, "author")).toBe(false);
    // [1] kept user turn still carries author dana; [2] kept assistant turn carries no author
    expect(entries[1]).toEqual({ role: "user", content: keptTurn, author: "dana" });
    expect(entries[2]).toEqual({ role: "assistant", content: "Noted." });

    const key = authorMetadataKey();
    const restored = sessionControls.restoreTranscript(record!);
    expect(restored[0]?.metadata?.[key]).toBeUndefined();
    expect(restored[1]?.metadata?.[key]).toBe("dana");
    expect(restored[2]?.metadata).toBeUndefined();
  }, 90_000);

  it("(c) forking an unauthored session stores no author; forking an authored session keeps the original authors (not the forking user)", async () => {
    const store = new InMemoryDurableRunStore();
    const legacyBase = await sessionControls.resolveSessionRecord(store, AGENT, "legacy-base", PROJECT, "dana");
    const unauthoredTurns: Message[] = [
      { role: "user", content: DANA_TURN },
      { role: "assistant", content: "Noted." }
    ];
    await sessionControls.persistTranscript(store, legacyBase.id, unauthoredTurns);

    const unauthoredFork = await sessionControls.createForkedSession(
      store,
      AGENT,
      "legacy-base",
      PROJECT,
      sessionControls.restoreTranscript((await store.get(legacyBase.id))!),
      "fork-unauthored",
      "lee"
    );
    expect(unauthoredFork.ok).toBe(true);
    const unauthoredForkRecord = await store.get(unauthoredFork.durableRunId!);
    expect(rawTranscript(unauthoredForkRecord!)).toEqual([
      { role: "user", content: DANA_TURN },
      { role: "assistant", content: "Noted." }
    ]);
    for (const entry of rawTranscript(unauthoredForkRecord!)) {
      expect(Object.hasOwn(entry, "author")).toBe(false);
    }

    // Authored base created by a real `--user dana` chat, then restored and forked by `lee`
    const authoredChat = await lineChat(chatPlace("c-fork"), store, ["--user", "dana", "--session", "dana-base"], [DANA_TURN, "/exit"]);
    expect(authoredChat.code, authoredChat.text).toBe(0);
    const danaBaseRecord = (await store.list()).find((record) => record.metadata?.["chatSessionId"] === "dana-base")!;
    const restoredDanaHistory = sessionControls.restoreTranscript(danaBaseRecord);

    const authoredFork = await sessionControls.createForkedSession(
      store,
      AGENT,
      "dana-base",
      PROJECT,
      restoredDanaHistory,
      "fork-by-lee",
      "lee"
    );
    expect(authoredFork.ok).toBe(true);
    const authoredForkRecord = await store.get(authoredFork.durableRunId!);
    expect(authoredForkRecord?.metadata?.["userId"]).toBe("lee");
    expect(rawTranscript(authoredForkRecord!)).toEqual([
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Noted." }
    ]);
    const key = authorMetadataKey();
    expect(sessionControls.restoreTranscript(authoredForkRecord!)[0]?.metadata?.[key]).toBe("dana");
  }, 90_000);

  it("(d) erase: lee's session (no fork link) holding a dana-authored user turn equal to dana's erased user turn fails verification with derived reason and leaks no lee/session id in text, --json or receipt", async () => {
    const danaTurns: Record<string, JsonValue>[] = [
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Noted." },
      { role: "user", content: DANA_OTHER, author: "dana" },
      { role: "assistant", content: "Sure." }
    ];
    // lee's session has NO forkedFrom link and holds only ONE of dana's user turns alongside lee's own turn
    const leeTurns: Record<string, JsonValue>[] = [
      { role: "user", content: LEE_OWN, author: "lee" },
      { role: "assistant", content: "Right." },
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Different reply." }
    ];

    const textFixture = await seedEraseFixture(danaTurns, leeTurns);
    const textResult = await runMemoryErase(textFixture);
    expect(textResult.stderr).toBe("");
    expect(textResult.code).toBe(3);
    expect(textResult.stdout.split("\n")).toContain(
      `  chat session dana-1 erased · 2 turns removed · ${CHAT_SESSION_DERIVED_HOLDER_REASON} · VERIFY FAILED ✗`
    );
    for (const hidden of ["lee", "lee-1", textFixture.leeRecordId]) {
      expect(textResult.stdout).not.toContain(hidden);
      expect(textResult.stderr).not.toContain(hidden);
    }
    const textReceipts = await readAllReceipts(textFixture.receipts);
    for (const hidden of ["lee", "lee-1", textFixture.leeRecordId]) {
      expect(textReceipts).not.toContain(hidden);
    }
    const receipt = JSON.parse(
      await readFile(path.join(textFixture.receipts, `${textFixture.danaRecordId}.json`), "utf8")
    ) as Record<string, unknown>;
    expect(receipt).toMatchObject({
      sessionId: "dana-1",
      erased: true,
      loads: false,
      heldBy: [],
      heldReason: CHAT_SESSION_DERIVED_HOLDER_REASON,
      verified: false
    });

    const jsonFixture = await seedEraseFixture(danaTurns, leeTurns);
    const jsonResult = await runMemoryErase(jsonFixture, ["--json"]);
    expect(jsonResult.stderr).toBe("");
    expect(jsonResult.code).toBe(3);
    const body = JSON.parse(jsonResult.stdout) as {
      sessionsVerified: number;
      sessionReceipts: Array<Record<string, unknown>>;
    };
    expect(body.sessionsVerified).toBe(0);
    expect(body.sessionReceipts.find((item) => item["sessionId"] === "dana-1")).toMatchObject({
      heldBy: [],
      heldReason: CHAT_SESSION_DERIVED_HOLDER_REASON,
      verified: false
    });
    for (const hidden of ["lee", "lee-1", jsonFixture.leeRecordId]) {
      expect(jsonResult.stdout).not.toContain(hidden);
    }
    const jsonReceipts = await readAllReceipts(jsonFixture.receipts);
    for (const hidden of ["lee", "lee-1", jsonFixture.leeRecordId]) {
      expect(jsonReceipts).not.toContain(hidden);
    }
  });

  it("(e) the same text authored by lee or with no author (old transcript) does not block dana's erase", async () => {
    const danaTurns: Record<string, JsonValue>[] = [
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Noted." }
    ];

    const leeAuthored = await seedEraseFixture(danaTurns, [
      { role: "user", content: DANA_TURN, author: "lee" },
      { role: "assistant", content: "Noted." }
    ]);
    const leeRes = await runMemoryErase(leeAuthored, ["--json"]);
    expect(leeRes.code).toBe(0);
    const leeBody = JSON.parse(leeRes.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(leeBody.sessionsVerified).toBe(1);
    const leeReceipt = leeBody.sessionReceipts.find((item) => item["sessionId"] === "dana-1");
    expect(leeReceipt).toMatchObject({ heldBy: [], verified: true });
    expect(Object.hasOwn(leeReceipt ?? {}, "heldReason")).toBe(false);
    expect(leeRes.stdout).not.toContain("lee");

    const unauthored = await seedEraseFixture(danaTurns, [
      { role: "user", content: DANA_TURN },
      { role: "assistant", content: "Noted." }
    ]);
    const oldRes = await runMemoryErase(unauthored, ["--json"]);
    expect(oldRes.code).toBe(0);
    const oldBody = JSON.parse(oldRes.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(oldBody.sessionsVerified).toBe(1);
    const oldReceipt = oldBody.sessionReceipts.find((item) => item["sessionId"] === "dana-1");
    expect(oldReceipt).toMatchObject({ heldBy: [], verified: true });
    expect(Object.hasOwn(oldReceipt ?? {}, "heldReason")).toBe(false);
    expect(oldRes.stdout).not.toContain("lee");
  });

  it("(f) a dana-authored assistant \"Okay.\" (or any dana-authored assistant turn, or a short user turn under RAW_MATCH_MIN) does not count", async () => {
    const danaTurns: Record<string, JsonValue>[] = [
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Okay." },
      { role: "user", content: "Okay.", author: "dana" },
      { role: "assistant", content: "Done." }
    ];

    const assistantShort = await seedEraseFixture(danaTurns, [
      { role: "user", content: LEE_OWN, author: "lee" },
      { role: "assistant", content: "Okay.", author: "dana" }
    ]);
    const shortRes = await runMemoryErase(assistantShort, ["--json"]);
    expect(shortRes.code).toBe(0);
    const shortBody = JSON.parse(shortRes.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(shortBody.sessionsVerified).toBe(1);
    expect(shortBody.sessionReceipts.find((item) => item["sessionId"] === "dana-1")).toMatchObject({ heldBy: [], verified: true });
    expect(Object.hasOwn(shortBody.sessionReceipts[0] ?? {}, "heldReason")).toBe(false);

    // Even a long (>= RAW_MATCH_MIN) assistant message stamped with author dana must not count (only USER-role turns count)
    const assistantLong = await seedEraseFixture(danaTurns, [
      { role: "user", content: LEE_OWN, author: "lee" },
      { role: "assistant", content: DANA_TURN, author: "dana" }
    ]);
    const longRes = await runMemoryErase(assistantLong, ["--json"]);
    expect(longRes.code).toBe(0);
    const longBody = JSON.parse(longRes.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(longBody.sessionsVerified).toBe(1);
    expect(longBody.sessionReceipts.find((item) => item["sessionId"] === "dana-1")).toMatchObject({ heldBy: [], verified: true });
    expect(Object.hasOwn(longBody.sessionReceipts[0] ?? {}, "heldReason")).toBe(false);

    // A short user turn below RAW_MATCH_MIN (8 chars) also does not count
    const userShort = await seedEraseFixture(danaTurns, [
      { role: "user", content: "Okay.", author: "dana" },
      { role: "assistant", content: "Right." }
    ]);
    const userShortRes = await runMemoryErase(userShort, ["--json"]);
    expect(userShortRes.code).toBe(0);
    const userShortBody = JSON.parse(userShortRes.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(userShortBody.sessionsVerified).toBe(1);
    expect(userShortBody.sessionReceipts.find((item) => item["sessionId"] === "dana-1")).toMatchObject({ heldBy: [], verified: true });
    expect(Object.hasOwn(userShortBody.sessionReceipts[0] ?? {}, "heldReason")).toBe(false);
  });

  it("(g) the turn /delegate adds for the person's typed task carries the chat's --user as author; a userless chat's carries none", async () => {
    const task = "SYNTH-dana-delegate-1300 inspect the retry flow";
    const danaStore = new InMemoryDurableRunStore();
    const dana = await lineChat(chatPlace("g-delegate-dana"), danaStore, ["--user", "dana", "--session", "dana-delegate"], [`/delegate researcher ${task}`, "/exit"]);
    expect(dana.code, dana.text).toBe(0);
    const danaRecord = (await danaStore.list()).find((record) => record.metadata?.["chatSessionId"] === "dana-delegate");
    expect(danaRecord).toBeDefined();
    const danaEntries = rawTranscript(danaRecord!);
    expect(danaEntries).toHaveLength(2);
    expect(danaEntries[0]).toEqual({ role: "user", content: `[delegated to researcher] ${task}`, author: "dana" });
    expect(danaEntries[1]?.role).toBe("assistant");
    expect(Object.hasOwn(danaEntries[1]!, "author")).toBe(false);
    expect(sessionControls.restoreTranscript(danaRecord!)[0]?.metadata?.[authorMetadataKey()]).toBe("dana");

    const plainStore = new InMemoryDurableRunStore();
    const plain = await lineChat(chatPlace("g-delegate-plain"), plainStore, ["--session", "plain-delegate"], [`/delegate researcher ${task}`, "/exit"]);
    expect(plain.code, plain.text).toBe(0);
    const plainRecord = (await plainStore.list()).find((record) => record.metadata?.["chatSessionId"] === "plain-delegate");
    const plainEntries = rawTranscript(plainRecord!);
    expect(plainEntries).toHaveLength(2);
    expect(plainEntries[0]).toEqual({ role: "user", content: `[delegated to researcher] ${task}` });
    for (const entry of plainEntries) expect(Object.hasOwn(entry, "author")).toBe(false);
  }, 90_000);

  it("(h) derived is report-only: dana's erase gives the derived reason and leaves lee's session record file byte-identical", async () => {
    const danaTurns: Record<string, JsonValue>[] = [
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Noted." }
    ];
    const leeTurns: Record<string, JsonValue>[] = [
      { role: "user", content: LEE_OWN, author: "lee" },
      { role: "assistant", content: "Right." },
      { role: "user", content: DANA_TURN, author: "dana" },
      { role: "assistant", content: "Different reply." }
    ];
    const fixture = await seedEraseFixture(danaTurns, leeTurns);
    const leeFile = path.join(chatSessionStoreV2Root(fixture.sessions), "records", chatSessionRecordFileName(fixture.leeRecordId));
    const leeBytesBefore = await readFile(leeFile);

    const result = await runMemoryErase(fixture, ["--json"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(3);
    const body = JSON.parse(result.stdout) as { sessionReceipts: Array<Record<string, unknown>> };
    const danaReceipt = body.sessionReceipts.find((item) => item["sessionId"] === "dana-1");
    expect(danaReceipt).toMatchObject({ heldBy: [], heldReason: CHAT_SESSION_DERIVED_HOLDER_REASON, verified: false });
    for (const hidden of ["lee", "lee-1", fixture.leeRecordId]) expect(result.stdout).not.toContain(hidden);

    // The erase reads lee's session and reports it; it edits and deletes none of lee's turns.
    const leeBytesAfter = await readFile(leeFile);
    expect(leeBytesAfter.equals(leeBytesBefore)).toBe(true);
    const leeRecord = await new ChatSessionStoreV2(fixture.sessions, { notify: QUIET }).get(fixture.leeRecordId);
    expect(leeRecord).toBeDefined();
    expect(rawTranscript(leeRecord!)).toEqual(leeTurns);
  });
});
