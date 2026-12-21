import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSocietyTreeControl } from "@omega/core";
import {
  SocietyBoardModel,
  societyApprovalFingerprint,
  type SocietyBoardEvent,
} from "./society-board.js";

const protocol = "omega-society-tree-event/v0" as const;

function event(
  sequence: number,
  kind: string,
  memberId: string,
  metadata: Record<string, string | number | boolean> = {},
  nodeId = `node-${memberId}`,
): SocietyBoardEvent {
  return {
    protocol,
    runId: "run",
    sequence,
    timestamp: new Date(1_000 + sequence).toISOString(),
    kind,
    nodeId,
    metadata: { memberId, ...metadata },
  };
}

describe("SocietyBoardModel", () => {
  it("applies member events incrementally and returns a bounded window", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    for (let i = 0; i < 5_000; i += 1) {
      model.apply(
        event(i, "agent.task.delegated", `member-${i}`, {
          objective: `task-${i}`,
          role: i % 2 === 0 ? "builder" : "reviewer",
          tokens: 3,
          usd: 0.01,
        }),
      );
    }

    const view = model.view({ rows: 40 });
    expect(view.rows).toHaveLength(40);
    expect(view.totalRows).toBe(5_000);
    expect(view.totals.members).toBe(5_000);
    expect(model.members.size).toBe(5_000);
    expect(model.members.get("member-1")?.lines).toHaveLength(1);
    expect(model.totals.tokens).toBe(15_000);
  });

  it("keeps the needs-you set insertion ordered for failures and approvals", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    model.apply(event(0, "agent.task.delegated", "first", { objective: "one" }));
    model.apply(event(1, "agent.approval.requested", "second", { text: "waiting" }));
    model.apply(event(2, "agent.task.completed", "first", { ok: false, summary: "failed" }));

    expect([...model.needsYou]).toEqual(["second", "first"]);
    expect(model.view({ filter: { needsYou: true }, rows: 40 }).rows.map((row) => row.id)).toEqual([
      "first",
      "second",
    ]);
  });

  it("restores a snapshot exactly before replaying the remaining stream", () => {
    const all = Array.from({ length: 240 }, (_, sequence) =>
      event(
        sequence,
        sequence % 3 === 0 ? "agent.task.delegated" : "agent.task.progress",
        `member-${sequence % 24}`,
        sequence % 3 === 0
          ? { objective: `task-${sequence}`, role: sequence % 2 === 0 ? "build" : "verify" }
          : { text: `line-${sequence}` },
      ),
    );
    const full = new SocietyBoardModel({ clock: () => 10_000 });
    for (const item of all) full.apply(item);

    const partial = new SocietyBoardModel({ clock: () => 10_000 });
    for (const item of all.slice(0, 120)) partial.apply(item);
    const resumed = SocietyBoardModel.restore(partial.snapshot(), { clock: () => 10_000 });
    for (const item of all.slice(120)) resumed.apply(item);

    expect(resumed.snapshot()).toEqual(full.snapshot());
  });

  it("retains only the configured line ring", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000, lineCap: 3 });
    model.apply(event(0, "agent.task.delegated", "member", { objective: "start" }));
    model.apply(event(1, "agent.task.progress", "member", { text: "one" }));
    model.apply(event(2, "agent.task.progress", "member", { text: "two" }));
    model.apply(event(3, "agent.task.progress", "member", { text: "three" }));

    expect(model.members.get("member")?.lines.map((line) => line.text)).toEqual([
      "one",
      "two",
      "three",
    ]);
    expect(model.snapshot().members[0]?.lines).toHaveLength(3);
  });

  it("flags a quiet running member as stalled after 121 seconds with a fake clock", () => {
    let now = 1_000;
    const model = new SocietyBoardModel({ clock: () => now });
    model.apply(event(0, "agent.task.delegated", "quiet", { objective: "wait" }));
    now = 122_001;

    expect(model.view({ rows: 1 }).rows[0]?.status).toBe("stalled");
    expect([...model.needsYou]).toEqual(["quiet"]);
  });

  it("pins Needs-you members and keeps control events attached to their task identity", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    model.apply(
      event(0, "agent.task.delegated", "ordinary", {
        objective: "ordinary",
        taskId: "task-ordinary",
      }),
    );
    model.apply(
      event(1, "agent.task.delegated", "needs-you", {
        objective: "needs-you",
        taskId: "task-needs",
      }),
    );
    model.apply(event(2, "agent.approval.requested", "needs-you", { text: "waiting" }));
    model.apply(
      event(3, "agent.control", "needs-you", {
        taskId: "task-needs",
        action: "paused",
        actor: "user",
        scope: "member",
        reason: "pause",
      }),
    );

    const view = model.view({ rows: 1, needsYouFirst: true });
    expect(view.rows).toHaveLength(1);
    expect(view.rows[0]?.id).toBe("needs-you");
    expect(view.rows[0]?.taskId).toBe("task-needs");
    expect(view.rows[0]?.lines.at(-1)?.text).toBe("pause");
  });

  it("collapses identical pending approvals and resolves only the selected fingerprint group", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    for (let i = 0; i < 50; i += 1) {
      model.apply(
        event(i, "agent.approval.requested", `member-${i}`, {
          approvalId: `approval-${i}`,
          toolName: "write_file",
          arguments: { path: "/workspace/result.txt", contents: "result" },
          risk: "high",
        }),
      );
    }
    model.apply(
      event(50, "agent.approval.requested", "different", {
        approvalId: "approval-different",
        toolName: "write_file",
        arguments: { path: "/workspace/other.txt", contents: "result", recursive: true },
        risk: "high",
      }),
    );

    const groups = model.view({ rows: 0 }).approvalGroups;
    expect(groups).toHaveLength(2);
    const firstGroup = groups.find((group) => group.count === 50)!;
    expect(firstGroup).toMatchObject({ count: 50, tool: "write_file", risk: "high" });
    const firstFingerprint = firstGroup.fingerprint;
    expect(firstGroup.memberIds).toHaveLength(50);

    for (let i = 0; i < 50; i += 1) {
      model.apply(
        event(51 + i, "agent.approval.resolved", `member-${i}`, {
          approvalId: `approval-${i}`,
          toolName: "write_file",
          arguments: { path: "/workspace/result.txt", contents: "result" },
          risk: "high",
        }),
      );
    }

    const remaining = model.view({ rows: 40 }).approvalGroups;
    expect(remaining).toHaveLength(1);
    expect(remaining[0]).toMatchObject({ count: 1, approvalIds: ["approval-different"] });
    expect(remaining[0]!.fingerprint).not.toBe(firstFingerprint);
    expect(model.members.get("different")?.status).toBe("awaiting_approval");
    expect(model.members.get("member-0")?.status).toBe("running");
  });

  it("never groups requests whose command or path differ", () => {
    const fingerprint = (input: unknown, risk = "high") =>
      societyApprovalFingerprint({ toolName: "bash", arguments: input, risk }).fingerprint;
    expect(fingerprint({ command: "ls" })).not.toBe(fingerprint({ command: "rm -rf ~" }));
    expect(fingerprint({ command: "ls" })).not.toBe(fingerprint({ command: "ls", cwd: "/" }));
    expect(fingerprint({ path: "/workspace/a" })).not.toBe(fingerprint({ path: "/etc/x" }));
    expect(fingerprint({ path: "/workspace/a" })).toBe(fingerprint({ path: "/workspace/a" }));
    expect(fingerprint({ path: "/workspace/a" }, "low")).not.toBe(
      fingerprint({ path: "/workspace/a" }),
    );
    const commandWith = (input: unknown) =>
      societyApprovalFingerprint({
        toolName: "bash",
        command: "deploy",
        arguments: input,
        risk: "high",
      }).fingerprint;
    expect(commandWith({ env: "staging" })).not.toBe(commandWith({ env: "prod" }));
    // The display shape still reduces values to their types.
    expect(
      societyApprovalFingerprint({ toolName: "bash", arguments: { command: "ls" } }).shape,
    ).toBe('{"command":"<string>"}');
    const digest = (text: string) => createHash("sha256").update(text).digest("hex");
    for (const text of [
      "",
      "abc",
      "x".repeat(53),
      "x".repeat(54),
      "x".repeat(62),
      "x".repeat(119),
      "ünïcode ✓".repeat(40),
    ]) {
      expect(fingerprint(text).split("\u0000")[2]).toBe(
        digest(`{"arguments":${JSON.stringify(text)},"risk":"high","toolName":"bash"}`),
      );
    }

    const model = new SocietyBoardModel({ clock: () => 10_000 });
    const request = (sequence: number, memberId: string, command: string, risk = "high") =>
      event(sequence, "agent.approval.requested", memberId, {
        approvalId: `approval-${memberId}`,
        toolName: "bash",
        command,
        risk,
      });
    model.apply(request(0, "a", "ls"));
    model.apply(request(1, "b", "rm -rf ~"));
    model.apply(request(2, "c", "ls"));
    model.apply(request(3, "d", "ls", "unknown"));
    model.apply(request(4, "e", "ls", "unknown"));
    const groups = model.view({ rows: 0 }).approvalGroups;
    expect(groups.map((group) => group.memberIds)).toEqual([["a", "c"], ["b"], ["d"], ["e"]]);
  });

  it("hashes every request field, wherever it is, and never groups a request that asks nothing", () => {
    // A subject that carries its content outside command/argv/arguments: the path and the content still decide.
    const record = (path: string, extra: Record<string, unknown> = {}) =>
      societyApprovalFingerprint({
        approvalId: "approval-1",
        risk: "high",
        subject: { toolName: "write_file", risk: "high", path, content: "x", ...extra },
      });
    expect(record("/workspace/a").fingerprint).not.toBe(record("/etc/passwd").fingerprint);
    expect(record("/workspace/a").fingerprint).not.toBe(
      record("/workspace/a", { mode: "0777" }).fingerprint,
    );
    // Who asked is not part of the request: the same request from another member still groups.
    const same = (memberId: string) =>
      societyApprovalFingerprint({
        approvalId: `approval-${memberId}`,
        memberId,
        toolName: "write_file",
        risk: "high",
        path: "/workspace/a",
      });
    expect(same("a").fingerprint).toBe(same("b").fingerprint);
    // A field that may carry request content is never dropped, whatever its name.
    const flat = (extra: Record<string, unknown>) =>
      societyApprovalFingerprint({ toolName: "delete_issue", risk: "high", force: true, ...extra })
        .fingerprint;
    expect(flat({ id: "42" })).not.toBe(flat({ id: "43" }));
    expect(flat({ taskId: "task-1" })).not.toBe(flat({ taskId: "task-2" }));
    expect(flat({ nodeId: "a", status: "open", at: "1" })).not.toBe(
      flat({ nodeId: "b", status: "open", at: "1" }),
    );
    expect(same("a").groupable).toBe(true);
    // Nothing but a tool and a tier says nothing about what is asked: each stays its own row.
    expect(societyApprovalFingerprint({ toolName: "write_file", risk: "high" }).groupable).toBe(
      false,
    );
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    model.apply(
      event(0, "agent.approval.requested", "a", {
        approvalId: "approval-a",
        toolName: "write_file",
        risk: "high",
      }),
    );
    model.apply(
      event(1, "agent.approval.requested", "b", {
        approvalId: "approval-b",
        toolName: "write_file",
        risk: "high",
      }),
    );
    model.apply(
      event(2, "agent.approval.requested", "c", {
        approvalId: "approval-c",
        toolName: "write_file",
        risk: "high",
        path: "/workspace/a",
      }),
    );
    model.apply(
      event(3, "agent.approval.requested", "d", {
        approvalId: "approval-d",
        toolName: "write_file",
        risk: "high",
        path: "/etc/passwd",
      }),
    );
    expect(model.view({ rows: 0 }).approvalGroups.map((group) => group.memberIds)).toEqual([
      ["a"],
      ["b"],
      ["c"],
      ["d"],
    ]);
  });

  it("never groups an approval restored from a snapshot that has no groupable flag", () => {
    const model = new SocietyBoardModel({ clock: () => 10_000 });
    for (const memberId of ["a", "b"])
      model.apply(
        event(memberId === "a" ? 0 : 1, "agent.approval.requested", memberId, {
          approvalId: `approval-${memberId}`,
          toolName: "bash",
          risk: "high",
          command: "ls",
        }),
      );
    expect(model.view({ rows: 0 }).approvalGroups).toHaveLength(1);
    const snapshot = model.snapshot();
    const older = {
      ...snapshot,
      approvals: snapshot.approvals!.map(({ groupable: _groupable, ...approval }) => approval),
    };
    const restored = new SocietyBoardModel({ clock: () => 10_000 });
    restored.restore(older as unknown as typeof snapshot);
    expect(restored.view({ rows: 0 }).approvalGroups).toHaveLength(2);
  });

  it("raises one swarm alarm after ten minutes without progress and auto-holds admission", () => {
    let now = 1_000;
    const alarms: string[] = [];
    const control = createSocietyTreeControl();
    const model = new SocietyBoardModel({
      clock: () => now,
      onSwarmAlarm: (alarm) => alarms.push(alarm.reason),
      autoHoldOnNoProgress: true,
      control,
    });
    model.apply(event(0, "agent.task.delegated", "quiet", { objective: "wait" }));
    now = 601_000;

    const alarm = model.updateWatchdog();
    expect(alarm).toMatchObject({ kind: "no_progress", elapsedMs: 600_000 });
    expect(alarm?.reason).toBe("no member made progress for 10 minutes");
    expect(alarms).toEqual(["no member made progress for 10 minutes"]);
    expect(control.getWorkBlockReason()).toBe("swarm held: no member made progress for 10 minutes");
    expect(model.updateWatchdog()).toBe(alarm);
    expect(model.view({ rows: 1 }).swarmAlarm).toBe(alarm);
  });

  it("clears the swarm alarm when any member makes progress", () => {
    let now = 1_000;
    const model = new SocietyBoardModel({ clock: () => now });
    model.apply(event(0, "agent.task.delegated", "member", { objective: "work" }));
    now = 601_000;
    expect(model.updateWatchdog()?.kind).toBe("no_progress");

    model.apply(event(1, "agent.task.progress", "member", { text: "working" }));
    expect(model.swarmAlarm).toBeNull();
  });

  it("judges a replayed log at its own event time, never at today's wall clock", () => {
    const weekLater = 7 * 24 * 60 * 60 * 1_000;
    const live = new SocietyBoardModel({ clock: () => weekLater });
    const replay = new SocietyBoardModel({ clock: () => weekLater, watchdogClock: "events" });
    for (const model of [live, replay]) {
      model.apply(event(0, "agent.task.delegated", "member", { objective: "work" }));
      model.apply(event(1, "agent.task.progress", "member", { text: "working" }));
    }
    expect(live.view().swarmAlarm?.kind).toBe("no_progress");
    expect(live.view().needsYou).toEqual(["member"]);

    const view = replay.view();
    expect(view.swarmAlarm).toBeNull();
    expect(view.needsYou).toEqual([]);
    expect(view.rows[0]?.status).toBe("running");
    expect(replay.snapshot().members[0]?.status).toBe("running");
    // The live position of the same board is still judged at the wall clock when asked to.
    expect(replay.view({ now: weekLater }).swarmAlarm?.kind).toBe("no_progress");
  });
});
