import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function runMemory(
  args: string[],
): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await memoryCommand(args, {
    stdout: {
      write: (chunk: string) => {
        stdout += chunk;
      },
    },
    stderr: {
      write: (chunk: string) => {
        stderr += chunk;
      },
    },
    stdin: (async function* () {})(),
  });
  return { code, stdout, stderr };
}

describe("omega memory put deduplication output", () => {
  it("prints stored on first put and already stored on deduplicated put", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mem-put-dedup-"));
    dirs.push(dir);
    const storePath = path.join(dir, "memory.json");
    const baseArgs = [
      "put",
      "--store",
      storePath,
      "--scope",
      "workspace",
      "--workspace-id",
      "ws_dedup",
      "--content",
      "Release requires passing unit tests.",
      "--importance",
      "0.8",
    ];

    const first = await runMemory(baseArgs);
    expect(first.code).toBe(0);
    expect(first.stdout).toMatch(/^memory mem_\S+ stored \(workspace\)/u);
    expect(first.stdout).not.toContain("already stored");
    const firstId = first.stdout.split(" ")[1]!;

    const second = await runMemory(baseArgs);
    expect(second.code).toBe(0);
    expect(second.stdout).toMatch(
      new RegExp(`^memory ${firstId} already stored \\(workspace\\)`, "u"),
    );

    const secondJson = await runMemory([...baseArgs, "--json"]);
    expect(secondJson.code).toBe(0);
    const parsedDup = JSON.parse(secondJson.stdout) as {
      record: { id: string };
      deduplicated?: boolean;
    };
    expect(parsedDup.record.id).toBe(firstId);
    expect(parsedDup.deduplicated).toBe(true);

    const allowedDup = await runMemory([...baseArgs, "--allow-duplicate"]);
    expect(allowedDup.code).toBe(0);
    expect(allowedDup.stdout).toMatch(/^memory mem_\S+ stored \(workspace\)/u);
    expect(allowedDup.stdout).not.toContain("already stored");
    const allowedId = allowedDup.stdout.split(" ")[1]!;
    expect(allowedId).not.toBe(firstId);
  });

  it("keeps --json contract clean without deduplicated flag on fresh put", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-mem-put-json-"));
    dirs.push(dir);
    const storePath = path.join(dir, "memory.json");

    const fresh = await runMemory([
      "put",
      "--store",
      storePath,
      "--scope",
      "workspace",
      "--workspace-id",
      "ws_fresh",
      "--content",
      "Fresh fact only once.",
      "--importance",
      "0.6",
      "--json",
    ]);
    expect(fresh.code).toBe(0);
    const parsed = JSON.parse(fresh.stdout) as {
      store: string;
      record: { id: string };
      deduplicated?: boolean;
    };
    expect(parsed.store).toBe(storePath);
    expect(parsed.record.id).toMatch(/^mem_/u);
    expect(parsed.deduplicated).toBeUndefined();
  });
});
