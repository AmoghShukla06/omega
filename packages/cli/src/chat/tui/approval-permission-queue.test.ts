import { InMemoryPermissionStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import {
  buildTuiApprovalPermissionRecord,
  createTuiApprovalPermissionQueue,
  TUI_APPROVAL_PERMISSION_PROTOCOL,
} from "./approval-permission-queue.js";

const approval = {
  id: "appr-1",
  command: "run --message\nwith hidden\u001b[31m control",
  risk: "high",
  factor: "network",
  detail: "approval detail",
  kind: "command",
  origin: "foreground",
  requestedAt: "2026-12-21T00:00:00.000Z",
} as const;

const settleMicrotasks = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("TUI approval permission queue", () => {
  it("builds a pending, value-free permission record with useful operator context", () => {
    const record = buildTuiApprovalPermissionRecord(approval, "session-1");

    expect(record).toMatchObject({
      status: "pending",
      toolName: "tui_approval",
      callId: "appr-1",
      runId: "tui-session-1",
      sessionId: "session-1",
      requestedAt: approval.requestedAt,
      metadata: expect.objectContaining({
        protocol: TUI_APPROVAL_PERMISSION_PROTOCOL,
        kind: "tui-approval",
        command: "run --message with hidden control",
      }),
    });
    expect(record.arguments).toEqual({});
    expect(record.argumentKeys).toEqual([]);
  });

  it("removes a resolved card from the pending queue, including an immediate answer race", async () => {
    const store = new InMemoryPermissionStore();
    const queue = createTuiApprovalPermissionQueue({
      store,
      workspaceRoot: "/workspace",
      sessionId: () => "session-1",
    });

    queue.open(approval);
    queue.settle("appr-1", "deny", "timed_out");
    await settleMicrotasks();

    expect(await store.listRequests({ status: "pending" })).toEqual([]);
    expect(await store.listRequests({})).toMatchObject([
      expect.objectContaining({
        callId: "appr-1",
        status: "rejected",
        reviewerId: "tui",
        decisionReason: "TUI approval timed out without an answer.",
      }),
    ]);
  });

  it("records a grant decision as resolved without changing the approval id", async () => {
    const store = new InMemoryPermissionStore();
    const queue = createTuiApprovalPermissionQueue({
      store,
      workspaceRoot: "/workspace",
      sessionId: () => "session-2",
    });

    queue.open(approval);
    await settleMicrotasks();
    queue.settle("appr-1", "session");
    await settleMicrotasks();

    const [record] = await store.listRequests({});
    expect(record).toMatchObject({
      callId: "appr-1",
      status: "approved",
      decisionReason: "TUI approval session.",
    });
  });
});
