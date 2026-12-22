import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

// A new user in a new folder stores a fact with a plain `memory put` and reads it back with a plain `memory search`.
// The put takes the folder's name as its workspace, so the search in the same folder must read that workspace too,
// and both say which workspace they used.

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function folder(name: string): Promise<{ cwd: string; store: string }> {
  const root = await mkdtemp(path.join(tmpdir(), "memory-folder-"));
  dirs.push(root);
  const cwd = path.join(root, name);
  await mkdir(cwd);
  return { cwd, store: path.join(root, "memory.json") };
}

async function run(cwd: string, args: string[]): Promise<{ code: number | void; out: string }> {
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  let out = "";
  const code = await memoryCommand(args, {
    stdout: { write: (chunk: string) => void (out += chunk) },
    stdin: (async function* () {})(),
  });
  vi.restoreAllMocks();
  return { code, out };
}

describe("plain memory put then plain memory search in one folder", () => {
  it("finds the record, and put and search name the folder's workspace", async () => {
    const { cwd, store } = await folder("mem");
    const put = await run(cwd, [
      "put",
      "--store",
      store,
      "--content",
      "Customer Acme prefers email contact on weekdays",
      "--importance",
      "0.8",
    ]);
    expect(put.out).toMatch(/^memory mem_\S+ stored \(workspace\) /u);
    expect(put.out).toContain(
      "workspace mem (this folder's name); read it back elsewhere with --workspace-id mem",
    );

    const search = await run(cwd, ["search", "--store", store, "--query", "Acme contact"]);
    expect(search.code ?? 0).toBe(0);
    expect(search.out.split("\n")[0]).toBe(
      "searched workspace mem (this folder's name); --workspace-id picks another",
    );
    expect(search.out).toContain("Customer Acme prefers email contact on weekdays");

    const json = JSON.parse(
      (await run(cwd, ["search", "--store", store, "--query", "Acme contact", "--json"])).out,
    );
    expect(json.inferredWorkspaceId).toBe("mem");
    expect(json.count).toBe(1);
  });

  it("a put that names its workspace prints no folder line", async () => {
    const { cwd, store } = await folder("mem");
    const put = await run(cwd, [
      "put",
      "--store",
      store,
      "--content",
      "Deploys need the staging smoke test first.",
      "--importance",
      "0.8",
      "--workspace-id",
      "acme",
    ]);
    expect(put.out).not.toContain("this folder's name");
  });

  it("in another folder, a search naming no tenant is still refused and names the flag", async () => {
    const first = await folder("mem");
    await run(first.cwd, [
      "put",
      "--store",
      first.store,
      "--content",
      "Customer Acme prefers email contact on weekdays",
      "--importance",
      "0.8",
    ]);
    const other = path.join(path.dirname(first.cwd), "elsewhere");
    await mkdir(other);
    const refused = await run(other, [
      "search",
      "--store",
      first.store,
      "--query",
      "Acme contact",
      "--json",
    ]);
    expect(refused.code).toBe(1);
    const payload = JSON.parse(refused.out) as {
      ok: boolean;
      error: { code: string; remedies: string[] };
    };
    expect(payload.ok).toBe(false);
    expect(payload.error.code).toBe("memory-scope-tenant-unnamed");
    expect(payload.error.remedies).toContain("--workspace-id mem");
  });
});
