// (S8): `omega memory erase --transcripts` also erases the person's saved chat sessions, the ones `omega chat`
// writes to its session store (.omega/chat-sessions.json, per-session records beside it), with one value-free receipt per
// session in the same receipt folder. A session of another user or another project is not selected. Evidence class:
// deterministic fixtures through the public CLI entry (memoryCommand) on a FileMemoryStore and the chat's own session store
// (ChatSessionStoreV2, written with resolveSessionRecord + persistTranscript, as the chat writes it) in a temp folder.
// No network, no model. Synthetic data only.
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type AgentSpec, type Message } from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";
import { chatSessionSummaries, createForkedSession, loadSessionTranscript, persistTranscript, resolveSessionRecord } from "./chat/session-controls.js";
import { ChatSessionStoreV2, chatSessionStoreV2Root } from "./chat/session-store-v2.js";

const PROJECT = "synth-proj-1160";
const OTHER_PROJECT = "synth-other-1160";
const DANA_TEXT = "SYNTH-dana-transcript-1160 the locker code is synthetic";
const DANA_TEXT_2 = "SYNTH-dana-second-1160 my bike is synthetic too";
const LEE_TEXT = "SYNTH-lee-transcript-1160 lee keeps this one";
const QUIET = (): void => undefined;
const AGENT: AgentSpec = { id: "omega-chat", name: "Omega Chat", instructions: "Chat.", model: "fixture" };
const DOCS = "(docs: https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data)";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

function turns(...pairs: ReadonlyArray<readonly [string, string]>): Message[] {
  return pairs.flatMap(([user, assistant]) => [{ role: "user" as const, content: user }, { role: "assistant" as const, content: assistant }]);
}

interface Seeded {
  readonly dir: string;
  readonly memory: string;
  readonly sessions: string;
  readonly receipts: string;
  readonly ids: Record<string, string>;
}

/** A memory store with one record of dana's, and a session store with 2 sessions of dana, 1 of lee and 1 in another project. */
async function seed(options: { readonly leeHoldsDanaText?: boolean } = {}): Promise<Seeded> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-erase-transcripts-")); dirs.push(dir);
  const memory = path.join(dir, "memory.json");
  const sessions = path.join(dir, "chat-sessions.json");
  await new FileMemoryStore(memory).put({ scope: "user", ownerId: "dana", content: "Dana record SYNTH-1160", tags: [], importance: 0.5, metadata: {} } as Parameters<FileMemoryStore["put"]>[0]);
  const store = new ChatSessionStoreV2(sessions, { notify: QUIET });
  const ids: Record<string, string> = {};
  const write = async (key: string, sessionId: string, project: string, userId: string | undefined, history: Message[]): Promise<void> => {
    const record = await resolveSessionRecord(store, AGENT, sessionId, project, userId);
    await persistTranscript(store, record.id, history);
    ids[key] = record.id;
  };
  await write("dana-1", "dana-1", PROJECT, "dana", turns([DANA_TEXT, "Noted."], ["And the bike?", "Also noted."]));
  await write("dana-2", "dana-2", PROJECT, "dana", turns([DANA_TEXT_2, "Okay."]));
  await write("lee-1", "lee-1", PROJECT, "lee", options.leeHoldsDanaText === true ? turns([DANA_TEXT_2, "Okay."]) : turns([LEE_TEXT, "Sure."]));
  await write("shared-lee", "shared-1", PROJECT, "lee", turns([`${LEE_TEXT} shared`, "Fine."]));
  await write("other", "other-1", OTHER_PROJECT, undefined, turns(["SYNTH-other-project-1160", "Yes."]));
  return { dir, memory, sessions, receipts: path.join(dir, "receipts"), ids };
}

async function run(args: readonly string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    return { code: await memoryCommand([...args], io), stdout: out.join(""), stderr };
  } finally {
    spy.mockRestore();
  }
}

/** The `/sessions` listing of `userId` in `project`, read from a fresh store the way the next chat reads it. */
async function listed(sessions: string, project: string, userId: string | undefined): Promise<string[]> {
  const records = await new ChatSessionStoreV2(sessions, { notify: QUIET }).list();
  return chatSessionSummaries(records, project, "", userId).map((row) => row.id).sort();
}

/** Every byte the session store keeps on disk: the legacy file and every file under its per-session folder. */
async function storeBytes(sessions: string): Promise<string> {
  const root = chatSessionStoreV2Root(sessions);
  const parts: string[] = [];
  try { parts.push(await readFile(sessions, "utf8")); } catch { /* no legacy file */ }
  for (const sub of ["", "records"]) {
    for (const name of await readdir(path.join(root, sub)).catch(() => [] as string[])) {
      parts.push(await readFile(path.join(root, sub, name), "utf8").catch(() => ""));
    }
  }
  return parts.join("\n");
}

const erase = (seeded: Seeded, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> =>
  run(["erase", ...args, "--store", seeded.memory, "--session-store", seeded.sessions, "--receipt-dir", seeded.receipts]);

describe("omega memory erase --transcripts", () => {
  it("--user dana --transcripts erases dana's 2 saved sessions with a receipt each; lee's session stays", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("erase: 1 record and 2 chat sessions match (owner dana) in memory.json and chat-sessions.json");
    expect(lines).toContain("  chat session dana-1 erased · 2 turns removed · verified ✓");
    expect(lines).toContain("  chat session dana-2 erased · 1 turn removed · verified ✓");
    expect(lines.at(-2)).toBe(`1 erased, 1 verified · 2 chat sessions erased, 2 verified · 3 receipts in ${seeded.receipts}/`);
    expect(lines.at(-1)).toBe(`not erased here: memory blocks ${DOCS}`);
    expect(result.stdout).not.toContain(DANA_TEXT);
    // The next chat as dana lists nothing; lee's sessions and the other project's session are where they were.
    expect(await listed(seeded.sessions, PROJECT, "dana")).toEqual([]);
    expect(await listed(seeded.sessions, PROJECT, "lee")).toEqual(["lee-1", "shared-1"]);
    expect(await listed(seeded.sessions, OTHER_PROJECT, undefined)).toEqual(["other-1"]);
    const store = new ChatSessionStoreV2(seeded.sessions, { notify: QUIET });
    expect((await loadSessionTranscript(store, "dana-1", PROJECT, "dana")).ok).toBe(false);
    expect((await loadSessionTranscript(store, "dana-2", PROJECT, "dana")).ok).toBe(false);
    const bytes = await storeBytes(seeded.sessions);
    expect(bytes).not.toContain(DANA_TEXT);
    expect(bytes).not.toContain(DANA_TEXT_2);
    expect(bytes).toContain(LEE_TEXT);
    // One value-free receipt per session, in the same folder as the record receipts.
    const receipt = JSON.parse(await readFile(path.join(seeded.receipts, `${seeded.ids["dana-1"]}.json`), "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ kind: "chat-session", sessionId: "dana-1", recordId: seeded.ids["dana-1"], turnsRemoved: 2, erased: true, loads: false, heldBy: [], verified: true });
    expect(JSON.stringify(receipt)).not.toContain("SYNTH-dana");
    expect((await readdir(seeded.receipts)).length).toBe(3);
  });

  it("--json carries the session counts and receipts", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--json");
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, unknown> & { sessionReceipts: Array<{ sessionId: string }> };
    expect(body).toMatchObject({ matched: 1, sessionsMatched: 2, sessionsErased: 2, sessionsVerified: 2 });
    expect(body.sessionReceipts.map((receipt) => receipt.sessionId).sort()).toEqual(["dana-1", "dana-2"]);
    expect(result.stdout).not.toContain("SYNTH-dana-transcript");
  });

  it("--workspace-id <project> --transcripts erases that chat project's sessions and no other project's", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--workspace-id", PROJECT, "--transcripts");
    expect(result.code).toBe(0);
    expect(result.stdout.split("\n")[0]).toBe(`erase: 0 records and 4 chat sessions match (workspace ${PROJECT}) in memory.json and chat-sessions.json`);
    expect(await listed(seeded.sessions, PROJECT, "dana")).toEqual([]);
    expect(await listed(seeded.sessions, PROJECT, "lee")).toEqual([]);
    expect(await listed(seeded.sessions, OTHER_PROJECT, undefined)).toEqual(["other-1"]);
    expect(await storeBytes(seeded.sessions)).toContain("SYNTH-other-project-1160");
  });

  it("--dry-run lists the sessions it would erase and erases nothing", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--dry-run");
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("erase: 1 record and 2 chat sessions match (owner dana) in memory.json and chat-sessions.json");
    expect(lines).toContain("  chat session dana-1 · 2 turns");
    expect(lines).toContain("  chat session dana-2 · 1 turn");
    expect(lines.at(-1)).toBe("nothing erased (--dry-run)");
    expect(await listed(seeded.sessions, PROJECT, "dana")).toEqual(["dana-1", "dana-2"]);
    expect(await readdir(seeded.receipts).catch(() => [])).toEqual([]);
  });

  // (fi-security ruling (A), session holders): "Another owner's session whose identical text does NOT derive from
  // the subject is NOT counted and NOT mentioned at all (the receipt can verify)." lee typed the same sentence in lee's own
  // session, so dana's receipt verifies and nothing names lee's session; the paired RED is the describe below.
  it("another user's session that holds the same text on its own does not hold the receipt and is not named", async () => {
    const seeded = await seed({ leeHoldsDanaText: true });
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toContain("  chat session dana-1 erased · 2 turns removed · verified ✓");
    expect(lines).toContain("  chat session dana-2 erased · 1 turn removed · verified ✓");
    expect(lines.at(-2)).toBe(`1 erased, 1 verified · 2 chat sessions erased, 2 verified · 3 receipts in ${seeded.receipts}/`);
    const receipt = JSON.parse(await readFile(path.join(seeded.receipts, `${seeded.ids["dana-2"]}.json`), "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ sessionId: "dana-2", erased: true, loads: false, heldBy: [], verified: true });
    // lee's session is another user's: it is neither erased nor named.
    expect(await listed(seeded.sessions, PROJECT, "lee")).toEqual(["lee-1", "shared-1"]);
  });

  it("a session of another owner is not selected, even when its session id is named", async () => {
    const seeded = await seed();
    await resolveSessionRecord(new ChatSessionStoreV2(seeded.sessions, { notify: QUIET }), AGENT, "shared-1", PROJECT, "dana")
      .then((record) => persistTranscript(new ChatSessionStoreV2(seeded.sessions, { notify: QUIET }), record.id, turns(["SYNTH-dana-shared-1160", "Ok."])));
    const named = await erase(seeded, "--user", "dana", "--sessions", "shared-1,lee-1", "--transcripts", "--json");
    expect(named.code).toBe(0);
    const body = JSON.parse(named.stdout) as { sessionReceipts: Array<{ sessionId: string; recordId: string }> };
    expect(body.sessionReceipts.map((receipt) => receipt.sessionId).sort()).toEqual(["dana-1", "dana-2", "shared-1"]);
    expect(body.sessionReceipts.map((receipt) => receipt.recordId)).not.toContain(seeded.ids["shared-lee"]);
    expect(await listed(seeded.sessions, PROJECT, "lee")).toEqual(["lee-1", "shared-1"]);
    // A session id alone does not reach a session that names a user.
    const alone = await erase(seeded, "--sessions", "lee-1", "--transcripts");
    expect(alone.code).toBe(1);
    expect(await listed(seeded.sessions, PROJECT, "lee")).toEqual(["lee-1", "shared-1"]);
  });

  it("without --transcripts the saved sessions stay and the trailing line names them", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--user", "dana");
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe(`not erased here: memory blocks and chat transcripts ${DOCS}`);
    expect(await listed(seeded.sessions, PROJECT, "dana")).toEqual(["dana-1", "dana-2"]);
  });

  it("--blocks with --transcripts leaves nothing named on the trailing line", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--blocks");
    expect(result.code).toBe(0);
    expect(result.stdout.trimEnd().split("\n").at(-1)).toBe("not erased here: nothing");
  });

  it("--org-id with --transcripts is refused: a saved session carries no org", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--user", "dana", "--org-id", "acme", "--transcripts");
    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/^.+ Nothing was erased\.\nNext: .+\n$/u);
    expect(await listed(seeded.sessions, PROJECT, "dana")).toEqual(["dana-1", "dana-2"]);
  });

  it("the usage line names --transcripts and --session-store", async () => {
    const result = await run(["erase", "--help"]);
    expect(result.stdout).toContain("[--transcripts]");
    expect(result.stdout).toContain("[--session-store .omega/chat-sessions.json]");
  });

  it("a legacy single-file session store is read and its erased rows are removed from it too", async () => {
    const seeded = await seed();
    // A legacy file written by an older chat, with a dana session the per-session folder has not migrated (a fresh store root).
    const legacy = path.join(seeded.dir, "legacy-sessions.json");
    const records = await new ChatSessionStoreV2(seeded.sessions, { notify: QUIET }).list();
    await writeFile(legacy, `${JSON.stringify(records, null, 2)}\n`, "utf8");
    const result = await run(["erase", "--user", "dana", "--transcripts", "--store", seeded.memory, "--session-store", legacy, "--receipt-dir", seeded.receipts]);
    expect(result.code).toBe(0);
    expect(await readFile(legacy, "utf8")).not.toContain(DANA_TEXT);
    expect(await storeBytes(legacy)).not.toContain(DANA_TEXT);
    expect(await listed(legacy, PROJECT, "lee")).toEqual(["lee-1", "shared-1"]);
  });

  it("--dry-run reads the session store without writing to it", async () => {
    const seeded = await seed();
    const legacy = path.join(seeded.dir, "dry-legacy-sessions.json");
    await writeFile(legacy, `${JSON.stringify(await new ChatSessionStoreV2(seeded.sessions, { notify: QUIET }).list(), null, 2)}\n`, "utf8");
    const before = await readFile(legacy, "utf8");
    const result = await run(["erase", "--user", "dana", "--transcripts", "--dry-run", "--store", seeded.memory, "--session-store", legacy, "--receipt-dir", seeded.receipts]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("  chat session dana-1 · 2 turns");
    expect(await readFile(legacy, "utf8")).toBe(before);
    expect(await readdir(chatSessionStoreV2Root(legacy)).catch(() => "absent")).toBe("absent");
  });

  it("a session row only the single-file store holds after the migration is selected and erased", async () => {
    const seeded = await seed();
    const store = new ChatSessionStoreV2(seeded.sessions, { notify: QUIET });
    const danaRow = (await store.list()).find((record) => record.id === seeded.ids["dana-1"])!;
    // The per-session folder has migrated (its receipt exists); an older chat left dana's row in the single-file store.
    await writeFile(seeded.sessions, `${JSON.stringify([{ ...danaRow, id: "durable_run_legacy_only_1160" }], null, 2)}\n`, "utf8");
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--json");
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as { sessionReceipts: Array<{ recordId: string; verified: boolean }> };
    expect(body.sessionReceipts.map((receipt) => receipt.recordId)).toContain("durable_run_legacy_only_1160");
    expect(body.sessionReceipts.every((receipt) => receipt.verified)).toBe(true);
    expect(await readFile(seeded.sessions, "utf8")).not.toContain(DANA_TEXT);
  });
});

// follow-up a (fi-security ruling (A) covers session holders; the fix is scope): a saved session of a user the erase
// could own (the same user, or no user in the same project or session) holds the receipt and is named; another user's session
// holds it only when its copy derives from the erased session (a session forked from it, which carries its turns), and is
// then reported with the derived reason and no session id or user; another user's identical text on its own is not counted
// and not mentioned. Synthetic data only.
describe("omega memory erase --transcripts: session holders follow the copy scope", () => {
  const DERIVED = "a transcript derived from the erased record still holds the erased text";
  const DANA_2 = turns([DANA_TEXT_2, "Okay."]);
  /** lee forks dana's session dana-2 into `sessionId` and adds lee's own turn: a shared chat holding dana's turn. */
  const leeForks = async (seeded: Seeded, sessionId: string, base = "dana-2", userId = "lee"): Promise<void> => {
    const forked = await createForkedSession(new ChatSessionStoreV2(seeded.sessions, { notify: QUIET }), AGENT, base, PROJECT, [...DANA_2, ...turns([`${LEE_TEXT} after the fork`, "Right."])], sessionId, userId);
    expect(forked.ok).toBe(true);
  };
  const receiptsText = async (seeded: Seeded): Promise<string> =>
    (await Promise.all((await readdir(seeded.receipts)).map((name) => readFile(path.join(seeded.receipts, name), "utf8")))).join("\n");

  it("lee's own identical sentence: dana's erase verifies (exit 0) and the text names no lee and no other session", async () => {
    const seeded = await seed({ leeHoldsDanaText: true });
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("  chat session dana-2 erased · 1 turn removed · verified ✓");
    expect(result.stdout).not.toContain("lee");
    expect(result.stdout).not.toContain("another session");
    expect(await receiptsText(seeded)).not.toContain("lee");
  });

  it("lee's own identical sentence: --json verifies every session and names no lee and no other session", async () => {
    const seeded = await seed({ leeHoldsDanaText: true });
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--json");
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(body.sessionsVerified).toBe(2);
    expect(body.sessionReceipts.find((receipt) => receipt["sessionId"] === "dana-2")).toMatchObject({ heldBy: [], verified: true });
    expect(result.stdout).not.toContain("lee");
    expect(result.stdout).not.toContain("another session");
  });

  it("a shared session holding dana's turn (lee's fork of dana-2): verified=false with the derived reason, no session id, no user", async () => {
    const seeded = await seed();
    await leeForks(seeded, "fork-7");
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(3);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toContain(`  chat session dana-2 erased · 1 turn removed · ${DERIVED} · VERIFY FAILED ✗`);
    expect(lines.at(-2)).toBe(`1 erased, 1 verified · 2 chat sessions erased, 1 verified · 3 receipts in ${seeded.receipts}/`);
    expect(result.stdout).not.toContain("fork-7");
    expect(result.stdout).not.toContain("lee");
    const receipts = await receiptsText(seeded);
    expect(receipts).not.toContain("fork-7");
    expect(receipts).not.toContain("lee");
    const receipt = JSON.parse(await readFile(path.join(seeded.receipts, `${seeded.ids["dana-2"]}.json`), "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ sessionId: "dana-2", erased: true, loads: false, heldBy: [], heldReason: DERIVED, verified: false });
  });

  it("a shared session holding dana's turn: --json reads verified=false with the derived reason and no session id, user or count", async () => {
    const seeded = await seed();
    await leeForks(seeded, "fork-7");
    await leeForks(seeded, "fork-8", "fork-7", "kim");
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--json");
    expect(result.code).toBe(3);
    const body = JSON.parse(result.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(body.sessionsVerified).toBe(1);
    expect(body.sessionReceipts.find((receipt) => receipt["sessionId"] === "dana-2")).toMatchObject({ heldBy: [], heldReason: DERIVED, verified: false });
    for (const hidden of ["fork-7", "fork-8", "lee", "kim"]) expect(result.stdout).not.toContain(hidden);
  });

  it("dana's own session in another project holding the text is still named", async () => {
    const seeded = await seed();
    const store = new ChatSessionStoreV2(seeded.sessions, { notify: QUIET });
    await persistTranscript(store, (await resolveSessionRecord(store, AGENT, "dana-9", OTHER_PROJECT, "dana")).id, DANA_2);
    const result = await erase(seeded, "--workspace-id", PROJECT, "--transcripts");
    expect(result.code).toBe(3);
    expect(result.stdout.split("\n")).toContain("  chat session dana-2 erased · 1 turn removed · held by session dana-9 · VERIFY FAILED ✗");
    const receipt = JSON.parse(await readFile(path.join(seeded.receipts, `${seeded.ids["dana-2"]}.json`), "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ heldBy: ["session dana-9"], verified: false });
    expect(Object.keys(receipt)).not.toContain("heldReason");
  });

  it("a session with no user in the same project holding the text is still named", async () => {
    const seeded = await seed();
    const store = new ChatSessionStoreV2(seeded.sessions, { notify: QUIET });
    await persistTranscript(store, (await resolveSessionRecord(store, AGENT, "open-1", PROJECT, undefined)).id, DANA_2);
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(3);
    expect(result.stdout.split("\n")).toContain("  chat session dana-2 erased · 1 turn removed · held by session open-1 · VERIFY FAILED ✗");
  });

  it("a session the erase could own and a shared session together: the first is named, the shared one only by the derived reason", async () => {
    const seeded = await seed();
    const store = new ChatSessionStoreV2(seeded.sessions, { notify: QUIET });
    await persistTranscript(store, (await resolveSessionRecord(store, AGENT, "open-1", PROJECT, undefined)).id, DANA_2);
    await leeForks(seeded, "fork-7");
    const text = await erase(seeded, "--user", "dana", "--transcripts");
    expect(text.code).toBe(3);
    expect(text.stdout.split("\n")).toContain(`  chat session dana-2 erased · 1 turn removed · held by session open-1 · ${DERIVED} · VERIFY FAILED ✗`);
    expect(text.stdout).not.toContain("fork-7");
    const receipt = JSON.parse(await readFile(path.join(seeded.receipts, `${seeded.ids["dana-2"]}.json`), "utf8")) as Record<string, unknown>;
    expect(receipt).toMatchObject({ heldBy: ["session open-1"], heldReason: DERIVED, verified: false });
  });

  it("lee forks lee's own session that shares dana's session id: lee's fork is not derived from dana's, so it is not counted or named", async () => {
    const seeded = await seed();
    const store = new ChatSessionStoreV2(seeded.sessions, { notify: QUIET });
    // lee's own "dana-2" (a session id is unique per user, not per project), with the same opening turn as dana's.
    await persistTranscript(store, (await resolveSessionRecord(store, AGENT, "dana-2", PROJECT, "lee")).id, DANA_2);
    await leeForks(seeded, "fork-7");
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--json");
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as { sessionReceipts: Array<Record<string, unknown>> };
    const receipt = body.sessionReceipts.find((entry) => entry["sessionId"] === "dana-2");
    expect(receipt).toMatchObject({ heldBy: [], verified: true });
    expect(Object.keys(receipt ?? {})).not.toContain("heldReason");
    for (const hidden of ["fork-7", "lee", DERIVED]) expect(result.stdout).not.toContain(hidden);
  });

  it("a fork whose base is lee's fork of dana's session is derived, when another user's unrelated session shares that fork's id", async () => {
    const seeded = await seed();
    const store = new ChatSessionStoreV2(seeded.sessions, { notify: QUIET });
    // kim's unrelated "fork-7", written first so the store lists it before lee's fork of the same id.
    await persistTranscript(store, (await resolveSessionRecord(store, AGENT, "fork-7", PROJECT, "kim")).id, turns(["SYNTH-kim-1254 kim's own", "Ok."]));
    await leeForks(seeded, "fork-7");
    await leeForks(seeded, "fork-9", "fork-7", "ray");
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(3);
    expect(result.stdout.split("\n")).toContain(`  chat session dana-2 erased · 1 turn removed · ${DERIVED} · VERIFY FAILED ✗`);
    for (const hidden of ["fork-7", "fork-9", "lee", "kim", "ray"]) expect(result.stdout).not.toContain(hidden);
  });

  it("an erase with no transcript holder writes the receipt fields and lines it wrote before this ruling", async () => {
    const seeded = await seed();
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines.slice(-4)).toEqual([
      "  chat session dana-1 erased · 2 turns removed · verified ✓",
      "  chat session dana-2 erased · 1 turn removed · verified ✓",
      `1 erased, 1 verified · 2 chat sessions erased, 2 verified · 3 receipts in ${seeded.receipts}/`,
      `not erased here: memory blocks ${DOCS}`
    ]);
    const receipt = JSON.parse(await readFile(path.join(seeded.receipts, `${seeded.ids["dana-2"]}.json`), "utf8")) as Record<string, unknown>;
    expect(Object.keys(receipt)).toEqual(["kind", "protocol", "sessionId", "recordId", "turnsRemoved", "erased", "loads", "heldBy", "verified", "reason", "requestedBy", "erasedAt"]);
  });
});

// (fi-security ruling, binding), quoted from the brief: "name the file ONLY when its name contains nothing from another
// owner's scope: no session id outside sessionCouldOwn, checked against the session ids the store knows. Otherwise print
// 'held by a file in the store folder' with NO file name, in text, --json and the receipt (heldBy keeps no name for it). It still
// holds the receipt: verified=false (exit as today), since we cannot tell whose it is."
describe("omega memory erase --transcripts: a stray store file is named only when its name holds nothing of another user", () => {
  const UNNAMED = "a file in the store folder";
  /** A file that is not a session record, in the store folder, holding dana-2's turn. */
  const stray = async (seeded: Seeded, name: string): Promise<void> => {
    await writeFile(path.join(chatSessionStoreV2Root(seeded.sessions), name), `${JSON.stringify({ copied: DANA_TEXT_2 })}\n`, "utf8");
  };
  const receiptOf = async (seeded: Seeded, key: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(path.join(seeded.receipts, `${seeded.ids[key]}.json`), "utf8")) as Record<string, unknown>;

  it("a stray file named after lee's session holds dana's text: the line names no file and no lee, verified=false, exit 3", async () => {
    const seeded = await seed();
    await stray(seeded, "lee-1.json.bak");
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(3);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines).toContain(`  chat session dana-2 erased · 1 turn removed · held by ${UNNAMED} · VERIFY FAILED ✗`);
    expect(lines.at(-2)).toBe(`1 erased, 1 verified · 2 chat sessions erased, 1 verified · 3 receipts in ${seeded.receipts}/`);
    expect(result.stdout).not.toContain("lee");
    const receipt = await receiptOf(seeded, "dana-2");
    expect(receipt).toMatchObject({ sessionId: "dana-2", erased: true, loads: false, heldBy: [UNNAMED], verified: false });
    expect(JSON.stringify(receipt)).not.toContain("lee");
  });

  it("a stray file named after lee's session: --json reads verified=false, heldBy keeps no file name and holds no lee", async () => {
    const seeded = await seed();
    await stray(seeded, "lee-1.json.bak");
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--json");
    expect(result.code).toBe(3);
    const body = JSON.parse(result.stdout) as { sessionsVerified: number; sessionReceipts: Array<Record<string, unknown>> };
    expect(body.sessionsVerified).toBe(1);
    expect(body.sessionReceipts.find((receipt) => receipt["sessionId"] === "dana-2")).toMatchObject({ heldBy: [UNNAMED], verified: false });
    expect(result.stdout).not.toContain("lee");
  });

  it("a stray file whose name carries lee's user id or his record id is not named either", async () => {
    const seeded = await seed();
    await stray(seeded, "notes-of-lee.tmp");
    await stray(seeded, `${seeded.ids["lee-1"]}.copy`);
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(3);
    expect(result.stdout.split("\n")).toContain(`  chat session dana-2 erased · 1 turn removed · held by ${UNNAMED} · VERIFY FAILED ✗`);
    expect(result.stdout).not.toContain("lee");
    expect(result.stdout).not.toContain(seeded.ids["lee-1"]);
    const receipt = JSON.stringify(await receiptOf(seeded, "dana-2"));
    expect(receipt).not.toContain("lee");
    expect(receipt).not.toContain(seeded.ids["lee-1"]);
  });

  it("guard: a stray file named after dana's own session is still named", async () => {
    const seeded = await seed();
    await stray(seeded, "dana-2.json.bak");
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(3);
    expect(result.stdout.split("\n")).toContain("  chat session dana-2 erased · 1 turn removed · held by file dana-2.json.bak · VERIFY FAILED ✗");
    expect(await receiptOf(seeded, "dana-2")).toMatchObject({ heldBy: ["file dana-2.json.bak"], verified: false });
  });

  it("guard: a stray file whose name carries no session id is still named", async () => {
    const seeded = await seed();
    await stray(seeded, "stray.tmp");
    const result = await erase(seeded, "--user", "dana", "--transcripts", "--json");
    expect(result.code).toBe(3);
    const body = JSON.parse(result.stdout) as { sessionReceipts: Array<Record<string, unknown>> };
    expect(body.sessionReceipts.find((receipt) => receipt["sessionId"] === "dana-2")).toMatchObject({ heldBy: ["file stray.tmp"], verified: false });
  });

  it("a named and an unnamed stray file together: the line names the first and only the store folder for the second", async () => {
    const seeded = await seed();
    await stray(seeded, "stray.tmp");
    await stray(seeded, "shared-1.partial");
    const result = await erase(seeded, "--user", "dana", "--transcripts");
    expect(result.code).toBe(3);
    expect(result.stdout.split("\n")).toContain(`  chat session dana-2 erased · 1 turn removed · held by ${UNNAMED}, file stray.tmp · VERIFY FAILED ✗`);
    expect(result.stdout).not.toContain("shared-1");
    expect(await receiptOf(seeded, "dana-2")).toMatchObject({ heldBy: [UNNAMED, "file stray.tmp"], verified: false });
  });
});
