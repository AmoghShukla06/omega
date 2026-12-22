import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";

/**
 * `omega memory search` names the ranking in user terms. The raw strategy label (`law focused (auto)`) is
 * jargon on screen; `--json` keeps the strategy fields as they are. Synthetic records only.
 */

let dir: string;
let store: string;

async function run(args: string[]): Promise<string> {
  const chunks: string[] = [];
  await memoryCommand(args, { stdout: { write: (chunk: string) => void chunks.push(chunk) }, stdin: (async function* () {})() });
  return chunks.join("");
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-ranking-words-"));
  store = path.join(dir, "memory.json");
  await run(["put", "--store", store, "--scope", "workspace", "--workspace-id", "acme", "--importance", "0.8", "--content", "Deploys need the staging smoke test first.", "--json"]);
  await run(["put", "--store", store, "--scope", "workspace", "--workspace-id", "acme", "--importance", "0.8", "--content", "Every deploy is announced in the releases channel.", "--json"]);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("memory search names its ranking in user terms", () => {
  it("an automatic ranking reads as a question shape, with no raw strategy label", async () => {
    const text = await run(["search", "--store", store, "--query", "staging smoke", "--workspace-id", "acme"]);
    const [first] = text.split("\n");

    expect(first).toBe("Ranked as a single-answer question (picked from the query's wording)");
    expect(text).not.toMatch(/^law /m);
    expect(text).not.toContain("(auto)");
    expect(text).toContain("mem");
  });

  it("a pinned ranking names the flag that set it", async () => {
    const text = await run(["search", "--store", store, "--query", "deploy", "--workspace-id", "acme", "--strategy", "aggregate"]);

    expect(text.split("\n")[0]).toBe("Ranked as a question over several items (set by --strategy aggregate)");
    expect(text).not.toContain("(pinned)");
  });

  it("--strategy off prints no ranking line", async () => {
    const text = await run(["search", "--store", store, "--query", "staging smoke", "--workspace-id", "acme", "--strategy", "off"]);

    expect(text).not.toContain("Ranked as");
    expect(text).not.toMatch(/^law /m);
  });

  it("--json keeps the strategy fields", async () => {
    const json = JSON.parse(await run(["search", "--store", store, "--query", "staging smoke", "--workspace-id", "acme", "--json"])) as {
      results: { strategy?: { strategy: string; selection: string; matched: string[] } }[];
    };

    expect(json.results[0]?.strategy).toMatchObject({ strategy: "focused", selection: "auto" });
  });
});
