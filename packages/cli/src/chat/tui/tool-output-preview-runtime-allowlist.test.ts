import { describe, expect, it } from "vitest";
import type { ToolResult } from "@omega/core";
import { previewToolResult } from "./tool-output-preview.js";

const reason =
  "tool 'shell' is not permitted for agent 'scout' (not in its runtime tool allowlist).";
const refused: ToolResult = {
  id: "allowlist-1",
  name: "shell",
  ok: false,
  content: { error: "runtime tool allowlist denied", reason },
  error: reason,
  metadata: { runtimeToolDenied: true },
};

describe("G4: runtime tool allowlist refusal", () => {
  it("names the allowlist refusal and gives the run configuration next step", () => {
    const { output } = previewToolResult(refused);

    expect(output).toContain("was not allowed in this run");
    expect(output).toContain("runtime tool allowlist");
    expect(output.split("\n")[2]).toContain("Type /tools to see the session's tool inventory");
    expect(output).not.toContain("TUI-TOOL-001");
    expect(output).not.toContain("Check the connection and configuration");
  });

  it("does not infer a runtime refusal from error text alone", () => {
    const { output } = previewToolResult({ ...refused, content: null, metadata: {} });
    expect(output).toContain("[TUI-TOOL-001]");
  });
});
