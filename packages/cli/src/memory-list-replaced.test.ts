import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterAll, describe, expect, it } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// (Console memory step 10): `omega memory list` marks a corrected fact "(replaced by <id>)" in human output, the
// id of the newer record of the same tenant whose `metadata.supersedes` names it; the newer record and a list without
// corrections print with no mark, and a link from another tenant marks nothing. Evidence class: deterministic fixtures
// through the public CLI entry (memoryCommand) on a FileMemoryStore. Synthetic data only.

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

async function list(args: readonly string[]): Promise<string> {
  const out: string[] = [];
  const io: MemoryCommandIo = { stdout: { write: (chunk: string) => out.push(chunk) }, stdin: (async function* () {})() };
  expect(await memoryCommand(["list", ...args], io)).toBe(0);
  return out.join("");
}

const dana = { scope: "user" as const, ownerId: "dana", workspaceId: "ws-demo", tags: ["user-fact"], importance: 0.9 };

describe("omega memory list marks a corrected fact", () => {
  it("prints `(replaced by <id>)` after the older record; --json keeps the records as stored", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-replaced-")); dirs.push(dir);
    const file = path.join(dir, "chat-memory.json");
    const store = new FileMemoryStore(file);
    const lisbon = await store.put({ ...dana, content: "Dana lives in Lisbon." });
    const porto = await store.put({ ...dana, content: "Dana moved to Porto.", metadata: { supersedes: [lisbon.id] } });
    const human = await list(["--store", file, "--owner-id", "dana"]);
    expect(human.split("\n")).toEqual(expect.arrayContaining([
      `${lisbon.id} user Dana lives in Lisbon. (replaced by ${porto.id})`,
      `${porto.id} user Dana moved to Porto.`
    ]));
    const json = JSON.parse(await list(["--store", file, "--owner-id", "dana", "--json"])) as { records: Array<Record<string, unknown>> };
    expect(json.records.map((record) => record.content).sort()).toEqual(["Dana lives in Lisbon.", "Dana moved to Porto."]);
    expect(JSON.stringify(json)).not.toContain("replaced by");
  });

  it("marks nothing for a link from another owner, and nothing in a list without corrections", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-replaced-")); dirs.push(dir);
    const file = path.join(dir, "chat-memory.json");
    const store = new FileMemoryStore(file);
    const lisbon = await store.put({ ...dana, content: "Dana lives in Lisbon." });
    const erin = await store.put({ ...dana, ownerId: "erin", content: "Erin moved to Porto.", metadata: { supersedes: [lisbon.id] } });
    expect(await list(["--store", file, "--owner-id", "dana"])).toBe(`${lisbon.id} user Dana lives in Lisbon.\n`);
    expect(await list(["--store", file, "--owner-id", "erin"])).toBe(`${erin.id} user Erin moved to Porto.\n`);
  });
});
