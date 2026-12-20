import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createTuiLifecycleEventSink,
  TUI_LIFECYCLE_EVENTS_PROTOCOL,
  type TuiLifecycleEventRecord,
} from "./lifecycle-events.js";

describe("TUI lifecycle event sink", () => {
  it("writes a versioned session stream with context and monotonic sequence numbers", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-events-"));
    try {
      const filePath = path.join(root, "nested", "events.jsonl");
      let sessionId = "session-a";
      const sink = createTuiLifecycleEventSink({
        filePath,
        workspace: "/work/app",
        sessionId: () => sessionId,
        now: () => new Date("2026-12-21T12:00:00.000Z"),
      });

      sink.start();
      sink.observe({ atMs: 1, stage: "turn.accepted" });
      sessionId = "session-b";
      sink.observe({ atMs: 2, stage: "approval.requested", detail: "run tests" });
      sink.close();
      sink.close();

      const records = readFileSync(filePath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as TuiLifecycleEventRecord);
      expect(records.map((record) => record.event)).toEqual([
        "session.start",
        "turn.accepted",
        "approval.requested",
        "session.end",
      ]);
      expect(records.every((record) => record.protocol === TUI_LIFECYCLE_EVENTS_PROTOCOL)).toBe(
        true,
      );
      expect(records.map((record) => record.sequence)).toEqual([1, 2, 3, 4]);
      expect(records[0]).toMatchObject({ sessionId: "session-a", workspace: "/work/app" });
      expect(records[2]).toMatchObject({ sessionId: "session-b", detail: "run tests" });
      expect(records[3]).toMatchObject({ sessionId: "session-b" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not throw or write after the destination becomes unavailable", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-tui-events-"));
    const filePath = path.join(root, "events.jsonl");
    rmSync(root, { recursive: true, force: true });
    const sink = createTuiLifecycleEventSink({
      filePath,
      workspace: "/work/app",
      sessionId: () => "session-a",
    });

    expect(() => {
      sink.observe({ atMs: 1, stage: "startup.error", detail: "unwritable" });
      sink.close();
    }).not.toThrow();
  });
});
