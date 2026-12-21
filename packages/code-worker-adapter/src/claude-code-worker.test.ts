// The Claude Code launcher: Omega runs the user's own `claude` binary as a
// code worker. Lookup, argv and environment are pure; the run itself is exercised by the CLI route test
// with a fake binary.
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  claudeCodeWorkerArgs,
  claudeCodeWorkerEnv,
  findClaudeCodeBinary,
  parseClaudeCodeResult
} from "./index.js";

describe("Claude Code worker launcher", () => {
  it("finds an executable `claude` on PATH and reports a clear reason when there is none", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-bin-"));
    const empty = mkdtempSync(path.join(tmpdir(), "omega-claude-empty-"));
    try {
      const file = path.join(dir, "claude");
      writeFileSync(file, "#!/bin/sh\n");
      chmodSync(file, 0o755);
      expect(findClaudeCodeBinary({ env: { PATH: `${empty}${path.delimiter}${dir}` }, platform: "linux" })).toEqual({ ok: true, path: file });
      const missing = findClaudeCodeBinary({ env: { PATH: empty }, platform: "linux" });
      expect(missing.ok).toBe(false);
      expect(missing.ok ? "" : missing.reason).toMatch(/Claude Code \(`claude`\) was not found/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("a file that is not executable is not taken for Claude Code", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-claude-noexec-"));
    try {
      writeFileSync(path.join(dir, "claude"), "not a program\n", { mode: 0o644 });
      expect(findClaudeCodeBinary({ env: { PATH: dir }, platform: "linux" }).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs print mode with a JSON result in Claude Code's default permission mode; model and turn limit are passed through", () => {
    expect(claudeCodeWorkerArgs()).toEqual(["-p", "--output-format", "json", "--permission-mode", "default"]);
    expect(claudeCodeWorkerArgs({ model: "sonnet", maxTurns: 4, permissionMode: "plan" })).toEqual([
      "-p", "--output-format", "json", "--permission-mode", "plan", "--model", "sonnet", "--max-turns", "4"
    ]);
  });

  it("removes ANTHROPIC_API_KEY and ANTHROPIC_AUTH_TOKEN so Claude Code uses its own sign-in, and keeps everything else", () => {
    expect(claudeCodeWorkerEnv({ PATH: "/bin", HOME: "/h", ANTHROPIC_API_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t" })).toEqual({ PATH: "/bin", HOME: "/h" });
  });

  it("reads Claude Code's JSON result: success, an error result, and output that is not a result", () => {
    expect(parseClaudeCodeResult(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", num_turns: 2, session_id: "s", total_cost_usd: 0.01 })))
      .toEqual({ subtype: "success", isError: false, result: "done", numTurns: 2, sessionId: "s", totalCostUsd: 0.01 });
    expect(parseClaudeCodeResult(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true })))
      .toEqual({ subtype: "error_max_turns", isError: true });
    expect(parseClaudeCodeResult("Invalid API key · Please run /login")).toBeUndefined();
  });
});
