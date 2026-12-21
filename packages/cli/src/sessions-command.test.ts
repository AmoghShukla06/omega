import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerLiveSession } from "./chat/live-sessions.js";
import { sessionsCommand, watchLiveSessions } from "./sessions-command.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function capture() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (text: string) => { out += text; return true; } },
    stderr: { write: (text: string) => { err += text; return true; } },
    out: () => out,
    err: () => err
  };
}

describe("omega sessions", () => {
  it("imports a sample history into this folder's chat sessions", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-cmd-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const dir = path.join(root, "home", ".codex", "sessions", "2026", "12", "02");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "rollout-1.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "cx-1", cwd: workspace } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] } })
    ].join("\n"));
    const io = capture();
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    expect(await sessionsCommand(["import", "--from", "codex", "--home", path.join(root, "home"), "--workspace", workspace, "--json"], { ...io, env })).toBe(0);
    const receipt = JSON.parse(io.out().trim()) as { sessionsImport: { landed: Array<{ sessionId: string; outcome: string }> } };
    expect(receipt.sessionsImport.landed).toEqual([expect.objectContaining({ sessionId: "import-codex-cx-1", outcome: "imported" })]);
  });

  it("lists running sessions with --live", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-live-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const live = registerLiveSession({ sessionId: "chat-live", workspace: "/w", surface: "line", env, pid: process.pid });
    const io = capture();
    expect(await sessionsCommand(["--live"], { ...io, env })).toBe(0);
    expect(io.out()).toContain("chat-live");
    live.close();
  });

  it("refreshes the live dashboard until its signal is aborted", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-watch-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const live = registerLiveSession({ sessionId: "chat-watch", workspace: "/work/watch", surface: "line", env, pid: process.pid });
    const io = capture();
    const controller = new AbortController();
    expect(await sessionsCommand(["--live", "--watch"], {
      ...io,
      env,
      watch: {
        signal: controller.signal,
        sleep: async () => { controller.abort(); }
      }
    })).toBe(0);
    expect(io.out()).toContain("Waiting on you first");
    expect(io.out()).toContain("cd /work/watch && omega chat --resume chat-watch");
    live.close();
  });

  it("clears a real terminal before each live dashboard frame", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-tty-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const writes: string[] = [];
    const controller = new AbortController();
    await watchLiveSessions({
      env,
      out: { isTTY: true, write: (text: string) => writes.push(text) },
      signal: controller.signal,
      intervalMs: 10,
      clearScreen: true,
      sleep: async () => { controller.abort(); }
    });
    expect(writes[0]?.startsWith("\u001b[2J\u001b[H")).toBe(true);
    expect(writes[0]).not.toContain("\\u001b");
  });

  it("explains usage errors", async () => {
    const io = capture();
    expect(await sessionsCommand(["import"], io)).toBe(2);
    expect(io.err()).toContain("needs --from claude-code|codex");
    const other = capture();
    expect(await sessionsCommand(["import", "--from", "cursor"], other)).toBe(2);
    expect(other.err()).toContain("cannot read \"cursor\"");
    const watchJson = capture();
    expect(await sessionsCommand(["--live", "--watch", "--json"], watchJson)).toBe(2);
    expect(watchJson.err()).toContain("cannot combine --json and --watch");
    const help = capture();
    expect(await sessionsCommand(["--help"], help)).toBe(0);
    expect(help.out()).toContain("omega sessions --live [--json] [--watch]");
  });
});
