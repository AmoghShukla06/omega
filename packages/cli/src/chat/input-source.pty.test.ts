import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { directoryTrustStorePath, recordDirectoryTrustDecision } from "./directory-trust.js";

/**
 * input-source.ts through a real PTY: the readline line source only runs when stdin is a terminal, so
 * these drive a real `omega chat --classic` child under a pseudo-terminal (scripts/tui-e2e/line_mode_pty.py):
 * Tab completion, the Ctrl-X Ctrl-E external-editor round trip, an editor that fails, and history recall.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, "../../dist/index.js");
const DRIVER = path.resolve(here, "../../scripts/tui-e2e/line_mode_pty.py");

function setup(options: { readonly trusted?: boolean } = {}): { ws: string; home: string; root: string } {
  const root = mkdtempSync(path.join(tmpdir(), "omega-line-pty-"));
  const ws = path.join(root, "ws");
  const home = path.join(root, "home");
  mkdirSync(path.join(ws, ".omega"), { recursive: true });
  mkdirSync(home);
  writeFileSync(path.join(ws, ".omega", "chat.config.json"), JSON.stringify({
    backend: "echo", model: "echo", setup: { completedAt: "2026-06-20T00:00:00.000Z", smokePreference: "local-no-secret" }
  }));
  // The operator trusted this workspace: an undecided directory stops at the trust card before the first prompt.
  // The PTY child runs with HOME=<home> and no OMEGA_HOME, so its Omega home is <home>/.omega.
  if (options.trusted !== false) recordDirectoryTrustDecision({ workspaceRoot: ws, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: path.join(home, ".omega") } });
  return { ws, home, root };
}

function drive(steps: unknown[], env: Record<string, string> = {}, options: { readonly trusted?: boolean } = {}): { ok: boolean; failedWait: string | null; transcript: string; home: string } {
  const { ws, home } = setup(options);
  const result = spawnSync("python3", ["-I", DRIVER, CLI, ws, home, JSON.stringify(steps)], {
    encoding: "utf8",
    timeout: 120_000,
    env: { PATH: process.env.PATH ?? "", LINE_PTY_ENV: JSON.stringify(env) }
  });
  return { ...(JSON.parse(result.stdout) as { ok: boolean; failedWait: string | null; transcript: string }), home };
}

describe("interactive line source (real PTY)", () => {
  it("completes a slash command on Tab, lists candidates on a second Tab, and recalls history with Up", () => {
    const run = drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "/statusl\t"], ["wait", "/statusline", 5],       // only completion can produce 'ine'
      ["send", "\u0015"],
      // second Tab lists every candidate; /stats (an alias of /usage) is one only the list can print (TUI-B09: /stickers, which
      // this used to wait for, is retired and no longer completes)
      ["send", "/st\t"], ["sleep", 0.5], ["send", "\t"], ["wait", "/stats", 5],
      ["send", "\u0015"],
      ["send", "first line\r"], ["wait", "Echo: first line", 20],
      ["send", "\u001b[A"], ["send", "\r"], ["wait", "Echo: first line", 20], // Up recalls it, Enter resubmits
      ["send", "/exit\r"], ["wait", "ended", 20]
    ]);
    expect(run.failedWait).toBeNull();
    expect(run.ok).toBe(true);
    expect(run.transcript.match(/Echo: first line/g)?.length).toBeGreaterThanOrEqual(2);
  }, 150_000);

  it("Ctrl-X Ctrl-E round-trips the current line through $EDITOR and submits the edited text", () => {
    const { ws, home, root } = setup();
    const editor = path.join(root, "fake-editor.sh");
    writeFileSync(editor, "#!/bin/sh\nprintf 'edited in the editor' > \"$1\"\n");
    chmodSync(editor, 0o755);
    const result = spawnSync("python3", ["-I", DRIVER, CLI, ws, home, JSON.stringify([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "draft text"], ["send", "\u0018\u0005"],
      ["sleep", 1.5], ["send", "\r"], ["wait", "Echo: edited in the editor", 20],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ])], { encoding: "utf8", timeout: 120_000, env: { PATH: process.env.PATH ?? "", LINE_PTY_ENV: JSON.stringify({ EDITOR: editor, VISUAL: "" }) } });
    const run = JSON.parse(result.stdout) as { ok: boolean; failedWait: string | null; transcript: string };
    expect(run.failedWait).toBeNull();
    expect(run.transcript).not.toContain("Echo: draft text");
  }, 150_000);

  it("a missing editor leaves the typed line intact", () => {
    const run = drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "keep me"], ["send", "\u0018\u0005"], ["sleep", 1], ["send", "\r"],
      ["wait", "Echo: keep me", 20], ["send", "/exit\r"], ["wait", "ended", 20]
    ], { EDITOR: "/nonexistent/editor-xyz", VISUAL: "" });
    expect(run.failedWait).toBeNull();
    expect(run.transcript).toContain("Echo: keep me");
  }, 150_000);

  it("an undecided folder asks for trust before the first prompt and, left undecided, runs the line source reduced", () => {
    const run = drive([
      ["wait", "Trust this folder?", 60], ["sleep", 0.5],
      ["send", "\r"], ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "hello\r"], ["wait", "Echo: hello", 20],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ], {}, { trusted: false });
    expect(run.failedWait).toBeNull();
    expect(run.ok).toBe(true);
    expect(run.transcript).toContain("this folder stays undecided, so this session runs reduced (nothing saved)");
    expect(run.transcript).toContain("Project chat config setup.completedAt, setup.smokePreference not used: this directory is not trusted");
    expect(run.transcript).toContain("this directory is running REDUCED (directory trust)");
    expect(run.transcript.indexOf("Trust this folder?")).toBeLessThan(run.transcript.indexOf("Echo: hello"));
    expect(existsSync(directoryTrustStorePath({ OMEGA_HOME: path.join(run.home, ".omega") }))).toBe(false);
  }, 150_000);

  it("a message typed at the trust question is not sent, and Up brings it back at the prompt", () => {
    const run = drive([
      ["wait", "Trust this folder?", 60], ["sleep", 0.5],
      ["send", "say hello there\r"], ["wait", "Your message is kept", 20], ["sleep", 0.5],
      ["send", "\r"], ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "\u001b[A"], ["send", "\r"], ["wait", "Echo: say hello there", 20],
      ["send", "/exit\r"], ["wait", "ended (1 turn)", 20]
    ], {}, { trusted: false });
    expect(run.failedWait).toBeNull();
    expect(run.ok).toBe(true);
  }, 150_000);
});
