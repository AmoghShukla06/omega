/**
 * The managed runtime sandbox gains the three file effects binary deliverables need — a byte write, a
 * byte-preserving move and copy — each brokered as an effect, fenced like every other workspace
 * operation, and confined by LocalSandbox's realpath guard. Driven through the REAL file tools.
 */

import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { createCorePersonalTools } from "../../../personal-tools.js";
import type { JsonObject, ToolExecutionContext } from "../../../types.js";
import type { ManagedTaskExecutionContext } from "../types.js";
import { createManagedRuntimeSandbox } from "./sandbox-adapter.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-managed-binary-")));
  roots.push(root);
  return root;
}

async function fixture(kind: "local" | "container" = "local") {
  const root = await scratch();
  const operations: string[] = [];
  const context = {
    workspace: { id: "binary-workspace", rootDir: root },
    sandbox: {
      kind,
      async withHostWorkspaceOperation<T>(_workspace: unknown, operation: () => Promise<T>): Promise<T> {
        operations.push("fence");
        return operation();
      }
    }
  } as unknown as ManagedTaskExecutionContext;
  const sandbox = createManagedRuntimeSandbox(context, {
    broker: async (effect) => { operations.push(`${effect.kind}:${effect.detail}`); }
  });
  const tools = createCorePersonalTools();
  const call = (name: string, input: JsonObject) =>
    tools.find((tool) => tool.name === name)!.execute(input, { sandbox } as ToolExecutionContext);
  return { root, operations, sandbox, call };
}

const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x10, 0x80]);

describe("managed runtime sandbox: binary writes", () => {
  it("writes base64 content byte-for-byte through the real file_write tool, brokered and fenced", async () => {
    const { root, operations, call } = await fixture();
    const result = await call("file_write", { path: "out/chart.png", content: bytes.toString("base64"), encoding: "base64" });
    expect(result).toMatchObject({ path: "out/chart.png", bytes: bytes.byteLength });
    expect((await readFile(path.join(root, "out/chart.png"))).equals(bytes)).toBe(true);
    // It reads the file it would replace first, as a text write does.
    expect(operations).toEqual(["fs-read:out/chart.png", "fence", "fs-write:out/chart.png", "fence"]);
  });

  it("refuses a byte write through traversal or a symlinked directory", async () => {
    const { root, sandbox } = await fixture();
    const outside = await scratch();
    await symlink(outside, path.join(root, "linked"));
    await expect(sandbox.writeFileBytes!("../escape.png", bytes)).rejects.toThrow(/escapes root/u);
    await expect(sandbox.writeFileBytes!("linked/escape.png", bytes)).rejects.toThrow(/symlink/u);
    expect(existsSync(path.join(outside, "escape.png"))).toBe(false);
  });

  it("does not write when the broker denies the effect", async () => {
    const root = await scratch();
    const sandbox = createManagedRuntimeSandbox(
      { workspace: { id: "w", rootDir: root }, sandbox: { kind: "local" } } as unknown as ManagedTaskExecutionContext,
      { broker: async () => { throw new Error("write denied"); } }
    );
    await expect(sandbox.writeFileBytes!("a.png", bytes)).rejects.toThrow("write denied");
    expect(existsSync(path.join(root, "a.png"))).toBe(false);
  });

  it("fails closed for a workspace that is not host-visible", async () => {
    const { sandbox } = await fixture("container");
    await expect(sandbox.writeFileBytes!("a.png", bytes)).rejects.toMatchObject({ code: "filesystem_unsupported" });
  });
});

describe("managed runtime sandbox: byte-preserving move and copy", () => {
  it("lets the real file_move tool move and copy binary files, brokering both endpoints", async () => {
    const { root, operations, call } = await fixture();
    await writeFile(path.join(root, "draft.png"), bytes);
    const copied = await call("file_move", { from: "draft.png", to: "final/chart.png", copy: true });
    expect(copied).toMatchObject({ copied: true, moved: false });
    expect((await readFile(path.join(root, "final/chart.png"))).equals(bytes)).toBe(true);
    const moved = await call("file_move", { from: "draft.png", to: "final/renamed.png" });
    expect(moved).toMatchObject({ moved: true });
    expect(existsSync(path.join(root, "draft.png"))).toBe(false);
    expect((await readFile(path.join(root, "final/renamed.png"))).equals(bytes)).toBe(true);
    expect(operations).toEqual([
      "fs-read:draft.png", "fs-write:final/chart.png", "fence",
      "fs-write:draft.png", "fs-write:final/renamed.png", "fence"
    ]);
  });

  it("refuses a move or copy whose destination escapes the workspace", async () => {
    const { root, call } = await fixture();
    const outside = await scratch();
    await writeFile(path.join(root, "a.png"), bytes);
    await mkdir(path.join(root, "sub"));
    await symlink(outside, path.join(root, "sub", "out"));
    await expect(call("file_move", { from: "a.png", to: "../escape.png", copy: true })).rejects.toThrow(/escapes root/u);
    await expect(call("file_move", { from: "a.png", to: "sub/out/escape.png" })).rejects.toThrow(/symlink/u);
    expect(existsSync(path.join(outside, "escape.png"))).toBe(false);
    expect(existsSync(path.join(root, "a.png"))).toBe(true);
  });

  it("does not offer move or copy where the workspace is not host-visible", async () => {
    const { sandbox, call } = await fixture("container");
    expect(sandbox.moveFile).toBeUndefined();
    expect(sandbox.copyFile).toBeUndefined();
    await expect(call("file_move", { from: "a", to: "b" })).resolves.toMatchObject({ ok: false, error: expect.stringContaining("does not support move") });
  });
});
