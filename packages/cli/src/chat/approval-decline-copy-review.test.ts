import { expect, it } from "vitest";
import { approvalDeclineReason } from "./approval-decline-copy.js";
import { chatOrchestrationScriptsRequested } from "./orchestration-script-tool.js";

it("preserves the orchestration scripts opt-in in the TTY recovery command", () => {
  const reason = approvalDeclineReason(
    "the orchestration script",
    "no_interactive_channel",
    "legacy",
  );
  const args = /`omega chat([^`]*)`/u.exec(reason)?.[1]?.trim().split(/\s+/u).filter(Boolean) ?? [];
  expect(chatOrchestrationScriptsRequested(args, {})).toBe(true);
  expect(reason).toContain("in an interactive terminal (TTY)");
});
