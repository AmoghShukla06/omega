/**
 * R4 durability line, I3 (A3) and the A2 operator signal: `omega memory quarantine clear --store <path> [--dry-run]` removes the damaged sidecars of a store as
 * the operator, and prints counts only; `omega memory status` (the consolidation pressure report) prints `quarantine: present` when a damaged entry exists
 * and no quarantine line when none does. No output holds the store path, a damaged name or a text. Synthetic fixtures; canaries ERASURE_CANARY_<n>.
 */
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "@omega/core";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

const TAIL = ".tombstones.json.damaged-";
const BO = "Bo keeps the spare key ERASURE_CANARY_41";

describe("omega memory quarantine and the quarantine line of the status report", () => {
  let tmp: string;
  let outside: string;
  let store: string;
  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-quarantine-cli-"));
    outside = await mkdtemp(path.join(tmpdir(), "omega-quarantine-cli-out-"));
    vi.stubEnv("OMEGA_HOME", path.join(tmp, ".omega-home"));
    vi.stubEnv("OMEGA_BRAIN_DIR", path.join(tmp, ".omega-brain"));
    store = path.join(tmp, "memory.json");
    const put = await run(["put", "--store", store, "--scope", "workspace", "--workspace-id", "ws_1", "--importance", "0.5", "--content", "Ana waters the ferns", "--json"]);
    expect(put.code).toBe(0);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(tmp, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const damagedAt = (hex: string) => `${store}${TAIL}${hex}`;
  const damagedNames = async () => (await readdir(tmp)).filter((name) => name.includes(TAIL)).sort();
  async function run(args: string[]): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const io: MemoryCommandIo = {
      stdout: { write: (chunk: string) => ((out += chunk), true) },
      stderr: { write: (chunk: string) => ((err += chunk), true) },
      stdin: (async function* () { /* no input */ })()
    };
    const code = await memoryCommand(args, io);
    return { code, out, err };
  }
  /** Two damaged entries: a file holding a text and a symlink to a file outside the store dir. */
  async function plantTwo(): Promise<string> {
    await writeFile(damagedAt("0123456789abcdef"), `{"tombstones": [{"record": {"content": "${BO}"`, { mode: 0o600 });
    const victim = path.join(outside, "victim.txt");
    await writeFile(victim, "outside bytes");
    await symlink(victim, damagedAt("fedcba9876543210"));
    return victim;
  }
  const noLeak = (out: string) => {
    for (const secret of [tmp, store, "damaged-", "memory.json", "ERASURE_CANARY", "0123456789abcdef", "fedcba9876543210", outside]) expect(out, `the output holds no ${secret.slice(0, 12)}`).not.toContain(secret);
  };

  it("--dry-run prints a count-only line, exits 0 and changes nothing", async () => {
    await plantTwo();
    const documentBefore = readFileSync(store);
    const r = await run(["quarantine", "clear", "--store", store, "--dry-run"]);
    expect(r.code).toBe(0);
    expect(r.out.trim(), "the dry run names the count of damaged entries").toBe("quarantine: 2 damaged entries");
    noLeak(r.out);
    expect(await damagedNames(), "a dry run removes nothing").toHaveLength(2);
    expect(readFileSync(store).equals(documentBefore), "a dry run writes no document").toBe(true);
  });

  it("clear prints a count-only line, removes every damaged entry and leaves a symlink's target alone", async () => {
    const victim = await plantTwo();
    const r = await run(["quarantine", "clear", "--store", store]);
    expect(r.code).toBe(0);
    expect(r.out.trim(), "the clear names the count of cleared entries").toBe("quarantine: cleared 2 damaged entries");
    noLeak(r.out);
    expect(await damagedNames(), "the store dir holds no damaged entry").toEqual([]);
    expect(await readFile(victim, "utf8")).toBe("outside bytes");
  });

  it("clear records one operator entry that holds a count and the actor kind only", async () => {
    await plantTwo();
    await run(["quarantine", "clear", "--store", store]);
    const operations = (await new FileMemoryStore(store).listOperations()) as { kind?: string; metadata?: Record<string, unknown> }[]; // the document is sealed by default: read the log through the store
    const entries = operations.filter((operation) => operation.metadata?.op === "damaged_sidecar_cleared");
    expect(entries.map((entry) => entry.metadata), "one entry with exactly op, count and actorKind: operator").toEqual([{ op: "damaged_sidecar_cleared", count: 2, actorKind: "operator" }]);
    expect(JSON.stringify(entries), "the entry holds no path or text").not.toMatch(/ERASURE_CANARY|damaged-|omega-quarantine-cli/);
  });

  it("clear opens a clear-text store (the only kind that holds damaged entries) and removes its entries", async () => {
    const clearStore = path.join(tmp, "clear.json");
    await new FileMemoryStore(clearStore, { embedder: null, encryption: false } as never).put({ scope: "workspace", workspaceId: "ws_1", kind: "semantic", content: "Ana waters the ferns", tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } });
    await writeFile(`${clearStore}${TAIL}0123456789abcdef`, `{"tombstones": [{"record": {"content": "${BO}"`, { mode: 0o600 });
    const r = await run(["quarantine", "clear", "--store", clearStore]);
    expect(r.out.trim()).toBe("quarantine: cleared 1 damaged entries");
    expect((await readdir(tmp)).filter((name) => name.startsWith("clear.json") && name.includes(TAIL))).toEqual([]);
  });

  it("clear on a store with no damaged entry removes nothing and publishes no entry", async () => {
    const documentBefore = readFileSync(store);
    const r = await run(["quarantine", "clear", "--store", store]);
    expect(r.code).toBe(0);
    expect(r.out, "a clear of a clean store still reports a quarantine count").toMatch(/quarantine/);
    expect(readFileSync(store).equals(documentBefore), "no entry and no document write for an empty clear").toBe(true);
    noLeak(r.out);
  });

  it("a FIFO among the damaged entries is cleared, and a neighbouring file of the store dir is kept", async () => {
    execFileSync("mkfifo", [damagedAt("1111111111111111")]);
    await writeFile(path.join(tmp, "keep.txt"), "kept");
    const r = await run(["quarantine", "clear", "--store", store]);
    expect(r.out.trim()).toBe("quarantine: cleared 1 damaged entries");
    expect(await damagedNames()).toEqual([]);
    expect(await readFile(path.join(tmp, "keep.txt"), "utf8")).toBe("kept");
  });

  it.each([
    [["quarantine"], "no subcommand", undefined],
    [["quarantine", "list"], "another subcommand", undefined],
    [["quarantine", "clear", "--store", "STORE", "--force"], "an unknown flag", "--force"],
    [["quarantine", "clear", "--store", "STORE", "--dry-run", "--erase-all"], "an unknown flag after --dry-run", "--erase-all"]
  ] as [string[], string, string | undefined][])("%j (%s) is refused and removes nothing", async (args, _label, unknownFlag) => {
    await plantTwo();
    const resolved = args.map((arg) => (arg === "STORE" ? store : arg));
    if (unknownFlag === undefined) {
      await expect(run(resolved)).rejects.toThrow(/Usage: omega memory quarantine clear/);
    } else {
      const result = await run(resolved);
      expect(result.code).toBe(2);
      expect(result.err).toContain(`omega memory quarantine: unknown flag ${unknownFlag}.`);
    }
    expect(await damagedNames(), "a refused call removes nothing").toHaveLength(2);
  });

  it("the status report prints `quarantine: present` when a damaged entry exists, and no quarantine line when none does", async () => {
    const clean = await run(["consolidation", "status", "--store", store]);
    expect(clean.code).toBe(0);
    expect(clean.out, "a clean store prints no quarantine line").not.toMatch(/quarantine/i);
    await plantTwo();
    const present = await run(["consolidation", "status", "--store", store]);
    expect(present.out.split("\n"), "a damaged entry prints the line").toContain("quarantine: present");
    noLeak(present.out);
    await run(["quarantine", "clear", "--store", store]);
    const after = await run(["consolidation", "status", "--store", store]);
    expect(after.out, "after the clear the line is gone").not.toMatch(/quarantine/i);
  });

  it("the pressure spelling of the same report prints the line too, and `omega memory status` is the same command", async () => {
    await plantTwo();
    const pressure = await run(["consolidation", "pressure", "--store", store]);
    expect(pressure.out.split("\n")).toContain("quarantine: present");
    const direct = await run(["status", "--store", store]);
    expect(direct.out.split("\n"), "omega memory status --store prints the line").toContain("quarantine: present");
    noLeak(direct.out);
  });
});
