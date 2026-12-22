import { describe, expect, it } from "vitest";
import {
  beginTaskPermissionMode,
  endTaskPermissionMode,
  taskPermissionModeLabel,
} from "./task-permission-mode.js";

describe("task permission mode", () => {
  it("captures the session mode and elevates only once", () => {
    const scope = beginTaskPermissionMode("default");
    expect(scope).toEqual({ restoreTo: "default", mode: "full-access" });
    expect(beginTaskPermissionMode("full-access")).toBeUndefined();
    expect(endTaskPermissionMode(scope)).toBe("default");
    expect(taskPermissionModeLabel(scope)).toBe("full-access · this task → default");
  });

  it("never elevates out of plan mode", () => {
    expect(beginTaskPermissionMode("plan")).toBeUndefined();
  });
});
