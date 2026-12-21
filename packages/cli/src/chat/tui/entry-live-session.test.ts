import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listLiveSessions } from "../live-sessions.js";
import { trackTuiLiveSession } from "./entry.js";
import type { ChatTuiController, TuiApprovalRequest, TuiEventHandlers } from "./types.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("full-screen chat in the live session view", () => {
  it("reports busy/idle and cost from status, and counts approval cards until each is answered", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-live-"));
    roots.push(root);
    const env = { HOME: root, OMEGA_HOME: path.join(root, "omega") };
    let wrapped: TuiEventHandlers | undefined;
    const resolved: string[] = [];
    const controller = {
      start(handlers: TuiEventHandlers) { wrapped = handlers; },
      submit() {},
      interrupt() {},
      stop() {},
      resolveApproval(id: string) { resolved.push(id); },
      currentSessionId: () => "chat-tui-1"
    } as unknown as ChatTuiController;
    trackTuiLiveSession(controller, "/work/app", env);
    const seen: string[] = [];
    const noop = () => {};
    void controller.start({
      onMessage: noop, onStreamDelta: noop, onStreamEnd: noop, onTool: noop, onThinking: noop, onModelOptions: noop, onExit: noop,
      onStatus: () => { seen.push("status"); },
      onApproval: () => { seen.push("approval"); }
    } as unknown as TuiEventHandlers);
    expect(listLiveSessions({ env })).toEqual([expect.objectContaining({ sessionId: "chat-tui-1", surface: "fullscreen", state: "starting" })]);

    wrapped!.onStatus({ busy: true, costUsd: 0.25, costPriced: true });
    expect(listLiveSessions({ env })[0]).toMatchObject({ state: "working", costUsd: 0.25, costPriced: true });
    wrapped!.onApproval({ id: "appr-1", command: "rm -rf build" } as unknown as TuiApprovalRequest);
    expect(listLiveSessions({ env })[0]).toMatchObject({ state: "waiting-approval", pendingApprovals: 1 });
    void controller.resolveApproval("appr-1", "allow" as never);
    expect(resolved).toEqual(["appr-1"]);
    wrapped!.onStatus({ busy: false });
    expect(listLiveSessions({ env })[0]).toMatchObject({ state: "idle", pendingApprovals: 0 });
    // The App's own handlers still receive every event.
    expect(seen).toEqual(["status", "approval", "status"]);
  });
});
