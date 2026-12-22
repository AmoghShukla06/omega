// Tool approval is an explicit, keyboard-accessible button, never a form's implicit submit action.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { ToolDecisionForm } from "./ToolDecisionForm.js";

const interrupt: StudioInterrupt = {
  id: "i1", runId: "r", threadId: "t", entryId: "support", workflowId: "support", kind: "tool", nodeId: "reply", label: "write_file", key: "c1",
  checkpointId: "cp", reason: "destructive", input: { path: "ticket-42.txt" }, answerSchema: null, breakpoint: null,
  tool: { toolName: "write_file", callId: "c1", tag: "destructive", risk: null,
    inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  decisions: ["approve", "reject"], status: "pending", resolution: null,
  createdAt: "2026-10-17T10:00:00.000Z", updatedAt: "2026-10-17T10:00:00.000Z", expiresAt: null
};

describe("explicit tool approval (UX audit chat-3)", () => {
  it.each(["destructive", "writes", "read-only"] as const)("keeps %s approval a native non-submit button beside a valid single-line argument", (tag) => {
    const html = renderToStaticMarkup(<ToolDecisionForm interrupt={{ ...interrupt, tool: { ...interrupt.tool!, tag } }}
      busy={false} problems={new Map()} decide={() => undefined} />);
    expect(html).toContain(`data-tag="${tag}"`);
    // The arguments read as the model sent them; editing them is its own button, not a submit either.
    expect(html).toMatch(/data-argument="path"[^]*<code>ticket-42.txt<\/code>/);
    expect(html).toMatch(/<button type="button"[^>]*data-testid="tool-edit"[^>]*>Edit arguments<\/button>/);
    const approve = html.match(/<button\b[^>]*data-testid="decision-approve"[^>]*>Approve<\/button>/)?.[0];
    expect(approve).toBeDefined();
    expect(approve).toContain('type="button"');
    expect(approve).not.toContain("disabled");
    expect(approve).not.toContain('tabindex="-1"');
    expect(html).not.toContain('type="submit"');
  });
});
