import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerLiveSession } from "./chat/live-sessions.js";
import { openChatSessionStore } from "./chat/session-controls.js";
import { fileTuiInputHistoryStore, tuiInputHistoryFilePath } from "./chat/tui/input-history-store.js";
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

  it("lists saved sessions from all known workspaces", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-everywhere-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    const store = (await import("./chat/session-controls.js")).openChatSessionStore([], workspace, {}, env);
    await store.create({
      agent: { id: "omega-chat", name: "Omega", instructions: "test", model: "fixture", sandbox: { mode: "none" } },
      input: { input: "", sessionId: "saved", workspaceId: "app" },
      metadata: { chatSessionId: "saved", transcript: [], chatSessionProtocol: "omega-chat-session-transcript/v0", projectId: "app" }
    });
    const io = capture();
    expect(await sessionsCommand(["list", "--all-projects", "--json"], { ...io, env })).toBe(0);
    const parsed = JSON.parse(io.out()) as { count: number; sessions: Array<{ id: string; folder: string }> };
    expect(parsed.count).toBe(1);
    expect(parsed.sessions[0]).toEqual(expect.objectContaining({ id: "saved", folder: workspace }));
  });

  it("rm permanently removes a saved session and its prompts", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-sessions-rm-"));
    roots.push(root);
    const workspace = path.join(root, "app");
    mkdirSync(workspace, { recursive: true });
    const env = { HOME: path.join(root, "home"), OMEGA_HOME: path.join(root, "omega") };
    const store = openChatSessionStore([], workspace, { notify: () => {} }, env);
    await store.create({
      agent: { id: "omega-chat", name: "Omega", instructions: "test", model: "fixture", sandbox: { mode: "none" } },
      input: { input: "", sessionId: "rm-me", workspaceId: path.basename(workspace) },
      metadata: { chatSessionId: "rm-me", projectId: path.basename(workspace), transcript: [{ role: "user", content: "sensitive prompt" }] }
    });
    const inputHistory = fileTuiInputHistoryStore(tuiInputHistoryFilePath(env));
    inputHistory.append("keep this");
    inputHistory.append("sensitive prompt");
    const io = capture();
    expect(await sessionsCommand(["rm", "rm-me", "--confirm", "--workspace", workspace, "--json"], { ...io, env, workspace })).toBe(0);
    expect(JSON.parse(io.out()).sessionDelete).toMatchObject({ ok: true, sessionId: "rm-me" });
    expect(await store.list()).toEqual([]);
    expect(fileTuiInputHistoryStore(tuiInputHistoryFilePath(env)).load()).toEqual(["keep this"]);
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
