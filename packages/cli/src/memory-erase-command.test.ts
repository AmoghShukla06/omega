import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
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
  type ToolApprovalHandler
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { CHAT_AGENT_ID, chatAgent } from "./chat/agent-runtime.js";
import { createChatMemoryTools } from "./chat/memory-tools.js";
import { createChatOmegaRuntime } from "./chat/omega-runtime.js";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// `omega memory erase` erases the records of one user, workspace or set of sessions as ONE set erase
// (verifiablyDeleteMemories), writes one receipt per record and exits non-zero when any receipt reads verified=false.
// Evidence class: deterministic fixtures through the public CLI entry (memoryCommand) on the default sealed
// FileMemoryStore (its data key, so receipts carry a keyed digest), plus a scripted model through the real chat runtime
// for the chat-shaped case. No network, no live provider. Synthetic data only.

const TEXT = "Dana ZZ1123_ERASE_CLI_SYNTH note: the parcel locker code is synthetic";
const OTHER = "Ezra ZZ1123_OTHER_SYNTH note: the bike shed is blue";
const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function scratch(): Promise<{ readonly dir: string; readonly file: string; readonly receipts: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1123-erase-")); dirs.push(dir);
  return { dir, file: path.join(dir, "memory.json"), receipts: path.join(dir, "receipts") };
}

interface Run { readonly code: number; readonly stdout: string; readonly stderr: string; readonly error?: Error }

async function run(args: readonly string[]): Promise<Run> {
  const out: string[] = [];
  let stderr = "";
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => ((stderr += String(chunk)), true));
  try {
    const code = await memoryCommand([...args], io);
    return { code, stdout: out.join(""), stderr };
  } catch (error) {
    return { code: 1, stdout: out.join(""), stderr, error: error as Error };
  } finally {
    spy.mockRestore();
  }
}

async function put(store: FileMemoryStore, fields: Partial<MemoryRecord> & { readonly content: string }): Promise<string> {
  const record = await store.put({ scope: "session", tags: [], importance: 0.5, metadata: {}, ...fields } as Parameters<FileMemoryStore["put"]>[0]);
  return record.id;
}

async function receiptFiles(dir: string): Promise<string[]> {
  try { return (await readdir(dir)).filter((name) => name.endsWith(".json")).sort(); } catch { return []; }
}

async function readReceipt(dir: string, name: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(dir, name), "utf8")) as Record<string, unknown>;
}

const approveTool: ToolApprovalHandler = () => ({ approved: true });

/** A scripted model: the chat agent's first request of a run calls `remember` with the user's sentence; its next request answers. */
function scriptedRemember(): ModelProvider {
  return {
    id: "ref1123-scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      if (request.agent.id !== CHAT_AGENT_ID) return { content: "Saved." };
      if (request.messages.some((message) => message.role === "tool")) return { content: "Saved." };
      const user = [...request.messages].reverse().find((message) => message.role === "user");
      const fact = typeof user?.content === "string" ? user.content : "";
      return { content: "Saving that.", toolCalls: [{ id: `remember-${fact.length}`, name: "remember", arguments: { fact } }] };
    }
  };
}

/** Chat turns as `omega chat --project <project> --session <session>` runs them (chat-command.ts passes the project as the run's workspaceId). */
async function chatTurns(file: string, project: string, turns: ReadonlyArray<{ readonly session: string; readonly input: string }>): Promise<void> {
  const store = new FileMemoryStore(file, { graph: true });
  for (const turn of turns) {
    const provider = scriptedRemember();
    const tools = createChatMemoryTools({ memory: store, workspaceId: project, agentId: CHAT_AGENT_ID, sessionId: turn.session, autoEventTime: false });
    const selected = chatAgent(provider.id, tools, undefined, {});
    const chat = createChatOmegaRuntime({
      args: ["--lean"], cfgArgs: [], provider, model: provider.id, tools, memory: store,
      approveTool, sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(),
      isTty: false, json: true, io: { env: {} }
    });
    chat.app.registerAgent(selected);
    await chat.app.runtime.run(selected.spec, { input: turn.input, sessionId: turn.session, workspaceId: project });
  }
}

describe("omega memory erase: one set erase, one receipt per record, non-zero exit on an unverified receipt", () => {
  it("(i) discriminating: two byte-identical session records of one workspace in two sessions verify on the FIRST pass", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const first = await put(store, { workspaceId: "ws", sessionId: "s1", content: TEXT });
    const second = await put(store, { workspaceId: "ws", sessionId: "s2", content: TEXT });
    const kept = await put(store, { scope: "workspace", workspaceId: "other", content: OTHER });
    const result = await run(["erase", "--store", file, "--workspace-id", "ws", "--sessions", "s1,s2", "--receipt-dir", receipts]);
    // RED at base: `erase` is no memory command (the dispatcher throws "Unknown memory command: erase").
    expect(result.error?.message, "erase is a memory command").toBeUndefined();
    expect(result.code, "every receipt verified").toBe(0);
    expect(result.stdout).toContain("2 erased, 2 verified");
    expect(result.stdout).toMatch(/^erase: 2 records match \(/);
    const files = await receiptFiles(receipts);
    expect(files, "one receipt file per record").toEqual([`${first}.json`, `${second}.json`].sort());
    for (const name of files) {
      const receipt = await readReceipt(receipts, name);
      expect(receipt["verified"], `${name} verified on the first pass`).toBe(true);
      expect(receipt["deleted"], `${name} deleted`).toBe(true);
      expect((await stat(path.join(receipts, name))).mode & 0o777, "receipt mode").toBe(0o644);
    }
    const left = await new FileMemoryStore(file).list();
    expect(left.map((record) => record.id), "the other workspace's record is left").toEqual([kept]);
    expect(result.stdout, "no record text on stdout").not.toContain("ZZ1123");
  });

  it("(ii) a copy outside the selection: exit 3 and the verified=false line names omega memory delete <id> --erase", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const erased = await put(store, { workspaceId: "ws", sessionId: "s1", content: TEXT });
    const outside = await put(store, { scope: "workspace", workspaceId: "other", content: TEXT });
    const result = await run(["erase", "--store", file, "--workspace-id", "ws", "--receipt-dir", receipts]);
    // RED at base: no erase command (throws, so the exit reads 1 and nothing is printed).
    expect(result.code, "erased with a receipt verified=false").toBe(3);
    expect(result.stdout).toContain("1 erased, 0 verified");
    expect(result.stdout).toContain("1 receipt(s) read verified=false: another record outside this request holds the same text; erase it too, then re-check with omega memory delete <id> --erase");
    expect(result.stdout).toContain("VERIFY FAILED");
    expect(await receiptFiles(receipts)).toEqual([`${erased}.json`]);
    expect((await readReceipt(receipts, `${erased}.json`))["verified"]).toBe(false);
    expect((await new FileMemoryStore(file).list()).map((record) => record.id), "the copy outside the request is left").toEqual([outside]);
  });

  it("(iii) chat-shaped records: --user <project> matches none (MEMORY_ERASE_NO_RECORDS, exit 1); --workspace-id <project> matches the remember records", { timeout: 120_000 }, async () => {
    const { file, receipts } = await scratch();
    await chatTurns(file, "dana", [
      { session: "dana-1", input: "my dog is Biscuit" },
      { session: "dana-2", input: "my locker code is synthetic 1123" }
    ]);
    const before = await new FileMemoryStore(file).list();
    const remembered = before.filter((record) => record.scope === "workspace");
    const sessionRecords = before.filter((record) => record.scope === "session");
    // remember: workspace scope with the project as workspaceId and no ownerId (memory-tools.ts).
    expect(remembered.length, "the remember records").toBeGreaterThan(0);
    for (const record of remembered) expect({ workspaceId: record.workspaceId, ownerId: record.ownerId }).toEqual({ workspaceId: "dana", ownerId: undefined });
    // The finding: the runtime's automatic session records carry the run's workspaceId (chat passes the project as it).
    expect(sessionRecords.length, "the automatic session records").toBeGreaterThan(0);
    for (const record of sessionRecords) expect({ sessionId: record.sessionId, workspaceId: record.workspaceId, ownerId: record.ownerId }).toMatchObject({ workspaceId: "dana", ownerId: undefined });

    const byUser = await run(["erase", "--store", file, "--user", "dana", "--receipt-dir", receipts, "--json"]);
    // RED at base: no erase command, so no refusal envelope is printed.
    expect(byUser.code, "no record matched").toBe(1);
    const refusal = (JSON.parse(byUser.stdout || "{}") as { refusal?: Record<string, unknown> }).refusal;
    expect(refusal?.["code"]).toBe("MEMORY_ERASE_NO_RECORDS");
    expect(refusal).toMatchObject({ kind: "input", docs: "https://docs.futureagi.com/docs/omega/memory/cli", retryable: false });
    expect(typeof refusal?.["cause"]).toBe("string");
    expect(typeof refusal?.["next"]).toBe("string");
    const human = await run(["erase", "--store", file, "--user", "dana", "--receipt-dir", receipts]);
    expect(human.code).toBe(1);
    expect(human.stderr.trimEnd().split("\n"), "two stderr lines: cause, then Next:").toHaveLength(2);
    expect(human.stderr.split("\n")[1]).toMatch(/^Next: /);
    expect(await receiptFiles(receipts), "nothing erased, no receipt").toEqual([]);
    expect((await new FileMemoryStore(file).list()).length).toBe(before.length);

    const byProject = await run(["erase", "--store", file, "--workspace-id", "dana", "--receipt-dir", receipts, "--json"]);
    expect(byProject.code, "every receipt verified").toBe(0);
    const body = JSON.parse(byProject.stdout) as { matched: number; verified: number };
    expect(body.matched, "the project's records: remember and session records alike").toBe(before.length);
    expect(body.verified).toBe(before.length);
    expect(await new FileMemoryStore(file).list()).toEqual([]);
  });

  it("(iv) no selector exits 2 (MEMORY_ERASE_NO_SELECTOR) and an unknown flag exits 2; nothing is erased", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    await put(store, { workspaceId: "ws", sessionId: "s1", content: TEXT });
    const none = await run(["erase", "--store", file, "--receipt-dir", receipts, "--json"]);
    // RED at base: no erase command (throws: exit 1, no envelope).
    expect(none.code).toBe(2);
    const refusal = (JSON.parse(none.stdout || "{}") as { refusal?: Record<string, unknown> }).refusal;
    expect(refusal).toMatchObject({ code: "MEMORY_ERASE_NO_SELECTOR", kind: "input", docs: "https://docs.futureagi.com/docs/omega/memory/cli", retryable: false });
    expect(typeof refusal?.["cause"]).toBe("string");
    expect(typeof refusal?.["next"]).toBe("string");
    const noneHuman = await run(["erase", "--store", file]);
    expect(noneHuman.code).toBe(2);
    expect(noneHuman.stderr.split("\n")[1]).toMatch(/^Next: /);
    for (const flag of ["--tenancy", "--all-tenants", "--no-cascade", "--usr"]) {
      const args = flag === "--tenancy" || flag === "--usr" ? [flag, "x"] : [flag];
      const unknown = await run(["erase", "--store", file, "--workspace-id", "ws", "--receipt-dir", receipts, ...args, "--json"]);
      expect(unknown.code, `${flag} is refused`).toBe(2);
      // An unknown flag gets the shared strict-flag refusal every `omega memory` command prints (refuseStrictFlags):
      // one format for every strict table (strict-flags-missing-value.test.ts pins the callers).
      expect(unknown.stderr, `${flag}: --json puts the refusal on stdout`).toBe("");
      expect(JSON.parse(unknown.stdout || "{}"), `${flag} shared refusal`).toMatchObject({ ok: false, error: { code: "unknown-flag", command: "omega memory erase" } });
    }
    expect((await new FileMemoryStore(file).list()).length, "nothing erased").toBe(1);
    expect(await receiptFiles(receipts)).toEqual([]);
  });

  it("(v) 12 records: the screen shows 3 receipt lines and '… 9 more receipts in <dir>/', with no record text", { timeout: 120_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    for (let index = 0; index < 12; index += 1) await put(store, { ownerId: "dana", sessionId: `s${index}`, content: `${TEXT} #${index}` });
    const result = await run(["erase", "--store", file, "--user", "dana", "--receipt-dir", receipts]);
    // RED at base: no erase command.
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("erase: 12 records match (owner dana) in memory.json");
    expect(lines.filter((line) => /^ {2}memory \S+ erased/.test(line)), "3 receipt lines").toHaveLength(3);
    expect(lines).toContain(`  … 9 more receipts in ${receipts}/`);
    expect(lines).toContain(`12 erased, 12 verified · 12 receipts in ${receipts}/`);
    expect(lines.at(-1)).toBe("not erased here: memory blocks and chat transcripts (docs: https://docs.futureagi.com/docs/omega/how-to/memory/erase-a-users-data)");
    expect(result.stdout).not.toContain("ZZ1123");
    expect(result.stdout).not.toContain("parcel");
    expect(await receiptFiles(receipts)).toHaveLength(12);
    const verbose = await scratch();
    const verboseStore = new FileMemoryStore(verbose.file);
    for (let index = 0; index < 5; index += 1) await put(verboseStore, { ownerId: "dana", sessionId: `s${index}`, content: `${TEXT} #${index}` });
    const all = await run(["erase", "--store", verbose.file, "--user-id", "dana", "--receipt-dir", verbose.receipts, "--verbose"]);
    expect(all.stdout.split("\n").filter((line) => /^ {2}memory \S+ erased/.test(line)), "--verbose prints every receipt").toHaveLength(5);
    expect(all.stdout).not.toContain("more receipts");
  });

  it("(vi) --dry-run erases nothing and writes no receipt", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) ids.push(await put(store, { workspaceId: "ws", sessionId: `s${index}`, content: `${TEXT} #${index}` }));
    const result = await run(["erase", "--store", file, "--workspace-id", "ws", "--receipt-dir", receipts, "--dry-run"]);
    // RED at base: no erase command.
    expect(result.code).toBe(0);
    const lines = result.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("erase: 4 records match (workspace ws) in memory.json");
    expect(lines.slice(1, 4)).toEqual(ids.slice(0, 3).map((id) => `  ${id}`));
    expect(lines.at(-1)).toBe("nothing erased (--dry-run)");
    expect((await new FileMemoryStore(file).list()).length).toBe(4);
    expect(await receiptFiles(receipts)).toEqual([]);
  });

  it("(vii) --json: { store, selection, dryRun, matched, erased, verified, receiptDir, receipts[] }", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const a = await put(store, { orgId: "acme", ownerId: "dana", sessionId: "s1", content: TEXT });
    await put(store, { orgId: "globex", ownerId: "dana", sessionId: "s1", content: `${OTHER} (globex)` }); // distinct text: a copy outside the request reads verified=false
    // An unowned session record of s2 (the shape of an omega chat session record): selected by --session-id s2 under OR.
    const b = await put(store, { orgId: "acme", sessionId: "s2", content: OTHER });
    const result = await run(["erase", "--store", file, "--owner-id", "dana", "--session-id", "s2", "--org-id", "acme", "--receipt-dir", receipts, "--reason", "dpo ticket 7", "--requested-by", "dpo@acme.example", "--json"]);
    // RED at base: no erase command, stdout is empty.
    expect(result.code).toBe(0);
    const body = JSON.parse(result.stdout) as Record<string, unknown> & { receipts: Array<Record<string, unknown>> };
    expect(Object.keys(body)).toEqual(["store", "selection", "dryRun", "matched", "erased", "verified", "receiptDir", "receipts"]);
    expect(body).toMatchObject({ store: file, selection: { ownerId: "dana", sessionIds: ["s2"], orgId: "acme" }, dryRun: false, matched: 2, erased: 2, verified: 2, receiptDir: receipts });
    expect(body.receipts.map((receipt) => receipt["recordId"])).toEqual([a, b]);
    for (const receipt of body.receipts) expect(receipt).toMatchObject({ verified: true, reason: "dpo ticket 7", requestedBy: "dpo@acme.example" });
    expect(await receiptFiles(receipts)).toEqual([`${a}.json`, `${b}.json`].sort());
    expect((await new FileMemoryStore(file).list()).map((record) => record.orgId), "the other org's record is left").toEqual(["globex"]);
    const dry = await run(["erase", "--store", file, "--user", "dana", "--json", "--dry-run", "--receipt-dir", receipts]);
    expect(JSON.parse(dry.stdout)).toMatchObject({ dryRun: true, matched: 1, erased: 0, verified: 0, receipts: [] });
  });

  it("(viii) no existence oracle: records of the named user in another org and no records at all give the same refusal, byte for byte", { timeout: 60_000 }, async () => {
    const elsewhere = await scratch(), none = await scratch();
    const elsewhereStore = new FileMemoryStore(elsewhere.file), noneStore = new FileMemoryStore(none.file);
    await put(elsewhereStore, { orgId: "globex", ownerId: "dana", sessionId: "s1", content: TEXT });
    await put(elsewhereStore, { orgId: "globex", workspaceId: "ws", sessionId: "s2", content: OTHER });
    await put(noneStore, { orgId: "globex", ownerId: "ezra", sessionId: "s9", content: OTHER });
    const args = (dir: { readonly file: string; readonly receipts: string }, json: boolean): string[] =>
      ["erase", "--store", dir.file, "--user", "dana", "--workspace-id", "ws", "--org-id", "acme", "--receipt-dir", dir.receipts, ...(json ? ["--json"] : [])];
    // RED at base: no erase command, so no envelope to compare.
    const [a, b] = [await run(args(elsewhere, true)), await run(args(none, true))];
    expect(a.code, "a refusal: no record the request may erase").toBe(1);
    expect(b.code).toBe(1);
    expect(a.stdout, "the same JSON whether dana has records in another org or none").toBe(b.stdout);
    const refusal = (JSON.parse(a.stdout || "{}") as { refusal?: Record<string, unknown> }).refusal;
    expect(refusal).toMatchObject({ code: "MEMORY_ERASE_NO_RECORDS", kind: "input" });
    expect(String(refusal?.["cause"])).toMatch(/^0 records erased/);
    const [ah, bh] = [await run(args(elsewhere, false)), await run(args(none, false))];
    expect(ah.stderr, "the same stderr lines").toBe(bh.stderr);
    expect(ah.stdout + bh.stdout).toBe("");
    expect((await new FileMemoryStore(elsewhere.file).list()).length, "the other org's records are left").toBe(2);
    expect(await receiptFiles(elsewhere.receipts)).toEqual([]);
  });

  it("(ix) refusal r3 scrub: a key-shaped value and terminal escapes the caller typed are not echoed in the cause; next interpolates nothing", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    await put(new FileMemoryStore(file), { ownerId: "ezra", sessionId: "s1", content: OTHER });
    const key = "sk-ant-api03-ZZ1123abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH";
    const result = await run(["erase", "--store", file, "--user", `${key}\u001b]8;;https://example.invalid\u0007\u001b[31m`, "--receipt-dir", receipts, "--json"]);
    // RED at base: no erase command, no envelope.
    expect(result.code).toBe(1);
    const refusal = (JSON.parse(result.stdout || "{}") as { refusal?: Record<string, unknown> }).refusal;
    expect(refusal?.["code"]).toBe("MEMORY_ERASE_NO_RECORDS");
    expect(String(refusal?.["cause"]), "the key is masked").not.toContain("ZZ1123abcdefghij");
    expect(String(refusal?.["cause"]), "no control character").not.toMatch(/[\u0000-\u001f\u007f-\u009f]/u);
    expect(String(refusal?.["next"]), "next names no typed value").not.toContain("sk-ant");
    const human = await run(["erase", "--store", file, "--user", `${key}\u001b[2J`, "--receipt-dir", receipts]);
    expect(human.stderr).not.toContain("ZZ1123abcdefghij");
    expect(human.stderr).not.toContain("\u001b");
  });

  it("(x) a refusal is an outcome, not an error: the --json body is the envelope alone, with no error field and no failed status", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    await put(new FileMemoryStore(file), { ownerId: "ezra", sessionId: "s1", content: OTHER });
    const paths: ReadonlyArray<readonly string[]> = [
      ["erase", "--store", file, "--receipt-dir", receipts, "--json"],
      ["erase", "--store", file, "--user", "nobody", "--receipt-dir", receipts, "--json"],
      // MEMORY_ERASE_FLAG_REFUSED through a field given two values. Moved from `--no-cascade`, quoting the brief:
      // "omega memory erase refuses an unknown flag through refuseStrictFlags" and "a cell moves only with this
      // brief quoted and a paired RED"; the paired RED is cell (iv), where an unknown flag gets the shared
      // `unknown-flag` refusal. Every refusal the erase command owns keeps the envelope-alone body checked here.
      ["erase", "--store", file, "--user", "ezra", "--user-id", "bob", "--json"]
    ];
    for (const args of paths) {
      const result = await run(args);
      // RED at base: no erase command (a thrown error, the failure path).
      expect(result.error, `${args.join(" ")}: not thrown`).toBeUndefined();
      const body = JSON.parse(result.stdout || "{}") as Record<string, unknown>;
      expect(Object.keys(body), "the envelope alone").toEqual(["refusal"]);
      expect(Object.keys(body["refusal"] as object).sort()).toEqual(["cause", "code", "docs", "kind", "next", "retryable"]);
      expect(result.stdout).not.toMatch(/"(?:error|ok|status)"/u);
    }
  });

  it("(xi) negative: a failure whose message says refused stays a failure (thrown, exit 1), not a refusal envelope", { timeout: 60_000 }, async () => {
    const { dir, receipts } = await scratch();
    const notAStore = path.join(dir, "refused-store.json");
    await mkdir(notAStore); // a directory where the store file belongs: the store read throws
    const result = await run(["erase", "--store", notAStore, "--user", "dana", "--receipt-dir", receipts, "--json"]);
    // RED at base: thrown too, but for the unknown command; the message names the store at head.
    expect(result.code).toBe(1);
    expect(result.error?.message ?? "", "a thrown failure").not.toMatch(/Unknown memory command/u);
    expect(result.error, "thrown").toBeDefined();
    expect(result.stdout, "no refusal envelope").not.toContain("refusal");
    expect(await receiptFiles(receipts)).toEqual([]);
  });

  // Review follow-ups (review, 11-29): a session id is not unique across users; the receipt folder is checked before
  // anything is erased; a field given two different values is refused.
  it("(xii) a session selects only records it does not attribute to someone else: --user dana --sessions s2 leaves ezra's s2 record", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    const danas = await put(store, { ownerId: "dana", sessionId: "s1", content: TEXT });
    const unowned = await put(store, { sessionId: "s2", content: `${OTHER} (unowned)` });
    const ezras = await put(store, { ownerId: "ezra", sessionId: "s2", content: `${OTHER} (ezra)` });
    const project = await put(store, { workspaceId: "w9", sessionId: "s2", content: `${OTHER} (w9)` });
    const result = await run(["erase", "--store", file, "--user", "dana", "--sessions", "s2", "--receipt-dir", receipts, "--json"]);
    // RED at 6af5f2d8: OR over the session id selects ezra's and w9's s2 records too (matched 4).
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ matched: 2, erased: 2, verified: 2 });
    expect(await receiptFiles(receipts)).toEqual([`${danas}.json`, `${unowned}.json`].sort());
    expect((await new FileMemoryStore(file).list()).map((record) => record.id).sort(), "another owner's and another workspace's s2 records are left").toEqual([ezras, project].sort());
    const alone = await run(["erase", "--store", file, "--sessions", "s2", "--dry-run", "--json", "--receipt-dir", receipts]);
    expect(alone.code, "--sessions alone reaches no attributed record").toBe(1);
    expect((JSON.parse(alone.stdout || "{}") as { refusal?: Record<string, unknown> }).refusal).toMatchObject({ code: "MEMORY_ERASE_NO_RECORDS" });
  });

  it("(xiii) a receipt folder that cannot be written erases nothing (MEMORY_ERASE_RECEIPT_DIR, exit 1)", { timeout: 60_000 }, async () => {
    const { dir, file } = await scratch();
    const store = new FileMemoryStore(file);
    await put(store, { workspaceId: "ws", sessionId: "s1", content: TEXT });
    const notADir = path.join(dir, "notes.txt");
    await writeFile(notADir, "a file where the receipt folder belongs\n", "utf8");
    const result = await run(["erase", "--store", file, "--workspace-id", "ws", "--receipt-dir", notADir, "--json"]);
    // RED at 6af5f2d8: the records are erased first, then mkdir throws, so the records are gone with no receipt.
    expect(result.error, "a refusal, not a thrown failure").toBeUndefined();
    expect(result.code).toBe(1);
    expect((JSON.parse(result.stdout || "{}") as { refusal?: Record<string, unknown> }).refusal).toMatchObject({ code: "MEMORY_ERASE_RECEIPT_DIR", kind: "input", retryable: false });
    expect((await new FileMemoryStore(file).list()).length, "nothing erased").toBe(1);
  });

  it("(xiv) a field given two different values is refused (MEMORY_ERASE_FLAG_REFUSED, exit 2); the same value twice is read once", { timeout: 60_000 }, async () => {
    const { file, receipts } = await scratch();
    const store = new FileMemoryStore(file);
    await put(store, { ownerId: "ada", sessionId: "s1", content: TEXT });
    await put(store, { ownerId: "bob", sessionId: "s2", content: OTHER });
    for (const args of [["--user", "ada", "--user-id", "bob"], ["--user", "ada", "--store", file, "--store", `${file}.other`]]) {
      const result = await run(["erase", "--store", file, ...args, "--receipt-dir", receipts, "--json"]);
      // RED at 6af5f2d8: the last value wins (bob's records, or the other store), exit 0 or 1.
      expect(result.code, `${args.join(" ")} is refused`).toBe(2);
      expect((JSON.parse(result.stdout || "{}") as { refusal?: Record<string, unknown> }).refusal).toMatchObject({ code: "MEMORY_ERASE_FLAG_REFUSED" });
    }
    expect((await new FileMemoryStore(file).list()).length, "nothing erased").toBe(2);
    const same = await run(["erase", "--store", file, "--user", "ada", "--owner-id", "ada", "--dry-run", "--json", "--receipt-dir", receipts]);
    expect(same.code).toBe(0);
    expect(JSON.parse(same.stdout)).toMatchObject({ matched: 1 });
  });
});
