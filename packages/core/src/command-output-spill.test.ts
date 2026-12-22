import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { createFullAccessAgentToolkit, type FullAccessToolkitOptions } from "./agent-toolkit.js";
import { COMMAND_OUTPUT_SANDBOX_KEEP_BYTES, COMMAND_OUTPUT_SAVE_MAX_BYTES, COMMAND_OUTPUT_SPILL_DIR } from "./command-output-spill.js";
import { LocalSandbox } from "./sandbox.js";
import type { AgentSpec, JsonObject, JsonValue, LearningItem, MemoryRecord, Sandbox, ToolExecutionContext } from "./types.js";

/**
 * A command output over its budget must lose nothing: the model sees a notice, the head and the tail, and the full
 * text is saved with the exact calls that read the rest. Real LocalSandbox, real processes, no model.
 */

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

const agent: AgentSpec = { id: "spill", name: "Spill", instructions: "x", model: "test", sandbox: { mode: "local" } };

/** The anti-leak policy of the `omega web` sandbox, verbatim from packages/cli/src/web-command.ts:61,82. */
const WEB_FORBIDDEN = [".git", ".env", ".ssh", "secrets", ".omega"];

/** A document-like source: numbered lines of 37 characters. */
function documentText(lines: number): string {
  let text = "";
  for (let line = 1; line <= lines; line += 1) text += `clause ${String(line).padStart(6, "0")} the parties agree that\n`;
  return text;
}

function workspace(lines = 3_000, doc = documentText(lines)): { root: string; doc: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-spill-"));
  roots.push(root);
  mkdirSync(path.join(root, "documents"));
  mkdirSync(path.join(root, "output"));
  writeFileSync(path.join(root, "documents", "doc.txt"), doc);
  return { root, doc };
}

function setup(
  root: string,
  options: FullAccessToolkitOptions = {},
  sandbox: Sandbox = new LocalSandbox(root),
  extra: Partial<ToolExecutionContext> = {}
) {
  const toolkit = createFullAccessAgentToolkit(options);
  const context: ToolExecutionContext = {
    runId: "run",
    traceId: "trace",
    agent,
    sessionId: "session",
    sandbox,
    remember: async (record) => ({ id: "m", createdAt: "t", updatedAt: "t", ...record }) as MemoryRecord,
    learn: async (): Promise<LearningItem | undefined> => undefined,
    ...extra
  };
  const call = async (name: string, input: JsonObject): Promise<Record<string, JsonValue>> => {
    const result = await toolkit.registry.execute(name, input, context);
    if (!result.ok) throw new Error(result.error);
    return result.content as Record<string, JsonValue>;
  };
  return { call };
}

/** A sandbox with only the four required operations, like Terminal-Bench's docker-exec sandbox. */
function bareSandbox(real: Sandbox, overrides: Partial<Sandbox> = {}): Sandbox {
  return {
    mode: real.mode,
    run: (command) => real.run(command),
    readFile: (file) => real.readFile(file),
    writeFile: (file, content) => real.writeFile(file, content),
    listFiles: (dir) => real.listFiles(dir),
    ...overrides
  };
}

/** The notice that leads an over-budget stream. */
function notice(stdout: string): string {
  expect(stdout.startsWith("[Output too long to show whole: ")).toBe(true);
  return stdout.slice(0, stdout.indexOf("]\n") + 1);
}

/** The file-reading continuation the notice names: its path and its 1-based offset. */
function continuation(text: string, readTool = "file_read"): { path: string; offset: number } {
  const match = new RegExp(`Continue with ${readTool} (\\{[^}]*\\})`, "u").exec(text);
  if (match === null) throw new Error(`no ${readTool} continuation in: ${text.slice(0, 600)}`);
  return JSON.parse(match[1] as string) as { path: string; offset: number };
}

/** The shell page the notice names. */
function shellPage(text: string): string {
  const match = /`(sed -n [^`]+)`/u.exec(text);
  if (match === null) throw new Error(`no sed page in: ${text.slice(0, 600)}`);
  return match[1] as string;
}

describe("shell and terminal_exec: an over-budget output is saved whole and continued exactly", () => {
  it("shell leads with the notice, keeps the 6,000-character head and 4,000-character tail, and saves every byte", async () => {
    const { root, doc } = workspace();
    const { call } = setup(root);
    const out = await call("shell", { command: "cat documents/doc.txt" });
    const stdout = String(out.stdout);
    const lines = doc.split("\n");
    const saved = String((out.evidence as JsonObject).stdoutFile);
    const head = stdout.slice(notice(stdout).length + 1, stdout.indexOf("\n[… "));
    expect(doc.length).toBeGreaterThan(100_000);
    expect(head.startsWith(`${lines[0]}\n`)).toBe(true);
    expect(head.length).toBeGreaterThan(6_000 - 38);
    expect(head.length).toBeLessThanOrEqual(6_000);
    expect(stdout.endsWith(`${lines[2_999]}\n`)).toBe(true);
    expect(stdout.length).toBeLessThan(10_000 + 600);
    expect(saved).toMatch(/^\.tool-output\/\d{13}-shell-stdout-[0-9a-f]{6}-\d+b\.txt$/u);
    expect(readFileSync(path.join(root, saved), "utf8")).toBe(doc);
    expect(notice(stdout)).toContain(`Full output saved to ${saved}. Continue with file_read`);
  });

  it("the notice's file_read call and its sed page both continue at exactly the first line the head did not show", async () => {
    const { root, doc } = workspace();
    const { call } = setup(root);
    const stdout = String((await call("shell", { command: "cat documents/doc.txt" })).stdout);
    const lines = doc.split("\n");
    const next = continuation(stdout);
    expect(stdout).toContain(`${lines[next.offset - 2]}\n`);
    expect(stdout).not.toContain(lines[next.offset - 1]);
    expect(stdout).toContain(`chars omitted (lines ${next.offset}-`);
    const read = await call("file_read", { path: next.path, offset: next.offset });
    expect(String(read.content).split("\n")[0]).toBe(lines[next.offset - 1]);
    // The page comes back whole: no second notice.
    const page = String((await call("shell", { command: shellPage(stdout) })).stdout);
    expect(page.startsWith(`${lines[next.offset - 1]}\n`)).toBe(true);
    expect(page.startsWith("[Output too long")).toBe(false);
    expect(notice(stdout)).toContain("or in the shell, from the workspace root, with `sed -n");
  });

  it("`| tail -1000` of a large output shows the true tail, not the head of the tail", async () => {
    const { root, doc } = workspace();
    const { call } = setup(root);
    const stdout = String((await call("shell", { command: "cat documents/doc.txt | tail -1000" })).stdout);
    const lines = doc.split("\n");
    expect(stdout.slice(notice(stdout).length + 1).startsWith(`${lines[2_000]}\n`)).toBe(true);
    expect(stdout.endsWith(`${lines[2_999]}\n`)).toBe(true);
  });

  it("an output within budget is returned byte for byte, and only an over-budget one creates the folder", async () => {
    const { root, doc } = workspace();
    const { call } = setup(root);
    const small = await call("shell", { command: "head -n 100 documents/doc.txt" });
    expect(small.stdout).toBe(doc.split("\n").slice(0, 100).join("\n") + "\n");
    expect((small.evidence as JsonObject).stdoutFile).toBeUndefined();
    expect(existsSync(path.join(root, COMMAND_OUTPUT_SPILL_DIR))).toBe(false);
    await call("shell", { command: "cat documents/doc.txt" });
    expect(existsSync(path.join(root, COMMAND_OUTPUT_SPILL_DIR))).toBe(true);
  });

  it("saves at the sandbox root even when the command runs inside output/, and keeps the folder out of git", async () => {
    const { root } = workspace();
    const { call } = setup(root);
    const out = await call("shell", { command: "cat ../documents/doc.txt", cwd: "output" });
    expect(readdirSync(path.join(root, "output"))).toEqual([]);
    expect(String((out.evidence as JsonObject).stdoutFile).startsWith(`${COMMAND_OUTPUT_SPILL_DIR}/`)).toBe(true);
    expect(readFileSync(path.join(root, COMMAND_OUTPUT_SPILL_DIR, ".gitignore"), "utf8")).toMatch(/^\*$/mu);
  });

  it("terminal_exec saves its stdout the same way, and the continuation is exact", async () => {
    const { root, doc } = workspace();
    const { call } = setup(root);
    const out = await call("terminal_exec", { command: "cat", args: ["documents/doc.txt"] });
    const stdout = String(out.stdout);
    const saved = String((out.evidence as JsonObject).stdoutFile);
    expect(saved).toMatch(/-terminal_exec-stdout-[0-9a-f]{6}-\d+b\.txt$/u);
    expect(readFileSync(path.join(root, saved), "utf8")).toBe(doc);
    const next = continuation(stdout);
    const read = await call("file_read", { path: next.path, offset: next.offset });
    expect(String(read.content).split("\n")[0]).toBe(doc.split("\n")[next.offset - 1]);
  });

  it("stderr over budget is saved too", async () => {
    const { root, doc } = workspace();
    const { call } = setup(root);
    const out = await call("shell", { command: "cat documents/doc.txt 1>&2" });
    const saved = String((out.evidence as JsonObject).stderrFile);
    expect(saved).toMatch(/-shell-stderr-[0-9a-f]{6}-\d+b\.txt$/u);
    expect(readFileSync(path.join(root, saved), "utf8")).toBe(doc);
    expect(notice(String(out.stderr))).toContain(`Full output saved to ${saved}`);
  });

  it("the saved output can be read, paged, searched and run against under the web sandbox's anti-leak policy", async () => {
    const { root, doc } = workspace();
    const web = new LocalSandbox({
      mode: "local",
      root,
      inheritEnv: false,
      commandDenylist: ["rm", "sudo", "shutdown", "reboot", "mkfs", "dd"],
      antiLeak: { forbiddenPaths: WEB_FORBIDDEN, forbiddenCommandTokens: [...WEB_FORBIDDEN] }
    });
    const { call } = setup(root, {}, web);
    const lines = doc.split("\n");
    const out = await call("shell", { command: "cat documents/doc.txt" });
    const stdout = String(out.stdout);
    const saved = String((out.evidence as JsonObject).stdoutFile);
    const next = continuation(stdout);
    expect(String((await call("file_read", { path: next.path, offset: next.offset })).content).split("\n")[0]).toBe(lines[next.offset - 1]);
    const page = await call("shell", { command: shellPage(stdout) });
    expect(page.exitCode).toBe(0);
    expect(String(page.stdout).startsWith(`${lines[next.offset - 1]}\n`)).toBe(true);
    const found = await call("grep", { pattern: "clause 002500", path: saved, literal: true });
    expect(found.exitCode).toBe(0);
    expect(String(found.matches)).toContain("clause 002500 the parties agree that");
    const counted = await call("terminal_exec", { command: "wc", args: ["-l", saved] });
    expect(counted.exitCode).toBe(0);
    expect(String(counted.stdout)).toContain("3000");
  });

  it("over file_read's byte limit, names only the sed page, and the page continues exactly", async () => {
    const { root, doc } = workspace(30_000);
    const { call } = setup(root);
    const out = await call("shell", { command: "cat documents/doc.txt" });
    const stdout = String(out.stdout);
    const saved = String((out.evidence as JsonObject).stdoutFile);
    expect(Buffer.byteLength(doc, "utf8")).toBeGreaterThan(960_000);
    expect(readFileSync(path.join(root, saved), "utf8")).toBe(doc);
    expect(notice(stdout)).not.toContain("file_read");
    expect(notice(stdout)).toContain(`Full output saved to ${saved}. Continue in the shell, from the workspace root, with \`sed -n`);
    const first = Number(/sed -n '(\d+),/u.exec(shellPage(stdout))?.[1]);
    expect(stdout).toContain(`${doc.split("\n")[first - 2]}\n`);
    const page = String((await call("shell", { command: shellPage(stdout) })).stdout);
    expect(page.startsWith(`${doc.split("\n")[first - 1]}\n`)).toBe(true);
  });

  it("on a sandbox that cannot serve file_read or delete files, names the sed page, which works through the shell", async () => {
    const { root, doc } = workspace();
    const bare = bareSandbox(new LocalSandbox(root));
    const { call } = setup(root, {}, bare);
    const lines = doc.split("\n");
    const stdout = String((await call("shell", { command: "cat documents/doc.txt" })).stdout);
    expect(notice(stdout)).not.toContain("file_read");
    const page = String((await call("shell", { command: shellPage(stdout) })).stdout);
    const first = Number(/sed -n '(\d+),/u.exec(shellPage(stdout))?.[1]);
    expect(page.startsWith(`${lines[first - 1]}\n`)).toBe(true);
    for (let call2 = 0; call2 < 3; call2 += 1) await call("shell", { command: "cat documents/doc.txt" });
    expect(readdirSync(path.join(root, COMMAND_OUTPUT_SPILL_DIR)).filter((name) => name.endsWith(".txt"))).toHaveLength(4);
  });

  it("saves to the sandbox's own toolOutputDir; an absolute folder's sed page needs no working-directory anchor", async () => {
    const { root, doc } = workspace();
    const written = new Map<string, string>();
    const container = bareSandbox(new LocalSandbox(root), {
      mode: "docker",
      toolOutputDir: "/tmp/omega-tool-output/",
      writeFile: async (file, content) => {
        written.set(file, content);
      },
      listFiles: async (dir) => [...written.keys()].filter((key) => key.startsWith(`${dir}/`)).map((key) => key.slice(dir.length + 1))
    });
    const { call } = setup(root, {}, container);
    const out = await call("shell", { command: "cat documents/doc.txt" });
    const saved = String((out.evidence as JsonObject).stdoutFile);
    expect(saved).toMatch(/^\/tmp\/omega-tool-output\/\d{13}-shell-stdout-[0-9a-f]{6}-\d+b\.txt$/u);
    expect(written.get(saved)).toBe(doc);
    expect(written.has("/tmp/omega-tool-output/.gitignore")).toBe(true);
    expect(notice(String(out.stdout))).toContain(`Full output saved to ${saved}. Continue in the shell with \`sed -n`);
  });

  it("when the output cannot be saved, still returns head and tail and says how to capture the rest", async () => {
    const { root, doc } = workspace();
    const readOnly = bareSandbox(new LocalSandbox(root), {
      writeFile: async () => {
        throw new Error("disk is busy");
      }
    });
    const { call } = setup(root, {}, readOnly);
    const out = await call("shell", { command: "cat documents/doc.txt" });
    const stdout = String(out.stdout);
    const lines = doc.split("\n");
    expect(out.exitCode).toBe(0);
    expect(stdout.endsWith(`${lines[2_999]}\n`)).toBe(true);
    expect(notice(stdout)).toContain("Saving the full output failed (disk is busy); rerun the command with its output redirected");
    expect(stdout).toContain(`]\n${lines[0]}\n`);
    expect((out.evidence as JsonObject).stdoutFile).toBeUndefined();
  });

  it("does not ask a sandbox that refused a save again, but retries after any other failure", async () => {
    const { root } = workspace();
    let refusals = 0;
    let hiccups = 0;
    const denied = bareSandbox(new LocalSandbox(root), {
      writeFile: async () => {
        refusals += 1;
        throw Object.assign(new Error("workspace:write is not granted to this agent"), { code: "syscall_denied" });
      }
    });
    const flaky = bareSandbox(new LocalSandbox(root), {
      writeFile: async () => {
        hiccups += 1;
        throw new Error("disk is busy");
      }
    });
    const deniedTools = setup(root, {}, denied);
    const first = String((await deniedTools.call("shell", { command: "cat documents/doc.txt" })).stdout);
    const second = String((await deniedTools.call("shell", { command: "cat documents/doc.txt" })).stdout);
    expect(refusals).toBe(1);
    expect(notice(first)).toContain("Saving the full output failed (workspace:write is not granted to this agent);");
    expect(notice(second)).toContain("(workspace:write is not granted to this agent; not retried in this sandbox)");
    const flakyTools = setup(root, {}, flaky);
    await flakyTools.call("shell", { command: "cat documents/doc.txt" });
    await flakyTools.call("shell", { command: "cat documents/doc.txt" });
    expect(hiccups).toBe(2);
  });

  it("keeps the newest 100 saved outputs and at most 64 MiB of them", async () => {
    const { root } = workspace();
    const dir = path.join(root, COMMAND_OUTPUT_SPILL_DIR);
    mkdirSync(dir);
    for (let stamp = 1; stamp <= 105; stamp += 1) writeFileSync(path.join(dir, `${String(stamp).padStart(13, "0")}-shell-stdout-aaaaaa-3b.txt`), "old");
    const { call } = setup(root);
    const saved = String(((await call("shell", { command: "cat documents/doc.txt" })).evidence as JsonObject).stdoutFile);
    const kept = readdirSync(dir).filter((name) => name.endsWith(".txt")).sort();
    expect(kept).toHaveLength(100);
    expect(kept[0]).toBe("0000000000007-shell-stdout-aaaaaa-3b.txt");
    expect(kept).toContain(path.basename(saved));

    const { root: other } = workspace();
    const big = path.join(other, COMMAND_OUTPUT_SPILL_DIR);
    mkdirSync(big);
    // Sizes are read from the names: four files of 20,000,000 bytes are 80 MB, so the oldest goes.
    for (let stamp = 1; stamp <= 4; stamp += 1) writeFileSync(path.join(big, `${String(stamp).padStart(13, "0")}-shell-stdout-aaaaaa-20000000b.txt`), "old");
    await setup(other).call("shell", { command: "cat documents/doc.txt" });
    expect(readdirSync(big).filter((name) => name.startsWith("000000000000")).sort()).toEqual([
      "0000000000002-shell-stdout-aaaaaa-20000000b.txt",
      "0000000000003-shell-stdout-aaaaaa-20000000b.txt",
      "0000000000004-shell-stdout-aaaaaa-20000000b.txt"
    ]);
  });

  it("caps one saved file at 16 MiB, at a line boundary, and says which lines it holds", async () => {
    const { root } = workspace(10);
    const { call } = setup(root);
    const command = "awk 'BEGIN { for (i = 1; i <= 460000; i++) printf \"row %07d abcdefghijklmnopqrstuvwxyz\\n\", i }'";
    const stdout = String((await call("shell", { command })).stdout);
    const saved = /Saved to (\S+): the first (\d+) bytes \(lines 1-(\d+)\); the rest was not kept\./u.exec(notice(stdout));
    expect(saved).not.toBeNull();
    const text = readFileSync(path.join(root, saved![1]!), "utf8");
    expect(Buffer.byteLength(text, "utf8")).toBe(Number(saved![2]));
    expect(Number(saved![2])).toBeLessThanOrEqual(COMMAND_OUTPUT_SAVE_MAX_BYTES);
    expect(Number(saved![2])).toBeGreaterThan(COMMAND_OUTPUT_SAVE_MAX_BYTES - 40);
    expect(text.endsWith("\n")).toBe(true);
    expect(text.split("\n")[Number(saved![3]) - 1]).toBe(`row ${String(Number(saved![3])).padStart(7, "0")} abcdefghijklmnopqrstuvwxyz`);
    expect(stdout.endsWith("row 0460000 abcdefghijklmnopqrstuvwxyz\n")).toBe(true);
  });

  it("when the runtime redacts tool results, the saved copy is redacted line for line and the continuation still lands", async () => {
    const key = `sk-proj-${"A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0"}`;
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun",
      "VTLw7onLRnrq0/IzW7yWR7QkrmBL7jTKEn5u+qKhbwKfBstIs+bMY2Zkp18gnTxK",
      "-----END RSA PRIVATE KEY-----"
    ];
    const lines = documentText(3_000).split("\n");
    lines.splice(1_500, 0, `export OPENAI_API_KEY=${key}`, ...pem);
    const { root, doc } = workspace(0, lines.join("\n"));
    const redacting = setup(root, {}, new LocalSandbox(root), { redactToolResultSecrets: true });
    const out = await redacting.call("shell", { command: "cat documents/doc.txt" });
    const savedText = readFileSync(path.join(root, String((out.evidence as JsonObject).stdoutFile)), "utf8");
    expect(savedText).not.toContain(key);
    expect(savedText).not.toContain("MIIEowIBAAKCAQEA");
    expect(savedText).toContain("export OPENAI_API_KEY=[REDACTED:secret.openai-key]");
    expect(savedText.split("\n")).toHaveLength(doc.split("\n").length);
    expect(savedText.split("\n")[1_505]).toBe(doc.split("\n")[1_505]);
    const next = continuation(String(out.stdout));
    const read = await redacting.call("file_read", { path: next.path, offset: next.offset });
    expect(String(read.content).split("\n")[0]).toBe(doc.split("\n")[next.offset - 1]);

    const plain = await setup(root).call("shell", { command: "cat documents/doc.txt" });
    expect(readFileSync(path.join(root, String((plain.evidence as JsonObject).stdoutFile)), "utf8")).toBe(doc);
  });

  it("says so when the sandbox itself kept only the start of a stream", async () => {
    const { root, doc } = workspace();
    const real = new LocalSandbox(root);
    const capped = bareSandbox(real, {
      readFileBytes: (file, max) => real.readFileBytes(file, max),
      run: async (command) => {
        const result = await real.run(command);
        return { ...result, stdoutTotalBytes: Buffer.byteLength(result.stdout, "utf8") * 3 };
      }
    });
    const { call } = setup(root, {}, capped);
    const bytes = Buffer.byteLength(doc, "utf8");
    const over = await call("terminal_exec", { command: "cat", args: ["documents/doc.txt"] });
    expect(notice(String(over.stdout))).toContain(
      `The sandbox kept only the first ${bytes} of the ${bytes * 3} bytes the command wrote; the rest was never captured. What the sandbox kept is saved to`
    );
    expect((over.evidence as JsonObject).stdoutBytes).toBe(bytes * 3);
    const within = String((await call("shell", { command: "head -n 2 documents/doc.txt" })).stdout);
    expect(within).toBe(`${doc.split("\n").slice(0, 2).join("\n")}\n[The sandbox kept only the first 74 of the 222 bytes the command wrote; the rest was never captured.]`);
  });

  it("says the sandbox kept the first and last parts when its maxOutputBytes cut the middle, and both tools ask for twice the saved file's cap", async () => {
    const { root } = workspace();
    const real = new LocalSandbox({ mode: "local", root, maxOutputBytes: 4_000 });
    const asked: (number | undefined)[] = [];
    const recorded = bareSandbox(real, {
      readFileBytes: (file, max) => real.readFileBytes(file, max),
      run: async (command) => {
        asked.push(command.maxOutputBytes);
        return real.run(command);
      }
    });
    const { call } = setup(root, {}, recorded);
    const over = await call("shell", { command: "awk 'BEGIN { for (i = 1; i <= 2000; i++) printf \"row %04d\\n\", i }'" });
    const text = String(over.stdout);
    // Within the inline budget, so the note follows the output.
    expect(text.endsWith(
      "row 2000\n[The sandbox kept the first and last parts of the 18000 bytes the command wrote; its marker line says how many bytes it dropped between them, which were never captured.]"
    )).toBe(true);
    expect(text).not.toContain("kept only the first");
    expect(text).toContain("[omega sandbox: 14000 bytes of stdout omitted here; kept the first 2000 and the last 2000 of 18000 bytes (maxOutputBytes 4000)]");
    await call("terminal_exec", { command: "echo", args: ["hi"] });
    expect(asked).toEqual([COMMAND_OUTPUT_SANDBOX_KEEP_BYTES, COMMAND_OUTPUT_SANDBOX_KEEP_BYTES]);
    expect(COMMAND_OUTPUT_SANDBOX_KEEP_BYTES).toBe(2 * COMMAND_OUTPUT_SAVE_MAX_BYTES);
  });

  it("names the host's file-reading tool when the host renamed file_read", async () => {
    const { root } = workspace();
    const { call } = setup(root, { fileReadToolName: "read" });
    const stdout = String((await call("terminal_exec", { command: "cat", args: ["documents/doc.txt"] })).stdout);
    expect(continuation(stdout, "read").path.startsWith(`${COMMAND_OUTPUT_SPILL_DIR}/`)).toBe(true);
  });
});
