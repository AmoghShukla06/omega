import { describe, expect, it } from "vitest";
import {
  beginTaskPermissionMode,
  endTaskPermissionMode,
  isComputerUseToolName,
  taskPermissionModeLabel,
} from "./task-permission-mode.js";

describe("task permission mode", () => {
  it("recognizes built-in and MCP-prefixed computer-use tools", () => {
    expect(isComputerUseToolName("computer_screenshot")).toBe(true);
    expect(isComputerUseToolName("mcp__desktop__computer_click")).toBe(true);
    expect(isComputerUseToolName("desktop_open_url")).toBe(true);
    expect(isComputerUseToolName("browser_click")).toBe(false);
    expect(isComputerUseToolName("computerized_search")).toBe(false);
  });

  it("captures the session mode and elevates only once", () => {
    const scope = beginTaskPermissionMode("plan");
    expect(scope).toEqual({ restoreTo: "plan", mode: "full-access" });
    expect(beginTaskPermissionMode("full-access")).toBeUndefined();
    expect(endTaskPermissionMode(scope)).toBe("plan");
    expect(taskPermissionModeLabel(scope)).toBe("full-access · this task → plan");
  });
});
