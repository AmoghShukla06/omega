import { describe, expect, it } from "vitest";
import type { StudioInterruptRow } from "../interrupts/interrupt-store.js";
import {
  readInterruptRow,
  readOpenInterruptRows,
  readRunInterruptRows,
  readRunToolWaits,
  readShownRunStatus,
  readToolWaitingRunIds,
} from "./tool-waits.js";

function row(
  overrides: Partial<StudioInterruptRow> &
    Pick<StudioInterruptRow, "id" | "runId" | "kind" | "status">,
): StudioInterruptRow {
  return {
    key: "call_1",
    checkpointId: "cp_1",
    nodeId: "agent",
    label: "write_file",
    reason: "Approve write",
    input: null,
    allowedDecisions: ["approve", "reject"],
    since: "2026-12-18T00:00:00.000Z",
    createdAt: "2026-12-18T00:00:00.000Z",
    updatedAt: "2026-12-18T00:00:00.000Z",
    resolution: null,
    ...overrides,
  };
}

describe("external-aware tool wait projections", () => {
  it.each(["pending", "resolving"] as const)(
    "reads %s tool rows from the external store even when local SQLite has 0 rows",
    async (status) => {
      const ext = row({ id: "int_ext", runId: "run_1", kind: "tool", status });
      const source = {
        store: { forRun: () => [], list: () => [] },
        external: { forRun: async () => [ext], list: async () => [ext] },
      };

      expect(await readRunInterruptRows(source, "run_1")).toEqual([ext]);
      expect(await readRunToolWaits(source, "run_1")).toEqual([ext]);
      expect(await readShownRunStatus(source, "run_1", "running")).toBe("waiting");
      expect(await readToolWaitingRunIds(source)).toEqual(new Set(["run_1"]));
    },
  );

  it("merges external and local stores with external precedence on matching ids and ignores non-tool or settled rows", async () => {
    const extResolved = row({
      id: "int_same",
      runId: "run_1",
      kind: "tool",
      status: "resolved",
      createdAt: "2026-12-18T00:00:01.000Z",
    });
    const localStale = row({
      id: "int_same",
      runId: "run_1",
      kind: "tool",
      status: "pending",
      createdAt: "2026-12-18T00:00:01.000Z",
    });
    const localOther = row({
      id: "int_local",
      runId: "run_2",
      kind: "tool",
      status: "resolving",
      createdAt: "2026-12-18T00:00:02.000Z",
    });
    const nonTool = row({
      id: "int_appr",
      runId: "run_3",
      kind: "approval",
      status: "resolving",
      createdAt: "2026-12-18T00:00:03.000Z",
    });

    const source = {
      store: {
        forRun: (runId: string) =>
          [localStale, localOther, nonTool].filter((item) => item.runId === runId),
        list: () => [localOther, nonTool],
      },
      external: {
        forRun: async (runId: string) => [extResolved].filter((item) => item.runId === runId),
        list: async () => [],
      },
    };

    expect(await readRunToolWaits(source, "run_1")).toEqual([]);
    expect(await readShownRunStatus(source, "run_1", "running")).toBe("running");
    expect(await readRunToolWaits(source, "run_2")).toEqual([localOther]);
    expect(await readShownRunStatus(source, "run_2", "running")).toBe("waiting");
    expect(await readShownRunStatus(source, "run_3", "running")).toBe("running");
    expect(await readOpenInterruptRows(source)).toEqual([localOther, nonTool]);
    expect(await readToolWaitingRunIds(source)).toEqual(new Set(["run_2"]));
    expect(await readShownRunStatus(undefined, "run_1", "running")).toBe("running");
  });

  it("reads single interrupt rows by id with external precedence and local fallback", async () => {
    const extResolved = row({
      id: "int_shared",
      runId: "run_1",
      kind: "tool",
      status: "resolved",
      resolution: {
        decision: "approve",
        reason: "Approved externally",
        answer: null,
        actor: "reviewer",
        resolvedAt: "2026-12-18T00:01:00.000Z",
        receiptId: "receipt_ext",
      },
    });
    const localStale = row({
      id: "int_shared",
      runId: "run_1",
      kind: "tool",
      status: "pending",
    });
    const localOnly = row({
      id: "int_local_only",
      runId: "run_2",
      kind: "tool",
      status: "resolved",
    });
    const source = {
      store: {
        get: (id: string) => [localStale, localOnly].find((item) => item.id === id),
      },
      external: {
        get: async (id: string) => (id === extResolved.id ? extResolved : undefined),
      },
    };

    expect(await readInterruptRow(source, "int_shared")).toEqual(extResolved);
    expect(await readInterruptRow(source, "int_local_only")).toEqual(localOnly);
    expect(await readInterruptRow(source, "int_missing")).toBeUndefined();
    expect(await readInterruptRow(undefined, "int_shared")).toBeUndefined();
  });
});
