import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerLiveSession } from "./chat/live-sessions.js";
import { sessionsCommand } from "./sessions-command.js";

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

  it("inspects and messages an opted-in session", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-message-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    const live = registerLiveSession({ sessionId: "chat-share", workspace: root, surface: "line", env, pid: process.pid, messaging: true });
    live.update({ lastPrompt: "first question", lastReply: "first answer" });
    const inspect = capture();
    expect(await sessionsCommand(["inspect", "chat-share", "--workspace", root, "--json"], { ...inspect, env })).toBe(0);
    expect(JSON.parse(inspect.out()).liveSession.lastReply).toBe("first answer");
    const message = capture();
    expect(await sessionsCommand(["message", "chat-share", "--text", "please check this", "--workspace", root, "--json"], { ...message, env })).toBe(0);
    expect(JSON.parse(message.out()).sent.toSessionId).toBe("chat-share");
    live.close();
  });

  it("keeps a model's own shell to chats in its own workspace", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-toolcall-"));
    roots.push(root);
    const other = path.join(root, "other");
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega"), OMEGA_TOOL_CALL: "omega chat" };
    const live = registerLiveSession({ sessionId: "chat-elsewhere", workspace: other, surface: "line", env, pid: process.pid, messaging: true });
    live.update({ lastPrompt: "private question", lastReply: "private answer" });
    const message = capture();
    expect(await sessionsCommand(["message", "chat-elsewhere", "--text", "do this", "--workspace", other], { ...message, env, workspace: root })).toBe(2);
    expect(message.err()).toContain("Omega tool call");
    const inspect = capture();
    expect(await sessionsCommand(["inspect", "chat-elsewhere", "--workspace", other, "--json"], { ...inspect, env, workspace: root })).toBe(2);
    expect(inspect.out()).not.toContain("private answer");
    live.close();
  });

  it("explains usage errors", async () => {
    const io = capture();
    expect(await sessionsCommand(["import"], io)).toBe(2);
    expect(io.err()).toContain("needs --from claude-code|codex");
    const other = capture();
    expect(await sessionsCommand(["import", "--from", "cursor"], other)).toBe(2);
    expect(other.err()).toContain("cannot read \"cursor\"");
    const help = capture();
    expect(await sessionsCommand(["--help"], help)).toBe(0);
    expect(help.out()).toContain("omega sessions import --from claude-code|codex");
  });
});
