/**
 * v3.8 writer H4 (#18446), fi-security 57657cd9 R2: the cli-5 control of memory-command-v32-resid-n2n4.test.ts (restored at H3 to its
 * 521a7cdd assertion, `{ found: false, verified: true }`) still needs its 3a107e45 Q2 conditions 1-4 table. This file is the machine-checked evidence on
 * the SAME fixture (the default store of `omega memory`: a sealed FileMemoryStore opened with no tenancy option, so "single-org"; Ana put in workspace
 * scope ws-a with no owner and no org; an unrelated note; `omega memory delete <id>`), checked just BEFORE `omega memory delete <id> --verify`:
 *  (1) the single-org gate passes: the store's own data property tenancy === "single-org", the command erases on the raw store (no tenant flag, so
 *      no tenant view), and no live record or log snapshot carries an orgId;
 *  (2) the placing entry is Ana's OWN newest store-written record.delete: its `before` has scope "workspace" and workspaceId "ws-a" (the bound id,
 *      non-empty) and no owner (compared exactly: "" equals only ""; 57657cd9 R1), no orgId, no import mark, and no newer delete of the id exists;
 *  (4) PAIRED NEGATIVES on the same fixture stay COUNTED (Ana's entries byte-identical, the receipt verified:false): (b) an import-marked newer delete,
 *      (c) a newer delete of another owner's record under the same id, (d) a newer delete of an org-b record under the same id. The before-absent and
 *      owner-on-one-side negatives need an edit of the store file, which the default store seals; they run on the file store in
 *      packages/memory/src/memory-erasure-v38h4-owner.test.ts and memory-erasure-v38h3-pairs.test.ts.
 * Evidence class: deterministic fixtures through the public command and the store API (no model, no network); synthetic canaries OME69V38H4_CLI_*.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const TEXT = "Ana lives at 12 Quay Lane OME69V38H4_CLI_TEXT";
const admin = { allTenants: true, actor: { userId: "fixture-administrator" } };
let tmp: string;
let storePath: string;
beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-ome69v38h4-cli-"));
  storePath = path.join(tmp, "memory.json");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function json(args: string[]): Promise<any> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})(),
  };
  await memoryCommand([...args, "--json"], io);
  return JSON.parse(chunks.join(""));
}
const putRecord = (content: string, tags: string[] = []) =>
  json([
    "put",
    "--store",
    storePath,
    "--scope",
    "workspace",
    "--workspace-id",
    "ws-a",
    "--content",
    content,
    "--importance",
    "0.5",
    ...tags.flatMap((tag) => ["--tag", tag]),
  ]);
/** The exact arguments of the verified erase (review #18486 F-4: the "no tenant view" input is asserted on them). */
const eraseArgs = (id: string): string[] => [
  "delete",
  id,
  "--store",
  storePath,
  "--verify",
  "--receipt-out",
  path.join(tmp, "receipt.json"),
];
/** The flags with which `omega memory delete` builds a tenant view (memoryDeleteTenantFromArgs, memory-command.ts) or acts across tenants, and the multi-tenant mode. */
const TENANT_VIEW_FLAGS = [
  "--owner-id",
  "--user-id",
  "--org-id",
  "--workspace-id",
  "--agent-id",
  "--agent-ids",
  "--session-id",
  "--all-tenants",
  "--tenancy",
];
async function verifiedErase(id: string): Promise<any> {
  await json(eraseArgs(id));
  return JSON.parse(await readFile(path.join(tmp, "receipt.json"), "utf8"));
}
const entries = async (id: string): Promise<string[]> =>
  (await new FileMemoryStore(storePath).listOperations())
    .filter((op) => op.memoryId === id && JSON.stringify(op).includes("OME69V38H4_CLI_TEXT"))
    .map((op) => JSON.stringify(op));
const carriesOrg = (value: unknown): boolean => {
  const org =
    value !== null && typeof value === "object" ? (value as { orgId?: unknown }).orgId : undefined;
  return org !== undefined && org !== null && org !== "";
};

/** The cli-5 fixture: Ana put, an unrelated note, Ana plainly deleted through the command. */
async function fixture(): Promise<string> {
  const ana = (await putRecord(TEXT)).record;
  await putRecord("an unrelated note", ["unrelated"]);
  expect(
    (await json(["delete", ana.id, "--store", storePath])).deleted,
    "fixture: the plain delete",
  ).toBe(true);
  return ana.id as string;
}

describe("57657cd9 R2 (v3.8 H4): the cli-5 control meets 3a107e45 Q2 conditions 1 and 2 before the verified erase", () => {
  it("h4 r2 cli-5 conditions: (1) the single-org gate passes; (2) Ana's own newest store-written delete places; then found:false, verified:true", async () => {
    const id = await fixture();
    const store = new FileMemoryStore(storePath),
      tenancy = Object.getOwnPropertyDescriptor(store, "tenancy");
    expect(
      tenancy && "value" in tenancy ? tenancy.value : undefined,
      "(1) the default store's own data property tenancy",
    ).toBe("single-org");
    const log = await store.listOperations();
    expect(
      (await store.list(undefined, { allTenants: true })).filter(carriesOrg),
      "(1) a live record carries an orgId",
    ).toEqual([]);
    expect(
      log.filter((op) => carriesOrg(op.before) || carriesOrg(op.after)),
      "(1) a log snapshot carries an orgId",
    ).toEqual([]);
    // (1) review #18486 F-4 (fi-security 751d8c1d): the "no tenant view" input, asserted. The command builds a tenant view only for a tenant flag and acts
    // across tenants only for --all-tenants; the verified erase's own arguments carry none of them (nor --tenancy), so it erases on the raw store.
    expect(
      eraseArgs(id).filter((arg) => TENANT_VIEW_FLAGS.includes(arg)),
      "(1) no tenant view: a tenant flag in the erase's arguments",
    ).toEqual([]);
    expect(
      (await store.listTombstones({ allTenants: true })).filter(
        (held) => carriesOrg(held) || carriesOrg((held as { record?: unknown }).record),
      ),
      "(1) a parked record carries an orgId",
    ).toEqual([]);
    const deletes = log.filter((op) => op.memoryId === id && op.kind === "record.delete");
    expect(deletes.length, "(2) Ana's deletes").toBe(1);
    const before = deletes[0]!.before as Record<string, unknown>;
    expect(
      {
        id: before.id,
        scope: before.scope,
        workspaceId: before.workspaceId,
        ownerId: before.ownerId ?? "",
        orgId: before.orgId ?? "",
      },
      '(2) the placing before: scope, bound id, owner exactly "", no org',
    ).toEqual({ id, scope: "workspace", workspaceId: "ws-a", ownerId: "", orgId: "" });
    expect(
      (deletes[0]!.metadata as Record<string, unknown> | undefined)?.omegaImportedEntry,
      "(2) import-marked",
    ).toBeUndefined();
    expect(await verifiedErase(id)).toMatchObject({ found: false, verified: true });
    expect(await entries(id)).toEqual([]);
  });
});

describe("57657cd9 R2 / 3a107e45 Q2 condition 4 (v3.8 H4): the cli-5 paired negatives stay counted, Ana's entries byte-identical, verified:false", () => {
  for (const variant of [
    "import-marked newer delete",
    "another owner's newer delete",
    "org-b newer delete",
  ] as const) {
    it(`h4 r2 cli-5 pair [${variant}]: verified:false, Ana's entries byte-identical`, async () => {
      const id = await fixture();
      const store = new FileMemoryStore(storePath),
        now = new Date().toISOString();
      const before = (await store.listOperations()).find(
        (op) => op.memoryId === id && op.kind === "record.delete",
      )!.before as Record<string, unknown>;
      if (variant === "import-marked newer delete")
        await store.importPortableState({
          records: [],
          blocks: [],
          links: [],
          operations: [
            {
              id: "memop_h4_cli_imported_delete",
              kind: "record.delete",
              createdAt: now,
              memoryId: id,
              before,
            },
          ],
        } as never);
      else {
        await store.importPortableState({
          records: [
            {
              ...before,
              id,
              ownerId: "owner-b",
              ...(variant === "org-b newer delete" ? { orgId: "org-b" } : {}),
              content: "another holder's note",
              createdAt: now,
              updatedAt: now,
            },
          ],
          blocks: [],
          links: [],
          operations: [],
        } as never);
        expect(await store.delete(id, admin as never), "fixture: the other holder's delete").toBe(
          true,
        );
      }
      const pre = await entries(id);
      expect(pre.length, "fixture: Ana's entries hold her text").toBeGreaterThan(0);
      const receipt = await verifiedErase(id);
      const post = await entries(id);
      expect
        .soft(
          pre.filter((entry) => !post.includes(entry)),
          "an entry the placing delete cannot prove was written",
        )
        .toEqual([]);
      expect.soft(receipt.verified, "verified:true while Ana's entries hold her text").toBe(false);
    });
  }
});
