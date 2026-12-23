import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MEMORY_GUARD_METADATA_KEY,
  OmegaRuntime,
  SqliteMemoryStore,
  SqliteVectorMemoryStore,
  createHarnessOs,
  createMemoryScopeRef,
  createMemoryWriteGate,
  ingestMemoryDocument,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { createElement } from "react";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { chatCommand } from "./chat-command.js";
import { ChatApp } from "./chat/tui/App.js";
import { createTrackedInkRenderer } from "./chat/tui/ink-test-renderer.test-helper.js";
import { createLiveTuiController } from "./chat/tui/live-controller.js";
import { tuiInputHistoryFilePath } from "./chat/tui/input-history-store.js";
import { COMPOSER_ALT_ENTER_MS } from "./chat/tui/terminal-input.js";
import type { TuiStatus } from "./chat/tui/types.js";

/**
 * Nothing Omega stores or logs holds a value the write gate detected, a preview of it, or an unkeyed hash of it (lead
 * ruling 316, Q1-Q7, in one test). Each case writes an e-mail address, a card number, a secret kept masked
 * (`blockOn: { secrets: false }`) and two different addresses in one field through a built-in surface, then reads back
 * every byte that surface left: every built-in local store's records and files after a `put`, ingestion's chunks, the
 * governed event log's file and its refusal, the runtime's `memoriesWritten`, and every file `omega chat` leaves in the
 * workspace, HOME, OMEGA_HOME and the society brain after its writes (line mode, its `remember` tool, and the TUI: the
 * real `ChatApp` on the live controller, typed into and exited through its stdin, so the app writes its own history).
 *
 * A trace is: the value; its first 4 characters (the old `redactedPreview` prefix); the SHA-256 of it, whole or its first
 * 12 hex characters (the unkeyed `valueHash` of b35cd76bb); a `valueHash` or `valueLength` field; and a stored secret or
 * pii finding with a key outside its kind and location (`detector`, `class`, `field`, `path`, `start`). The
 * `findings` that `screen` returns to its caller in memory keep their preview: returning one is allowed, storing or
 * logging one is not.
 *
 * Two files the chat writes are named exceptions: they are the conversation as typed, not memory. The session record
 * (`.omega/chat-sessions.v2/records/<run>.json`, kept so a session can be resumed) holds the user's message and the
 * reply as written in its transcript, and the TUI's input history (`$OMEGA_HOME/chat-input-history.jsonl`, the
 * composer's recall, like a shell history) holds the typed line. In them the values may appear only as message text
 * (`transcript[n].content`, an entry's `text`), never in a finding, a preview or a hash.
 */

const EMAIL = "ada.lovelace@example.com";
const BOB = "bob.builder@example.org";
const CARD = ["4111", "1111", "1111", "1111"].join(" ");
const TOKEN = "ghp_" + "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
// The card also as one run of digits, the form a normaliser that drops spaces would store.
const VALUES = [EMAIL, BOB, CARD, CARD.replace(/ /g, ""), TOKEN] as const;
const BILL = `Bill ${EMAIL}, card ${CARD}.`;
const TWO = `Mail ${EMAIL} or ${BOB} today.`;
const KEY = `deploy key ${TOKEN}`;
const NOTE = { scope: "workspace" as const, workspaceId: "ws-1", tags: [], importance: 0.5 };
const KIND_AND_LOCATION = new Set(["detector", "class", "field", "path", "start"]);

const scratch = mkdtempSync(path.join(tmpdir(), "omega-nothing-of-a-value-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const dir = (name: string) => mkdtempSync(path.join(scratch, `${name}-`));
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

/** The traces of any value in `text`, by kind; empty when there are none. */
function traces(text: string): string[] {
  const found: string[] = [];
  for (const value of VALUES) {
    const prefix = value.slice(0, 4).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (text.includes(value)) found.push(`value ${value.slice(0, 4)}`);
    // Any longer start of a value (a value cut short, as a title or a summary would cut it) is a trace wherever it is.
    else if (text.includes(value.slice(0, 8))) found.push(`start ${value.slice(0, 4)}`);
    // A preview is the prefix as its own token (`ada.…(24 chars)`), never digits inside an id, a number or a hex run.
    else if (new RegExp(`(?<![A-Za-z0-9])${prefix}(?![A-Za-z0-9])`).test(text)) found.push(`prefix ${value.slice(0, 4)}`);
    if (text.includes(sha256(value).slice(0, 12))) found.push(`sha256 ${value.slice(0, 4)}`);
  }
  for (const field of ["valueHash", "valueLength"]) if (text.includes(field)) found.push(field);
  // An unkeyed `sha256:` digest is a trace; a keyed `hmac-sha256:` fingerprint (R1-memory-d) is not.
  if (/(?<!hmac-)sha256:/.test(text)) found.push("sha256:");
  return found;
}

/** Every stored secret or pii finding in a JSON value, and each key it has outside its kind and location. */
function findingKeysOutsideKindAndLocation(value: unknown): string[] {
  const outside: string[] = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node !== null && typeof node === "object") {
      const object = node as Record<string, unknown>;
      if ((object.class === "pii" || object.class === "secret") && typeof object.detector === "string") {
        for (const [key, item] of Object.entries(object)) {
          if (!KIND_AND_LOCATION.has(key) || (key === "start" && !Number.isInteger(item))) outside.push(`${object.detector}.${key}`);
        }
      } else Object.values(object).forEach(visit);
    }
  };
  visit(value);
  return outside;
}

/** `text` as JSON, or each line of it as JSON (a JSONL file); undefined for neither. */
function parsed(text: string, jsonl = false): unknown {
  try {
    return JSON.parse(jsonl ? `[${text.split("\n").filter((line) => line.trim().length > 0).join(",")}]` : text);
  } catch {
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    try {
      return lines.map((line) => JSON.parse(line));
    } catch {
      return undefined;
    }
  }
}

/** Omit only the exact message strings; object keys and every other value still get the full trace check. */
function withoutMessageText(value: unknown, isMessage: (at: readonly (string | number)[]) => boolean, at: readonly (string | number)[] = []): unknown {
  if (typeof value === "string" && isMessage(at)) return "[conversation as typed]";
  if (Array.isArray(value)) return value.map((item, index) => withoutMessageText(item, isMessage, [...at, index]));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutMessageText(item, isMessage, [...at, key])]));
  }
  return value;
}

/** What one surface holds: its traces and stored-finding keys outside kind and location (both must be empty). */
function expectNothingOfAValue(label: string, text: string, json: unknown = parsed(text)): void {
  expect(traces(text), label).toEqual([]);
  if (json !== undefined) expect(findingKeysOutsideKindAndLocation(json), label).toEqual([]);
}

/** The conversation as typed: where a value may appear as the message itself, and only there. */
const CONVERSATION_AS_TYPED: readonly { readonly file: RegExp; readonly isMessage: (at: readonly (string | number)[]) => boolean }[] = [
  { file: /^\.omega\/chat-sessions\.v2\/records\/[^/]+\.json$/, isMessage: (at) => at.length === 4 && at[0] === "metadata" && at[1] === "transcript" && typeof at[2] === "number" && at[3] === "content" },
  { file: /^\.omega\/chat-input-history\.jsonl$/, isMessage: (at) => at.length === 2 && typeof at[0] === "number" && at[1] === "text" },
  // The session picker's label: the first message as typed, one bounded line (erasure drops the row with the record).
  { file: /^\.omega\/chat-sessions\.v2\/index\.json$/, isMessage: (at) => at.length === 3 && at[0] === "entries" && typeof at[1] === "number" && at[2] === "firstMessage" }
];

function filesUnder(root: string, out: string[] = []): string[] {
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const file = path.join(root, name);
    const stat = statSync(file);
    if (stat.isDirectory()) filesUnder(file, out);
    else if (stat.isFile()) out.push(file);
  }
  return out;
}

/** Every file under `roots`: nothing of a value, but for the conversation as typed, where only the messages may hold one. */
function expectNoFileHoldsAValue(roots: readonly string[]): string[] {
  const seen: string[] = [];
  for (const root of roots) {
    for (const file of filesUnder(root)) {
      const relative = path.relative(root, file);
      seen.push(relative);
      const text = readFileSync(file).toString("latin1");
      const json = parsed(readFileSync(file, "utf8"), file.endsWith("chat-input-history.jsonl"));
      const exception = CONVERSATION_AS_TYPED.find((entry) => entry.file.test(relative));
      if (exception === undefined) {
        expectNothingOfAValue(relative, text, json);
        continue;
      }
      // The messages may hold a value as typed; nothing else in the file may hold anything of one.
      expect(json, `${relative} must parse before allowing message text`).not.toBeUndefined();
      expectNothingOfAValue(relative, JSON.stringify(withoutMessageText(json, exception.isMessage)));
      expect(findingKeysOutsideKindAndLocation(json), relative).toEqual([]);
      for (const field of ["valueHash", "valueLength", "redactedPreview"]) expect(text.includes(field), `${relative} ${field}`).toBe(false);
      for (const value of VALUES) expect(text.includes(sha256(value).slice(0, 12)), `${relative} sha256`).toBe(false);
    }
  }
  return seen;
}

/** A workspace holding one session record with `body`. */
function sessionRecord(name: string, body: unknown): string {
  const root = dir(name);
  const recordDir = path.join(root, ".omega/chat-sessions.v2/records");
  mkdirSync(recordDir, { recursive: true });
  writeFileSync(path.join(recordDir, "sample.json"), JSON.stringify(body));
  return root;
}

/** A home holding a TUI input history with these entries, one JSON object per line as the composer writes them. */
function inputHistory(name: string, ...entries: readonly Record<string, unknown>[]): string {
  const root = dir(name);
  mkdirSync(path.join(root, ".omega"), { recursive: true });
  writeFileSync(path.join(root, ".omega/chat-input-history.jsonl"), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return root;
}

const AT = "2026-10-25T00:00:00.000Z";

// The final checks' recorded scanner probes, kept as controls both ways: the conversation as typed passes, and
// anything of a value beside it (a preview, a value used as a key) does not.
describe("conversation exceptions still screen non-message data", () => {
  it("accepts typed session messages: a user message and the reply", () => {
    const root = sessionRecord("scanner-typed", { metadata: { transcript: [{ role: "user", content: BILL }, { role: "assistant", content: TWO }] } });
    expect(() => expectNoFileHoldsAValue([root])).not.toThrow();
  });
  it("rejects a four-character preview outside transcript message text", () => {
    const root = sessionRecord("scanner-preview", { metadata: { transcript: [{ content: BILL }], note: EMAIL.slice(0, 4) } });
    expect(() => expectNoFileHoldsAValue([root])).toThrow();
  });
  it("rejects a raw value used as an object key outside transcript message text", () => {
    const root = sessionRecord("scanner-key", { metadata: { transcript: [{ content: BILL }], [EMAIL]: "note" } });
    expect(() => expectNoFileHoldsAValue([root])).toThrow();
  });
  it("accepts a one-line typed input history", () => {
    expect(() => expectNoFileHoldsAValue([inputHistory("history-one", { at: AT, text: BILL })])).not.toThrow();
  });
  it("accepts a multi-line typed input history", () => {
    expect(() => expectNoFileHoldsAValue([inputHistory("history-two", { at: AT, text: BILL }, { at: AT, text: TWO })])).not.toThrow();
  });
  it("rejects a preview beside a history entry's text", () => {
    expect(() => expectNoFileHoldsAValue([inputHistory("history-preview", { at: AT, text: BILL, note: EMAIL.slice(0, 4) })])).toThrow();
  });
  it("rejects a raw value used as a history entry's key", () => {
    expect(() => expectNoFileHoldsAValue([inputHistory("history-key", { at: AT, text: "hello", [CARD]: 1 })])).toThrow();
  });
});

// R1-memory-d's verify (MEDIUM-4): a preview is a token of its own and a keyed fingerprint is not a hash of a value.
describe("the trace matcher", () => {
  it("accepts an id and a number whose digits hold a value's first four characters", () => {
    expect(traces(JSON.stringify({ id: "run-17614111093", durationMs: 941118 }))).toEqual([]);
  });
  it("accepts a keyed hmac-sha256 fingerprint", () => {
    expect(traces(JSON.stringify({ contentFingerprint: `hmac-sha256:${"0".repeat(64)}` }))).toEqual([]);
  });
  it("rejects an old-style preview on its own", () => {
    expect(traces(JSON.stringify({ redacted: `${EMAIL.slice(0, 4)}…(24 chars)` }))).toEqual(["prefix ada."]);
  });
  it("rejects an unkeyed sha256 digest", () => {
    expect(traces(JSON.stringify({ digest: "sha256:0123456789ab" }))).toEqual(["sha256:"]);
  });
  it("rejects a value cut short, as a title would cut it", () => {
    expect(traces(JSON.stringify({ title: "Bill ada.lovelace@exa…" }))).toEqual(["start ada."]);
  });
  // Lead ruling 423 (MT8): a value cut at 8 characters pins the 8-character start check above.
  it("rejects a value cut at its first 8 characters", () => {
    expect(traces(JSON.stringify({ title: "Bill ada.love…" }))).toEqual(["start ada."]);
  });
  it("rejects a card stored as one run of digits", () => {
    expect(traces(JSON.stringify({ number: "4111111111111111" }))).toEqual(["value 4111"]);
  });
});

describe("every built-in store, after a put, holds nothing of a value", () => {
  it("InMemoryMemoryStore, FileMemoryStore and SqliteVectorMemoryStore: the records, the store file and the database bytes", async () => {
    const memory = new InMemoryMemoryStore({ writeGate: { blockOn: { secrets: false } } });
    const file = path.join(dir("file"), "memory.json");
    const fileStore = new FileMemoryStore(file, { writeGate: { blockOn: { secrets: false } } });
    const sqliteDir = dir("sqlite-vector");
    const sqlite = await SqliteVectorMemoryStore.open(path.join(sqliteDir, "memory.db"), { embedder: null, lexical: null, writeGate: { blockOn: { secrets: false } } });
    for (const store of [memory, fileStore, sqlite]) {
      for (const content of [BILL, KEY, TWO]) await store.put({ ...NOTE, content });
      const listed = await store.list();
      expect(listed.map((record) => record.content)).toEqual([
        "Bill [REDACTED:pii.email], card [REDACTED:pii.credit-card].",
        "deploy key [REDACTED:secret.github-token]",
        "Mail [REDACTED:pii.email] or [REDACTED:pii.email] today."
      ]);
      expectNothingOfAValue(`${store.constructor.name} records`, JSON.stringify(listed));
    }
    await sqlite.close();
    expectNothingOfAValue("FileMemoryStore file", readFileSync(file, "latin1"));
    for (const name of readdirSync(sqliteDir)) expectNothingOfAValue(`SqliteVectorMemoryStore ${name}`, readFileSync(path.join(sqliteDir, name)).toString("latin1"), undefined);
  });

  it("core's SqliteMemoryStore: the records and the database bytes", async () => {
    const sqliteDir = dir("sqlite");
    const store = await SqliteMemoryStore.open(path.join(sqliteDir, "memory.db"), { writeGate: { blockOn: { secrets: false } } });
    for (const content of [BILL, KEY, TWO]) await store.put({ ...NOTE, content });
    expectNothingOfAValue("SqliteMemoryStore records", JSON.stringify(await store.list()));
    store.close();
    for (const name of readdirSync(sqliteDir)) expectNothingOfAValue(`SqliteMemoryStore ${name}`, readFileSync(path.join(sqliteDir, name)).toString("latin1"), undefined);
  });

  it("ingestion: every chunk it stores", async () => {
    const file = path.join(dir("ingest"), "memory.json");
    const store = new FileMemoryStore(file);
    await ingestMemoryDocument(
      { id: "billing", text: `${BILL}\n\n${TWO}`, provenance: { sourceUri: "file://billing.md", channel: "upload", actor: "ops" }, binding: { scope: "workspace", workspaceId: "ws-1" } },
      { store }
    );
    expect((await store.list()).length).toBeGreaterThan(0);
    expectNothingOfAValue("ingested chunks", readFileSync(file, "latin1"));
  });

  it("the governed event log: its file after content events, and its refusal of a secret", () => {
    const root = dir("harness-os");
    const os = createHarnessOs({ rootDir: root });
    const scope = os.contracts.createMemoryScopeRef({ id: "scope-guard", scope: "session", sessionId: "guard" });
    const producer = { id: "agent", source: "runtime" as const };
    os.memory.append({ kind: "observe", scope, producer, content: { text: BILL } });
    os.memory.append({ kind: "observe", scope, producer, content: { text: TWO, data: { who: BOB, [EMAIL]: CARD } } });
    let refusal: unknown;
    try {
      os.memory.append({ kind: "observe", scope, producer, content: { text: KEY } });
    } catch (error) {
      refusal = error;
    }
    expect((refusal as { code?: string } | undefined)?.code).toBe("MEV_WRITE_GUARD_BLOCKED");
    // A refusal is what an app logs: its message and details hold the detector, never the secret.
    const logged = JSON.stringify({ message: (refusal as Error).message, details: (refusal as { details?: unknown }).details });
    expectNothingOfAValue("the refusal", logged);
    os.close();
    const files = expectNoFileHoldsAValue([root]);
    expect(files).toContain(path.join("memory", "events.jsonl"));
  });

  it("the runtime: RunOutput.memoriesWritten and the store it wrote to", async () => {
    const chat: AgentSpec = { id: "assistant", name: "Assistant", instructions: "Answer briefly.", model: "echo", memory: { enabled: true, scopes: ["session"], writeUserMessages: true } };
    const memory = new InMemoryMemoryStore();
    const output = await new OmegaRuntime({ memory }).run(chat, { input: `${BILL} ${TWO}`, sessionId: "s1" });
    expect(output.memoriesWritten.length).toBeGreaterThan(0);
    expectNothingOfAValue("memoriesWritten", JSON.stringify(output.memoriesWritten));
    expectNothingOfAValue("the runtime's store", JSON.stringify(await memory.list()));
  });

  it("the gate itself: its guardMetadata holds nothing of a value, and the findings it returns keep their preview for the caller", () => {
    const scope = createMemoryScopeRef({ id: "ws-1", scope: "workspace", workspaceId: "ws-1" });
    const result = createMemoryWriteGate({ blockOn: { secrets: false } }).screen({ scope, content: { text: `${BILL} ${KEY} ${TWO}`, data: { [EMAIL]: CARD, nested: { who: BOB } } } });
    expectNothingOfAValue("guardMetadata", JSON.stringify(result.guardMetadata));
    expect((result.guardMetadata[MEMORY_GUARD_METADATA_KEY] as { findings: unknown[] }).findings.length).toBeGreaterThanOrEqual(7);
    // Returned to the caller, not stored: allowed.
    expect(result.findings.find((finding) => finding.detector === "pii.email")?.redactedPreview).toBe("ada.…(24 chars)");
  });
});

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);
const TUI_STATUS: TuiStatus = { model: "fixture", branch: "main", sandbox: true, turn: 0, inputTokens: 0, outputTokens: 0, costUsd: 0, costPriced: false, bgTasks: 0, busy: false, statusLabel: "ready" };
const CTRL_C = "\u0003";
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const SKEPTIC = { content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}' } as const;
const SIDE_AGENTS = ["harness-skeptic", "omega-executed-spec-verifier", "chat-model-skeptic-verifier"];

/** A scripted model (no model call): it calls the chat's `remember` tool once with `fact`, then replies `Saved.`. */
class RememberProvider implements ModelProvider {
  readonly id = "fixture-remember";
  readonly supports = ["text"] as const;
  constructor(private readonly fact: string) {}
  private answer(request: ModelRequest): ModelResponse {
    if (SIDE_AGENTS.includes(request.agent.id)) return SKEPTIC;
    if (request.messages.some((message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor"))) return SKEPTIC;
    const called = request.messages.some((message) => message.role === "tool");
    return !called && (request.tools ?? []).some((tool) => tool.name === "remember")
      ? { content: "", toolCalls: [{ id: "call-remember", name: "remember", arguments: { fact: this.fact } }] }
      : { content: "Saved." };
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
}

/** A fresh workspace and home for one chat, and the environment that points the chat at them. */
function chatPlace(): { workspace: string; home: string; brain: string; env: NodeJS.ProcessEnv } {
  const workspace = dir("ws");
  const home = dir("home");
  const brain = path.join(home, "brain");
  return { workspace, home, brain, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, OMEGA_HOME: path.join(home, ".omega"), OMEGA_BRAIN_DIR: brain, OMEGA_NO_UPDATE_CHECK: "1", OMEGA_NO_SLEEP_INHIBITOR: "1" } };
}

describe("every file omega chat leaves, after its writes, holds nothing of a value but the conversation as typed", () => {
  it("line mode on the echo backend, with the chat's own stores: memory, sessions and the society brain", async () => {
    const place = chatPlace();
    const chunks: string[] = [];
    const code = await chatCommand(["--backend", "echo", `${BILL} ${TWO}`], { stdout: { write: (value: string) => (chunks.push(value), true) }, isTty: false, color: false, env: place.env, workspace: place.workspace });
    expect(code, chunks.join("")).toBe(0);
    expect(chunks.join("")).toContain("memory: masked pii.email, pii.credit-card in 3 writes");
    const files = expectNoFileHoldsAValue([place.workspace, place.home]);
    expect(files).toContain(path.join(".omega", "chat-memory.json"));
    expect(files.some((file) => CONVERSATION_AS_TYPED[0]!.file.test(file))).toBe(true);
  }, 60_000);

  it("line mode, a fact the model stores with the chat's remember tool", async () => {
    const place = chatPlace();
    const chunks: string[] = [];
    const code = await chatCommand(["--backend", "ollama", "--model", "qwen2.5:3b", "Please remember my billing contact."], {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      isTty: false,
      color: false,
      env: place.env,
      workspace: place.workspace,
      provider: new RememberProvider(`The user's billing contact is ${EMAIL}, card ${CARD}`)
    });
    expect(code, chunks.join("")).toBe(0);
    expect(chunks.join("")).toContain("memory: masked pii.email, pii.credit-card in 1 write");
    expectNoFileHoldsAValue([place.workspace, place.home]);
  }, 60_000);

  it("the TUI, rendered on the live controller with a File store in the workspace: a typed message, a remembered fact and a cleared draft", async () => {
    const place = chatPlace();
    execFileSync("git", ["-C", place.workspace, "init", "--quiet"], { stdio: "ignore" });
    const memory = new FileMemoryStore(path.join(place.workspace, ".omega", "chat-memory.json"));
    const status: Partial<TuiStatus>[] = [];
    const notices: string[] = [];
    const controller = createLiveTuiController({
      io: { provider: new RememberProvider(`The user's billing contact is ${BOB}`), memory, env: place.env, workspace: place.workspace },
      args: ["--model", "fixture", "--brain-dir", place.brain],
      workspaceRoot: place.workspace
    });
    // The app starts the controller with its own handlers; tap the status and messages on the way through.
    const startLive = controller.start.bind(controller);
    let started: Promise<void> | undefined;
    controller.start = (handlers) =>
      (started = Promise.resolve(
        startLive({
          ...handlers,
          onStatus: (item) => {
            status.push(item);
            handlers.onStatus(item);
          },
          onMessage: (message) => {
            if (message.role === "system" && message.text.startsWith("memory:")) notices.push(message.text);
            handlers.onMessage(message);
          }
        })
      ));
    const stopLive = controller.stop.bind(controller);
    let exited = false;
    controller.stop = () => {
      exited = true;
      stopLive();
    };
    // The real app on a real launch's seams (a workspace and an env, so its stores are the durable files);
    // keymap and login probes stay in memory so nothing reads the developer's own home.
    const app = render(
      createElement(ChatApp, {
        controller,
        initialStatus: TUI_STATUS,
        columns: 110,
        rows: 30,
        workspaceRoot: place.workspace,
        env: place.env,
        keymapStore: { load: () => ({}), save: () => {} },
        detectReusableLogins: () => []
      })
    );
    const frame = (): string => app.lastFrame() ?? "";
    const input = `Remember this: ${BILL}`;
    try {
      await vi.waitFor(() => expect(started).toBeDefined(), { timeout: 20_000 });
      await started;
      await vi.waitFor(() => expect(frame()).toContain("type a task"), { timeout: 20_000 });
      app.stdin.write(input);
      await vi.waitFor(() => expect(frame()).toContain("Remember this:"));
      await pause(COMPOSER_ALT_ENTER_MS + 20);
      app.stdin.write("\r");
      await vi.waitFor(() => expect(status.filter((item) => item.settledTurn === true).length).toBe(1), { timeout: 20_000 });
      await vi.waitFor(() => expect(frame()).toContain("type a task"), { timeout: 20_000 });
      // A draft cleared with Ctrl-C is kept in the history too (↑ brings it back); then the double Ctrl-C exit.
      app.stdin.write(TWO);
      await vi.waitFor(() => expect(frame()).toContain("Mail ada."));
      app.stdin.write(CTRL_C);
      await vi.waitFor(() => expect(frame()).toMatch(/draft cleared/u));
      app.stdin.write(CTRL_C);
      await vi.waitFor(() => expect(frame()).toContain("press Ctrl-C again to exit"));
      app.stdin.write(CTRL_C);
      await vi.waitFor(() => expect(exited).toBe(true));
    } finally {
      if (controller.shutdown !== undefined) await controller.shutdown();
      else controller.stop();
      app.unmount();
    }
    expect(notices).toHaveLength(1);
    // The history the app itself wrote, read from disk: the line as typed and the cleared draft, readable only by you.
    const historyFile = tuiInputHistoryFilePath(place.env);
    const entries = readFileSync(historyFile, "utf8").split("\n").filter((line) => line.trim().length > 0).map((line) => (JSON.parse(line) as { text?: unknown }).text);
    expect(entries).toEqual([input, TWO]);
    expect(statSync(historyFile).mode & 0o777).toBe(0o600);
    const files = expectNoFileHoldsAValue([place.workspace, place.home]);
    expect(files).toContain(path.join(".omega", "chat-memory.json"));
    expect(files).toContain(path.join(".omega", "chat-input-history.jsonl"));
    expect(files.some((file) => CONVERSATION_AS_TYPED[0]!.file.test(file))).toBe(true);
  }, 90_000);
});
