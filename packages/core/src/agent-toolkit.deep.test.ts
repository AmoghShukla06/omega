import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createFullAccessAgentToolkit } from "./agent-toolkit.js";
import { LocalSandbox } from "./sandbox.js";
import type { AgentSpec, JsonObject, JsonValue, LearningItem, MemoryRecord, ToolExecutionContext } from "./types.js";

/**
 * Deep tests for the built-in toolkit, run through `createFullAccessAgentToolkit()` against a real
 * `LocalSandbox` (real files, real processes): the file and terminal tools' limits, invalid input, root
 * confinement, timeouts, cancellation, truncation and concurrency. No model is involved.
 */

const roots: string[] = [];
function freshRoot(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-toolkit-deep-"));
  roots.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const agent: AgentSpec = { id: "toolkit-deep", name: "Toolkit deep", instructions: "x", model: "test", sandbox: { mode: "local" } };

function setup(root = freshRoot(), signal?: AbortSignal) {
  // fetch_url refuses loopback unless the app names the host; the abort-signal case below fetches 127.0.0.1:9.
  const toolkit = createFullAccessAgentToolkit({ maxStdoutChars: 1_000, fetchUrlAllow: { hosts: ["127.0.0.1"] } });
  const context: ToolExecutionContext = {
    runId: "run",
    traceId: "trace",
    agent,
    sessionId: "session",
    sandbox: new LocalSandbox(root),
    remember: async (record) => ({ id: "m", createdAt: "t", updatedAt: "t", ...record }) as MemoryRecord,
    learn: async (): Promise<LearningItem | undefined> => undefined,
    ...(signal !== undefined ? { signal } : {})
  };
  const call = async (name: string, input: JsonObject) => toolkit.registry.execute(name, input, context);
  return { root, call, toolkit, context };
}

/** The result's content as an object (every tool here returns one). */
const body = (result: { content?: JsonValue }): Record<string, JsonValue> => result.content as Record<string, JsonValue>;

describe("toolkit: the tool surface", () => {
  it("has unique tool names and every tool declares an object input schema", () => {
    const { toolkit } = setup();
    const names = toolkit.tools.map((tool) => tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of ["file_write", "file_read", "file_delete", "file_move", "file_list", "terminal_exec", "shell", "edit_file", "grep", "find_files", "fetch_url"]) {
      expect(names).toContain(name);
    }
    for (const tool of toolkit.tools) expect((tool.inputSchema as JsonObject).type).toBe("object");
  });
});

describe("toolkit: file_write confinement and invalid input", () => {
  it("refuses a path that climbs out of the root and writes nothing outside it", async () => {
    const { root, call } = setup();
    const outside = path.join(path.dirname(root), `escape-${path.basename(root)}.txt`);
    const result = await call("file_write", { path: `../${path.basename(outside)}`, content: "pwned" });
    expect(result.ok).toBe(false);
    expect(existsSync(outside)).toBe(false);
  });

  it("refuses an absolute path outside the root", async () => {
    const { call } = setup();
    const target = path.join(freshRoot(), "abs.txt");
    const result = await call("file_write", { path: target, content: "pwned" });
    expect(result.ok).toBe(false);
    expect(existsSync(target)).toBe(false);
  });

  it("refuses to write through a symlink that points out of the root", async () => {
    const { root, call } = setup();
    const outsideDir = freshRoot();
    symlinkSync(outsideDir, path.join(root, "link"));
    const result = await call("file_write", { path: "link/leak.txt", content: "pwned" });
    expect(result.ok).toBe(false);
    expect(existsSync(path.join(outsideDir, "leak.txt"))).toBe(false);
  });

  it("rejects missing or mistyped arguments and unknown properties without touching the disk", async () => {
    const { root, call } = setup();
    expect((await call("file_write", { path: "a.txt" })).ok).toBe(false);
    expect((await call("file_write", { content: "x" })).ok).toBe(false);
    expect((await call("file_write", { path: 7, content: "x" } as unknown as JsonObject)).ok).toBe(false);
    expect((await call("file_write", { path: "a.txt", content: 5 } as unknown as JsonObject)).ok).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it("writes an empty file when content is the empty string (it is a valid file, not a missing argument)", async () => {
    const { root, call } = setup();
    const result = await call("file_write", { path: "__init__.py", content: "" });
    expect(result.ok).toBe(true);
    expect(body(result).bytes).toBe(0);
    expect(readFileSync(path.join(root, "__init__.py"), "utf8")).toBe("");
  });

  it("refuses a NUL character and leaves the existing file byte-for-byte intact", async () => {
    const { root, call } = setup();
    writeFileSync(path.join(root, "keep.txt"), "original");
    const result = await call("file_write", { path: "keep.txt", content: "a\u0000b" });
    expect(JSON.stringify(result)).toMatch(/NUL/);
    expect(readFileSync(path.join(root, "keep.txt"), "utf8")).toBe("original");
  });

  it("round-trips multi-byte text exactly and reports its byte length", async () => {
    const { root, call } = setup();
    const content = "héllo 世界 🚀\n".repeat(50);
    const result = await call("file_write", { path: "deep/dir/u.txt", content });
    expect(result.ok).toBe(true);
    expect(body(result).bytes).toBe(Buffer.byteLength(content, "utf8"));
    expect(readFileSync(path.join(root, "deep/dir/u.txt"), "utf8")).toBe(content);
  });
});

describe("toolkit: concurrency", () => {
  it("parallel writes to different files all land; parallel writes to one file leave exactly one writer's content", async () => {
    const { root, call } = setup();
    await Promise.all(Array.from({ length: 25 }, (_, i) => call("file_write", { path: `many/f${i}.txt`, content: `value-${i}` })));
    for (let i = 0; i < 25; i += 1) expect(readFileSync(path.join(root, `many/f${i}.txt`), "utf8")).toBe(`value-${i}`);
    const contents = Array.from({ length: 12 }, (_, i) => `writer-${i}`.repeat(500));
    await Promise.all(contents.map((content) => call("file_write", { path: "same.txt", content })));
    expect(contents).toContain(readFileSync(path.join(root, "same.txt"), "utf8"));
  });

  it("parallel edit_file calls on one file lose no update", async () => {
    const { root, call } = setup();
    const lines = Array.from({ length: 20 }, (_, i) => `slot-${i}=0`);
    writeFileSync(path.join(root, "slots.txt"), lines.join("\n"));
    const results = await Promise.all(lines.map((_, i) => call("edit_file", { path: "slots.txt", oldString: `slot-${i}=0`, newString: `slot-${i}=1` })));
    expect(results.every((result) => result.ok && body(result).ok === true)).toBe(true);
    expect(readFileSync(path.join(root, "slots.txt"), "utf8")).toBe(lines.map((_, i) => `slot-${i}=1`).join("\n"));
  });
});

describe("toolkit: terminal_exec limits", () => {
  it("reports exit codes, stderr and stdin round-trips", async () => {
    const { call } = setup();
    const failed = body(await call("terminal_exec", { command: "sh", args: ["-c", "echo oops >&2; exit 3"] }));
    expect(failed).toMatchObject({ exitCode: 3, timedOut: false });
    expect(String(failed.stderr)).toContain("oops");
    const echoed = body(await call("terminal_exec", { command: "cat", stdin: "from stdin" }));
    expect(echoed.stdout).toBe("from stdin");
  });

  it("kills a command that outlives timeoutMs, says timedOut, and returns well before the command would end", async () => {
    const { call } = setup();
    const started = Date.now();
    const out = body(await call("terminal_exec", { command: "sleep", args: ["20"], timeoutMs: 300 }));
    expect(out.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("shows huge output as head and tail within maxStdoutChars, says how much was cut, saves all of it, and reports the true byte count", async () => {
    const { call, root } = setup();
    const out = body(await call("terminal_exec", { command: "sh", args: ["-c", "head -c 300000 /dev/zero | tr '\\0' 'x'"] }));
    const stdout = String(out.stdout);
    // One 300,000-character line: the head (60%) and tail (40%) are cut inside it, and the continuation starts at line 1.
    const saved = String((out.evidence as JsonObject).stdoutFile);
    expect(stdout.startsWith("[Output too long to show whole: 299000 chars omitted (line 1 of 1).")).toBe(true);
    expect(stdout).toContain(`Continue with file_read {"path":"${saved}","offset":1}`);
    expect(stdout).toContain(`]\n${"x".repeat(600)}\n[… 299000 chars omitted (line 1 of 1) …]\n${"x".repeat(400)}`);
    expect(stdout.endsWith(`…]\n${"x".repeat(400)}`)).toBe(true);
    expect(stdout.length).toBeLessThan(1_600);
    expect(readFileSync(path.join(root, saved), "utf8")).toBe("x".repeat(300_000));
    expect((out.evidence as JsonObject).stdoutBytes).toBe(300_000);
  });

  it("never runs a command in a cwd outside the root", async () => {
    const { call, root } = setup();
    let result: Awaited<ReturnType<typeof call>> | undefined;
    try {
      result = await call("terminal_exec", { command: "pwd", cwd: "/" });
    } catch (error) {
      expect(String(error)).toMatch(/outside|escape|root|cwd/i);
      return;
    }
    // Either refused, or the working directory was kept inside the root; it is never "/".
    if (result.ok === false) return;
    expect(String(body(result).stdout).trim()).toBe(realpathSync(root));
  });

  it("stops the process when the run's abort signal fires, instead of running to its timeout", async () => {
    const controller = new AbortController();
    const { call } = setup(freshRoot(), controller.signal);
    const started = Date.now();
    setTimeout(() => controller.abort(), 300);
    const settled = await call("terminal_exec", { command: "sleep", args: ["20"], timeoutMs: 60_000 }).then(
      () => "returned",
      () => "rejected"
    );
    void settled;
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  it("shell stops on the abort signal too", async () => {
    const controller = new AbortController();
    const { call } = setup(freshRoot(), controller.signal);
    const started = Date.now();
    setTimeout(() => controller.abort(), 300);
    await call("shell", { command: "sleep 20; echo late", timeoutMs: 60_000 }).catch(() => undefined);
    expect(Date.now() - started).toBeLessThan(8_000);
  });
});

describe("toolkit: grep, find_files and fetch_url hand the run's abort signal to the sandbox", () => {
  for (const [tool, input] of [
    ["grep", { pattern: "x" }],
    ["find_files", { name: "*.txt" }],
    ["fetch_url", { url: "http://127.0.0.1:9/" }]
  ] as const) {
    it(`${tool} passes the run's signal on every sandbox.run it makes`, async () => {
      const controller = new AbortController();
      const { call, context } = setup(freshRoot(), controller.signal);
      const real = context.sandbox;
      const signals: Array<AbortSignal | undefined> = [];
      context.sandbox = Object.create(real, {
        run: { value: async (request: Parameters<typeof real.run>[0]) => { signals.push(request.signal); return real.run(request); } }
      });
      await call(tool, input as unknown as JsonObject).catch(() => undefined);
      expect(signals.length).toBeGreaterThan(0);
      for (const signal of signals) expect(signal).toBe(controller.signal);
    });
  }
});

describe("toolkit: file_delete and file_move", () => {
  it("deletes a file; a non-empty directory needs recursive:true and survives without it", async () => {
    const { root, call } = setup();
    mkdirSync(path.join(root, "d/sub"), { recursive: true });
    writeFileSync(path.join(root, "d/sub/x.txt"), "x");
    writeFileSync(path.join(root, "f.txt"), "f");
    expect(body(await call("file_delete", { path: "f.txt" })).deleted).toBe(true);
    expect(existsSync(path.join(root, "f.txt"))).toBe(false);
    const refused = body(await call("file_delete", { path: "d" }));
    expect(refused.ok).toBe(false);
    expect(existsSync(path.join(root, "d/sub/x.txt"))).toBe(true);
    expect(body(await call("file_delete", { path: "d", recursive: true })).deleted).toBe(true);
    expect(existsSync(path.join(root, "d"))).toBe(false);
  });

  it("fails for a missing path and refuses a path outside the root", async () => {
    const { call } = setup();
    expect((await call("file_delete", { path: "nope.txt" })).ok).toBe(false);
    const outside = path.join(freshRoot(), "victim.txt");
    writeFileSync(outside, "keep");
    expect((await call("file_delete", { path: outside })).ok).toBe(false);
    expect(readFileSync(outside, "utf8")).toBe("keep");
  });

  it("moves and copies, creates parents, and refuses to clobber unless overwrite:true", async () => {
    const { root, call } = setup();
    writeFileSync(path.join(root, "a.bin"), Buffer.from([0, 255, 1, 2, 254]));
    writeFileSync(path.join(root, "b.txt"), "b");
    expect(body(await call("file_move", { from: "a.bin", to: "new/dir/a.bin", copy: true })).copied).toBe(true);
    expect([...readFileSync(path.join(root, "new/dir/a.bin"))]).toEqual([0, 255, 1, 2, 254]);
    expect(existsSync(path.join(root, "a.bin"))).toBe(true);
    const clobber = await call("file_move", { from: "b.txt", to: "new/dir/a.bin" });
    expect(clobber.ok).toBe(false);
    expect([...readFileSync(path.join(root, "new/dir/a.bin"))]).toEqual([0, 255, 1, 2, 254]);
    expect(body(await call("file_move", { from: "b.txt", to: "new/dir/a.bin", overwrite: true })).moved).toBe(true);
    expect(readFileSync(path.join(root, "new/dir/a.bin"), "utf8")).toBe("b");
    expect(existsSync(path.join(root, "b.txt"))).toBe(false);
  });

  it("refuses to move a file out of the root or to move one that does not exist", async () => {
    const { root, call } = setup();
    writeFileSync(path.join(root, "in.txt"), "in");
    const outside = path.join(freshRoot(), "out.txt");
    expect((await call("file_move", { from: "in.txt", to: outside })).ok).toBe(false);
    expect(existsSync(outside)).toBe(false);
    expect(existsSync(path.join(root, "in.txt"))).toBe(true);
    expect((await call("file_move", { from: "ghost.txt", to: "x.txt" })).ok).toBe(false);
  });
});

describe("toolkit: file_read paging", () => {
  it("pages a large file with offset/limit and the pages concatenate to the whole file", async () => {
    const { root, call } = setup();
    const lines = Array.from({ length: 1_234 }, (_, i) => `line ${i + 1}`);
    writeFileSync(path.join(root, "big.txt"), `${lines.join("\n")}\n`);
    const collected: string[] = [];
    let offset = 1;
    for (let guard = 0; guard < 50; guard += 1) {
      const page = body(await call("file_read", { path: "big.txt", offset, limit: 100 }));
      const text = String(page.content ?? page.text ?? "");
      collected.push(...text.split("\n").filter((line) => line.length > 0));
      if (page.truncated !== true) break;
      offset = Number(page.nextOffset);
      expect(Number.isFinite(offset)).toBe(true);
    }
    expect(collected).toEqual(lines);
  });

  it("fails loudly for a missing file and refuses a path outside the root", async () => {
    const { call } = setup();
    expect((await call("file_read", { path: "missing.txt" })).ok).toBe(false);
    const outside = path.join(freshRoot(), "secret.txt");
    writeFileSync(outside, "secret");
    const result = await call("file_read", { path: outside });
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("secret\"");
  });
});
