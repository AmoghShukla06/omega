/**
 * `omega memory export` / `omega memory import`: a store moved through a portable bundle file, the keyed
 * seal read from a named environment variable, and the refusals (tampered bundle, missing key, id clash).
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-memory-portable-cli-"));
  dirs.push(dir);
  return dir;
}

async function run(args: string[]): Promise<{ code: number; text: string; err: string }> {
  const chunks: string[] = [];
  const errChunks: string[] = [];
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => { chunks.push(chunk); return true; } },
    stderr: { write: (chunk: string) => { errChunks.push(chunk); return true; } },
    stdin: (async function* () {})()
  };
  const code = await memoryCommand(args, io);
  return { code, text: chunks.join(""), err: errChunks.join("") };
}

async function seededStore(dir: string): Promise<string> {
  const storePath = path.join(dir, "source.json");
  const store = new FileMemoryStore(storePath);
  const first = await store.put({ scope: "workspace", workspaceId: "acme", content: "Invoices need two signatures.", tags: [], importance: 0.9 });
  const block = await store.createBlock({ scope: "workspace", workspaceId: "acme", label: "policy", content: "Finance rules.", agentIds: ["billing"] });
  await store.createLink({ sourceId: first.id, targetId: block.id, kind: "part_of" });
  await store.put({ scope: "workspace", workspaceId: "acme", content: "Deploys need a smoke test.", tags: [], importance: 0.5 });
  return storePath;
}

describe("omega memory export / import", () => {
  it("moves a store through a bundle file, keeps ids on request, and checks recall", async () => {
    const dir = await scratch();
    const source = await seededStore(dir);
    const bundle = path.join(dir, "out", "bundle.json");
    const exported = await run([
      "export", "--store", source, "--out", bundle, "--probe", "invoices", "--scope", "workspace", "--workspace-id", "acme", "--json"
    ]);
    expect(exported.code).toBe(0);
    expect(JSON.parse(exported.text)).toMatchObject({
      protocol: "omega-portable-memory/v2", records: 2, blocks: 1, links: 1, recallProbes: 1, keyed: false
    });

    for (const preserveIds of [false, true]) {
      const target = path.join(dir, `target-${String(preserveIds)}.json`);
      const imported = await run(["import", "--store", target, "--bundle", bundle, ...(preserveIds ? ["--preserve-ids"] : []), "--json"]);
      expect(imported.code).toBe(0);
      const result = JSON.parse(imported.text);
      expect(result).toMatchObject({ refused: false, imported: 2, carried: { blocks: 1, links: 1 }, recall: { ok: true } });
      const ids = (await new FileMemoryStore(target).list()).map((record) => record.id).sort();
      const sourceIds = (await new FileMemoryStore(source).list()).map((record) => record.id).sort();
      expect(preserveIds ? ids : ids.filter((id) => sourceIds.includes(id))).toEqual(preserveIds ? sourceIds : []);
    }

    // Importing the same ids again is refused with nothing written.
    const target = path.join(dir, "target-true.json");
    const before = await readFile(target, "utf8");
    await expect(run(["import", "--store", target, "--bundle", bundle, "--preserve-ids"])).rejects.toThrow(/collision/u);
    expect(await readFile(target, "utf8")).toBe(before);
  });

  it("refuses a tampered bundle and writes nothing; --dry-run only verifies", async () => {
    const dir = await scratch();
    const bundle = path.join(dir, "bundle.json");
    expect((await run(["export", "--store", await seededStore(dir), "--out", bundle])).code).toBe(0);
    const dryRun = await run(["import", "--store", path.join(dir, "dry.json"), "--bundle", bundle, "--dry-run"]);
    expect(dryRun).toMatchObject({ code: 0 });
    expect(dryRun.text).toContain("nothing was written");
    expect(await new FileMemoryStore(path.join(dir, "dry.json")).list()).toEqual([]);

    const tampered = JSON.parse(await readFile(bundle, "utf8"));
    tampered.entries[0].record.content = "Invoices need one signature.";
    await writeFile(bundle, JSON.stringify(tampered), "utf8");
    const target = path.join(dir, "target.json");
    const refused = await run(["import", "--store", target, "--bundle", bundle]);
    expect(refused.code).toBe(1);
    expect(refused.text).toMatch(/content_hash_mismatch[\s\S]*nothing was imported/u);
    expect(await new FileMemoryStore(target).list()).toEqual([]);
  });

  it("seals with a key named by --seal-key-env, never prints it, and refuses a bundle without the key", async () => {
    const dir = await scratch();
    const secret = "fixture-portable-seal-secret-7f3a";
    process.env.OMEGA_TEST_PORTABLE_SEAL_KEY = secret;
    try {
      const keyedBundle = path.join(dir, "keyed.json");
      const exported = await run([
        "export", "--store", await seededStore(dir), "--out", keyedBundle, "--seal-key-env", "OMEGA_TEST_PORTABLE_SEAL_KEY", "--seal-key-id", "k1", "--json"
      ]);
      expect(JSON.parse(exported.text)).toMatchObject({ keyed: true, sealKeyId: "k1" });
      expect(exported.text).not.toContain(secret);
      expect(await readFile(keyedBundle, "utf8")).not.toContain(secret);

      const keyedImport = await run(["import", "--store", path.join(dir, "a.json"), "--bundle", keyedBundle, "--seal-key-env", "OMEGA_TEST_PORTABLE_SEAL_KEY"]);
      expect(keyedImport.code).toBe(0);
      expect(keyedImport.text).not.toContain(secret);

      const plainBundle = path.join(dir, "plain.json");
      await run(["export", "--store", await seededStore(dir), "--out", plainBundle]);
      const unkeyed = await run(["import", "--store", path.join(dir, "b.json"), "--bundle", plainBundle, "--seal-key-env", "OMEGA_TEST_PORTABLE_SEAL_KEY"]);
      expect(unkeyed.code).toBe(1);
      expect(unkeyed.text).toContain("seal_unkeyed");

      await expect(run(["export", "--store", path.join(dir, "x.json"), "--out", plainBundle, "--seal-key-env", "OMEGA_TEST_UNSET_VARIABLE"]))
        .rejects.toThrow(/OMEGA_TEST_UNSET_VARIABLE: that environment variable is not set/u);
    } finally {
      delete process.env.OMEGA_TEST_PORTABLE_SEAL_KEY;
    }
  });

  it("--dry-run --preserve-ids checks the store for ids already there", async () => {
    const dir = await scratch();
    const bundle = path.join(dir, "bundle.json");
    expect((await run(["export", "--store", await seededStore(dir), "--out", bundle])).code).toBe(0);
    const fresh = await run(["import", "--store", path.join(dir, "fresh.json"), "--bundle", bundle, "--preserve-ids", "--dry-run", "--json"]);
    expect(fresh.code).toBe(0);
    expect(JSON.parse(fresh.text)).toMatchObject({ dryRun: true, collisions: [] });

    const target = path.join(dir, "target.json");
    expect((await run(["import", "--store", target, "--bundle", bundle, "--preserve-ids"])).code).toBe(0);
    const before = await readFile(target, "utf8");
    const again = await run(["import", "--store", target, "--bundle", bundle, "--preserve-ids", "--dry-run"]);
    expect(again.code).toBe(1);
    expect(again.text).toMatch(/already in .*target\.json[\s\S]*would be refused/u);
    const json = JSON.parse((await run(["import", "--store", target, "--bundle", bundle, "--preserve-ids", "--dry-run", "--json"])).text);
    // Two records, one block, one link and the source's operation log all collide.
    expect(json.collisions.length).toBeGreaterThanOrEqual(4);
    expect(await readFile(target, "utf8")).toBe(before);
  });

  it("says a failed recall check comes after the records were written", async () => {
    const dir = await scratch();
    const bundle = path.join(dir, "bundle.json");
    const exported = await run([
      "export", "--store", await seededStore(dir), "--out", bundle, "--probe", "invoices", "--scope", "workspace", "--workspace-id", "acme"
    ]);
    expect(exported.code).toBe(0);
    // A destination that already holds a closer match for the probe recalls something else first.
    const target = path.join(dir, "target.json");
    await new FileMemoryStore(target).put({
      scope: "workspace", workspaceId: "acme", content: "invoices invoices invoices", tags: [], importance: 1
    });
    const imported = await run(["import", "--store", target, "--bundle", bundle]);
    expect(imported.code).toBe(1);
    expect(imported.text).toMatch(/recall check: FAILED[\s\S]*already written/u);
    expect(await new FileMemoryStore(target).list()).toHaveLength(3);
  });

  it("refuses a flag with no value and --seal-key-id without --seal-key-env", async () => {
    const dir = await scratch();
    const source = await seededStore(dir);
    const bundle = path.join(dir, "bundle.json");
    await expect(run(["export", "--store", source, "--out", bundle, "--seal-key-id", "k1"]))
      .rejects.toThrow(/--seal-key-id needs --seal-key-env/u);
    // A flag with no value exits 2 with the reason on stderr, or in the --json error on stdout.
    for (const [cmdArgs, reason] of [
      [["export", "--store", source, "--out", bundle, "--seal-key-env"], "omega memory export: --seal-key-env needs a value."],
      [["export", "--store", source, "--out"], "omega memory export: --out needs a value."],
      [["export", "--store", source, "--out", bundle, "--probe"], "omega memory export: --probe needs a value."],
      [["import", "--store", path.join(dir, "t.json"), "--bundle", bundle, "--seal-key-env"], "omega memory import: --seal-key-env needs a value."]
    ] as [string[], string][]) {
      const res = await run(cmdArgs);
      expect(res.code, cmdArgs.join(" ")).toBe(2);
      expect(res.err, cmdArgs.join(" ")).toContain(reason);
      expect(res.text, cmdArgs.join(" ")).toBe("");
    }
    const json = await run(["export", "--store", source, "--out", bundle, "--seal-key-env", "--json"]);
    expect(json.code).toBe(2);
    expect(JSON.parse(json.text)).toMatchObject({ ok: false, error: { code: "unknown-flag", problems: [{ flag: "--seal-key-env", kind: "missing-value" }] } });
    // Nothing was exported by any of the refused calls.
    await expect(readFile(bundle, "utf8")).rejects.toThrow(/ENOENT/u);
  });

  it("answers --help without opening a store, lists both commands in memory help, and still refuses unknown commands", async () => {
    expect((await run(["export", "--help"])).text).toContain("omega memory export --out <bundle.json>");
    expect((await run(["import", "--help"])).text).toContain("--preserve-ids");
    const help = (await run(["--help"])).text;
    expect(help).toContain("omega memory export --out bundle.json");
    expect(help).toContain("omega memory import --bundle bundle.json");
    await expect(run(["exprot"])).rejects.toThrow("Unknown memory command: exprot");
  });
});
