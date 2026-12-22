/**
 * `omega memory search --tenancy multi-tenant` reads the store file as the operator's and filters to one
 * organization's records. A record that names no organization (single-org data restored into the file) is no
 * organization's, so `--org-id acme --workspace-id ws-alpha` does not return an org-less workspace record of ws-alpha; the
 * same owner's org-less user note follows `--owner-id`; a `single-org` search keeps its org-less rule. Synthetic data only.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

let tmp: string;
let storePath: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-memory-ref1045-"));
  storePath = path.join(tmp, "memory.json");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

async function text(args: string[]): Promise<{ stdout: string; error?: string }> {
  const chunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => chunks.push(chunk) },
    stdin: (async function* () {})()
  };
  try {
    await memoryCommand([...args, "--store", storePath], io);
    return { stdout: chunks.join("") };
  } catch (error) {
    return { stdout: chunks.join(""), error: (error as Error).message };
  }
}

async function json(args: string[]): Promise<any> {
  const result = await text([...args, "--json"]);
  if (result.error !== undefined) throw new Error(result.error);
  return JSON.parse(result.stdout);
}

async function seed(): Promise<void> {
  await json(["put", "--content", "Synthetic legacy workspace note", "--importance", "0.6", "--workspace-id", "ws-alpha"]);
  await json(["put", "--content", "Synthetic tagged workspace note", "--importance", "0.6", "--workspace-id", "ws-alpha", "--org-id", "acme"]);
  await json(["put", "--scope", "user", "--content", "Synthetic legacy user note", "--importance", "0.6", "--owner-id", "ada"]);
}

const contents = (result: { results: Array<{ record: { content: string } }> }): string[] =>
  result.results.map((row) => row.record.content).sort();

describe("omega memory search --tenancy multi-tenant over org-less records", () => {
  it("an --org-id caller naming ws-alpha gets its organization's record and not the org-less one", async () => {
    await seed();
    const search = ["search", "--query", "Synthetic note", "--scope", "workspace", "--workspace-id", "ws-alpha", "--tenancy", "multi-tenant"];
    expect(contents(await json([...search, "--org-id", "acme"]))).toEqual(["Synthetic tagged workspace note"]);
    expect(contents(await json([...search, "--org-id", "globex"]))).toEqual([]);
  });

  it("the same owner's org-less user note follows --owner-id; another owner's search does not return it", async () => {
    await seed();
    const search = ["search", "--query", "Synthetic note", "--scope", "user", "--tenancy", "multi-tenant", "--org-id", "acme"];
    expect(contents(await json([...search, "--owner-id", "ada"]))).toEqual(["Synthetic legacy user note"]);
    expect(contents(await json([...search, "--owner-id", "grace"]))).toEqual([]);
  });

  it("a single-org search with --org-id keeps returning the org-less workspace record", async () => {
    await seed();
    const search = ["search", "--query", "Synthetic note", "--scope", "workspace", "--workspace-id", "ws-alpha", "--org-id", "acme"];
    expect(contents(await json(search))).toEqual(["Synthetic legacy workspace note", "Synthetic tagged workspace note"]);
  });

  it("assigning the organization in a restore makes the record that organization's (the snapshot options page's commands)", async () => {
    await json(["put", "--content", "Synthetic deploy note.", "--importance", "0.6", "--workspace-id", "ws-alpha"]);
    const read = ["--tenancy", "multi-tenant", "--org-id", "acme", "--workspace-id", "ws-alpha"];
    // addendum 2 (moved with its paired RED, memory-list-empty-selection.test.ts): "`omega memory list` with a selector that
    // matches nothing prints nothing today; make it print one line, e.g. "0 records (workspace dana) in chat-memory.json", in human
    // output (--json [...]: an empty list)." The cell's intent, nothing listed for acme, is kept.
    expect((await text(["list", ...read])).stdout.trim()).toBe("0 records (org acme, workspace ws-alpha) in memory.json");
    const before = path.join(tmp, "before-orgs.json"), after = path.join(tmp, "with-orgs.json");
    expect((await text(["snapshot", "export", "--out", before])).stdout).toMatch(/^snapshot bundle memb_\S+ exported to /);
    // The page's jq filter, in JavaScript: every record that names no orgId and is not global gets "acme".
    const bundle = JSON.parse(await readFile(before, "utf8")) as { records: Array<{ scope: string; orgId?: string }> };
    expect(bundle.records.filter((record) => record.scope !== "global" && !record.orgId)).toHaveLength(1);
    bundle.records = bundle.records.map((record) => (record.scope !== "global" && !record.orgId ? { ...record, orgId: "acme" } : record));
    await writeFile(after, JSON.stringify(bundle, null, 2));
    const refusedRehome = await text(["snapshot", "restore", "--bundle", after, "--actor-user-id", "ops-admin"]);
    expect(refusedRehome.error).toMatch(/^Refusing to restore a memory snapshot bundle that moves 1 record\(s\) the store holds to another organization \(1 from no organization to acme\)/);
    expect(refusedRehome.error).toContain("Nothing was restored.");
    const refusedActor = await text(["snapshot", "restore", "--bundle", after, "--allow-fingerprint-mismatch", "--allow-org-rehome"]);
    expect(refusedActor.error).toContain("allowOrgRehome needs an actor with an agentId or a userId");
    expect((await text(["list", ...read])).stdout.trim()).toBe("0 records (org acme, workspace ws-alpha) in memory.json"); // addendum 2, as above
    const restored = await text(["snapshot", "restore", "--bundle", after, "--allow-fingerprint-mismatch", "--allow-org-rehome", "--actor-user-id", "ops-admin"]);
    expect(restored.error).toBeUndefined();
    expect(restored.stdout).toMatch(/^snapshot memv_\S+ restored as memv_\S+\n$/);
    expect((await text(["list", ...read])).stdout).toMatch(/^mem_\S+ workspace Synthetic deploy note\.\n$/);
    expect(contents(await json(["search", "--query", "deploy note", "--scope", "workspace", ...read]))).toEqual(["Synthetic deploy note."]);
    expect(contents(await json(["search", "--query", "deploy note", "--scope", "workspace", "--tenancy", "multi-tenant", "--org-id", "globex", "--workspace-id", "ws-alpha"]))).toEqual([]);
    const operations = await json(["operations", "--kind", "snapshot.restore", "--limit", "1"]);
    expect(operations.operations[0].metadata.orgRehome).toMatchObject({ actorUserId: "ops-admin", count: 1, moves: [{ fromOrgId: null, toOrgId: "acme", count: 1 }] });
  });
});
