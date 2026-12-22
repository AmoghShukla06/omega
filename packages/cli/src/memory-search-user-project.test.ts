import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { memoryCommand, type MemoryCommandIo } from "./memory-command.js";

// (walk-lead QC l4kl3, frozen steps 8 and 2). Frozen 8: after an erase, `omega memory search` printed a blank line
// where it found nothing; it prints one line naming the selection and the store, and --json is the empty list. Frozen 2:
// `omega memory search` and `omega memory list` take chat's names, `--user <id>` (an alias of --owner-id) and
// `--project <id>` (an alias of --workspace-id); one field given two different values is refused, like erase.
// Evidence class: deterministic fixtures through the public CLI entry (memoryCommand) on a FileMemoryStore. Synthetic data only.

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function run(
  args: readonly string[],
): Promise<{ readonly code: number; readonly stdout: string; readonly stderr: string }> {
  const out: string[] = [],
    err: string[] = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    err.push(String(chunk));
    return true;
  });
  const io: MemoryCommandIo = {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stdin: (async function* () {})(),
  };
  const code = await memoryCommand([...args], io);
  vi.restoreAllMocks();
  return { code, stdout: out.join(""), stderr: err.join("") };
}

async function fixture(): Promise<{ readonly file: string; readonly id: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-search-"));
  dirs.push(dir);
  const file = path.join(dir, "chat-memory.json");
  const record = await new FileMemoryStore(file).put({
    scope: "user",
    ownerId: "lee",
    workspaceId: "acme",
    content: "Lee's manager is Ravi ZZ1160",
    tags: ["user-fact"],
    importance: 0.9,
    metadata: {},
  });
  return { file, id: record.id };
}

describe("frozen 8: omega memory search says `0 results` on an empty result", () => {
  it("an empty search prints `0 results (<selection>) in <store>`; --json is the empty list", {
    timeout: 60_000,
  }, async () => {
    const { file } = await fixture();
    const empty = await run([
      "search",
      "--query",
      "manager",
      "--store",
      file,
      "--owner-id",
      "dana",
      "--workspace-id",
      "acme",
    ]);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe("0 results (owner dana, workspace acme) in chat-memory.json\n");
    const json = JSON.parse(
      (
        await run([
          "search",
          "--query",
          "manager",
          "--store",
          file,
          "--owner-id",
          "dana",
          "--workspace-id",
          "acme",
          "--json",
        ])
      ).stdout,
    ) as { count: number; results: unknown[] };
    expect({ count: json.count, results: json.results }).toEqual({ count: 0, results: [] });
  });

  it("an empty store with no tenant flag prints `0 results in <store>`", {
    timeout: 60_000,
  }, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ref1160-search-"));
    dirs.push(dir);
    const empty = await run([
      "search",
      "--query",
      "manager",
      "--store",
      path.join(dir, "chat-memory.json"),
    ]);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toBe("0 results in chat-memory.json\n");
  });
});

describe("frozen 2: omega memory search and list take --user and --project", () => {
  it("search --user lee --project acme finds what --owner-id lee --workspace-id acme finds", {
    timeout: 60_000,
  }, async () => {
    const { file, id } = await fixture();
    const alias = await run([
      "search",
      "--query",
      "manager",
      "--store",
      file,
      "--scope",
      "user",
      "--user",
      "lee",
      "--project",
      "acme",
    ]);
    const long = await run([
      "search",
      "--query",
      "manager",
      "--store",
      file,
      "--scope",
      "user",
      "--owner-id",
      "lee",
      "--workspace-id",
      "acme",
    ]);
    expect(alias.code).toBe(0);
    expect(alias.stdout).toContain(id);
    expect(alias.stdout).toBe(long.stdout);
    const other = await run([
      "search",
      "--query",
      "manager",
      "--store",
      file,
      "--scope",
      "user",
      "--user",
      "dana",
      "--project",
      "acme",
    ]);
    expect(other.stdout).toBe(
      "0 results (owner dana, workspace acme, scope user) in chat-memory.json\n",
    );
  });

  it("list --user lee --project acme lists what --owner-id lee --workspace-id acme lists", {
    timeout: 60_000,
  }, async () => {
    const { file, id } = await fixture();
    const alias = await run(["list", "--store", file, "--user", "lee", "--project", "acme"]);
    expect(alias.code).toBe(0);
    expect(alias.stdout).toBe(`${id} user Lee's manager is Ravi ZZ1160\n`);
    expect(alias.stdout).toBe(
      (await run(["list", "--store", file, "--owner-id", "lee", "--workspace-id", "acme"])).stdout,
    );
    expect((await run(["list", "--store", file, "--user", "dana"])).stdout).toBe(
      "0 records (owner dana) in chat-memory.json\n",
    );
  });

  it.each([
    ["list", ["--user", "lee", "--owner-id", "dana"], "--user / --owner-id / --user-id"],
    ["list", ["--user-id", "lee", "--user", "dana"], "--user / --owner-id / --user-id"],
    ["list", ["--project", "acme", "--workspace-id", "beta"], "--project / --workspace-id"],
    [
      "search",
      ["--query", "manager", "--user", "lee", "--owner-id", "dana"],
      "--user / --owner-id / --user-id",
    ],
    [
      "search",
      ["--query", "manager", "--project", "acme", "--workspace-id", "beta"],
      "--project / --workspace-id",
    ],
  ] as const)(
    "%s %j: two different values for one field are refused (exit 2, MEMORY_ code, Next line)",
    { timeout: 60_000 },
    async (command, flags, field) => {
      const { file } = await fixture();
      const human = await run([command, "--store", file, ...flags]);
      expect(human.code).toBe(2);
      expect(human.stdout).toBe("");
      expect(human.stderr).toBe(
        `${field} is given 2 different values. Nothing was read.\nNext: Give each selector once, such as --user <id> --project <id>.\n`,
      );
      const json = await run([command, "--store", file, ...flags, "--json"]);
      expect(json.code).toBe(2);
      expect(JSON.parse(json.stdout)).toEqual({
        refusal: {
          kind: "input",
          code: "MEMORY_SELECTOR_CONFLICT",
          cause: `${field} is given 2 different values. Nothing was read.`,
          next: "Give each selector once, such as --user <id> --project <id>.",
          docs: "https://docs.futureagi.com/docs/omega/memory/cli-options",
          retryable: false,
        },
      });
    },
  );

  it("the same value given twice under two names is read once", { timeout: 60_000 }, async () => {
    const { file, id } = await fixture();
    const twice = await run([
      "list",
      "--store",
      file,
      "--user",
      "lee",
      "--owner-id",
      "lee",
      "--project",
      "acme",
      "--workspace-id",
      "acme",
    ]);
    expect(twice.code).toBe(0);
    expect(twice.stdout).toBe(`${id} user Lee's manager is Ravi ZZ1160\n`);
  });

  it("omega memory --help shows --user and --project on the list and search rows", async () => {
    const help = (await run(["--help"])).stdout.split("\n");
    expect(help.find((line) => line.startsWith("  omega memory list "))).toContain(
      "[--user id] [--project id]",
    );
    expect(help.find((line) => line.startsWith("  omega memory search "))).toContain(
      "[--user id] [--project id]",
    );
  });
});

describe("frozen 2: --user and --project under --tenancy multi-tenant", () => {
  it("the tenancy gate reads --user and --project as the tenant flags they name", {
    timeout: 60_000,
  }, async () => {
    const { file } = await fixture();
    await expect(
      run([
        "list",
        "--store",
        file,
        "--tenancy",
        "multi-tenant",
        "--user",
        "lee",
        "--owner-id",
        "dana",
        "--org-id",
        "acme",
      ]),
    ).rejects.toThrow(/two different owner ids \(lee, dana\)/u);
    await expect(
      run([
        "search",
        "--query",
        "manager",
        "--store",
        file,
        "--tenancy",
        "multi-tenant",
        "--project",
        "acme",
      ]),
    ).rejects.toThrow(/name a workspace but no --org-id/u);
  });
});
