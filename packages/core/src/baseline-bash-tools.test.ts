import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync, unlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, isAbsolute } from "node:path";
import type { JsonObject, ModelProvider, Sandbox, ToolDefinition, ToolExecutionContext } from "./types.js";
import { createBaselineBashTools, createCoreAgentToolkit } from "./baseline-bash-tools.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";

// A REAL local sandbox: runs commands via spawnSync and does file IO on disk, rooted at a temp dir. This makes the
// tools EXECUTE for real (no mocks) — the whole point of "real in depth, not surface".
function localSandbox(root: string, env?: NodeJS.ProcessEnv): Sandbox {
  const abs = (p: string): string => (isAbsolute(p) ? p : join(root, p));
  return {
    mode: "local",
    async run(cmd) {
      const r = spawnSync(cmd.command, cmd.args ?? [], {
        cwd: abs(cmd.cwd ?? "."),
        encoding: "utf8",
        timeout: cmd.timeoutMs ?? 60_000,
        ...(env !== undefined ? { env } : {}),
        ...(cmd.stdin !== undefined ? { input: cmd.stdin } : {}),
      });
      return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "", timedOut: r.signal === "SIGTERM" };
    },
    async readFile(p) { return readFileSync(abs(p), "utf8"); },
    // Byte-capable fixture for the strict edit contract; fixture files are small.
    async readFileBytes(p, maxBytes) { const bytes = readFileSync(abs(p)); return maxBytes === undefined ? bytes : bytes.subarray(0, maxBytes); },
    async writeFile(p, c) { writeFileSync(abs(p), c); },
    async listFiles(p) { return readdirSync(abs(p)); },
    async deleteFile(p) { unlinkSync(abs(p)); },
  };
}

describe("baseline-bash-tools (the ready-to-hand floor, real execution)", () => {
  let root: string;
  let ctx: ToolExecutionContext;
  let tools: Map<string, ToolDefinition>;
  const originalOmegaShell = process.env.OMEGA_SHELL;
  const call = (name: string, input: JsonObject) => tools.get(name)!.execute(input, ctx);

  beforeAll(() => {
    process.env.OMEGA_SHELL = "bash";
    root = mkdtempSync(join(tmpdir(), "omega-bash-tools-"));
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.py"), "import os\ndef hello():\n    return 'world'\n");
    writeFileSync(join(root, "src", "b.txt"), "the quick brown fox\nNEEDLE here\nlast line\n");
    writeFileSync(join(root, "notes.md"), "# notes\nTODO: refactor\n");
    ctx = { sandbox: localSandbox(root) } as unknown as ToolExecutionContext;
    tools = new Map(createBaselineBashTools().map((t) => [t.name, t]));
  });
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    if (originalOmegaShell === undefined) delete process.env.OMEGA_SHELL;
    else process.env.OMEGA_SHELL = originalOmegaShell;
  });

  it("shell: runs a full pipeline (pipe + glob) that structured terminal_exec cannot express", async () => {
    const command = "ls src/*.py | wc -l | tr -d ' '";
    const res = (await call("shell", { command })) as {
      exitCode: number;
      stdout: string;
      evidence: { commandLine: string[] };
    };
    expect(res.exitCode).toBe(0);
    expect(res.stdout.trim()).toBe("1");
    expect(res.evidence.commandLine).toEqual(["bash", "-lc", command]);
    const commandSchema = (tools.get("shell")!.inputSchema.properties as JsonObject).command as JsonObject;
    expect(commandSchema.description).toBe("The bash command line to run (evaluated by `bash -lc`).");
  });

  it("shell: non-login mode preserves an injected PATH and reports bash -c honestly", async () => {
    const binDir = join(root, ".swebench-env", "bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "python"), "#!/bin/sh\nprintf 'swebench-python'\n", { mode: 0o755 });
    const injectedPath = `${binDir}:/usr/bin:/bin`;
    const shell = createBaselineBashTools({ loginShell: false }).find((tool) => tool.name === "shell")!;
    const command = 'printf "%s\\n" "$PATH"; python';
    const res = await shell.execute(
      { command },
      { sandbox: localSandbox(root, { PATH: injectedPath, HOME: root }) } as unknown as ToolExecutionContext,
    ) as unknown as { stdout: string; evidence: { commandLine: string[] } };

    expect(res.stdout).toBe(`${injectedPath}\nswebench-python`);
    expect(res.evidence.commandLine).toEqual(["bash", "-c", command]);
    const commandSchema = (shell.inputSchema.properties as JsonObject).command as JsonObject;
    expect(commandSchema.description).toBe("The bash command line to run (evaluated by `bash -c`).");
  });

  it.skipIf(process.platform === "win32")("shell: runs in bash when only the sandbox's own PATH leads to it", async () => {
    const path = process.env.PATH ?? "/usr/bin:/bin";
    vi.stubEnv("OMEGA_SHELL", "");
    vi.stubEnv("PATH", join(root, "no-programs-here"));
    try {
      const shell = createBaselineBashTools({ loginShell: false }).find((tool) => tool.name === "shell")!;
      const result = await shell.execute({ command: "echo hi" }, { sandbox: localSandbox(root, { PATH: path }) } as unknown as ToolExecutionContext) as { stdout: string };
      expect(result.stdout).toBe("hi\n");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shell: tells the model bash whatever the login shell is, and zsh only when OMEGA_SHELL chose it", () => {
    const described = () => createBaselineBashTools().find((tool) => tool.name === "shell")!.description;
    vi.stubEnv("OMEGA_SHELL", "");
    vi.stubEnv("SHELL", "/bin/zsh");
    try {
      expect(described()).toMatch(/^Run a full bash command line in the sandbox/u);
      vi.stubEnv("OMEGA_SHELL", "/bin/zsh");
      expect(described()).toMatch(/^Run a full zsh command line in the sandbox/u);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("shell: honors stdin and chaining", async () => {
    const res = (await call("shell", { command: "cat | tr a-z A-Z && echo DONE", stdin: "hi" })) as { stdout: string };
    expect(res.stdout).toContain("HI");
    expect(res.stdout).toContain("DONE");
  });

  it("grep: finds file contents by regex with file:line", async () => {
    const res = (await call("grep", { pattern: "NEEDLE", path: "." })) as { matches: string; matchCount: number };
    expect(res.matches).toContain("b.txt");
    expect(res.matches).toContain("NEEDLE");
    expect(res.matchCount).toBeGreaterThanOrEqual(1);
  });

  it("find_files: locates files by glob", async () => {
    const res = (await call("find_files", { name: "*.py", path: "." })) as { count: number; paths: string[] };
    expect(res.count).toBe(1);
    expect(res.paths[0]).toContain("a.py");
  });

  it("find_files: uses its dedicated deadline and returns narrowing guidance on timeout", async () => {
    const observedTimeouts: Array<number | undefined> = [];
    const sandbox = {
      mode: "local",
      run: async (command: { readonly timeoutMs?: number }) => {
        observedTimeouts.push(command.timeoutMs);
        return { exitCode: 1, stdout: "", stderr: "timed out", timedOut: true };
      },
      readFile: async () => { throw new Error("not used"); },
      writeFile: async () => { throw new Error("not used"); },
      listFiles: async () => { throw new Error("not used"); },
    } as Sandbox;
    const findFiles = createBaselineBashTools({
      defaultTimeoutMs: 60_000,
      findFilesTimeoutMs: 3_210,
    }).find((tool) => tool.name === "find_files")!;

    const result = await findFiles.execute(
      { name: "**/*", path: "." },
      { sandbox } as ToolExecutionContext,
    ) as { timedOut: boolean; stopReason: string; hint: string };

    expect(observedTimeouts).toEqual([3_210]);
    expect(result).toMatchObject({ timedOut: true, stopReason: "time_limit" });
    expect(result.hint).toContain("narrower path");
    expect(result.hint).not.toContain("repeat the same broad search");
  });

  it("find_files: executes an exact duplicate once and reuses its receipt until mutation", async () => {
    let providerTurns = 0;
    const provider: ModelProvider = {
      id: "duplicate-find-model",
      supports: ["text"],
      async generate() {
        providerTurns += 1;
        return providerTurns === 1
          ? {
              content: "Finding twice.",
              toolCalls: [
                { id: "find-a", name: "find_files", arguments: { name: "*", path: "." } },
                { id: "find-b", name: "find_files", arguments: { name: "*", path: "." } }
              ]
            }
          : { content: "Done." };
      }
    };
    let physicalRuns = 0;
    const sandbox = {
      mode: "local",
      run: async () => {
        physicalRuns += 1;
        return { exitCode: 0, stdout: "src/a.ts\n", stderr: "", timedOut: false };
      },
      readFile: async () => { throw new Error("not used"); },
      writeFile: async () => { throw new Error("not used"); },
      listFiles: async () => { throw new Error("not used"); }
    } as Sandbox;
    const findFiles = createBaselineBashTools().find((tool) => tool.name === "find_files");
    expect(findFiles?.annotations).toMatchObject({
      readOnly: true,
      idempotent: true,
      repeatPolicy: "reuse-until-mutation"
    });

    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(findFiles!),
      sandboxFactory: () => sandbox,
      toolConcurrency: 4
    });
    const output = await runtime.run({
      id: "duplicate-find-agent",
      name: "Duplicate find agent",
      instructions: "Find files, then answer.",
      model: provider.id,
      tools: ["find_files"],
      sandbox: { mode: "local", root: "." }
    }, {
      input: "Find files.",
      sessionId: "duplicate-find-session"
    });

    expect(physicalRuns).toBe(1);
    expect(output.toolResults).toHaveLength(2);
    expect(output.toolResults[1]).toMatchObject({
      ok: true,
      metadata: { repeatSuppressed: true }
    });
  });

  it("edit_file: surgical replace writes the change to disk", async () => {
    const res = (await call("edit_file", { path: "notes.md", oldString: "TODO: refactor", newString: "DONE: refactored" })) as { ok: boolean; replacements: number };
    expect(res.ok).toBe(true);
    expect(res.replacements).toBe(1);
    expect(readFileSync(join(root, "notes.md"), "utf8")).toContain("DONE: refactored");
  });

  it("edit_file: advertises both single edits and array items with required strings", () => {
    const registry = new ToolRegistry().register(tools.get("edit_file")!);
    expect(registry.schemas(["edit_file"])[0]?.inputSchema).toMatchObject({
      required: ["path"],
      properties: {
        oldString: { type: "string" },
        newString: { type: "string" },
        edits: {
          type: "array",
          items: {
            required: ["oldString", "newString"],
            properties: {
              oldString: { type: "string" },
              newString: { type: "string" },
              replaceAll: { type: "boolean" },
            },
          },
        },
      },
    });
  });

  it("edit_file: leaves the file unchanged when both strings are missing and explains how to retry", async () => {
    const path = "retry.txt";
    writeFileSync(join(root, path), "red red\n");
    const res = (await call("edit_file", { path, replaceAll: true })) as { ok: boolean; error: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain("No edit was made: `oldString` and `newString` were not supplied.");
    expect(res.error).toContain("Retry `edit_file` with the same path and a one-item `edits` array");
    expect(res.error).toContain("`edits[0].oldString`");
    expect(res.error).toContain("`edits[0].newString`");
    expect(res.error).toContain("`replaceAll` on that item");
    expect(res.error).toContain('Use `newString: ""` only to delete');
    expect(res.error).toContain("If you already sent `edits` and got this error, stop retrying");
    expect(await call("edit_file", { path })).toEqual(res);
    expect(readFileSync(join(root, path), "utf8")).toBe("red red\n");

    const retry = await call("edit_file", { path, edits: [{ oldString: "red", newString: "blue", replaceAll: true }] });
    expect(retry).toMatchObject({ ok: true, replacements: 2 });
    expect(readFileSync(join(root, path), "utf8")).toBe("blue blue\n");
  });

  it("edit_file: rejects missing or non-string path directly without host schema validation", async () => {
    await expect(call("edit_file", { oldString: "a", newString: "b" })).rejects.toThrow("'path' must be a non-empty string");
    await expect(call("edit_file", { path: "" as string, oldString: "a", newString: "b" })).rejects.toThrow("'path' must be a non-empty string");
    await expect(call("edit_file", { path: 123 as unknown as string, oldString: "a", newString: "b" })).rejects.toThrow("'path' must be a non-empty string");
  });

  it("edit_file: fails closed when oldString or newString is omitted; deletes only with explicit empty newString", async () => {
    const path = "delete.txt";
    const original = "remove me\nkeep me\n";
    writeFileSync(join(root, path), original);

    expect(await call("edit_file", { path, newString: "" })).toMatchObject({
      ok: false,
      error: expect.stringContaining("No edit was made: `oldString` was not supplied."),
    });
    expect(readFileSync(join(root, path), "utf8")).toBe(original);

    const missingNew = (await call("edit_file", { path, oldString: "remove me\n" })) as { ok: boolean; error: string };
    expect(missingNew.ok).toBe(false);
    expect(missingNew.error).toContain("No edit was made: `newString` was not supplied.");
    expect(missingNew.error).toContain('Use `newString: ""` only to delete');
    expect(missingNew.error).toContain("Retry `edit_file`");
    expect(readFileSync(join(root, path), "utf8")).toBe(original);

    expect(await call("edit_file", { path, oldString: "remove me\n", newString: null as unknown as string })).toMatchObject({
      ok: false,
      error: expect.stringContaining("`newString` must be a string"),
    });
    expect(readFileSync(join(root, path), "utf8")).toBe(original);

    expect(await call("edit_file", { path, oldString: "remove me\n", newString: "" })).toMatchObject({
      ok: true,
      replacements: 1,
    });
    expect(readFileSync(join(root, path), "utf8")).toBe("keep me\n");
  });

  it("edit_file: fails closed when edits items omit oldString or newString; deletes only with explicit empty newString", async () => {
    const path = "batch-missing.txt";
    const original = "remove me\nkeep me\n";
    writeFileSync(join(root, path), original);

    const missingNew = (await call("edit_file", { path, edits: [{ oldString: "remove me\n" }] })) as {
      ok: boolean;
      error: string;
    };
    expect(missingNew.ok).toBe(false);
    expect(missingNew.error).toContain("No edit was made: `edits[0].newString` was not supplied.");
    expect(missingNew.error).toContain('`newString: ""` only to delete');
    expect(readFileSync(join(root, path), "utf8")).toBe(original);

    const secondMissingNew = (await call("edit_file", {
      path,
      edits: [{ oldString: "keep me\n", newString: "KEPT\n" }, { oldString: "remove me\n" }],
    })) as { ok: boolean; error: string };
    expect(secondMissingNew.ok).toBe(false);
    expect(secondMissingNew.error).toContain("No edit was made: `edits[1].newString` was not supplied.");
    expect(readFileSync(join(root, path), "utf8")).toBe(original);

    expect(
      await call("edit_file", { path, edits: [{ oldString: "remove me\n", newString: 123 as unknown as string }] }),
    ).toMatchObject({
      ok: false,
      error: expect.stringContaining("`edits[0].newString` must be a string"),
    });
    expect(readFileSync(join(root, path), "utf8")).toBe(original);

    expect(await call("edit_file", { path, edits: [{ newString: "x" }] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("No edit was made: `edits[0].oldString` was not supplied."),
    });
    expect(await call("edit_file", { path, edits: [{}] })).toMatchObject({
      ok: false,
      error: expect.stringContaining("No edit was made: `edits[0].oldString` and `edits[0].newString` were not supplied."),
    });
    const sparse = new Array(1);
    expect(await call("edit_file", { path, edits: sparse as unknown as JsonObject[] })).toMatchObject({
      ok: false,
      error: "edits[0] must be an object with oldString and newString",
    });
    expect(readFileSync(join(root, path), "utf8")).toBe(original);

    expect(await call("edit_file", { path, edits: [{ oldString: "remove me\n", newString: "" }] })).toMatchObject({
      ok: true,
      replacements: 1,
    });
    expect(readFileSync(join(root, path), "utf8")).toBe("keep me\n");
  });

  it("edit_file: refuses an ambiguous (multi-match) edit unless replaceAll", async () => {
    writeFileSync(join(root, "dup.txt"), "x\nx\nx\n");
    const ambiguous = (await call("edit_file", { path: "dup.txt", oldString: "x", newString: "y" })) as { ok: boolean; error: string };
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.error).toContain("3 times");

    const all = (await call("edit_file", { path: "dup.txt", oldString: "x", newString: "y", replaceAll: true })) as { ok: boolean; replacements: number };
    expect(all.ok).toBe(true);
    expect(all.replacements).toBe(3);
    expect(readFileSync(join(root, "dup.txt"), "utf8")).toBe("y\ny\ny\n");
  });

  it("edit_file: fails closed when the old string is absent (no silent no-op)", async () => {
    const res = (await call("edit_file", { path: "notes.md", oldString: "NOT_PRESENT", newString: "z" })) as { ok: boolean; error: string };
    expect(res.ok).toBe(false);
    expect(res.error).toContain("not found");
  });

  it("fetch_url: real curl against an offline file:// URL the toolkit allows (proves the tool is wired and executes)", async () => {
    const filePath = join(root, "src", "b.txt");
    // file: URLs are refused unless fetchUrlAllow names the scheme (fetch-url-destination-guard.test.ts covers the refusal).
    const fetchUrl = createBaselineBashTools({ fetchUrlAllow: { schemes: ["file"] } }).find((t) => t.name === "fetch_url")!;
    const res = (await fetchUrl.execute({ url: `file://${filePath}` }, ctx)) as { ok: boolean; body: string };
    // curl must be present for file:// to work; if not, the tool still returns a structured non-ok result.
    if (res.ok) {
      expect(res.body).toContain("brown fox");
    } else {
      expect(typeof res.body).toBe("string");
    }
  });

  it("createCoreAgentToolkit: gives an agent the full floor (file ops + terminal_exec + bash tools), no dup names", async () => {
    const kit = createCoreAgentToolkit({ enableViewImage: true });
    const names = kit.map((t) => t.name);
    for (const must of ["file_read", "view_image", "file_write", "terminal_exec", "shell", "grep", "find_files", "edit_file", "fetch_url"]) {
      expect(names).toContain(must);
    }
    expect(names.length).toBe(new Set(names).size); // no duplicate tool names
  });
});

describe("baseline-bash-tools — P-14 audit completeness (privileged tools declare capabilities)", () => {
  it("shell/edit_file/fetch_url carry annotations.permissions so the syscall table RECORDS them (no silent unrecorded allow)", () => {
    const byName = new Map(createBaselineBashTools().map((t) => [t.name, t]));
    // A privileged tool with NO permissions is treated as non-privileged by the P-14 chokepoint (requirements
    // .length===0 → allowed UNRECORDED). These three are the archetypal exec/fs-write/network ops — they MUST
    // declare their capabilities or they bypass the tamper-evident ledger.
    const shell = byName.get("shell");
    expect(shell?.annotations?.permissions?.length).toBeGreaterThan(0);
    const shellSurfaces = new Set((shell?.annotations?.permissions ?? []).map((p) => p.surface));
    expect(shellSurfaces.has("terminal")).toBe(true);
    expect(shellSurfaces.has("network")).toBe(true);
    expect(shellSurfaces.has("filesystem")).toBe(true);

    expect((byName.get("edit_file")?.annotations?.permissions ?? []).some((p) => p.surface === "filesystem" && p.grants.includes("write"))).toBe(true);
    expect((byName.get("fetch_url")?.annotations?.permissions ?? []).some((p) => p.surface === "network")).toBe(true);
  });
});
