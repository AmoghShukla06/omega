import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  formatBackendSlashSilentReceipt,
  formatQuickShellSilentReceipt,
  formatSlashCommandFailure,
  formatSlashCommandSilentReceipt,
} from "./slash-failure-copy.js";

describe("formatSlashCommandFailure (failed backend slash copy)", () => {
  it("an unknown model names the miss and points at /model, not a silent hit-an-error", () => {
    const text = formatSlashCommandFailure("/model gpt-9", new Error("unknown model provider: gpt-9"));
    const lines = text.split("\n");
    expect(lines[0]).toBe("/model hit an error. [TUI-COMMAND-001]");
    expect(text).toContain("unknown model provider: gpt-9");
    expect(text).toContain("Fix: type /model to pick one, or run `omega models` to see the catalog.");
    expect(text).not.toContain("Try /help /model");
  });

  it("token = the FIRST whitespace-delimited word of the submitted line", () => {
    const text = formatSlashCommandFailure("/mcp add my-server --cmd foo", new Error("bad args"));
    expect(text.split("\n")[0]).toBe("/mcp hit an error. [TUI-COMMAND-001]");
    expect(text).toContain("bad args");
    expect(text).toContain("Try /help /mcp for usage.");
  });

  it("collapses multi-line backend internals to one redacted cause line", () => {
    const err = new Error("config unreadable\nENOENT: no such file\n  at readFileSync (…)");
    const lines = formatSlashCommandFailure("/config", err).split("\n");
    expect(lines[0]).toBe("/config hit an error. [TUI-COMMAND-001]");
    expect(lines[1]).toContain("config unreadable");
    expect(lines[1]).not.toContain("\n");
    expect(lines[2]).toBe("Try /help /config for usage.");
    expect(lines).toHaveLength(3);
  });

  it("uses the same stable copy for non-Error throwables and empty messages", () => {
    expect(formatSlashCommandFailure("/diff", "boom.").split("\n")[0]).toBe("/diff hit an error. [TUI-COMMAND-001]");
    expect(formatSlashCommandFailure("/diff", "boom.")).toContain("boom.");
    const empty = formatSlashCommandFailure("/diff", new Error(""));
    expect(empty.split("\n")[0]).toBe("/diff hit an error. [TUI-COMMAND-001]");
    expect(empty).toContain("Try /help /diff for usage.");
  });

  it("redacts credentials out of a slash-command cause and points a 401 at /login", () => {
    const secret = "sk-ant-slash-secret-424242";
    const text = formatSlashCommandFailure("/login", new Error(`401 Bearer ${secret}`));
    expect(text).toContain("401");
    expect(text).toContain("Bearer [redacted]");
    expect(text).not.toContain(secret);
    expect(text).toContain("Fix: type /login to sign in again or choose an API key.");
    expect(text).not.toContain("Try /help /login");
  });

  it("a sandbox denial on a slash command points at /sandbox, not /help", () => {
    const text = formatSlashCommandFailure("/diff", new Error("denied by sandbox: git is not permitted"));
    expect(text).toContain("denied by sandbox: git is not permitted");
    expect(text).toContain("Fix: type /sandbox to see what's allowed, or /mode to change permission posture.");
    expect(text).not.toContain("Try /help /diff");
  });

  it("a network failure on a slash command points at the connection, not /help", () => {
    const text = formatSlashCommandFailure("/login", new Error("fetch failed: connect ECONNREFUSED 1.2.3.4:443"));
    expect(text).toContain("ECONNREFUSED");
    expect(text).toContain("Fix: check your internet connection and retry.");
    expect(text).not.toContain("Try /help /login");
  });

  it("localizes the heading and recovery guidance when the host selects Spanish", () => {
    const text = formatSlashCommandFailure("/login", new Error("401 Bearer sk-ant-locale-secret"), "es");
    expect(text).toContain("/login encontró un error. [TUI-COMMAND-001]");
    expect(text).toContain("Solución: escribe /login");
    expect(text).toContain("Bearer [redacted]");
    expect(text).not.toContain("sk-ant-locale-secret");
  });
});

// X-6 (a) — "no command may look live and do nothing". A bare "(no output)" was the one string that
// made a real-but-quiet result and a dropped command look identical on screen.
describe("X-6 (a) silent-command receipts replace the bare (no output)", () => {
  it("a registered command that printed nothing says it ran, and where to look", () => {
    const text = formatSlashCommandSilentReceipt("/forget stale-fact");
    expect(text).not.toBe("(no output)");
    expect(text.split("\n")[0]).toBe("/forget ran and produced no output. [TUI-COMMAND-002]");
    expect(text).toContain("found and executed");
    expect(text).toContain("Try /help /forget");
  });

  it("the backend bridge admits it cannot tell quiet from unknown", () => {
    const text = formatBackendSlashSilentReceipt("/nonesuch --json");
    expect(text.split("\n")[0]).toBe("/nonesuch produced no output. [TUI-BRIDGE-003]");
    expect(text).toContain("isn't a command this build knows");
    expect(text).toContain("Try /help /nonesuch");
  });

  it("a failed model call shows the classified message and the provider's short reason, not its raw response", () => {
    const text = formatSlashCommandFailure("/compact", new Error('Model provider fixture failed: 503 {"error":{"message":"upstream detail MARKER-1"}}'));
    expect(text).toContain("/compact hit an error. [TUI-COMMAND-001]");
    expect(text).toContain("rate-limiting or overloaded");
    expect(text).toContain("Provider: upstream detail MARKER-1");
    expect(text).not.toContain('{"error"');
    expect(text).not.toContain("for usage");
  });

  it("a silent quick shell reports the command's own result, not a swallow", () => {
    expect(formatQuickShellSilentReceipt("touch /tmp/x")).toBe("touch finished and printed nothing.");
  });
});

// X-6 (a) regression pin — the class ("palette lies") was closed once and must not come back. A bare
// "(no output)" in any user-visible fallback is the signature of a command that looked live and did
// nothing, so the three surfaces that used to print it are scanned directly.
describe("X-6 (a) no TUI surface renders a bare (no output)", () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const file of ["live-controller.ts", "backend-bridge.ts"]) {
    it(`${file} has no bare "(no output)" fallback`, () => {
      const source = readFileSync(path.join(here, file), "utf8");
      const offenders = source
        .split("\n")
        .map((line, index) => ({ line: line.trim(), index: index + 1 }))
        .filter((row) => row.line.includes('"(no output)"') && !row.line.startsWith("//"));
      expect(offenders, `${file}: ${JSON.stringify(offenders)}`).toEqual([]);
    });
  }
});
