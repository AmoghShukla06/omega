/**
 * file_write's read of the old file, on each kind of sandbox: how a failed read is classified, and how many reads,
 * refusals and ledger entries one write costs. Each test runs the real file_write tool on a real sandbox.
 */
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryOmegaAuditLogStore } from "./audit-log-store.js";
import { createManagedRuntimeSandbox } from "./harness-os/managed/agent-loop/sandbox-adapter.js";
import type { ManagedTaskExecutionContext } from "./harness-os/managed/types.js";
import { capabilitySet, createSyscallSandboxBroker, createSyscallTable } from "./harness-os/syscall/index.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { sha256Hex } from "./file-write-replaced.js";
import { createCorePersonalTools } from "./personal-tools.js";
import { LocalSandbox, createSandbox, createSandboxAntiLeakViolationCollector } from "./sandbox.js";
import { registerRemoteSandboxProvider } from "./sandbox-remote.js";
import type { JsonObject, Sandbox, ToolExecutionContext } from "./types.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-file-write-replaced-"));
  roots.push(root);
  return root;
}

const fileWrite = createCorePersonalTools().find((tool) => tool.name === "file_write")!;
const write = async (sandbox: Sandbox, file: string, content: string) =>
  (await fileWrite.execute({ path: file, content }, { sandbox } as ToolExecutionContext)) as JsonObject;
const CONTENT = "replacement\n";

/** A LocalSandbox that records the path of every file read, text or bytes. */
class ReadRecordingSandbox extends LocalSandbox {
  readonly reads: string[] = [];
  override async readFile(filePath: string): Promise<string> {
    this.reads.push(filePath);
    return super.readFile(filePath);
  }
  override async readFileBytes(filePath: string, maxBytes?: number): Promise<Uint8Array> {
    this.reads.push(filePath);
    return super.readFileBytes(filePath, maxBytes);
  }
}

/**
 * A sandbox that reads only text, with `cat`, as bench's Terminal-Bench Docker sandboxes do, and fails a read with
 * the same message they do: cat's stderr, which carries no error code. Records each path it reads.
 */
function catSandbox(root: string): Sandbox & { readonly reads: string[] } {
  const reads: string[] = [];
  return {
    mode: "local",
    reads,
    async run() {
      throw new Error("This test sandbox runs no commands.");
    },
    async readFile(file) {
      reads.push(file);
      const result = spawnSync("cat", [path.join(root, file)], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(`Docker read failed for ${file}: ${result.stderr}`);
      return result.stdout;
    },
    async writeFile(file, content) {
      await writeFile(path.join(root, file), content);
    },
    async listFiles(dir) {
      return readdir(path.join(root, dir));
    }
  };
}

describe("file_write's read of the old file", () => {
  it("a read the anti-leak policy refuses is not tried again: one read and one write refusal per write", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "secret.txt"), "the answer\n");
    const collector = createSandboxAntiLeakViolationCollector();
    const sandbox = new LocalSandbox({
      mode: "local",
      root,
      antiLeak: { forbiddenPaths: ["secret.txt", "absent.txt"], onViolation: collector.onViolation }
    });

    // The write is refused too, whether or not the file is there.
    await expect(write(sandbox, "secret.txt", CONTENT)).rejects.toThrow("forbids write");
    await expect(write(sandbox, "absent.txt", CONTENT)).rejects.toThrow("forbids write");
    const violations = collector.violations.map((violation) => `${violation.operation} ${violation.rule} ${violation.requested}`);
    expect(violations).toEqual([
      "read forbidden-path secret.txt",
      "write forbidden-path secret.txt",
      "read forbidden-path absent.txt",
      "write forbidden-path absent.txt"
    ]);
    expect(await readFile(path.join(root, "secret.txt"), "utf8")).toBe("the answer\n");
  });

  it("a path that escapes the root through a symlink is read once", async () => {
    const root = await fixture();
    const outside = await fixture();
    await writeFile(path.join(outside, "target.txt"), "outside the root\n");
    await symlink(path.join(outside, "target.txt"), path.join(root, "link.txt"));
    const sandbox = new ReadRecordingSandbox(root);

    await expect(write(sandbox, "link.txt", CONTENT)).rejects.toThrow("escapes root");
    expect(sandbox.reads).toEqual(["link.txt"]);
    expect(await readFile(path.join(outside, "target.txt"), "utf8")).toBe("outside the root\n");
  });

  it("a read the syscall broker denies is not tried again: one denial in the ledger, then the write", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "notes.md"), "existing notes\n");
    const auditLog = new InMemoryOmegaAuditLogStore();
    // Write without read: the broker denies the read before the write and allows the write.
    const table = createSyscallTable({
      policy: { roles: [], defaultDecision: "deny" },
      auditLog,
      grantsFor: () => capabilitySet([{ surface: "workspace", grants: ["write"] }]),
      nowIso: () => "2026-10-19T00:00:00.000Z"
    });
    const context = {
      workspace: { id: "file-write-workspace", rootDir: root },
      sandbox: { kind: "local" }
    } as unknown as ManagedTaskExecutionContext;
    const broker = createSyscallSandboxBroker(table, { id: "agent:writer", roles: [] });
    const sandbox = createManagedRuntimeSandbox(context, { broker });

    const result = await write(sandbox, "notes.md", CONTENT);
    // A refused read shows nothing about the file, so the result claims nothing about it.
    expect(result).not.toHaveProperty("replaced");
    const ledger = (await auditLog.list()).sort((left, right) => (left.entryId < right.entryId ? -1 : 1));
    expect(ledger.map((entry) => `${entry.authorization.decision} ${entry.authorization.resourceId}`)).toEqual([
      "deny fs-read:notes.md",
      "allow fs-write:notes.md"
    ]);
    expect(await readFile(path.join(root, "notes.md"), "utf8")).toBe(CONTENT);
  });

  // Root reads a mode-0200 file, so as root there is no unreadable file to write over.
  it.skipIf(process.getuid?.() === 0)("on a sandbox that reads only text, cat's \"Permission denied\" shows a file", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "locked.txt"), "write-only line\n", { mode: 0o200 });
    await writeFile(path.join(root, "notes.md"), "existing notes\n");
    // 8 bytes on disk, which cat's output decodes to 12 bytes of UTF-8: each invalid byte becomes a U+FFFD.
    await writeFile(path.join(root, "prices.csv"), Buffer.from("café;£3\n", "latin1"));
    const sandbox = catSandbox(root);
    const bytes = Buffer.byteLength(CONTENT);

    const locked = await write(sandbox, "locked.txt", CONTENT);
    // No previousBytes: cat could not read it. No diff either: one from nothing would call it a new file.
    expect(locked).toMatchObject({ path: "locked.txt", bytes, replaced: true });
    expect(locked).not.toHaveProperty("previousBytes");
    expect(locked.evidence).not.toHaveProperty("diff");
    // Without byte reads, previousBytes is the UTF-8 length of the text the sandbox read.
    expect(await write(sandbox, "notes.md", CONTENT)).toMatchObject({ replaced: true, previousBytes: 15 });
    expect(await write(sandbox, "prices.csv", CONTENT)).toMatchObject({ replaced: true, previousBytes: 12 });
    const created = await write(sandbox, "new.md", CONTENT);
    expect(created).not.toHaveProperty("replaced");
    expect(sandbox.reads).toEqual(["locked.txt", "notes.md", "prices.csv", "new.md"]);
    await chmod(path.join(root, "locked.txt"), 0o600);
    expect(await readFile(path.join(root, "locked.txt"), "utf8")).toBe(CONTENT);
  });

  it("on a remote sandbox whose machine has no byte reads, the text read follows the refused byte read", async () => {
    const root = await fixture();
    await mkdir(path.join(root, "docs"));
    await writeFile(path.join(root, "docs", "notes.md"), "existing notes\n");
    const machine = catSandbox(root);
    const unregister = registerRemoteSandboxProvider("file-write-text-only", () => machine);
    try {
      const sandbox = createSandbox({ mode: "remote", provider: "file-write-text-only" });
      expect(await write(sandbox, "docs/notes.md", CONTENT)).toMatchObject({ replaced: true, previousBytes: 15 });
      expect(machine.reads).toEqual(["docs/notes.md"]);
    } finally {
      unregister();
    }
  });
});

describe("file_write over a file it would mostly delete", () => {
  const tests = Array.from({ length: 200 }, (_, index) => `it("case ${index}", () => expect(${index}).toBe(${index}));\n`).join("");
  const block = 'describe("new block", () => {\n  it("works", () => expect(1).toBe(1));\n});\n';
  const writeWith = async (sandbox: Sandbox, file: string, content: string, overwrite?: boolean) =>
    (await fileWrite.execute({ path: file, content, ...(overwrite === undefined ? {} : { overwrite }) }, { sandbox } as ToolExecutionContext)) as JsonObject;

  it("refuses to replace a large file with a fraction of it, and leaves the file as it was", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "input.test.ts"), tests);
    const result = await writeWith(new LocalSandbox(root), "input.test.ts", block);
    expect(result).toMatchObject({ path: "input.test.ts", ok: false });
    expect(String(result.error)).toContain(`has ${Buffer.byteLength(tests)} bytes and this content has ${Buffer.byteLength(block)}`);
    expect(String(result.error)).toContain("overwrite: true");
    expect(await readFile(path.join(root, "input.test.ts"), "utf8")).toBe(tests);
  });

  it("refuses the same shrink when the content is sent as base64, and writes it with overwrite: true", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox(root);
    await writeFile(path.join(root, "logo.png"), Buffer.alloc(8_192, 7));
    const write = async (bytes: number, overwrite?: boolean) =>
      (await fileWrite.execute(
        { path: "logo.png", content: Buffer.alloc(bytes, 1).toString("base64"), encoding: "base64", ...(overwrite === undefined ? {} : { overwrite }) },
        { sandbox } as ToolExecutionContext
      )) as JsonObject;
    const refused = await write(16);
    expect(refused).toMatchObject({ path: "logo.png", ok: false });
    expect(String(refused.error)).toContain("has 8192 bytes and this content has 16");
    expect(await readFile(path.join(root, "logo.png"))).toEqual(Buffer.alloc(8_192, 7));
    expect(await write(4_096)).toMatchObject({ bytes: 4_096 });
    expect(await write(16, true)).toMatchObject({ bytes: 16 });
    expect(await readFile(path.join(root, "logo.png"))).toEqual(Buffer.alloc(16, 1));
  });

  it("writes it with overwrite: true, and leaves small files, larger rewrites and new files alone", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox(root);
    await writeFile(path.join(root, "input.test.ts"), tests);
    await writeFile(path.join(root, "small.md"), "x".repeat(4_000));
    await writeFile(path.join(root, "half.ts"), tests);
    expect(await writeWith(sandbox, "input.test.ts", block, true)).toMatchObject({ replaced: true, previousBytes: Buffer.byteLength(tests) });
    expect(await readFile(path.join(root, "input.test.ts"), "utf8")).toBe(block);
    expect(await writeWith(sandbox, "small.md", CONTENT)).toMatchObject({ replaced: true, previousBytes: 4_000 });
    const half = tests.slice(0, Math.ceil(tests.length / 2));
    expect(await writeWith(sandbox, "half.ts", half)).toMatchObject({ replaced: true });
    expect(await writeWith(sandbox, "new.ts", block)).not.toHaveProperty("ok");
  });
});

describe("the hash of the old bytes, which a host needs to undo a write from its diff", () => {
  const evidence = (result: unknown): JsonObject => (result as JsonObject).evidence as JsonObject;

  it("file_write records it, says when the old bytes are not text, and keeps it from the model", async () => {
    const root = await fixture();
    const sandbox = new LocalSandbox(root);
    const latin1 = Buffer.from("caf\u00e9\n", "latin1");
    await writeFile(path.join(root, "text.md"), "existing notes\n");
    await writeFile(path.join(root, "latin1.txt"), latin1);

    const text = await write(sandbox, "text.md", CONTENT);
    expect(evidence(text).previousSha256).toBe(sha256Hex("existing notes\n"));
    expect(evidence(text)).not.toHaveProperty("previousNotUtf8");
    const encoded = await write(sandbox, "latin1.txt", CONTENT);
    expect(evidence(encoded)).toMatchObject({ previousSha256: sha256Hex(latin1), previousNotUtf8: true });
    expect(evidence(await write(sandbox, "new.md", CONTENT)).previousSha256).toBeNull();

    expect(evidence(fileWrite.projectResultForModel!(encoded))).toEqual({ path: "latin1.txt" });
  });

  it("file_write records none when it did not see the bytes on disk", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "notes.md"), "existing notes\n");
    const sandbox = catSandbox(root);
    expect(evidence(await write(sandbox, "notes.md", CONTENT))).not.toHaveProperty("previousSha256");
    // cat said "No such file", so the write surely made this one.
    expect(evidence(await write(sandbox, "new.md", CONTENT)).previousSha256).toBeNull();
  });

  it("edit_file records it, and keeps it from the model", async () => {
    const root = await fixture();
    await writeFile(path.join(root, "a.txt"), "\ufeffone\r\ntwo\r\n");
    const edit = createBaselineBashTools().find((tool) => tool.name === "edit_file")!;
    const result = await edit.execute(
      { path: "a.txt", oldString: "two", newString: "three" },
      { sandbox: new LocalSandbox(root) } as ToolExecutionContext
    );
    expect(evidence(result).previousSha256).toBe(sha256Hex("\ufeffone\r\ntwo\r\n"));
    expect(evidence(edit.projectResultForModel!(result))).toEqual({ path: "a.txt", replacements: 1, diff: expect.any(String) });
  });
});
