// F-L04-03, decision D1: the Claude subscription option is a code-worker route that runs the user's
// own Claude Code (`claude`), which signs in through Anthropic's own flow. A fake `claude` written to
// a temporary directory stands in for it: it records what it was given and prints a Claude Code JSON
// result. Nothing contacts Anthropic.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codeWorkerCommand } from "./code-worker-command.js";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";

interface FakeRecord {
  readonly argv: readonly string[];
  readonly stdin: string;
  readonly cwd: string;
  readonly apiKey: string | null;
  readonly authToken: string | null;
}

function writeFakeClaude(dir: string, result: Record<string, unknown>): void {
  const file = path.join(dir, process.platform === "win32" ? "claude.exe" : "claude");
  writeFileSync(file, [
    `#!${process.execPath}`,
    "const fs = require('node:fs');",
    "let input = '';",
    "process.stdin.setEncoding('utf8');",
    "process.stdin.on('data', (chunk) => { input += chunk; });",
    "process.stdin.on('end', () => {",
    "  fs.writeFileSync(process.env.FAKE_CLAUDE_RECORD, JSON.stringify({",
    "    argv: process.argv.slice(2), stdin: input, cwd: process.cwd(),",
    "    apiKey: process.env.ANTHROPIC_API_KEY ?? null, authToken: process.env.ANTHROPIC_AUTH_TOKEN ?? null",
    "  }));",
    `  process.stdout.write(JSON.stringify(${JSON.stringify(result)}));`,
    `  process.exitCode = ${result.is_error === true ? 1 : 0};`,
    "});",
    ""
  ].join("\n"));
  chmodSync(file, 0o755);
}

describe("omega code-worker --provider claude-code", () => {
  let root: string;
  let bin: string;
  let sandbox: string;
  let record: string;
  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "omega-claude-route-"));
    bin = path.join(root, "bin");
    sandbox = path.join(root, "work");
    record = path.join(root, "record.json");
    mkdirSync(bin);
    mkdirSync(sandbox);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function run(args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number; out: string }> {
    const out: string[] = [];
    return codeWorkerCommand(["chat", ...args], {
      stdout: { write: (value: string) => (out.push(value), true) } as unknown as NodeJS.WriteStream,
      env,
      cwd: root
    }).then((code) => ({ code, out: out.join("") }));
  }

  it("runs the claude found on PATH with -p and JSON output, the task on stdin, in the sandbox root, without Omega's Anthropic credentials", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: false, result: "patched greet.sh", num_turns: 3, session_id: "s-1" });
    const result = await run(
      ["--provider", "claude-code", "--task", "fix greet.sh", "--sandbox-root", sandbox],
      { PATH: bin, FAKE_CLAUDE_RECORD: record, ANTHROPIC_API_KEY: "sk-ant-api03-METERED", ANTHROPIC_AUTH_TOKEN: "bearer-x" }
    );
    expect(result.code).toBe(0);
    expect(result.out).toContain("patched greet.sh");
    const seen = JSON.parse(readFileSync(record, "utf8")) as FakeRecord;
    expect(seen.argv.slice(0, 3)).toEqual(["-p", "--output-format", "json"]);
    expect(seen.stdin).toBe("fix greet.sh");
    expect(realpathSync(seen.cwd)).toBe(realpathSync(sandbox));
    expect(seen.apiKey).toBeNull();
    expect(seen.authToken).toBeNull();
    expect(result.out).toContain("health exited");
  });

  it("shows context usage and offers session resume after Claude Code reports a usage limit", async () => {
    writeFakeClaude(bin, {
      type: "result",
      subtype: "error_usage_limit",
      is_error: true,
      result: "You've hit your plan usage limit; resets at 04:00 UTC.",
      session_id: "s-limit",
      usage: { input_tokens: 2400, output_tokens: 600 }
    });
    const result = await run(
      ["--provider", "claude-code", "--task", "continue the patch", "--sandbox-root", sandbox, "--resume", "s-old"],
      { PATH: bin, FAKE_CLAUDE_RECORD: record }
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("usage limit");
    expect(result.out).toContain("resets at 04:00 UTC");
    expect(result.out).toContain("--resume s-limit");
    expect(result.out).toContain("2400 input tokens");
    expect(result.out).toContain("600 output tokens");
    const seen = JSON.parse(readFileSync(record, "utf8")) as FakeRecord;
    expect(seen.argv).toContain("--resume");
    expect(seen.argv).toContain("s-old");
  });

  it("fails with a clear error when Claude Code is not installed", async () => {
    await expect(run(["--provider", "claude-code", "--task", "fix it", "--sandbox-root", sandbox], { PATH: bin }))
      .rejects.toThrow(/Claude Code \(`claude`\) was not found[\s\S]*omega login claude/);
  });

  it("refuses, by name, a code-worker flag the Claude Code route cannot honour", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: false, result: "x" });
    await expect(run(
      ["--provider", "claude-code", "--task", "fix it", "--sandbox-root", sandbox, "--mailbox-store", "m.json"],
      { PATH: bin, FAKE_CLAUDE_RECORD: record }
    )).rejects.toThrow(/--mailbox-store/);
  });

  it("refuses the --flag=value form by name instead of ignoring the value", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "success", is_error: false, result: "x" });
    await expect(run(
      ["--provider", "claude-code", "--task", "fix it", `--sandbox-root=${sandbox}`],
      { PATH: bin, FAKE_CLAUDE_RECORD: record }
    )).rejects.toThrow(/--sandbox-root=<value>[\s\S]*--sandbox-root <value>/);
    expect(existsSync(record)).toBe(false);
  });

  it("a Claude Code error result exits 1 and shows what Claude Code said", async () => {
    writeFakeClaude(bin, { type: "result", subtype: "error_max_turns", is_error: true, result: "Reached max turns", num_turns: 1 });
    const result = await run(
      ["--provider", "claude-code", "--task", "fix it", "--sandbox-root", sandbox, "--max-turns", "1"],
      { PATH: bin, FAKE_CLAUDE_RECORD: record }
    );
    expect(result.code).toBe(1);
    expect(result.out).toContain("Reached max turns");
  });

  it("--provider anthropic --auth-mode oauth is refused and points at the Claude Code route", async () => {
    await expect(codeWorkerProviderFromArgs(
      ["--provider", "anthropic", "--auth-mode", "oauth"],
      { env: { OMEGA_CODE_WORKER_OAUTH_TOKEN: "sk-ant-oat01-X" } as NodeJS.ProcessEnv }
    )).rejects.toThrow(/--provider claude-code/);
  });
});
