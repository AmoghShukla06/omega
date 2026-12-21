// round 6 (G2): a tool call's advertised decisions match its card. A tool call with no policy of its own takes
// edited arguments with approve, and its card offers "Edit arguments", so its list names edit; a policy, a remote MCP
// call, and every other kind keep their own lists.
import { describe, expect, it } from "vitest";
import { interruptDecisionsOf } from "./interrupt-store.js";

const tool = { kind: "tool" as const, input: { order: "A-1042", amount: 80 } };

describe("interruptDecisionsOf for a tool call", () => {
  it("lists edit beside approve, reject and respond when the call has no policy", () => {
    expect(interruptDecisionsOf(tool)).toEqual(["approve", "edit", "reject", "respond"]);
  });

  it("keeps an explicit policy, and approve and reject for a remote MCP call", () => {
    expect(interruptDecisionsOf({ ...tool, allowedDecisions: ["approve", "reject"] })).toEqual(["approve", "reject"]);
    expect(interruptDecisionsOf({ ...tool, remoteMcp: true })).toEqual(["approve", "reject"]);
    expect(interruptDecisionsOf({ ...tool, remoteMcp: true, allowedDecisions: ["approve", "edit", "reject"] })).toEqual(["approve", "reject"]);
  });

  it("leaves the other kinds' lists as they were", () => {
    expect(interruptDecisionsOf({ kind: "approval", input: null })).toEqual(["approve", "reject", "respond"]);
    expect(interruptDecisionsOf({ kind: "wait", input: null })).toEqual(["answer"]);
    expect(interruptDecisionsOf({ kind: "breakpoint", input: null })).toEqual(["continue"]);
  });
});
