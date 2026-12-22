// SBAP: the four chat script-approval operations are runs:create (the chat's recording connection, like
// recordScriptRun); the Console's decideApproval stays runs:update.
import { describe, expect, it } from "vitest";
import { SERVE_ACTION_TABLE, serveActionOf, serveThreadScopeOf } from "./auth/actions.js";

const CHAT_OPERATIONS = [
  "registerScriptApproval",
  "awaitScriptApproval",
  "decideScriptApproval",
  "withdrawScriptApproval",
];

describe("chat script-approval operations in the serve action table", () => {
  it("classifies the four chat operations as runs:create", () => {
    for (const operationId of CHAT_OPERATIONS) {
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

  it("keeps decideApproval (the Console path) as runs:update", () => {
    expect(SERVE_ACTION_TABLE.decideApproval).toEqual({ resource: "runs", action: "update" });
    expect(serveActionOf("decideApproval")).toEqual({ resource: "runs", action: "update" });
  });

  it("refuses a filtered allow on a chat operation and passes an unfiltered allow with no scope", () => {
    for (const operationId of CHAT_OPERATIONS) {
      expect(
        serveThreadScopeOf(operationId, { allow: true, filter: { owner: "tenant-a" } }),
        operationId,
      ).toBeNull();
      expect(serveThreadScopeOf(operationId, { allow: true }), operationId).toBeUndefined();
    }
  });
});
