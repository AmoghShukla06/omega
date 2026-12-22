import { link, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, type MemoryRecord } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// `omega memory delete <id> --erase` (alias `--verify`) exits by its receipt, as `omega memory erase` does.
// Ruling (lane lead): receipt.verified === true -> 0, an id that is already gone included (the product's hints tell
// people to re-run `omega memory delete <id> --erase` to re-check a receipt); verified === false with deleted === true
// -> 3 (erased, a copy or a link left: a result to act on); verified === false with deleted === false -> 1 (nothing
// erased and not verified). A thrown error exits 1. Plain `delete` and `--all-tenants` exit 0, and the `--json` bytes
// match the receipt as at BASE. Synthetic data only; no network, no live provider.

const UNIQUE_TEXT = "Dana ZZ1123_DELETE_ERASE_UNIQUE_SYNTH note: the kayak is red";
const SECOND_UNIQUE_TEXT = "Dana ZZ1123_DELETE_VERIFY_UNIQUE_SYNTH note: the canoe is yellow";
const COPY_TEXT = "Dana ZZ1123_DELETE_ERASE_COPY_SYNTH note: the bike shed is blue";
const SHARED_TEXT = "ZZ1123_SHARED_HANDBOOK_SYNTH: standup starts at nine";
const dirs: string[] = [];

afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratch(): Promise<{ readonly dir: string; readonly file: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1123-delete-erase-"));
  dirs.push(dir);
  return { dir, file: path.join(dir, "memory.json") };
}

interface RunResult {
  readonly code: number;
  readonly stdout: string;
}

async function run(args: readonly string[]): Promise<RunResult> {
  const out: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stdin: (async function* () {})()
  };
  const code = await memoryCommand([...args], io);
  return { code, stdout: out.join("") };
}

async function put(store: FileMemoryStore, fields: Partial<MemoryRecord> & { readonly content: string }): Promise<string> {
  const record = await store.put({ scope: "session", tags: [], importance: 0.5, metadata: {}, ...fields } as Parameters<FileMemoryStore["put"]>[0]);
  return record.id;
}

describe("omega memory delete --erase / --verify exit status follows the receipt", () => {
  it("verified=true: a record with no other copy exits 0 (--erase and --verify)", { timeout: 120_000 }, async () => {
    const { file } = await scratch();
    const store = new FileMemoryStore(file);
    const first = await put(store, { ownerId: "dana", sessionId: "s1", content: UNIQUE_TEXT });
    const second = await put(store, { ownerId: "dana", sessionId: "s2", content: SECOND_UNIQUE_TEXT });

    const erased = await run(["delete", first, "--store", file, "--erase"]);
    expect(erased.code, "--erase verified").toBe(0);
    expect(erased.stdout).toContain(`memory ${first} erased`);
    expect(erased.stdout).toContain("verified ✓");

    const verified = await run(["delete", second, "--store", file, "--verify"]);
    expect(verified.code, "--verify verified").toBe(0);
    expect(verified.stdout).toContain(`memory ${second} erased`);
    expect(verified.stdout).toContain("verified ✓");

    expect(await new FileMemoryStore(file).list()).toEqual([]);
  });

  it("verified=true: an id that is already gone exits 0, so re-checking a receipt with delete --erase keeps exit 0", { timeout: 120_000 }, async () => {
    const { dir, file } = await scratch();
    const store = new FileMemoryStore(file);
    const kept = await put(store, { ownerId: "dana", sessionId: "s1", content: UNIQUE_TEXT });
    const gone = await put(store, { ownerId: "dana", sessionId: "s2", content: SECOND_UNIQUE_TEXT });
    expect((await run(["delete", gone, "--store", file, "--erase"])).code).toBe(0);

    for (const id of ["mem_does_not_exist", gone]) {
      for (const flag of ["--erase", "--verify"] as const) {
        const result = await run(["delete", id, "--store", file, flag]);
        expect(result.code, `${flag} on ${id === gone ? "an erased" : "an unknown"} id exits 0`).toBe(0);
        expect(result.stdout).toBe(`memory ${id} not found (already absent) — verified erased\n`);
      }
    }
    const receiptOut = path.join(dir, "recheck-receipt.json");
    const rewritten = await run(["delete", gone, "--store", file, "--erase", "--receipt-out", receiptOut]);
    expect(rewritten.code, "a receipt rewritten for an erased id").toBe(0);
    expect(JSON.parse(await readFile(receiptOut, "utf8"))).toMatchObject({ recordId: gone, found: false, deleted: false, verified: true });

    expect((await new FileMemoryStore(file).list()).map((record) => record.id)).toEqual([kept]);
  });

  it("verified=false, deleted=true: another record holding the same text exits 3 and prints VERIFY FAILED", { timeout: 120_000 }, async () => {
    const firstScratch = await scratch();
    const firstStore = new FileMemoryStore(firstScratch.file);
    const erasedId = await put(firstStore, { ownerId: "dana", sessionId: "s1", content: COPY_TEXT });
    const copyId = await put(firstStore, { ownerId: "dana", sessionId: "s2", content: COPY_TEXT });

    const erased = await run(["delete", erasedId, "--store", firstScratch.file, "--erase"]);
    // RED at BASE: memoryDelete returns Promise<void> and the dispatch returns 0 for every delete.
    expect(erased.code, "erased with a receipt that reads verified=false exits 3").toBe(3);
    expect(erased.stdout).toContain(`memory ${erasedId} erased`);
    expect(erased.stdout).toContain("VERIFY FAILED ✗");
    expect((await new FileMemoryStore(firstScratch.file).list()).map((record) => record.id)).toEqual([copyId]);

    const secondScratch = await scratch();
    const secondStore = new FileMemoryStore(secondScratch.file);
    const verifyId = await put(secondStore, { ownerId: "dana", sessionId: "s1", content: COPY_TEXT });
    const sessionCopyId = await put(secondStore, { sessionId: "s1", content: COPY_TEXT });

    const verified = await run(["delete", verifyId, "--store", secondScratch.file, "--verify"]);
    // RED at BASE: the --verify spelling also exits 0 on VERIFY FAILED.
    expect(verified.code, "--verify with a receipt that reads verified=false exits 3").toBe(3);
    expect(verified.stdout).toContain(`memory ${verifyId} erased`);
    expect(verified.stdout).toContain("VERIFY FAILED ✗");
    expect((await new FileMemoryStore(secondScratch.file).list()).map((record) => record.id)).toEqual([sessionCopyId]);
  });

  it("verified=false, deleted=true: --no-cascade leaving a dangling link exits 3", { timeout: 120_000 }, async () => {
    const { file } = await scratch();
    const store = new FileMemoryStore(file);
    const target = await put(store, { workspaceId: "acme", scope: "workspace", content: UNIQUE_TEXT });
    const source = await put(store, { workspaceId: "acme", scope: "workspace", content: SECOND_UNIQUE_TEXT });
    expect((await run(["link", "create", "--source-id", source, "--target-id", target, "--kind", "updates", "--store", file])).code).toBe(0);

    const result = await run(["delete", target, "--store", file, "--erase", "--no-cascade"]);
    // RED at BASE: exit 0 with a receipt that reads DANGLING=1 · VERIFY FAILED.
    expect(result.code, "--no-cascade with a dangling link exits 3").toBe(3);
    expect(result.stdout).toMatch(new RegExp(`^memory ${target} erased · .*DANGLING=1 · .*VERIFY FAILED ✗\\n$`));
    expect((await new FileMemoryStore(file).listLinks()).length, "the link is kept, pointing at nothing").toBe(1);
  });

  it("verified=false, deleted=false: a record a tenant view kept or refused exits 1 and prints NOT erased", { timeout: 120_000 }, async () => {
    const { file } = await scratch();
    const store = new FileMemoryStore(file);
    const shared = await put(store, { scope: "global", content: SHARED_TEXT });
    const acmeRecord = await put(store, { scope: "user", orgId: "acme", ownerId: "ada", content: UNIQUE_TEXT });

    const keptShared = await run(["delete", shared, "--store", file, "--org-id", "acme", "--owner-id", "ada", "--erase"]);
    // RED at BASE: exit 0 with a receipt that reads NOT erased.
    expect(keptShared.code, "a shared record the tenant view kept exits 1").toBe(1);
    expect(keptShared.stdout).toContain(`memory ${shared} NOT erased`);

    const foreignRecord = await run(["delete", acmeRecord, "--store", file, "--org-id", "globex", "--owner-id", "ada", "--verify"]);
    // RED at BASE: exit 0 with a receipt that reads NOT erased.
    expect(foreignRecord.code, "another org's record the tenant view refused exits 1").toBe(1);
    expect(foreignRecord.stdout).toContain(`memory ${acmeRecord} NOT erased`);

    expect((await new FileMemoryStore(file).list()).map((record) => record.id).sort()).toEqual([acmeRecord, shared].sort());
  });

  it("a hard-linked store file: the erase rewrites the store, the second name keeps the text, so the receipt reads verified=false and the exit follows deleted", { timeout: 120_000 }, async () => {
    const { dir, file } = await scratch();
    const store = new FileMemoryStore(file);
    const id = await put(store, { ownerId: "dana", sessionId: "s1", content: UNIQUE_TEXT });
    await link(file, path.join(dir, "second-name.json"));

    const result = await run(["delete", id, "--store", file, "--erase", "--json"]);
    const { receipt } = JSON.parse(result.stdout) as { readonly receipt: { readonly deleted: boolean; readonly verified: boolean; readonly physicalResidualReason?: string } };
    expect(receipt).toMatchObject({ recordId: id, verified: false, physicalResidualReason: "hardlinked_store_file" });
    // RED at BASE: exit 0 with a receipt that reads verified=false. In this process the store file is rewritten (deleted=true,
    // a copy left under the second name: 3); a fresh `omega memory delete` process refuses the file first (deleted=false: 1).
    expect(result.code, "a hard-linked store file").toBe(receipt.deleted ? 3 : 1);
    expect(result.code).not.toBe(0);
  });

  it("a thrown error exits 1 through the entry point: delete --erase with no id rejects", { timeout: 60_000 }, async () => {
    await expect(run(["delete", "--erase"])).rejects.toThrow("Usage: omega memory delete <memoryId>");
  });

  it("plain delete of an existing and of an unknown id exits 0, and --all-tenants exits 0", { timeout: 120_000 }, async () => {
    const { file } = await scratch();
    const store = new FileMemoryStore(file);
    const existing = await put(store, { ownerId: "dana", sessionId: "s1", content: UNIQUE_TEXT });
    const crossTenant = await put(store, { scope: "user", orgId: "acme", ownerId: "ada", content: SECOND_UNIQUE_TEXT });

    const deletedExisting = await run(["delete", existing, "--store", file]);
    expect(deletedExisting.code).toBe(0);
    expect(deletedExisting.stdout).toBe(`memory ${existing} deleted\n`);

    const deletedUnknown = await run(["delete", "mem_unknown_plain", "--store", file]);
    expect(deletedUnknown.code).toBe(0);
    expect(deletedUnknown.stdout).toBe("memory mem_unknown_plain not found\n");

    const allTenantsExisting = await run(["delete", crossTenant, "--store", file, "--all-tenants", "--requested-by", "dpo@example"]);
    expect(allTenantsExisting.code).toBe(0);
    expect(allTenantsExisting.stdout).toBe(`memory ${crossTenant} deleted across tenants\n`);

    const allTenantsUnknown = await run(["delete", "mem_unknown_all_tenants", "--store", file, "--all-tenants", "--requested-by", "dpo@example"]);
    expect(allTenantsUnknown.code).toBe(0);
    expect(allTenantsUnknown.stdout).toBe("memory mem_unknown_all_tenants not found\n");
  });

  it("--json prints the receipt object only, with no exit field; the exit status carries the result", { timeout: 120_000 }, async () => {
    const { dir, file } = await scratch();
    const store = new FileMemoryStore(file);
    const solo = await put(store, { scope: "user", ownerId: "dana", content: UNIQUE_TEXT });
    const duplicated = await put(store, { scope: "user", ownerId: "dana", content: COPY_TEXT });
    await put(store, { scope: "user", ownerId: "dana", content: COPY_TEXT });
    const shared = await put(store, { scope: "global", content: SHARED_TEXT });

    const okResult = await run(["delete", solo, "--store", file, "--erase", "--json"]);
    expect(okResult.code).toBe(0);
    const okBody = JSON.parse(okResult.stdout) as { readonly store: string; readonly receipt: Record<string, unknown> };
    expect(okResult.stdout).toBe(`${JSON.stringify(okBody, null, 2)}\n`);
    expect(Object.keys(okBody)).toEqual(["store", "receipt"]);
    expect(okBody.store).toBe(file);
    expect(okBody.receipt).toMatchObject({ recordId: solo, found: true, deleted: true, verified: true });
    expect(okResult.stdout).not.toMatch(/"(?:exitCode|exit|ok|error|refusal)"/);

    const receiptOut = path.join(dir, "unverified-receipt.json");
    const unverifiedResult = await run(["delete", duplicated, "--store", file, "--erase", "--receipt-out", receiptOut, "--json"]);
    // RED at BASE: exit 0 with receipt.verified === false.
    expect(unverifiedResult.code).toBe(3);
    const unverifiedBody = JSON.parse(unverifiedResult.stdout) as { readonly store: string; readonly receipt: Record<string, unknown>; readonly receiptOut: string };
    expect(unverifiedResult.stdout).toBe(`${JSON.stringify(unverifiedBody, null, 2)}\n`);
    expect(Object.keys(unverifiedBody)).toEqual(["store", "receipt", "receiptOut"]);
    expect(unverifiedBody.receipt).toMatchObject({ recordId: duplicated, found: true, deleted: true, verified: false });
    expect(await readFile(receiptOut, "utf8")).toBe(`${JSON.stringify(unverifiedBody.receipt, null, 2)}\n`);
    expect(unverifiedResult.stdout).not.toMatch(/"(?:exitCode|exit|ok|error|refusal)"/);

    const unknownResult = await run(["delete", "mem_unknown_json", "--store", file, "--erase", "--json"]);
    expect(unknownResult.code, "an unknown id reads verified=true").toBe(0);
    const unknownBody = JSON.parse(unknownResult.stdout) as { readonly store: string; readonly receipt: Record<string, unknown> };
    expect(unknownResult.stdout).toBe(`${JSON.stringify(unknownBody, null, 2)}\n`);
    expect(Object.keys(unknownBody)).toEqual(["store", "receipt"]);
    expect(unknownBody.receipt).toMatchObject({ recordId: "mem_unknown_json", found: false, deleted: false, verified: true });

    const refusedResult = await run(["delete", shared, "--store", file, "--org-id", "acme", "--owner-id", "ada", "--verify", "--json"]);
    // RED at BASE: exit 0 with receipt.deleted === false and verified === false.
    expect(refusedResult.code).toBe(1);
    const refusedBody = JSON.parse(refusedResult.stdout) as { readonly store: string; readonly receipt: Record<string, unknown> };
    expect(refusedResult.stdout).toBe(`${JSON.stringify(refusedBody, null, 2)}\n`);
    expect(Object.keys(refusedBody)).toEqual(["store", "receipt"]);
    expect(refusedBody.receipt).toMatchObject({ recordId: shared, found: true, deleted: false, verified: false });
    expect(refusedResult.stdout).not.toMatch(/"(?:exitCode|exit|ok|error|refusal)"/);
  });
});
