import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileDurableRunStore, type AgentSpec } from "@omega/core";
import { FileMemoryStore } from "@omega/memory";
import { afterEach, describe, expect, it } from "vitest";
import { memoryCommand } from "./memory-command.js";
import { runsCommand } from "./runs-command.js";
import { shortRunId } from "./runs-list-table.js";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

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

async function runRuns(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const code = await runsCommand(args, {
    stdout: (chunk: string) => {
      stdout += chunk;
    },
    stderr: (chunk: string) => {
      stderr += chunk;
    },
  });
  return { code, stdout, stderr };
}

describe("short-ID resolution for memory blocks and runs, and link endpoint validation", () => {
  it("resolves printed short block IDs on block attach and detach", async () => {
    const dir = await makeTempDir("omega-mem-short-id-");
    const storePath = path.join(dir, "memory.json");

    const created = await runMemory([
      "block",
      "create",
      "--store",
      storePath,
      "--label",
      "core",
      "--content",
      "keep answers concise",
      "--scope",
      "workspace",
    ]);
    expect(created.code).toBe(0);
    const match = created.stdout.match(/^block (memblock_[0-9a-f]{8}) created/u);
    expect(match).not.toBeNull();
    const shortId = match![1]!;
    const bareHex = shortId.slice("memblock_".length);

    const attached = await runMemory([
      "block",
      "attach",
      shortId,
      "--agent-id",
      "agent-a",
      "--store",
      storePath,
      "--json",
    ]);
    expect(attached.code).toBe(0);
    expect(JSON.parse(attached.stdout).block.agentIds).toContain("agent-a");

    const attachedByHex = await runMemory([
      "block",
      "attach",
      bareHex,
      "--agent-id",
      "agent-b",
      "--store",
      storePath,
      "--json",
    ]);
    expect(attachedByHex.code).toBe(0);
    expect(JSON.parse(attachedByHex.stdout).block.agentIds).toEqual(
      expect.arrayContaining(["agent-a", "agent-b"]),
    );

    const detached = await runMemory([
      "block",
      "detach",
      shortId,
      "--agent-id",
      "agent-a",
      "--store",
      storePath,
      "--json",
    ]);
    expect(detached.code).toBe(0);
    expect(JSON.parse(detached.stdout).block.agentIds).toEqual(["agent-b"]);
  });

  it("fails clearly on ambiguous or unknown short block IDs", async () => {
    const dir = await makeTempDir("omega-mem-short-ambig-");
    const storePath = path.join(dir, "memory.json");
    const store = new FileMemoryStore(storePath);
    const now = "2026-06-01T00:00:00.000Z";
    await store.importPortableState({
      records: [],
      blocks: [
        {
          id: "memblock_deadbeef-1111-4000-8000-000000000001",
          label: "one",
          content: "first",
          scope: "workspace",
          tags: [],
          readOnly: false,
          agentIds: [],
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: "memblock_deadbeef-2222-4000-8000-000000000002",
          label: "two",
          content: "second",
          scope: "workspace",
          tags: [],
          readOnly: false,
          agentIds: [],
          version: 1,
          createdAt: now,
          updatedAt: now,
        },
      ],
      links: [],
      operations: [],
    });

    await expect(
      runMemory([
        "block",
        "attach",
        "memblock_deadbeef",
        "--agent-id",
        "agent-a",
        "--store",
        storePath,
      ]),
    ).rejects.toThrow(/ambiguous/i);

    await expect(
      runMemory([
        "block",
        "detach",
        "memblock_deadbeef",
        "--agent-id",
        "agent-a",
        "--store",
        storePath,
      ]),
    ).rejects.toThrow(/ambiguous/i);

    await expect(
      runMemory([
        "block",
        "attach",
        "memblock_00000000",
        "--agent-id",
        "agent-a",
        "--store",
        storePath,
      ]),
    ).rejects.toThrow(/unknown memory block/i);
  });

  it("resolves printed 8-char short run IDs on omega runs get, pause, resume, cancel and rejects ambiguous or missing IDs", async () => {
    const dir = await makeTempDir("omega-runs-short-id-");
    const runStorePath = path.join(dir, "runs.json");
    const store = new FileDurableRunStore(runStorePath);
    const agent: AgentSpec = { id: "desk", name: "Desk", instructions: "Answer.", model: "echo" };

    const created = await store.create({
      agent,
      status: "queued",
      input: { input: "hello" },
    });
    const uniqueId = created.id;
    const uniqueShort = shortRunId(uniqueId);
    expect(uniqueShort).toHaveLength(8);
    expect(uniqueShort).not.toBe(uniqueId);

    const listed = await runRuns(["list", "--run-store", runStorePath]);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain(uniqueShort);

    const got = await runRuns(["get", uniqueShort, "--run-store", runStorePath, "--json"]);
    expect(got.code).toBe(0);
    expect(JSON.parse(got.stdout).run.id).toBe(uniqueId);

    const paused = await runRuns(["pause", uniqueShort, "--run-store", runStorePath, "--json"]);
    expect(paused.code).toBe(0);
    expect(JSON.parse(paused.stdout).run).toMatchObject({ id: uniqueId, status: "paused" });

    const resumed = await runRuns(["resume", uniqueShort, "--run-store", runStorePath, "--json"]);
    expect(resumed.code).toBe(0);
    expect(JSON.parse(resumed.stdout).run).toMatchObject({ id: uniqueId, status: "queued" });

    const cancelled = await runRuns(["cancel", uniqueShort, "--run-store", runStorePath, "--json"]);
    expect(cancelled.code).toBe(0);
    expect(JSON.parse(cancelled.stdout).run).toMatchObject({ id: uniqueId, status: "cancelled" });

    const missing = await runRuns(["get", "ffffffff", "--run-store", runStorePath]);
    expect(missing.code).toBe(1);
    expect(missing.stdout).toContain("No durable run ffffffff");

    // Seed two runs sharing the exact same 8-char shortRunId prefix to test ambiguity refusal.
    const ambigStorePath = path.join(dir, "runs-ambig.json");
    const dupA = "durable_run_cafebabe-1111-4000-8000-000000000001";
    const dupB = "durable_run_cafebabe-2222-4000-8000-000000000002";
    await writeFile(
      ambigStorePath,
      JSON.stringify(
        [
          { ...created, id: dupA },
          { ...created, id: dupB },
        ],
        null,
        2,
      ),
    );

    const ambiguous = await runRuns(["get", "cafebabe", "--run-store", ambigStorePath]);
    expect(ambiguous.code).toBe(1);
    expect(ambiguous.stdout).toMatch(/ambiguous/i);
    expect(ambiguous.stdout).toContain(dupA);
    expect(ambiguous.stdout).toContain(dupB);
  });

  it("rejects unknown source or target IDs on omega memory link create and allows existing record/block IDs", async () => {
    const dir = await makeTempDir("omega-mem-link-check-");
    const storePath = path.join(dir, "memory.json");

    const putOut = await runMemory([
      "put",
      "--store",
      storePath,
      "--content",
      "release checklist item",
      "--importance",
      "0.7",
      "--json",
    ]);
    expect(putOut.code).toBe(0);
    const recordId = JSON.parse(putOut.stdout).record.id as string;

    const blockOut = await runMemory([
      "block",
      "create",
      "--store",
      storePath,
      "--label",
      "checklist",
      "--content",
      "checklist block",
      "--scope",
      "workspace",
      "--json",
    ]);
    expect(blockOut.code).toBe(0);
    const blockId = JSON.parse(blockOut.stdout).block.id as string;
    const blockShortId = blockId.split("-")[0]!;

    await expect(
      runMemory([
        "link",
        "create",
        "--store",
        storePath,
        "--source-id",
        "mem_missing_source",
        "--target-id",
        recordId,
        "--kind",
        "updates",
      ]),
    ).rejects.toThrow(/source not found/i);

    await expect(
      runMemory([
        "link",
        "create",
        "--store",
        storePath,
        "--source-id",
        recordId,
        "--target-id",
        "mem_missing_target",
        "--kind",
        "updates",
      ]),
    ).rejects.toThrow(/target not found/i);

    await expect(
      runMemory([
        "link",
        "create",
        "--store",
        storePath,
        "--source-id",
        "mem_missing_a",
        "--target-id",
        "mem_missing_b",
        "--kind",
        "updates",
      ]),
    ).rejects.toThrow(/not found/i);

    expect(await new FileMemoryStore(storePath).listLinks()).toHaveLength(0);

    const created = await runMemory([
      "link",
      "create",
      "--store",
      storePath,
      "--source-id",
      recordId,
      "--target-id",
      blockShortId,
      "--kind",
      "supports",
      "--json",
    ]);
    expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout).link).toMatchObject({
      sourceId: recordId,
      targetId: blockId,
      kind: "supports",
    });
  });
});
