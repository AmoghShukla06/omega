import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatSendCommand } from "./operator-send.js";
import { registerLiveSession } from "./live-sessions.js";
import { createOperatorChannel } from "./tui/operator-channel.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    stdout: {
      write(text: string) {
        stdout += text;
      },
    },
    stderr: {
      write(text: string) {
        stderr += text;
      },
    },
    out: () => stdout,
    err: () => stderr,
  };
}

describe("omega chat send", () => {
  it("submits to the matching live TUI and returns an admission receipt", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-chat-send-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, ".omega") };
    const submitted: string[] = [];
    const channel = createOperatorChannel({
      env,
      sessionId: () => "chat-session-1",
      submit: (text) => {
        submitted.push(text);
        return { accepted: true, turnId: "chat-session-1:4:receipt" };
      },
    });
    const live = registerLiveSession({
      sessionId: "chat-session-1",
      workspace: root,
      surface: "fullscreen",
      env,
      pid: process.pid,
      controlSocket: channel.socketPath,
    });
    await vi.waitFor(() => expect(existsSync(channel.socketPath)).toBe(true));

    const io = capture();
    await expect(
      chatSendCommand(["--session", "chat-session-1", "hello", "from", "automation", "--json"], {
        ...io,
        env,
      }),
    ).resolves.toBe(0);

    expect(submitted).toEqual(["hello from automation"]);
    expect(JSON.parse(io.out())).toEqual({
      ok: true,
      sessionId: "chat-session-1",
      turnId: "chat-session-1:4:receipt",
    });
    live.close();
    channel.close();
  });

  it("refuses an empty prompt before opening a channel", async () => {
    const io = capture();
    await expect(chatSendCommand(["--session", "chat-session-1"], io)).resolves.toBe(2);
    expect(io.err()).toContain("needs a prompt");
  });
});
