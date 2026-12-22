// DRAFT / NOT RUN. Place beside packages/core/src/baseline-bash-tools.ts in an authorized remote checkout.
// Compose rank 30 before rank 15. No synthesized errno, filesystem mock, or read-method replacement.
// Source: packages/core/src/file-edit-text.ts:25-45
// Source: packages/core/src/sandbox.ts:1155-1183,1271-1326,6277-6307
// Dependency: internal draft C3-OSS-RANK30-DRAFT/PATCH.diff:54-64
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { readFileEditText } from "./file-edit-text.js";
import { FILE_READ_MAX_BYTES } from "./personal-tools.js";
import { LocalSandbox, type LocalSandboxPolicy } from "./sandbox.js";
import type { JsonObject, ToolExecutionContext } from "./types.js";

const create = (path: string, newString: string): JsonObject => ({ operation: "create", path, newString });
const update = (path: string, oldString: string, newString: string): JsonObject =>
  ({ operation: "update", path, oldString, newString });

function editTool(enabled = true) {
  // A variable keeps this draft type-compatible with the bare pin's options interface.
  const options = { allowNetwork: false, permissionEnforcement: false as const, multiFilePatch: enabled };
  return createBaselineBashTools(options).find((tool) => tool.name === "edit_file")!;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("Expected the native read to reject");
}

async function absent(path: string): Promise<void> {
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
}

async function makeWorkspace(policy: Pick<LocalSandboxPolicy, "antiLeak"> = {}) {
  const parent = await mkdtemp(join(tmpdir(), "rank15-native-"));
  const root = join(parent, "workspace");
  try {
    await mkdir(root);
    await writeFile(join(root, "a.txt"), "a\n", "utf8");
    await writeFile(join(root, "b.txt"), "b\n", "utf8");
    const sandbox = new LocalSandbox({ mode: "local", root, ...policy });
    // These spies only observe calls; all methods still execute the actual LocalSandbox implementation.
    const writes = vi.spyOn(sandbox, "writeFile");
    const byteReads = vi.spyOn(sandbox, "readFileBytes");
    const textReads = vi.spyOn(sandbox, "readFile");
    const context = {
      runId: parent, traceId: parent, sessionId: parent,
      agent: { id: "test", name: "test", instructions: "test", model: "unused", tools: [] }, sandbox
    } as unknown as ToolExecutionContext;
    return {
      parent, root, sandbox, writes, byteReads, textReads, context,
      run: (operations: JsonObject[]) => editTool().execute({ operations }, context),
      read: (path: string) => readFile(join(root, path), "utf8"),
      async close() {
        writes.mockRestore(); byteReads.mockRestore(); textReads.mockRestore();
        await rm(parent, { recursive: true, force: true });
      }
    };
  } catch (error) {
    await rm(parent, { recursive: true, force: true });
    throw error;
  }
}

async function withWorkspace(
  run: (fixture: Awaited<ReturnType<typeof makeWorkspace>>) => Promise<void>,
  policy: Pick<LocalSandboxPolicy, "antiLeak"> = {}
): Promise<void> {
  const fixture = await makeWorkspace(policy);
  try { await run(fixture); } finally { await fixture.close(); }
}

// N09 is not evidence when skipped. Full coverage requires an unprivileged POSIX remote worker
// whose filesystem enforces mode bits; no root/sudo/permission change to the runner is requested.
const cannotExerciseModeBits = process.platform === "win32" ||
  typeof process.getuid !== "function" || process.getuid() === 0;

describe("rank 15 native absence contract, composed after rank 30", () => {
  it("N01 native missing-leaf read carries an own ENOENT through readFileEditText", async () => {
    await withWorkspace(async (f) => {
      await absent(join(f.root, "new.txt"));
      const error = await rejection(readFileEditText(f.sandbox, "new.txt", FILE_READ_MAX_BYTES));
      expect(error).toBeInstanceOf(Error);
      expect(Object.getOwnPropertyDescriptor(error, "code")?.value).toBe("ENOENT");
      expect(f.byteReads).toHaveBeenCalledWith("new.txt", FILE_READ_MAX_BYTES + 1);
      expect(f.textReads).not.toHaveBeenCalled();
      expect(f.writes).not.toHaveBeenCalled();
    });
  });

  it("N02 creates a genuinely absent native file", async () => {
    await withWorkspace(async (f) => {
      await absent(join(f.root, "new.txt"));
      expect(await f.run([create("new.txt", "created\n")])).toEqual({
        ok: true, committed: ["new.txt"], atomic: true
      });
      expect(await f.read("new.txt")).toBe("created\n");
      expect(f.writes).toHaveBeenCalledTimes(1);
      expect(f.writes).toHaveBeenCalledWith("new.txt", "created\n");
      expect(f.textReads).not.toHaveBeenCalled();
    });
  });

  it("N03 updates an existing file and creates a missing file in the same batch", async () => {
    await withWorkspace(async (f) => {
      await absent(join(f.root, "new.txt"));
      expect(await f.run([update("a.txt", "a", "A"), create("new.txt", "new\n")])).toEqual({
        ok: true, committed: ["a.txt", "new.txt"], atomic: true
      });
      expect(await f.read("a.txt")).toBe("A\n");
      expect(await f.read("new.txt")).toBe("new\n");
      expect(f.byteReads.mock.calls.map(([path]) => path)).toEqual(["a.txt", "new.txt"]);
      expect(f.writes.mock.calls).toEqual([["a.txt", "A\n"], ["new.txt", "new\n"]]);
      expect(Math.max(...f.byteReads.mock.invocationCallOrder)).toBeLessThan(f.writes.mock.invocationCallOrder[0]!);
    });
  });

  it("N04 create then update uses the native absence check once and persists the overlay", async () => {
    await withWorkspace(async (f) => {
      expect(await f.run([create("new.txt", "v1\n"), update("new.txt", "v1", "v2")])).toEqual({
        ok: true, committed: ["new.txt"], atomic: true
      });
      expect(await f.read("new.txt")).toBe("v2\n");
      expect(f.byteReads).toHaveBeenCalledTimes(1);
      expect(f.writes).toHaveBeenCalledTimes(1);
      expect(f.writes).toHaveBeenCalledWith("new.txt", "v2\n");
    });
  });

  it("N05 an invalid second existing-file anchor prevents all native writes", async () => {
    await withWorkspace(async (f) => {
      expect(await f.run([update("a.txt", "a", "A"), update("b.txt", "missing", "B")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], failedPath: "b.txt", failedWriteMayHaveChanged: false
      });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
      expect(await f.read("b.txt")).toBe("b\n");
    });
  });

  it("N06 create refuses an existing native file", async () => {
    await withWorkspace(async (f) => {
      expect(await f.run([create("a.txt", "replacement")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], error: "Create target exists"
      });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
    });
  });

  it("N07 an outside-root missing target is a confinement failure, never absence", async () => {
    await withWorkspace(async (f) => {
      // The sibling is also inside this test's disposable parent, never a user-owned path.
      await absent(join(f.parent, "outside.txt"));
      expect(await f.run([update("a.txt", "a", "A"), create("../outside.txt", "not allowed")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], failedPath: "../outside.txt",
        failedWriteMayHaveChanged: false, error: "Sandbox path escapes root: ../outside.txt"
      });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
      await absent(join(f.parent, "outside.txt"));
    });
  });

  it("N08 native read-policy denial is not treated as an absent create target", async () => {
    await withWorkspace(async (f) => {
      await writeFile(join(f.root, "blocked.txt"), "keep\n", "utf8");
      expect(await f.run([update("a.txt", "a", "A"), create("blocked.txt", "replacement")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], failedPath: "blocked.txt",
        failedWriteMayHaveChanged: false, error: expect.stringContaining("forbids read of protected path")
      });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
      expect(await f.read("blocked.txt")).toBe("keep\n");
    }, { antiLeak: { forbiddenPaths: ["blocked.txt"] } });
  });

  it.skipIf(cannotExerciseModeBits)("N09 real filesystem EACCES is not interpreted as absence", async () => {
    await withWorkspace(async (f) => {
      const blocked = join(f.root, "blocked.txt");
      await writeFile(blocked, "keep\n", "utf8");
      try {
        await chmod(blocked, 0o000);
        // This precondition fails, rather than passes falsely, if the worker bypasses mode bits.
        const error = await rejection(readFileEditText(f.sandbox, "blocked.txt", FILE_READ_MAX_BYTES));
        expect(Object.getOwnPropertyDescriptor(error, "code")?.value).toBe("EACCES");
        expect(await f.run([update("a.txt", "a", "A"), create("blocked.txt", "replacement")])).toMatchObject({
          ok: false, phase: "preflight", committed: [], failedPath: "blocked.txt",
          failedWriteMayHaveChanged: false, error: expect.stringContaining("EACCES")
        });
        expect(f.writes).not.toHaveBeenCalled();
        expect(f.textReads).not.toHaveBeenCalled();
        expect(await f.read("a.txt")).toBe("a\n");
      } finally { await chmod(blocked, 0o600); }
      expect(await f.read("blocked.txt")).toBe("keep\n");
    });
  });

  it("N10 a missing native update target never becomes an implicit create", async () => {
    await withWorkspace(async (f) => {
      expect(await f.run([update("a.txt", "a", "A"), update("missing.txt", "old", "new")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], failedPath: "missing.txt", failedWriteMayHaveChanged: false
      });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
      await absent(join(f.root, "missing.txt"));
    });
  });

  it("N11 empty create content remains present in the overlay and cannot be recreated", async () => {
    await withWorkspace(async (f) => {
      expect(await f.run([create("new.txt", ""), create("new.txt", "replacement")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], error: "Create requires an absent file and no oldString"
      });
      expect(f.writes).not.toHaveBeenCalled();
      await absent(join(f.root, "new.txt"));
    });
  });

  it("N12 a native byte-decoding failure cannot admit create or downgrade to text", async () => {
    await withWorkspace(async (f) => {
      const bytes = Buffer.from([0xff]);
      await writeFile(join(f.root, "bad.txt"), bytes);
      expect(await f.run([update("a.txt", "a", "A"), create("bad.txt", "replacement")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], failedPath: "bad.txt"
      });
      expect(f.writes).not.toHaveBeenCalled();
      expect(f.textReads).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
      expect(await readFile(join(f.root, "bad.txt"))).toEqual(bytes);
    });
  });

  it("N13 advertises operations for explicit opt-in", () => {
    expect(editTool().inputSchema.properties).toHaveProperty("operations");
  });

  it("N14 disabled direct execution does not ignore operations and edit the legacy path", async () => {
    await withWorkspace(async (f) => {
      expect(await editTool(false).execute({
        path: "a.txt", oldString: "a", newString: "A", operations: [create("new.txt", "new")]
      }, f.context)).toMatchObject({ ok: false, error: "Multi-file patch is not enabled" });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
      await absent(join(f.root, "new.txt"));
    });
  });

  it("N15 a native write-policy failure rolls back the committed prefix", async () => {
    await withWorkspace(async (f) => {
      expect(await f.run([update("a.txt", "a", "A"), update("b.txt", "b", "B")])).toMatchObject({
        ok: false, phase: "apply", committed: [], attempted: ["a.txt"], failedPath: "b.txt",
        rolledBack: true, rollback: "rolled back", failedWriteMayHaveChanged: false,
        error: expect.stringContaining("rolled back")
      });
      expect(f.writes.mock.calls).toEqual([["a.txt", "A\n"], ["b.txt", "B\n"], ["a.txt", "a\n"]]);
      expect(await f.read("a.txt")).toBe("a\n");
      expect(await f.read("b.txt")).toBe("b\n");
    }, { antiLeak: { readOnlyPaths: ["b.txt"] } });
  });

  it("N16 a write failure on the second file restores the first file", async () => {
    await withWorkspace(async (f) => {
      f.writes
        .mockImplementationOnce(async (path, content) => { await writeFile(join(f.root, path), content, "utf8"); })
        .mockImplementationOnce(async () => { throw new Error("simulated disk failure"); });
      expect(await f.run([update("a.txt", "a", "A"), update("b.txt", "b", "B")])).toMatchObject({
        ok: false, phase: "apply", committed: [], attempted: ["a.txt"], failedPath: "b.txt",
        rolledBack: true, rollback: "rolled back", failedWriteMayHaveChanged: false,
        error: expect.stringContaining("simulated disk failure")
      });
      expect(f.writes.mock.calls).toEqual([["a.txt", "A\n"], ["b.txt", "B\n"], ["a.txt", "a\n"]]);
      expect(await f.read("a.txt")).toBe("a\n");
      expect(await f.read("b.txt")).toBe("b\n");
    });
  });

  it("N16 an outside-root missing target through a directory symlink fails preflight without writes", async () => {
    await withWorkspace(async (f) => {
      // The existing outside directory stays inside this test's disposable parent.
      const outside = join(f.parent, "outside");
      const target = "outside-link/new.txt";
      const before = await readFile(join(f.root, "a.txt"));
      await mkdir(outside);
      await symlink(outside, join(f.root, "outside-link"), "dir");
      await absent(join(outside, "new.txt"));
      expect(await f.run([update("a.txt", "a", "A"), create(target, "not allowed")])).toMatchObject({
        ok: false, phase: "preflight", committed: [], failedPath: target,
        failedWriteMayHaveChanged: false, error: "Sandbox path escapes root through symlink: outside-link/new.txt"
      });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await readFile(join(f.root, "a.txt"))).toEqual(before);
      await absent(join(outside, "new.txt"));
      expect(await readdir(outside)).toEqual([]);
    });
  });

  it("C01 legacy single-file editing remains available with either option value", async () => {
    for (const enabled of [false, true]) {
      await withWorkspace(async (f) => {
        expect(await editTool(enabled).execute({ path: "a.txt", oldString: "a", newString: "A" }, f.context))
          .toMatchObject({ ok: true, replacements: 1, edits: 1 });
        expect(await f.read("a.txt")).toBe("A\n");
      });
    }
  });

  it("C02 an invalid legacy anchor still fails without a write", async () => {
    await withWorkspace(async (f) => {
      expect(await editTool(false).execute({ path: "a.txt", oldString: "absent", newString: "A" }, f.context))
        .toMatchObject({ ok: false });
      expect(f.writes).not.toHaveBeenCalled();
      expect(await f.read("a.txt")).toBe("a\n");
    });
  });

  it("C03 disabled schema does not advertise operations", () => {
    expect(editTool(false).inputSchema.properties).not.toHaveProperty("operations");
  });

  it("C04 native confinement and read-policy errors remain non-ENOENT before adapter dispatch", async () => {
    await withWorkspace(async (f) => {
      for (const [path, message] of [
        ["../outside.txt", "escapes root"], ["blocked.txt", "forbids read of protected path"]
      ] as const) {
        const error = await rejection(readFileEditText(f.sandbox, path, FILE_READ_MAX_BYTES));
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain(message);
        expect(Object.getOwnPropertyDescriptor(error, "code")?.value).not.toBe("ENOENT");
      }
      expect(f.writes).not.toHaveBeenCalled();
      expect(f.textReads).not.toHaveBeenCalled();
    }, { antiLeak: { forbiddenPaths: ["blocked.txt"] } });
  });
});
