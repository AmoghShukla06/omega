// omega serve classifies the orchestration-script run operations: reads are runs:read, writes are runs:create.
import { describe, expect, it } from "vitest";
import { SERVE_ACTION_TABLE, serveActionOf, serveThreadScopeOf } from "./auth/actions.js";

const READS = ["listScriptRuns", "getScriptRun", "listScriptRunEvents"];
const WRITES = ["recordScriptRun", "appendScriptRunEvent"];

describe("orchestration-script run operations in the serve action table", () => {
  it("classifies the three reads as runs:read", () => {
    for (const operationId of READS) {
      expect({ operationId, row: SERVE_ACTION_TABLE[operationId] }).toEqual({
        operationId,
        row: { resource: "runs", action: "read" },
      });
      expect(serveActionOf(operationId), operationId).toEqual({ resource: "runs", action: "read" });
    }
  });

  it("classifies the two writes as runs:create, offered to every principal the handlers allow", () => {
    for (const operationId of WRITES) {
      expect({ operationId, row: SERVE_ACTION_TABLE[operationId] }).toEqual({
        operationId,
        row: { resource: "runs", action: "create" },
      });
      expect(serveActionOf(operationId), operationId).toEqual({
        resource: "runs",
        action: "create",
      });
    }
  });
});

describe("a filtered allow on an orchestration-script run operation", () => {
  it("is refused (scope null) rather than answered unscoped, and an unfiltered allow passes with no scope", () => {
    for (const operationId of [...READS, ...WRITES]) {
      expect(
        serveThreadScopeOf(operationId, { allow: true, filter: { owner: "tenant-a" } }),
        operationId,
      ).toBeNull();
      expect(serveThreadScopeOf(operationId, { allow: true }), operationId).toBeUndefined();
    }
  });
});
