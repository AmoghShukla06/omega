import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// (walk-lead l4gl2, frozen step 8): `omega memory list` with a selector that matches nothing prints one line in human
// output, naming the selection and the store, instead of an empty screen; `--json` is the empty list. Evidence class:
// deterministic fixtures through the public CLI entry (memoryCommand) on a FileMemoryStore. Synthetic data only.

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function list(args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string }> {
  const out: string[] = [];
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  const code = await memoryCommand(["list", ...args], io);
  return { code, stdout: out.join("") };
}

describe("omega memory list: an empty selection says so in one line", () => {
  it("a selector that matches nothing prints `0 records (<selection>) in <store>`; --json is the empty list; a match lists its records", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-list-")); dirs.push(dir);
    const file = path.join(dir, "chat-memory.json");
    const store = new FileMemoryStore(file);
    const kept = await store.put({ scope: "workspace", workspaceId: "ezra", content: "Ezra ZZ1160_LIST_SYNTH note", tags: [], importance: 0.5, metadata: {} });
    const empty = await list(["--store", file, "--workspace-id", "dana"]);
    expect(empty.code).toBe(0);
    // RED at BASE: the screen is empty.
    expect(empty.stdout).toBe("0 records (workspace dana) in chat-memory.json\n");
    const two = await list(["--store", file, "--workspace-id", "dana", "--session-id", "dana-1"]);
    expect(two.stdout).toBe("0 records (workspace dana, session dana-1) in chat-memory.json\n");
    const json = JSON.parse((await list(["--store", file, "--workspace-id", "dana", "--json"])).stdout) as { count: number; records: unknown[] };
    expect({ count: json.count, records: json.records }, "--json: the empty list").toEqual({ count: 0, records: [] });
    const hit = await list(["--store", file, "--workspace-id", "ezra"]);
    expect(hit.stdout).toBe(`${kept.id} workspace Ezra ZZ1160_LIST_SYNTH note\n`);
  });
});
