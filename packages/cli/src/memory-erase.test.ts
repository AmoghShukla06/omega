import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  FileMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type MemoryRecord,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler,
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID, chatAgent } from "./chat/agent-runtime.js";
import { createChatMemoryTools } from "./chat/memory-tools.js";
import { createChatOmegaRuntime } from "./chat/omega-runtime.js";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// `omega memory erase --user dana` after the memory journey: lee typed dana's question byte for byte in his own session.
// Evidence class: deterministic fixtures. Cell (a) drives the real chat runtime with a scripted model (no network, no live provider) in
// the journey's order, then the public CLI entry (memoryCommand) on the default sealed FileMemoryStore. Synthetic data.
//
// FI-SECURITY RULING (2026-11-30, binding), quoted:
// 1. SCOPE: erasureKeyedCopyHeld counts a keyed copy only in records the erasure could own: same owner; ownerless records in the same
//    workspace or session; and any record, whatever its owner, whose provenance links to one of the subject's records (a summary,
//    derived or consolidated record, or an op-log entry built from the subject's turn). Independent identical text in another owner's
//    record with no provenance link to the subject does not hold the receipt.
// 2. NO cross-owner line: nothing about other owners' records in the subject's receipt, the CLI output or --json (not even a count).
//    If useful, an admin-only audit count with no text and no owner may exist elsewhere; the eraser gets nothing.
// 3. REASONS: each unverified reason names its real cause; [not ever] the op-log reason for a keyed-copy hit.
// 4. TESTS (RED first, 3x at HEAD0 then GREEN 3x): (a) dana and lee with the identical sentence through the real chat runtime: dana's
//    erase verifies all (e.g. 27/27) and the output/receipts/--json contain nothing about lee or his record; (b) a lee-owned record
//    DERIVED from dana's turn (provenance link) still holds dana's receipt, with its own reason; (c) an ownerless shared record in the
//    same workspace with dana's text holds it; (d) the op-log reason appears only for a real op-log hit.
// (In item 3, "[not ever]" stands for one word of the ruling's text, under the repository's word rule for added lines.)
//
// THE CAUSE at HEAD0 (735ba86b): the verify of verifiablyDeleteMemory read every LIVE record for a keyed-MAC copy of the erased text
// (memory-deletion.ts erasureKeyedCopyHeld), across owners, and gave that hit the op-log reason; dana's dana-2 user turn "What's my
// dog's name?" is byte-identical to lee's lee-1 turn, so dana's erase read 26/27 and the CLI put the receipt down to lee's record.
// The cells below supersede the HEAD0 cells of this file (they asserted the cross-owner line the ruling's item 2 removes).

const DOG = "What's my dog's name?";
const RECAP = "What did we talk about last time?";
const OPLOG_REASON =
  "Erasure is incomplete: an operation-log entry in the erased record's tenant and scope still names the erased id or holds its text.";
const DERIVED_REASON =
  "Erasure is incomplete: a record derived from the erased record still holds the erased text.";
const KEYED_COPY_REASON =
  "Erasure is incomplete: another record of the erased record's owner, workspace or session still holds the erased text.";
const DERIVED_LINE =
  "verified=false after the re-check: a record derived from the erased record still holds its text";
const DERIVED_HINT =
  "receipt(s) read verified=false: a record derived from the erased record still holds its text; re-check with omega memory delete <id> --erase";
/** Words about another owner that dana's output must not hold (ruling item 2). */
const CROSS_OWNER = /another owner|other owner|\blee\b/i;
const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<{ readonly file: string; readonly receipts: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1254-erase-"));
  dirs.push(dir);
  return { file: path.join(dir, "chat-memory.json"), receipts: path.join(dir, "erase-receipts") };
}

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: Error;
}

async function run(args: readonly string[]): Promise<Run> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stdin: (async function* () {})(),
  };
  const spy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    return { code: await memoryCommand([...args], io), stdout: out.join(""), stderr };
  } catch (error) {
    return { code: 1, stdout: out.join(""), stderr, error: error as Error };
  } finally {
    spy.mockRestore();
  }
}

async function receipt(dir: string, id: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(dir, `${id}.json`), "utf8")) as Record<
    string,
    unknown
  >;
}

const approveTool: ToolApprovalHandler = () => ({ approved: true });

/** A scripted model: "remember ..." calls the `remember` tool with the sentence; every other turn gets a set reply per question. */
function scripted(user: string): ModelProvider {
  return {
    id: "ref1254-scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.agent.id !== CHAT_AGENT_ID) return { content: "Noted." };
      if (request.messages.some((message) => message.role === "tool")) return { content: "Saved." };
      const last = [...request.messages].reverse().find((message) => message.role === "user");
      const text = typeof last?.content === "string" ? last.content : "";
      if (text.endsWith(DOG))
        return {
          content: user === "dana" ? "Your dog is Biscuit." : "That is not in memory for you.",
        };
      if (text.endsWith(RECAP))
        return { content: "Last time we talked about your dog, where you live and your manager." };
      const fact = /remember (.+)$/i.exec(text)?.[1];
      if (fact !== undefined)
        return {
          content: "Saving that.",
          toolCalls: [{ id: `remember-${fact.length}`, name: "remember", arguments: { fact } }],
        };
      return { content: "Understood." };
    },
  };
}

/** Chat turns as `omega chat --user <user> --project acme --session <session>` runs them (the run carries the project as workspaceId and the user as userId). */
async function journey(file: string): Promise<void> {
  const store = new FileMemoryStore(file, { graph: true });
  const turns: ReadonlyArray<{
    readonly user: string;
    readonly session: string;
    readonly input: string;
  }> = [
    {
      user: "dana",
      session: "dana-1",
      input: "Please remember my dog is Biscuit, ZZ1254 synthetic",
    },
    {
      user: "dana",
      session: "dana-1",
      input: "Please remember I moved to Lisbon, ZZ1254 synthetic",
    },
    {
      user: "dana",
      session: "dana-1",
      input: "Please remember my manager is Ana, ZZ1254 synthetic",
    },
    { user: "dana", session: "dana-1", input: "Actually I moved to Porto." },
    { user: "dana", session: "dana-2", input: RECAP },
    { user: "dana", session: "dana-2", input: DOG },
    { user: "lee", session: "lee-1", input: DOG },
  ];
  for (const turn of turns) {
    const provider = scripted(turn.user);
    const tools = createChatMemoryTools({
      memory: store,
      workspaceId: "acme",
      agentId: CHAT_AGENT_ID,
      sessionId: turn.session,
      userId: turn.user,
      autoEventTime: false,
    });
    const selected = chatAgent(provider.id, tools, undefined, { userId: turn.user });
    const chat = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools,
      memory: store,
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env: {} },
    });
    chat.app.registerAgent(selected);
    await chat.app.runtime.run(selected.spec, {
      input: turn.input,
      sessionId: turn.session,
      workspaceId: "acme",
      userId: turn.user,
    });
  }
}

const dogTurn = (records: readonly MemoryRecord[], owner: string): MemoryRecord | undefined =>
  records.find(
    (record) => record.scope === "session" && record.ownerId === owner && record.content === DOG,
  );

async function receiptFiles(dir: string): Promise<string> {
  const names = (await readdir(dir)).sort();
  return (await Promise.all(names.map((name) => readFile(path.join(dir, name), "utf8")))).join(
    "\n",
  );
}

const sessionTurn = (
  ownerId: string | undefined,
  sessionId: string,
  workspaceId = "acme",
  metadata: Record<string, unknown> = {},
) => ({
  scope: "session" as const,
  agentId: CHAT_AGENT_ID,
  ...(ownerId !== undefined ? { ownerId } : {}),
  workspaceId,
  sessionId,
  content: DOG,
  tags: ["conversation"],
  importance: 0.3,
  metadata: { runId: `run-${sessionId}`, turnRole: "user", ...metadata },
});

describe("omega memory erase (fi-security ruling 2026-11-30): the keyed-copy check counts records the erasure could own, or derived from dana", () => {
  it("(a) RED journey through the real chat runtime: lee's identical turn does not hold dana's receipt; nothing about lee in the output, receipts or --json", {
    timeout: 120_000,
  }, async () => {
    const { file, receipts } = await scratch();
    await journey(file);
    const before = await new FileMemoryStore(file).list(undefined, { allTenants: true });
    const dana = dogTurn(before, "dana"),
      lee = dogTurn(before, "lee");
    expect(dana, "fixture: dana's dana-2 user turn holds the question as typed").toMatchObject({
      sessionId: "dana-2",
      workspaceId: "acme",
      metadata: { turnRole: "user" },
    });
    expect(lee, "fixture: lee's lee-1 user turn holds the same text").toMatchObject({
      sessionId: "lee-1",
      workspaceId: "acme",
      metadata: { turnRole: "user" },
    });
    const danaIds = before.filter((record) => record.ownerId === "dana").map((record) => record.id);
    const leeIds = before.filter((record) => record.ownerId === "lee").map((record) => record.id);
    expect(leeIds.length, "fixture: lee has records of his own").toBeGreaterThan(0);

    // RED at HEAD0: exit 3, `27 erased, 26 verified`, and the re-check and closing lines put the receipt down to another owner's record.
    const result = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      file,
      "--receipt-dir",
      receipts,
    ]);
    expect(result.error?.message).toBeUndefined();
    expect(result.code, "every receipt verifies").toBe(0);
    expect(result.stdout).toContain(`${danaIds.length} erased, ${danaIds.length} verified`);
    expect(result.stdout, "no receipt reads verified=false").not.toContain("verified=false");
    expect(result.stdout, "no re-check: no receipt failed").not.toContain("re-checked");
    expect(result.stdout, "nothing about another owner on screen").not.toMatch(CROSS_OWNER);
    for (const id of leeIds) expect(result.stdout, "no record of lee is named").not.toContain(id);
    expect(await receipt(receipts, dana!.id), "dana's dog question verifies").toMatchObject({
      found: true,
      deleted: true,
      verified: true,
      auditContentResidual: false,
      physicalResidual: false,
    });
    const files = await receiptFiles(receipts);
    for (const id of leeIds) expect(files, "no receipt names a record of lee").not.toContain(id);
    expect(files).not.toMatch(CROSS_OWNER);
    // lee's records are left as they were.
    const after = await new FileMemoryStore(file).list(undefined, { allTenants: true });
    expect(after.map((record) => record.id).sort()).toEqual([...leeIds].sort());
  });

  it("(a) RED --json: the same journey, every receipt verified, no recheck, nothing about lee or his records", {
    timeout: 120_000,
  }, async () => {
    const { file, receipts } = await scratch();
    await journey(file);
    const before = await new FileMemoryStore(file).list(undefined, { allTenants: true });
    const leeIds = before.filter((record) => record.ownerId === "lee").map((record) => record.id);
    const result = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      file,
      "--receipt-dir",
      receipts,
      "--json",
    ]);
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(body["verified"], "verified equals matched").toBe(body["matched"]);
    expect(Object.hasOwn(body, "recheck"), "no receipt was re-checked").toBe(false);
    expect(result.stdout).not.toContain("anotherOwner");
    expect(result.stdout).not.toMatch(CROSS_OWNER);
    for (const id of leeIds)
      expect(result.stdout, "no record of lee in the JSON").not.toContain(id);
  });

  it("(b) RED: a lee-owned summary consolidated from dana's turn holds dana's receipt with the derived reason; it is not named and nothing says whose it is", {
    timeout: 60_000,
  }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const dana = await store.put(sessionTurn("dana", "dana-2"));
    const summary = await store.put({
      ...sessionTurn("lee", "lee-1", "acme", { consolidatedFrom: [dana.id] }),
      scope: "workspace" as const,
      tags: ["summary"],
    });
    const result = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      file,
      "--receipt-dir",
      receipts,
    ]);
    expect(result.error?.message).toBeUndefined();
    expect(result.code, "the derived record holds the receipt").toBe(3);
    expect(await receipt(receipts, dana.id)).toMatchObject({
      found: true,
      deleted: true,
      verified: false,
      auditVerificationReason: DERIVED_REASON,
    });
    expect(result.stdout).toContain(`  memory ${dana.id}: ${DERIVED_LINE}`);
    expect(result.stdout).toContain(`1 ${DERIVED_HINT}`);
    expect(result.stdout, "the derived record is not named").not.toContain(summary.id);
    expect(result.stdout, "no instruction to erase it").not.toContain("erase it too");
    expect(result.stdout).not.toMatch(CROSS_OWNER);
    expect(result.stdout, "(d) the op-log line only for a real op-log hit").not.toContain(
      "operation-log",
    );
    const next = await scratch(),
      again = new FileMemoryStore(next.file);
    const danaToo = await again.put(sessionTurn("dana", "dana-2"));
    await again.put({
      ...sessionTurn("lee", "lee-1", "acme", { consolidatedFrom: [danaToo.id] }),
      scope: "workspace" as const,
      tags: ["summary"],
    });
    const json = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      next.file,
      "--receipt-dir",
      next.receipts,
      "--json",
    ]);
    expect(json.code).toBe(3);
    expect(json.stdout).not.toContain("anotherOwner");
    expect(json.stdout).not.toMatch(CROSS_OWNER);
    const body = JSON.parse(json.stdout) as {
      recheck?: { checked: number; verified: number; heldBy: Record<string, unknown> };
    };
    expect(body.recheck?.checked).toBe(1);
    expect(
      Object.values(body.recheck?.heldBy ?? {}),
      "the derived record of another owner is not listed",
    ).toEqual([[]]);
  });

  it("(c) RED: an ownerless record in dana's workspace with dana's text holds the receipt with the keyed-copy reason, and is named for erasure", {
    timeout: 60_000,
  }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const dana = await store.put(sessionTurn("dana", "dana-2"));
    const shared = await store.put({
      ...sessionTurn(undefined, "acme-shared"),
      scope: "workspace" as const,
    });
    await store.put(sessionTurn("lee", "lee-1"));
    const result = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      file,
      "--receipt-dir",
      receipts,
    ]);
    expect(result.code).toBe(3);
    expect(await receipt(receipts, dana.id)).toMatchObject({
      verified: false,
      auditVerificationReason: KEYED_COPY_REASON,
    });
    expect(result.stdout).toContain(
      `  memory ${dana.id}: a copy is still held by record ${shared.id}`,
    );
    expect(result.stdout).toContain(
      "1 receipt(s) read verified=false: another record outside this request holds the same text; erase it too, then re-check with omega memory delete <id> --erase",
    );
    expect(result.stdout, "lee's identical turn is not named beside it").not.toMatch(CROSS_OWNER);
    expect(result.stdout, "(d) the op-log line only for a real op-log hit").not.toContain(
      "operation-log",
    );
  });
});

// on the fold interim (b231bf56): the copy-scope rule and `--transcripts` in one erase. The brief, quoted: "Add ONE new cell:
// an erase with --transcripts and a held keyed copy prints memstk's transcript lines AND a per-cause hint, with no other-owner text,
// and the exit code counts both." Evidence class: deterministic fixtures through the public CLI entry (memoryCommand) on a
// FileMemoryStore and the chat's own session store (ChatSessionStoreV2, written with resolveSessionRecord + persistTranscript, as
// the chat writes it) in a temp folder. No network, no model. Synthetic data only.
import { writeFile } from "node:fs/promises";
import type { AgentSpec, Message } from "@omega/core";
import {
  loadSessionTranscript,
  persistTranscript,
  resolveSessionRecord,
} from "./chat/session-controls.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./chat/session-store-v2.js";

const BISCUIT = "Your dog is Biscuit.";
const SESSION_AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "Chat.",
  model: "fixture",
};
const ERASE_DOCS = "(docs: https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data)";
const KEYED_HINT =
  "1 receipt(s) read verified=false: another record outside this request holds the same text; erase it too, then re-check with omega memory delete <id> --erase";

/** dana's 2 saved chat sessions and lee's 1 in acme, written as the chat writes them, with the journey's turns. */
async function writeSessions(sessions: string): Promise<void> {
  const chat = new ChatSessionStoreV2(sessions, { notify: () => undefined });
  const write = async (sessionId: string, userId: string, history: Message[]): Promise<void> => {
    const record = await resolveSessionRecord(chat, SESSION_AGENT, sessionId, "acme", userId);
    await persistTranscript(chat, record.id, history);
  };
  await write("dana-1", "dana", [
    { role: "user", content: "Please remember my dog is Biscuit, ZZ1254 synthetic" },
    { role: "assistant", content: "Saving that." },
  ]);
  await write("dana-2", "dana", [
    { role: "user", content: RECAP },
    { role: "assistant", content: "Last time we talked about your dog." },
    { role: "user", content: DOG },
    { role: "assistant", content: BISCUIT },
  ]);
  await write("lee-1", "lee", [
    { role: "user", content: DOG },
    { role: "assistant", content: "That is not in memory for you." },
  ]);
}

/** dana's dog turn and lee's identical one in the memory store (and, with `shared`, an ownerless acme record with the same text); dana's 2 saved chat sessions and lee's 1. */
async function seedWithSessions(
  options: { readonly shared?: boolean; readonly stray?: boolean } = {},
) {
  const { file, receipts } = await scratch();
  const sessions = path.join(path.dirname(file), "chat-sessions.json");
  const store = new FileMemoryStore(file);
  const dana = await store.put(sessionTurn("dana", "dana-2"));
  const shared =
    options.shared === true
      ? await store.put({ ...sessionTurn(undefined, "acme-shared"), scope: "workspace" as const })
      : undefined;
  const lee = await store.put(sessionTurn("lee", "lee-1"));
  await writeSessions(sessions);
  // A stray file in the session store folder that holds the text of one of dana-2's messages: memstk's holder check names it.
  if (options.stray === true)
    await writeFile(
      path.join(chatSessionStoreV2Root(sessions), "stray.tmp"),
      `${BISCUIT}\n`,
      "utf8",
    );
  return { file, receipts, sessions, dana, shared, lee };
}

describe("omega memory erase --transcripts with a held keyed copy (fold interim)", () => {
  it("RED: prints memstk's transcript lines and the keyed-copy hint, nothing about lee, and the exit status counts the records and the sessions", {
    timeout: 60_000,
  }, async () => {
    // Arm 1: an ownerless acme record holds dana's text, lee typed it too; dana's 2 sessions erase and verify.
    const held = await seedWithSessions({ shared: true });
    const result = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      held.file,
      "--session-store",
      held.sessions,
      "--receipt-dir",
      held.receipts,
      "--transcripts",
    ]);
    expect(result.error?.message).toBeUndefined();
    expect(result.code, "the held copy makes the exit status 3").toBe(3);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe(
      "erase: 1 record and 2 chat sessions match (owner dana) in chat-memory.json and chat-sessions.json: 1 chat turn",
    );
    expect(lines).toContain("  chat session dana-1 erased · 1 turn removed · verified ✓");
    expect(lines).toContain("  chat session dana-2 erased · 2 turns removed · verified ✓");
    expect(lines).toContain(
      `  memory ${held.dana.id}: a copy is still held by record ${held.shared!.id}`,
    );
    expect(lines).toContain(KEYED_HINT);
    expect(lines).toContain(
      `1 erased, 0 verified · 2 chat sessions erased, 2 verified · 3 receipts in ${held.receipts}/`,
    );
    expect(lines.at(-1)).toBe(`not erased here: memory blocks ${ERASE_DOCS}`);
    expect(result.stdout, "nothing about another owner on screen").not.toMatch(CROSS_OWNER);
    expect(result.stdout, "lee's record is not named").not.toContain(held.lee.id);
    expect(result.stdout, "the op-log line only for a real op-log hit").not.toContain(
      "operation-log",
    );
    expect(await receipt(held.receipts, held.dana.id)).toMatchObject({
      verified: false,
      auditVerificationReason: KEYED_COPY_REASON,
    });
    const files = await receiptFiles(held.receipts);
    expect(files).not.toMatch(CROSS_OWNER);
    expect(files).not.toContain(held.lee.id);
    const jsonRun = await seedWithSessions({ shared: true });
    const json = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      jsonRun.file,
      "--session-store",
      jsonRun.sessions,
      "--receipt-dir",
      jsonRun.receipts,
      "--transcripts",
      "--json",
    ]);
    expect(json.code).toBe(3);
    expect(json.stdout).not.toContain("anotherOwner");
    expect(json.stdout).not.toMatch(CROSS_OWNER);
    expect(json.stdout).not.toContain(jsonRun.lee.id);
    expect(JSON.parse(json.stdout)).toMatchObject({
      matched: 1,
      verified: 0,
      sessionsMatched: 2,
      sessionsVerified: 2,
      recheck: { checked: 1, verified: 0, heldBy: { [jsonRun.dana.id]: [jsonRun.shared!.id] } },
    });

    // Arm 2: no held copy, but a stray file holds dana-2's text: the record verifies, the session receipt does not, exit 3.
    const stray = await seedWithSessions({ stray: true });
    const strayRun = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      stray.file,
      "--session-store",
      stray.sessions,
      "--receipt-dir",
      stray.receipts,
      "--transcripts",
    ]);
    expect(
      strayRun.code,
      "a session receipt that reads verified=false makes the exit status 3",
    ).toBe(3);
    const strayLines = strayRun.stdout.trimEnd().split("\n");
    expect(strayLines).toContain(
      "  chat session dana-2 erased · 2 turns removed · held by file stray.tmp · VERIFY FAILED ✗",
    );
    expect(strayLines).toContain(
      `1 erased, 1 verified · 2 chat sessions erased, 1 verified · 3 receipts in ${stray.receipts}/`,
    );
    expect(strayRun.stdout, "no record hint: the record verified").not.toContain(
      "receipt(s) read verified=false",
    );
    expect(strayRun.stdout).not.toMatch(CROSS_OWNER);

    // Arm 3, the memory journey: dana's erase through the real chat runtime's records, with her saved sessions too, reads N/N
    // and exits 0; lee's identical turn and his session hold nothing and are left as they were.
    const { file, receipts } = await scratch();
    await journey(file);
    const sessions = path.join(path.dirname(file), "chat-sessions.json");
    await writeSessions(sessions);
    const before = await new FileMemoryStore(file).list(undefined, { allTenants: true });
    const danaIds = before.filter((record) => record.ownerId === "dana").map((record) => record.id);
    const leeIds = before.filter((record) => record.ownerId === "lee").map((record) => record.id);
    const cleanRun = await run([
      "erase",
      "--user",
      "dana",
      "--store",
      file,
      "--session-store",
      sessions,
      "--receipt-dir",
      receipts,
      "--transcripts",
    ]);
    expect(cleanRun.error?.message).toBeUndefined();
    expect(cleanRun.code, "every record and session receipt verifies").toBe(0);
    const cleanLines = cleanRun.stdout.trimEnd().split("\n");
    expect(cleanLines).toContain("  chat session dana-1 erased · 1 turn removed · verified ✓");
    expect(cleanLines).toContain("  chat session dana-2 erased · 2 turns removed · verified ✓");
    expect(cleanLines.at(-2)).toBe(
      `${danaIds.length} erased, ${danaIds.length} verified · 2 chat sessions erased, 2 verified · ${danaIds.length + 2} receipts in ${receipts}/`,
    );
    expect(cleanLines.at(-1)).toBe(`not erased here: memory blocks ${ERASE_DOCS}`);
    expect(cleanRun.stdout).not.toContain("verified=false");
    expect(cleanRun.stdout).not.toMatch(CROSS_OWNER);
    for (const id of leeIds) expect(cleanRun.stdout, "no record of lee is named").not.toContain(id);
    const after = await new FileMemoryStore(file).list(undefined, { allTenants: true });
    expect(after.map((record) => record.id).sort()).toEqual([...leeIds].sort());
    const chat = new ChatSessionStoreV2(sessions, { notify: () => undefined });
    expect(
      (await loadSessionTranscript(chat, "lee-1", "acme", "lee")).ok,
      "lee's session stays",
    ).toBe(true);
    expect(
      (await loadSessionTranscript(chat, "dana-2", "acme", "dana")).ok,
      "dana's session is gone",
    ).toBe(false);
  });
});
