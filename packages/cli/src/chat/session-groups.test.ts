import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createBroadcastSlashCommand,
  createSessionGroupsSlashCommand,
  readSessionGroups,
} from "./session-groups.js";
import { registerLiveSession, takeLiveSessionMessages } from "./live-sessions.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(): {
  readonly env: NodeJS.ProcessEnv;
  readonly output: { write(value: string): boolean };
  readonly text: () => string;
} {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-session-groups-"));
  roots.push(root);
  const chunks: string[] = [];
  return {
    env: { HOME: root, OMEGA_HOME: path.join(root, "omega") },
    output: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

describe("session groups", () => {
  it("persists named membership and broadcasts to live sessions", async () => {
    const f = fixture();
    const groups = createSessionGroupsSlashCommand({
      io: { stdout: f.output, env: f.env },
      json: false,
      env: f.env,
    });
    await groups.run("/sessions group create backend", undefined as never);
    await groups.run("/sessions group add backend chat-a chat-b", undefined as never);
    expect(readSessionGroups(f.env)).toEqual([
      { name: "backend", sessionIds: ["chat-a", "chat-b"] },
    ]);

    const live = registerLiveSession({
      sessionId: "chat-a",
      workspace: "/work/a",
      surface: "line",
      env: f.env,
      pid: process.pid,
    });
    const broadcast = createBroadcastSlashCommand({
      io: { stdout: f.output, env: f.env },
      json: false,
      env: f.env,
    });
    await broadcast.run("/broadcast backend rebase on main", undefined as never);
    expect(takeLiveSessionMessages(process.pid, { env: f.env })).toEqual(["rebase on main"]);
    expect(f.text()).toContain("1 queued");
    expect(f.text()).toContain("offline  chat-b");
    live.close();
  });

  it("returns a per-session JSON delivery receipt and does not run a model turn", async () => {
    const f = fixture();
    const groups = createSessionGroupsSlashCommand({
      io: { stdout: f.output, env: f.env },
      json: true,
      env: f.env,
    });
    await groups.run("/sessions group create all chat-json", undefined as never);
    const live = registerLiveSession({
      sessionId: "chat-json",
      workspace: "/work/json",
      surface: "fullscreen",
      env: f.env,
      pid: process.pid,
    });
    const broadcast = createBroadcastSlashCommand({
      io: { stdout: f.output, env: f.env },
      json: true,
      env: f.env,
    });
    await broadcast.run("/broadcast all inspect queue --json", undefined as never);
    const receipt = JSON.parse(f.text().split("\n").at(-2) ?? "{}") as {
      protocol: string;
      deliveries: Array<{ sessionId: string; status: string }>;
    };
    expect(receipt.protocol).toBe("omega-session-broadcast/v1");
    expect(receipt.deliveries).toEqual([
      { pid: process.pid, sessionId: "chat-json", workspace: "/work/json", status: "queued" },
    ]);
    expect(takeLiveSessionMessages(process.pid, { env: f.env })).toEqual(["inspect queue"]);
    live.close();
  });
});
