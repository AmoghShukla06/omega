import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { ProviderRegistry } from "./models.js";
import { registerCorePersonalTools } from "./personal-tools.js";
import { OmegaRuntime } from "./runtime.js";
import { LocalSandbox } from "./sandbox.js";
import { withoutEvidenceFields } from "./tool-evidence-projection.js";
import { ToolRegistry } from "./tools.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./types.js";

beforeEach(() => vi.stubEnv("OMEGA_SHELL", "bash"));
afterEach(() => vi.unstubAllEnvs());

describe("withoutEvidenceFields", () => {
  it("drops the named fields from the top-level evidence and keeps everything else", () => {
    const project = withoutEvidenceFields(["contentPreview", "diff"]);
    expect(project({ path: "a.md", bytes: 3, evidence: { path: "a.md", contentPreview: "abc", diff: "+abc" } })).toEqual({
      path: "a.md",
      bytes: 3,
      evidence: { path: "a.md" }
    });
    // Only the result's own receipt: a nested record's evidence is data, and it stays.
    expect(project({ runs: [{ evidence: { diff: "+x" } }] })).toEqual({ runs: [{ evidence: { diff: "+x" } }] });
    expect(project("text")).toBe("text");
    expect(project({ ok: true })).toEqual({ ok: true });
  });
});

/** Replays a fixed list of tool calls, one per turn, and records every request it was sent. */
class ScriptedProvider implements ModelProvider {
  readonly id = "evidence-projection-model";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  constructor(private readonly calls: readonly ToolCall[]) {}
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    const next = this.calls[this.requests.length - 1];
    return next !== undefined ? { content: "Working.", toolCalls: [next] } : { content: "Done." };
  }
}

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

/** Runs file_write `calls` through OmegaRuntime; returns the tool messages the model was sent, and the run. */
async function runFileWrites(root: string, calls: readonly ToolCall[], sandbox: LocalSandbox = new LocalSandbox(root)) {
  const provider = new ScriptedProvider(calls);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(registerCorePersonalTools().list(["file_write"])[0]!),
    sandboxFactory: () => sandbox,
    approveTool: async () => ({ approved: true, reason: "test approves every call" })
  });
  const output = await runtime.run(
    {
      id: "evidence-projection-write-agent",
      name: "Evidence projection write agent",
      instructions: "Write the files, then answer.",
      model: provider.id,
      tools: ["file_write"],
      sandbox: { mode: "local", root }
    },
    { input: "Write the files.", sessionId: "evidence-projection-write-session" }
  );
  const sent = (provider.requests.at(-1)?.messages ?? [])
    .filter((message) => message.role === "tool")
    .map((message) => JSON.parse(String(message.content)) as JsonObject);
  return { sent, output };
}

describe("receipt-only evidence stays out of the model's context", () => {
  it("file_write, file_read and shell: the model gets the result without the repeated evidence; the ToolResult keeps it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-evidence-projection-"));
    try {
      const content = `# memo\n${"a line of the memorandum\n".repeat(400)}`;
      await writeFile(path.join(root, "notes.txt"), "first line\nsecond line\n");
      const provider = new ScriptedProvider([
        { id: "write-1", name: "file_write", arguments: { path: "memo.md", content } },
        { id: "read-1", name: "file_read", arguments: { path: "notes.txt" } },
        { id: "shell-1", name: "shell", arguments: { command: "printf 'out-text'" } }
      ]);
      const tools = registerCorePersonalTools();
      const shell = createBaselineBashTools({ loginShell: false }).find((tool) => tool.name === "shell")!;
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(tools.list(["file_write"])[0]!).register(tools.list(["file_read"])[0]!).register(shell),
        sandboxFactory: () => new LocalSandbox(root),
        approveTool: async () => ({ approved: true, reason: "test approves every call" })
      });
      const output = await runtime.run(
        {
          id: "evidence-projection-agent",
          name: "Evidence projection agent",
          instructions: "Write, read, run, then answer.",
          model: provider.id,
          tools: ["file_write", "file_read", "shell"],
          sandbox: { mode: "local", root }
        },
        { input: "Write the memo.", sessionId: "evidence-projection-session" }
      );

      expect(await readFile(path.join(root, "memo.md"), "utf8")).toBe(content);
      const sent = (provider.requests.at(-1)?.messages ?? [])
        .filter((message) => message.role === "tool")
        .map((message) => JSON.parse(String(message.content)) as JsonObject);
      expect(sent).toHaveLength(3);
      const [write, read, run] = sent as [JsonObject, JsonObject, JsonObject];
      expect(write).toMatchObject({ path: "memo.md", bytes: Buffer.byteLength(content), evidence: { path: "memo.md" } });
      expect(write.evidence).not.toHaveProperty("diff");
      expect(write.evidence).not.toHaveProperty("contentPreview");
      expect(read).toMatchObject({ content: "first line\nsecond line\n", evidence: { path: "notes.txt" } });
      expect(read.evidence).not.toHaveProperty("contentPreview");
      expect(run).toMatchObject({ stdout: "out-text", evidence: { commandLine: ["bash", "-c", "printf 'out-text'"] } });
      expect(run.evidence).not.toHaveProperty("stdoutPreview");

      const kept = output.toolResults.map((result) => (result.content as JsonObject).evidence as JsonObject);
      expect(String(kept[0]?.diff)).toContain("+a line of the memorandum");
      expect(kept[0]?.contentPreview).toBeDefined();
      expect(kept[1]?.contentPreview).toBe("first line\nsecond line\n");
      expect(kept[2]?.stdoutPreview).toBe("out-text");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("shell renders compact plain text only when rawStringToolResults is enabled, keeping structured ToolResult intact", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-shell-raw-projection-"));
    try {
      const provider = new ScriptedProvider([
        { id: "run-1", name: "shell", arguments: { command: "printf 'out-text'; printf 'err-text' >&2" } }
      ]);
      const shell = createBaselineBashTools({ loginShell: false }).find((tool) => tool.name === "shell")!;
      const runtime = new OmegaRuntime({
        providers: new ProviderRegistry().register(provider),
        tools: new ToolRegistry().register(shell),
        sandboxFactory: () => new LocalSandbox(root),
        approveTool: async () => ({ approved: true, reason: "test approves every call" })
      });
      const output = await runtime.run(
        {
          id: "shell-raw-projection-agent",
          name: "Shell raw projection agent",
          instructions: "Run shell, then answer.",
          model: provider.id,
          tools: ["shell"],
          sandbox: { mode: "local", root }
        },
        { input: "Run shell.", sessionId: "shell-raw-projection-session" },
        { rawStringToolResults: true }
      );

      const toolMessages = (provider.requests.at(-1)?.messages ?? [])
        .filter((message) => message.role === "tool")
        .map((message) => String(message.content));
      expect(toolMessages).toEqual(["exitCode=0\nout-text\n[stderr]\nerr-text"]);
      expect(output.toolResults[0]?.content).toMatchObject({
        exitCode: 0,
        stdout: "out-text",
        stderr: "err-text",
        evidence: { stdoutPreview: "out-text" }
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("file_write over existing content: the model is told what it replaced; the ToolResult keeps the replaced lines", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-evidence-projection-"));
    try {
      const notes = Array.from({ length: 40 }, (_, index) => `existing line ${index + 1}\n`).join("");
      // 1,001 x 1,001 lines is past unifiedDiff's table cap, so overwriting big.txt leaves no diff at all.
      const big = "old line\n".repeat(1_001);
      const bigContent = "new line\n".repeat(1_001);
      await writeFile(path.join(root, "NOTES.md"), notes);
      await writeFile(path.join(root, "big.txt"), big);
      const content = "## New section\nappended text\n";
      const { sent, output } = await runFileWrites(root, [
        { id: "overwrite-1", name: "file_write", arguments: { path: "NOTES.md", content } },
        { id: "same-1", name: "file_write", arguments: { path: "NOTES.md", content } },
        { id: "create-1", name: "file_write", arguments: { path: "new.md", content } },
        { id: "big-1", name: "file_write", arguments: { path: "big.txt", content: bigContent } }
      ]);

      expect(await readFile(path.join(root, "NOTES.md"), "utf8")).toBe(content);
      const bytes = Buffer.byteLength(content);
      expect(sent).toEqual([
        { path: "NOTES.md", bytes, replaced: true, previousBytes: Buffer.byteLength(notes), evidence: { path: "NOTES.md" } },
        { path: "NOTES.md", bytes, unchanged: true, evidence: { path: "NOTES.md" } },
        { path: "new.md", bytes, evidence: { path: "new.md" } },
        // Same size before and after: only `replaced` says the old lines are gone.
        { path: "big.txt", bytes: Buffer.byteLength(bigContent), replaced: true, previousBytes: Buffer.byteLength(big), evidence: { path: "big.txt" } }
      ]);

      // The ToolResult keeps the diff, with every replaced line: the TUI's diff card reads it from there.
      const kept = output.toolResults.map((result) => (result.content as JsonObject).evidence as JsonObject);
      expect(String(kept[0]?.diff).match(/^-existing line \d+$/gmu)).toHaveLength(40);
      expect(kept[3]).not.toHaveProperty("diff");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("file_write over a file that is not UTF-8: previousBytes counts the bytes on disk, and each write reads once", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-evidence-projection-"));
    try {
      // Decoded as text, each invalid byte became a 3-byte U+FFFD, so previousBytes counted the decoding.
      const blob = Buffer.from(Array.from({ length: 1_000 }, (_, index) => (index * 37) % 256));
      const prices = Buffer.from("item;price\ncaf\u00e9;\u00a33\n", "latin1");
      await writeFile(path.join(root, "blob.bin"), blob);
      await writeFile(path.join(root, "prices.csv"), prices);
      const content = "replacement\n";
      const sandbox = new ReadRecordingSandbox(root);
      const { sent } = await runFileWrites(root, [
        { id: "blob-1", name: "file_write", arguments: { path: "blob.bin", content } },
        { id: "prices-1", name: "file_write", arguments: { path: "prices.csv", content } },
        { id: "create-1", name: "file_write", arguments: { path: "new.md", content } }
      ], sandbox);

      const bytes = Buffer.byteLength(content);
      expect(sent).toEqual([
        { path: "blob.bin", bytes, replaced: true, previousBytes: 1_000, evidence: { path: "blob.bin" } },
        { path: "prices.csv", bytes, replaced: true, previousBytes: prices.byteLength, evidence: { path: "prices.csv" } },
        { path: "new.md", bytes, evidence: { path: "new.md" } }
      ]);
      // One read per write, a create included: no probe on the common paths.
      expect(sandbox.reads).toEqual(["blob.bin", "prices.csv", "new.md"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // Root reads a mode-0200 file, so as root there is no unreadable file to write over.
  it.skipIf(process.getuid?.() === 0)("file_write over a file it may not read: the model is told it replaced one", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "omega-evidence-projection-"));
    try {
      await writeFile(path.join(root, "locked.txt"), "write-only line\n", { mode: 0o200 });
      const content = "replacement\n";
      const sandbox = new ReadRecordingSandbox(root);
      const { sent, output } = await runFileWrites(root, [
        { id: "locked-1", name: "file_write", arguments: { path: "locked.txt", content } }
      ], sandbox);

      // No previousBytes: the old file could not be read. No diff either: one from nothing would call it a new file.
      expect(sent).toEqual([{ path: "locked.txt", bytes: Buffer.byteLength(content), replaced: true, evidence: { path: "locked.txt" } }]);
      expect((output.toolResults[0]?.content as JsonObject).evidence).not.toHaveProperty("diff");
      expect(sandbox.reads).toEqual(["locked.txt"]);
      await chmod(path.join(root, "locked.txt"), 0o600);
      expect(await readFile(path.join(root, "locked.txt"), "utf8")).toBe(content);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
