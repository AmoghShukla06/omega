import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ReadRootSandbox } from "./read-root-sandbox.js";

describe("read-root sandbox", () => {
  it("honors extra read roots dynamically for read and list operations only", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "omega-read-roots-"));
    const primaryRoot = path.join(temp, "workspace");
    const extraRoot = path.join(temp, "shared");
    await mkdir(primaryRoot, { recursive: true });
    await mkdir(extraRoot, { recursive: true });
    await writeFile(path.join(primaryRoot, "workspace.txt"), "primary", "utf8");
    await writeFile(path.join(extraRoot, "shared.txt"), "extra", "utf8");

    const extraReadDirs: string[] = [];
    const sandbox = new ReadRootSandbox({
      primaryRoot,
      getExtraReadDirs: () => extraReadDirs
    });
    const extraFile = path.join(extraRoot, "shared.txt");

    await expect(sandbox.readFile("workspace.txt")).resolves.toBe("primary");
    await expect(sandbox.readFile(extraFile)).rejects.toThrow("escapes root");

    extraReadDirs.push(extraRoot);

    await expect(sandbox.readFile(extraFile)).resolves.toBe("extra");
    await expect(sandbox.readFile(path.relative(primaryRoot, extraFile))).resolves.toBe("extra");
    // file_read/file_list PREFER the byte/entry fast-paths when the sandbox offers them
    // (core dca0ef79) — these must honor extra read roots exactly like readFile/listFiles.
    await sandbox.readFileBytes(extraFile).then((bytes) => expect(Buffer.from(bytes).toString("utf8")).toBe("extra"));
    await sandbox.readFileBytes(extraFile, 2).then((bytes) => expect(Buffer.from(bytes).toString("utf8")).toBe("ex"));
    await expect(sandbox.listEntries(extraRoot)).resolves.toMatchObject([
      { name: "shared.txt", kind: "file", size: 5 }
    ]);
    await expect(sandbox.listEntries(extraRoot, { maxFileMetadataEntries: 0 })).resolves.toEqual([
      { name: "shared.txt", kind: "file" }
    ]);
    await expect(sandbox.listEntriesBounded(extraRoot, {
      maxEntries: 1,
      maxFileMetadataEntries: 1,
      deadlineAtMs: Date.now() + 5_000
    })).resolves.toMatchObject({
      complete: true,
      truncated: false,
      totalEntries: 1,
      entries: [{ name: "shared.txt", kind: "file", size: 5 }]
    });
    await expect(sandbox.listFiles(extraRoot)).resolves.toEqual(["shared.txt"]);
    await expect(sandbox.writeFile(extraFile, "mutated")).rejects.toThrow("escapes root");
    await expect(sandbox.deleteFile(extraFile)).rejects.toThrow("escapes root");
    await expect(sandbox.run({ command: process.execPath, args: ["-e", ""], cwd: extraRoot })).rejects.toThrow("escapes root");
  });

  it("honors explicit writable repository roots without widening read-only roots", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "omega-writable-roots-"));
    const primaryRoot = path.join(temp, "workspace");
    const writableRoot = path.join(temp, "backend");
    const readOnlyRoot = path.join(temp, "docs");
    await mkdir(primaryRoot, { recursive: true });
    await mkdir(writableRoot, { recursive: true });
    await mkdir(readOnlyRoot, { recursive: true });
    await writeFile(path.join(writableRoot, "server.ts"), "before", "utf8");
    await writeFile(path.join(readOnlyRoot, "guide.md"), "docs", "utf8");

    const sandbox = new ReadRootSandbox({
      primaryRoot,
      getExtraReadDirs: () => [readOnlyRoot],
      getExtraWritableDirs: () => [writableRoot]
    });

    await expect(sandbox.readFile(path.join(readOnlyRoot, "guide.md"))).resolves.toBe("docs");
    await expect(sandbox.writeFile(path.join(writableRoot, "server.ts"), "after")).resolves.toBeUndefined();
    await expect(sandbox.readFile(path.join(writableRoot, "server.ts"))).resolves.toBe("after");
    await expect(sandbox.writeFile(path.join(readOnlyRoot, "guide.md"), "mutated")).rejects.toThrow("escapes root");
    await expect(sandbox.deleteFile(path.join(writableRoot, "server.ts"))).resolves.toBeUndefined();
  });

  it("resolves relative extra read roots against the primary workspace", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "omega-read-roots-relative-"));
    const primaryRoot = path.join(temp, "workspace");
    const extraRoot = path.join(temp, "shared");
    await mkdir(primaryRoot, { recursive: true });
    await mkdir(extraRoot, { recursive: true });
    await writeFile(path.join(extraRoot, "shared.txt"), "extra", "utf8");

    const sandbox = new ReadRootSandbox({
      primaryRoot,
      getExtraReadDirs: () => ["../shared"]
    });

    await expect(sandbox.readFile("../shared/shared.txt")).resolves.toBe("extra");
    await expect(sandbox.listFiles("../shared")).resolves.toEqual(["shared.txt"]);
  });

  it("preserves forbidden-path anti-leak rules in extra read roots", async () => {
    const temp = await mkdtemp(path.join(os.tmpdir(), "omega-read-roots-leak-"));
    const primaryRoot = path.join(temp, "workspace");
    const extraRoot = path.join(temp, "shared");
    await mkdir(primaryRoot, { recursive: true });
    await mkdir(path.join(extraRoot, ".git"), { recursive: true });
    await mkdir(path.join(extraRoot, ".ssh"), { recursive: true });
    await mkdir(path.join(extraRoot, "secrets"), { recursive: true });
    await mkdir(path.join(extraRoot, ".omega"), { recursive: true });
    await writeFile(path.join(extraRoot, ".env"), "ENV_SECRET", "utf8");
    await writeFile(path.join(extraRoot, ".git", "config"), "GIT_SECRET", "utf8");
    await writeFile(path.join(extraRoot, ".ssh", "id_rsa"), "SSH_SECRET", "utf8");
    await writeFile(path.join(extraRoot, "secrets", "token"), "TOKEN_SECRET", "utf8");
    await writeFile(path.join(extraRoot, ".omega", "state.json"), "OMEGA_SECRET", "utf8");
    await writeFile(path.join(extraRoot, "public.txt"), "ok", "utf8");

    const sandbox = new ReadRootSandbox({
      primaryRoot,
      getExtraReadDirs: () => [extraRoot]
    });

    await expect(sandbox.readFile(path.join(extraRoot, "public.txt"))).resolves.toBe("ok");
    await expect(sandbox.readFile(path.join(extraRoot, ".env"))).rejects.toThrow(/anti-leak|forbid/i);
    await expect(sandbox.readFile(path.join(extraRoot, ".git", "config"))).rejects.toThrow(/anti-leak|forbid/i);
    await expect(sandbox.readFile(path.join(extraRoot, ".ssh", "id_rsa"))).rejects.toThrow(/anti-leak|forbid/i);
    await expect(sandbox.readFile(path.join(extraRoot, "secrets", "token"))).rejects.toThrow(/anti-leak|forbid/i);
    await expect(sandbox.readFile(path.join(extraRoot, ".omega", "state.json"))).rejects.toThrow(/anti-leak|forbid/i);
    await expect(sandbox.listFiles(path.join(extraRoot, ".git"))).rejects.toThrow(/anti-leak|forbid/i);
  });
});
