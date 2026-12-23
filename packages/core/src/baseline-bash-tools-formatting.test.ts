// DRAFT / NOT RUN. Intended destination: packages/core/src/baseline-bash-tools-formatting.test.ts.
// Source roots and evidence are recorded in SEAM.json; no subprocesses, real filesystem or model calls.
import { describe, expect, it } from "vitest";
import { createBaselineBashTools, type BaselineBashToolOptions } from "./baseline-bash-tools.js";
import { executedCompletionClaimIssue, type ExecutedCompletionToolEvidence } from "./executed-completion-claim.js";
import { sha256Hex } from "./file-write-replaced.js";
import { withSandboxFileLock } from "./file-mutation-queue.js";
import { InMemoryPermissionStore, PermissionController, ToolPermissionRequiredError } from "./permissions.js";
import type { JsonObject, JsonValue, Sandbox, SandboxCommandResult, SandboxRunCommand, ToolExecutionContext } from "./types.js";

// Structural extension lets this file compile against the baseline: RED is behavioral, not a missing-export error.
type Formatter = {
  readonly command: string;
  readonly args: (path: string) => string[];
  readonly authorize: (command: SandboxRunCommand, context: ToolExecutionContext) => Promise<boolean>;
};
type DraftOptions = BaselineBashToolOptions & { readonly editFormatter?: Formatter };
const before = "const count = 1;\n";
const intermediate = "const count=2;\n";
const formatted = "const count = 2;\n";
const success: SandboxCommandResult = { exitCode: 0, stdout: "", stderr: "", timedOut: false };
const firstEdit = { path: "a.ts", oldString: "const count = 1;", newString: "const count=2;" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture(initial = before) {
  const files = new Map([["a.ts", initial]]);
  const writes: string[] = [];
  const reads: string[] = [];
  const commands: SandboxRunCommand[] = [];
  const key = (path: string) => path.replace(/^\.\//u, "");
  const f = {
    files, writes, reads, commands,
    run: async (_command: SandboxRunCommand): Promise<SandboxCommandResult> => {
      files.set("a.ts", formatted);
      return success;
    },
    failReadback: false,
  };
  const sandbox: Sandbox = {
    mode: "local",
    realPath: async (path) => `/format-fixture/${key(path)}`,
    readFile: async () => { throw new Error("byte reader must be used"); },
    readFileBytes: async (path, maxBytes) => {
      reads.push(key(path));
      if (f.failReadback && writes.length > 0) throw new Error("readback unavailable");
      return Buffer.from(files.get(key(path))!).subarray(0, maxBytes);
    },
    writeFile: async (path, content) => { writes.push(content); files.set(key(path), content); },
    listFiles: async () => [],
    run: async (command) => { commands.push(command); return f.run(command); },
  };
  const context = { sandbox } as ToolExecutionContext;
  return { ...f, context, state: f };
}

function formatter(authorize: Formatter["authorize"] = async () => true): Formatter {
  return { command: "fixture-formatter", args: (path) => ["--write", "--", path], authorize };
}

function tool(editFormatter?: Formatter, extra: BaselineBashToolOptions = {}) {
  const options: DraftOptions = {
    allowNetwork: false, defaultTimeoutMs: 3210, ...extra,
    ...(editFormatter ? { editFormatter } : {}),
  };
  return createBaselineBashTools(options).find((candidate) => candidate.name === "edit_file")!;
}

async function edit(f: ReturnType<typeof fixture>, configured?: Formatter) {
  return await tool(configured).execute(firstEdit, f.context) as JsonObject;
}

function finalDiff(path = "a.ts") {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    "@@ -1,1 +1,1 @@", "-const count = 1;", "+const count = 2;"].join("\n");
}

function verification(id: string): ExecutedCompletionToolEvidence {
  return {
    call: { id, name: "terminal.exec", arguments: { cmd: "fixture-check" } },
    result: { id, name: "terminal.exec", ok: true, content: { exitCode: 0, timedOut: false } },
    mutating: false,
  };
}

const proof = JSON.stringify({ verificationCommand: "fixture-check", verificationCommandExecuted: true });

describe("rank 25 opt-in edit formatting (predictions only)", () => {
  it("R1 formats after mutation and returns the final diff; the subsequent checker sees final bytes", async () => {
    const f = fixture();
    const approvals: SandboxRunCommand[] = [];
    const result = await edit(f, formatter(async (request, context) => {
      expect(context).toBe(f.context);
      expect(f.files.get("a.ts")).toBe(intermediate);
      approvals.push(request);
      return true;
    }));
    expect(f.commands).toHaveLength(1);
    expect(f.commands[0]).toBe(approvals[0]);
    expect(f.commands[0]).toMatchObject({
      command: "fixture-formatter", args: ["--write", "--", "a.ts"],
      cwd: ".", timeoutMs: 3210, maxOutputBytes: 2000,
    });
    expect(result).toMatchObject({ ok: true, editApplied: true, formatting: { status: "succeeded" },
      evidence: { diff: finalDiff() } });
    expect(result.verification).toEqual({ status: "verified", scope: "initial-write" });
    const check = () => f.files.get("a.ts") === formatted;
    expect(check()).toBe(true);
    expect(f.reads).toEqual(["a.ts", "a.ts", "a.ts"]);
  });

  it("R2 surfaces a bounded formatter failure but reports bytes actually left by it", async () => {
    const f = fixture();
    f.state.run = async () => {
      f.files.set("a.ts", formatted);
      return { ...success, exitCode: 2, stderr: "x".repeat(5000) };
    };
    const result = await edit(f, formatter());
    expect(result).toMatchObject({ ok: false, editApplied: true, formatting: { status: "failed" },
      evidence: { diff: finalDiff() } });
    expect(result.verification).toEqual({ status: "verified", scope: "initial-write" });
    const feedback = (result.formatting as JsonObject).error as string;
    expect(feedback.length).toBeLessThan(2100);
    expect(feedback).toContain("truncated");
    expect(f.files.get("a.ts")).toBe(formatted);
    expect(f.writes).toEqual([intermediate]); // no pretend rollback or second editor write
  });

  it("R3 denies formatter execution without undoing the authorized edit", async () => {
    const f = fixture();
    let approvals = 0;
    const result = await edit(f, formatter(async () => { approvals++; return false; }));
    expect(approvals).toBe(1);
    expect(f.commands).toEqual([]);
    expect(f.files.get("a.ts")).toBe(intermediate);
    expect(result).toMatchObject({ ok: false, editApplied: true, formatting: { status: "denied" } });
    expect((result.evidence as JsonObject).diff).toContain("+const count=2;");
  });

  it("R4 treats an authorization exception as failure and never starts a command", async () => {
    const f = fixture();
    const result = await edit(f, formatter(async () => { throw new Error("not authorized"); }));
    expect(f.commands).toEqual([]);
    expect(result).toMatchObject({ ok: false, editApplied: true,
      formatting: { status: "failed", error: "not authorized" } });
  });

  it.each([
    ["timedOut", { ...success, timedOut: true }, "failed"],
    ["cancelled", { ...success, cancelled: true }, "cancelled"],
  ] as const)("R5 rejects exit-zero %s receipts", async (_label, commandResult, status) => {
    const f = fixture();
    f.state.run = async () => commandResult;
    const result = await edit(f, formatter());
    expect(result).toMatchObject({ ok: false, editApplied: true, formatting: { status } });
    expect(result.verification).toEqual({ status: "verified", scope: "initial-write" });
    expect(f.files.get("a.ts")).toBe(intermediate);
  });

  it("R6 does not return stale evidence if final readback fails", async () => {
    const f = fixture();
    f.state.failReadback = true;
    const result = await edit(f, formatter());
    expect(result).toMatchObject({ ok: false, editApplied: true,
      error: expect.stringContaining("final bytes unavailable") });
    expect(result).not.toHaveProperty("evidence");
    expect(f.files.get("a.ts")).toBe(formatted);
  });

  it("R7 cancellation during authorization suppresses the command", async () => {
    const f = fixture();
    const controller = new AbortController();
    const context = { ...f.context, signal: controller.signal };
    const configured = formatter(async () => { controller.abort(); return true; });
    const result = await tool(configured).execute(firstEdit, context);
    expect(f.commands).toEqual([]);
    expect(result).toMatchObject({ ok: false, editApplied: true, formatting: { status: "cancelled" } });
    expect(f.files.get("a.ts")).toBe(intermediate);
  });

  it.each([false, true])("R8 holds the canonical lock until formatter settlement (cancel=%s)", async (cancel) => {
    const f = fixture();
    const controller = new AbortController();
    const entered = deferred<"entered">();
    const release = deferred<void>();
    f.state.run = async (request) => {
      expect(request.signal).toBe(controller.signal);
      entered.resolve("entered");
      await release.promise;
      f.files.set("a.ts", formatted);
      return { ...success, ...(cancel ? { cancelled: true } : {}) };
    };
    const first = Promise.resolve(tool(formatter()).execute(firstEdit, { ...f.context, signal: controller.signal }));
    let second: Promise<JsonValue> | undefined;
    // The baseline settles instead of reaching the formatter, so this fails without a hanging await.
    try {
      expect(await Promise.race([entered.promise, first.then(() => "settled")])).toBe("entered");
      if (cancel) controller.abort();
      second = Promise.resolve(tool().execute({ path: "./a.ts", oldString: "const count = 2;", newString: "const count = 3;" }, f.context));
      // A different-file lock is an ordered microtask barrier, not a sleep or a shared-file waiter.
      await withSandboxFileLock(f.context.sandbox, "independent.ts", async () => undefined);
      expect(f.reads).toEqual(["a.ts", "a.ts"]);
      expect(f.writes).toEqual([intermediate]);
      release.resolve();
      const firstResult = await first;
      expect(firstResult).toMatchObject({ ok: !cancel, formatting: { status: cancel ? "cancelled" : "succeeded" } });
      expect(await second).toMatchObject({ ok: true });
      expect(f.files.get("a.ts")).toBe("const count = 3;\n");
    } finally {
      release.resolve();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  });

  it("R9 an already-aborted edit writes nothing and requests no formatter authorization", async () => {
    const f = fixture();
    const controller = new AbortController();
    controller.abort();
    let approvals = 0;
    const configured = formatter(async () => { approvals++; return true; });
    await expect(tool(configured).execute(firstEdit, { ...f.context, signal: controller.signal })).rejects.toThrow();
    expect(f.writes).toEqual([]);
    expect(f.commands).toEqual([]);
    expect(approvals).toBe(0);
  });

  it("C1 no formatter preserves the existing byte-sensitive edit path and verification read", async () => {
    const f = fixture("﻿const count = 1;\r\nkeep\rline\n");
    const result = await edit(f);
    expect(result).toMatchObject({ ok: true, replacements: 1, edits: 1 });
    expect(result.verification).toEqual({ status: "verified" });
    expect(result).not.toHaveProperty("editApplied");
    expect(result).not.toHaveProperty("formatting");
    expect(f.commands).toEqual([]);
    expect(f.reads).toEqual(["a.ts", "a.ts"]);
    expect(f.files.get("a.ts")).toBe("﻿const count=2;\r\nkeep\rline\n");
  });

  it("C5 no formatter preserves base result bytes when cancellation occurs during the initial read", async () => {
    const f = fixture();
    const controller = new AbortController();
    const entered = deferred<"reading">();
    const release = deferred<void>();
    const sandbox: Sandbox = {
      ...f.context.sandbox,
      readFileBytes: async (path, maxBytes) => {
        if (f.reads.length === 0) {
          entered.resolve("reading");
          await release.promise;
        }
        return f.context.sandbox.readFileBytes!(path, maxBytes);
      },
    };
    const pending = Promise.resolve(tool().execute(firstEdit, { ...f.context, sandbox, signal: controller.signal }));
    try {
      expect(await Promise.race([entered.promise, pending.then(() => "settled")])).toBe("reading");
      expect(f.writes).toEqual([]);
      controller.abort();
      release.resolve();
      const result = await pending;
      expect(f.writes).toEqual([intermediate]);
      expect(f.files.get("a.ts")).toBe(intermediate);
      expect(f.commands).toEqual([]);
      expect(f.reads).toEqual(["a.ts", "a.ts"]);
      // Exact base return shape and key order, including the absence of any formatter-only field.
      expect(JSON.stringify(result)).toBe(JSON.stringify({
        ok: true,
        path: "a.ts",
        verification: { status: "verified" },
        replacements: 1,
        edits: 1,
        evidence: {
          path: "a.ts",
          replacements: 1,
          diff: [
            "diff --git a/a.ts b/a.ts",
            "--- a/a.ts",
            "+++ b/a.ts",
            "@@ -1,1 +1,1 @@",
            "-const count = 1;",
            "+const count=2;",
          ].join("\n"),
          previousSha256: sha256Hex(before),
        },
      }));
    } finally {
      release.resolve();
      await Promise.allSettled([pending]);
    }
  });

  it.each([true, false])("C6 an initial-write mismatch is scoped to the initial write only when formatting (formatter=%s)", async (configured) => {
    const f = fixture();
    let authorizations = 0;
    const authorize: Formatter["authorize"] = async () => { authorizations += 1; return true; };
    const sandbox: Sandbox = {
      ...f.context.sandbox,
      writeFile: async (path, content) => { f.writes.push(content); f.files.set(path.replace(/^\.\//u, ""), `${content}// noncooperating writer\n`); },
    };
    const result = await tool(configured ? formatter(authorize) : undefined).execute(firstEdit, { ...f.context, sandbox }) as JsonObject;
    expect(result.ok).toBe(false);
    expect(result.verification).toEqual(configured ? { status: "mismatch", scope: "initial-write" } : { status: "mismatch" });
    expect(authorizations).toBe(0);
    expect(f.commands).toEqual([]);
  });

  it("C2 invalid edits perform zero writes and zero authorization or execution", async () => {
    const f = fixture();
    let approvals = 0;
    const result = await tool(formatter(async () => { approvals++; return true; })).execute(
      { path: "a.ts", oldString: "absent-anchor", newString: "replacement" }, f.context);
    expect(result).toMatchObject({ ok: false });
    expect(f.writes).toEqual([]);
    expect(f.commands).toEqual([]);
    expect(approvals).toBe(0);
    expect(f.files.get("a.ts")).toBe(before);
  });

  it("C3 the existing receipt validator invalidates pre-edit proof, including failed format results", async () => {
    for (const approved of [true, false]) {
      const f = fixture();
      const edited = tool(formatter(async () => approved));
      const content = await edited.execute(firstEdit, f.context);
      const mutation: ExecutedCompletionToolEvidence = {
        call: { id: "edit-1", name: "edit_file", arguments: firstEdit },
        result: { id: "edit-1", name: "edit_file", ok: true, content },
        mutating: edited.annotations?.readOnly !== true,
      };
      expect(executedCompletionClaimIssue(proof, [verification("old-check"), mutation])?.reason).toContain("stale");
      expect(executedCompletionClaimIssue(proof, [verification("old-check"), mutation, verification("fresh-check")])).toBeUndefined();
    }
  });

  it("C4 an absent edit grant prevents both mutation and formatter authorization", async () => {
    const f = fixture();
    const store = new InMemoryPermissionStore();
    const controller = new PermissionController(store);
    let approvals = 0;
    const guarded = tool(formatter(async () => { approvals++; return true; }), { permissionController: controller });
    const context = { ...f.context, runId: "format-run", traceId: "format-trace", sessionId: "format-session",
      agent: { id: "fixture", name: "fixture", instructions: "fixture", model: "unused", tools: [] },
    } as unknown as ToolExecutionContext;
    await expect(guarded.execute(firstEdit, context)).rejects.toBeInstanceOf(ToolPermissionRequiredError);
    expect(f.reads).toEqual([]);
    expect(f.writes).toEqual([]);
    expect(f.commands).toEqual([]);
    expect(approvals).toBe(0);
    expect((await store.listRequests({ status: "pending" })).map((request) => request.toolName)).toEqual(["edit_file"]);
  });
});
