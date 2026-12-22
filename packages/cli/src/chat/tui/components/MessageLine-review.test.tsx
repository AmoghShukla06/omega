import { expect, it } from "vitest";
import { render } from "ink-testing-library";
import { approvalDeclineReason } from "../../approval-decline-copy.js";
import { MessageLine } from "./MessageLine.js";
import { plainTuiTheme } from "../theme.js";
import { previewToolResult } from "../tool-output-preview.js";

function frame(
  output: string,
  name = "run_orchestration_script",
  state: "ok" | "failed" = "failed",
) {
  const message = { id: "review", role: "tool" as const, text: "", tool: { name, state, output } };
  const view = render(<MessageLine columns={80} theme={plainTuiTheme} message={message} />);
  try {
    return (view.lastFrame() ?? "").replace(/[╭╮╰╯│─]/gu, " ").replace(/\s+/gu, " ");
  } finally {
    view.unmount();
  }
}

it("does not wrap ordinary output merely containing recovery", () => {
  const output = `The recovery rate is 61 percent. ${"observation ".repeat(20)}ordinary-output-tail`;
  expect(frame(output, "shell", "ok")).not.toContain("ordinary-output-tail");
});

it("shows the allowlist code and full next step at 80 columns", () => {
  const name = "run_orchestration_script";
  const error = `tool '${name}' is not permitted for agent 'main' (not in its runtime tool allowlist).`;
  const { output } = previewToolResult({
    id: "call",
    name,
    ok: false,
    error,
    content: { error },
    metadata: { runtimeToolDenied: true },
  });
  const card = frame(output);
  expect(card).toContain("[TUI-TOOL-008]");
  expect(card).toContain(
    "Type /tools to see the session's tool inventory, then ask for the task using a tool this run permits.",
  );
});

it("shows the opt-in command and full TTY recovery step at 80 columns", () => {
  const error = approvalDeclineReason(
    "the orchestration script",
    "no_interactive_channel",
    "legacy",
  );
  const card = frame(error);
  expect(card).toContain("omega chat --orchestration-scripts");
  expect(card).toContain("ask again to see the approval card.");
});
