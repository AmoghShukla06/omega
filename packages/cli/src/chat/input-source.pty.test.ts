import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

interface Run { ok: boolean; failedWait: string | null; transcript: string; pasteMode: "on" | "off" | null }

// Asynchronous: a worker blocked for a minute by spawnSync loses its connection to vitest.
async function runDriver(at: { readonly ws: string; readonly home: string }, steps: unknown[], childEnv: Record<string, string> = {}, driverEnv: Record<string, string> = {}): Promise<Run> {
  const child = spawn("python3", ["-I", DRIVER, CLI, at.ws, at.home, JSON.stringify(steps)], {
    stdio: ["ignore", "pipe", "inherit"],
    timeout: 120_000,
    env: { PATH: process.env.PATH ?? "", LINE_PTY_ENV: JSON.stringify(childEnv), ...driverEnv }
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  await new Promise((resolve) => { child.once("close", resolve); });
  return JSON.parse(output) as Run;
}

async function drive(steps: unknown[], env: Record<string, string> = {}, options: { readonly trusted?: boolean } = {}): Promise<Run & { home: string }> {
  const at = setup(options);
  return { ...await runDriver(at, steps, env), home: at.home };
}

/** Text as a terminal in bracketed-paste mode sends it. */
const paste = (text: string): string => `\u001b[200~${text.replaceAll("\n", "\r")}\u001b[201~`;

describe("interactive line source (real PTY)", () => {
  it("completes a slash command on Tab, lists candidates on a second Tab, and recalls history with Up", async () => {
    const run = await drive([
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

  it("Ctrl-X Ctrl-E round-trips the current line through $EDITOR and submits the edited text", async () => {
    const { ws, home, root } = setup();
    const editor = path.join(root, "fake-editor.sh");
    writeFileSync(editor, "#!/bin/sh\nprintf 'edited in the editor' > \"$1\"\n");
    chmodSync(editor, 0o755);
    const run = await runDriver({ ws, home }, [
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "draft text"], ["send", "\u0018\u0005"],
      ["sleep", 1.5], ["send", "\r"], ["wait", "Echo: edited in the editor", 20],
      ["send", "/exit\r"], ["wait", "ended", 20]
    ], { EDITOR: editor, VISUAL: "" });
    expect(run.failedWait).toBeNull();
    expect(run.transcript).not.toContain("Echo: draft text");
  }, 150_000);

  it("a missing editor leaves the typed line intact", async () => {
    const run = await drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "keep me"], ["send", "\u0018\u0005"], ["sleep", 1], ["send", "\r"],
      ["wait", "Echo: keep me", 20], ["send", "/exit\r"], ["wait", "ended", 20]
    ], { EDITOR: "/nonexistent/editor-xyz", VISUAL: "" });
    expect(run.failedWait).toBeNull();
    expect(run.transcript).toContain("Echo: keep me");
  }, 150_000);

  it("an undecided folder asks for trust before the first prompt and, left undecided, runs the line source reduced", async () => {
    const run = await drive([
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

  it("sends one bracketed paste as one prompt and turns paste mode off when a signal ends the chat", async () => {
    const run = await drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", paste("first pasted line\nsecond\tpasted line\n\n/help\nlast pasted line\n")], ["sleep", 1],
      ["send", "\r"], ["wait", "Echo: first pasted line", 20], ["sleep", 3]
    ]);
    expect(run.failedWait).toBeNull();
    expect(run.transcript.match(/Echo: /g)).toHaveLength(1);
    expect(run.transcript.slice(run.transcript.indexOf("Echo: "))).toMatch(/second\s+pasted line\s+\/help\s+last pasted line/);
    expect(run.pasteMode).toBe("off");
  }, 150_000);

  it("sends a block without paste markers as one prompt, and still runs commands written in one go", async () => {
    const run = await drive([
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "first raw line\rsecond raw line\r"], ["wait", "Echo: first raw line", 20], ["sleep", 2],
      ["send", "goodbye\r/exit\r"], ["wait", "ended (2 turns)", 20]
    ]);
    expect(run.failedWait).toBeNull();
    expect(run.transcript).not.toContain("Echo: second raw line");
    expect(run.pasteMode).toBe("off");
  }, 150_000);

  it("does not take pasted lines as the trust answer", async () => {
    const run = await drive([
      ["wait", "Trust this folder?", 60], ["sleep", 0.5],
      ["send", paste("trust\nhello\n")], ["wait", "Pasted lines are not used as an answer", 10],
      ["send", "trust\rhello\r"], ["wait", "Pasted lines are not used as an answer", 10],
      ["send", "\r"], ["wait", "this folder stays undecided", 20]
    ], {}, { trusted: false });
    expect(run.failedWait).toBeNull();
    expect(existsSync(directoryTrustStorePath({ OMEGA_HOME: path.join(run.home, ".omega") }))).toBe(false);
  }, 150_000);

  it.each([["Ctrl-C", "\u0003"], ["/stop", "/stop\r"]])("%s stops the turn, drops the paste waiting behind it and keeps the chat open", async (_name, stop) => {
    const prompts: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
      request.on("end", () => {
        prompts.push(body);
        // The first turn hangs until it is stopped.
        if (body.includes("first turn") && !body.includes("after the stop")) return;
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end(`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "stub", choices: [{ index: 0, delta: { role: "assistant", content: "answered" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { ws, home } = setup();
    const steps = [
      ["wait", "complete", 60], ["sleep", 1.5],
      ["send", "first turn\r"], ["wait", "generating", 20], ["sleep", 1],
      ["send", paste("waiting paste\nsecond line\n")], ["send", "\r"], ["sleep", 0.5],
      ["send", stop], ["wait", "interrupted — stopped mid-turn", 20], ["sleep", 2],
      ["send", "after the stop\r"], ["wait", "answered", 20]
    ];
    try {
      const run = await runDriver({ ws, home }, steps, {
        OMEGA_MODEL_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, OMEGA_MODEL: "stub", OMEGA_MODEL_API_KEY: "stub"
      }, { LINE_PTY_BACKEND: "gateway" });
      expect(run.failedWait, run.transcript.slice(-1500)).toBeNull();
      expect(run.transcript).toContain("cleared 1 waiting pasted input");
      expect(prompts.filter((body) => body.includes("waiting paste"))).toEqual([]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  }, 150_000);

  it("a message typed at the trust question is not sent, and Up brings it back at the prompt", async () => {
    const run = await drive([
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
