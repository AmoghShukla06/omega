import { describe, expect, it } from "vitest";
import { resolveTuiPermissionModeTarget, tuiHiddenFullAccessRefusal } from "./permission-mode-target.js";
import { resolveTuiSlash } from "./slash.js";
import { hiddenFullAccessRefusal, isHiddenFullAccessAlias, normalizePermissionMode } from "../operator-state.js";

describe("resolveTuiPermissionModeTarget", () => {
  it("bare /mode SHOWS the posture (checking the mode must not change it); `cycle` steps it", () => {
    expect(resolveTuiPermissionModeTarget(undefined)).toEqual({ kind: "show" });
    expect(resolveTuiPermissionModeTarget("")).toEqual({ kind: "show" });
    expect(resolveTuiPermissionModeTarget("   ")).toEqual({ kind: "show" });
    expect(resolveTuiPermissionModeTarget("status")).toEqual({ kind: "show" });
    expect(resolveTuiPermissionModeTarget("cycle")).toEqual({ kind: "cycle" });
    expect(resolveTuiPermissionModeTarget("next")).toEqual({ kind: "cycle" });
  });

  it("advertised names set the named posture", () => {
    expect(resolveTuiPermissionModeTarget("plan")).toEqual({ kind: "set", mode: "plan" });
    expect(resolveTuiPermissionModeTarget("full-access")).toEqual({ kind: "set", mode: "full-access" });
    expect(resolveTuiPermissionModeTarget("DEFAULT")).toEqual({ kind: "set", mode: "default" });
    expect(resolveTuiPermissionModeTarget("auto-edit")).toEqual({ kind: "set", mode: "auto-edit" });
  });

  it("`full-access --task` asks for task-only full access; --task never applies to another mode", () => {
    expect(resolveTuiPermissionModeTarget("full-access --task")).toEqual({ kind: "set-for-task", mode: "full-access" });
    expect(resolveTuiPermissionModeTarget("  FULL-ACCESS   --task ")).toEqual({ kind: "set-for-task", mode: "full-access" });
    expect(resolveTuiPermissionModeTarget("plan --task")).toEqual({ kind: "unknown", token: "plan --task" });
    expect(resolveTuiPermissionModeTarget("yolo --task")).toEqual({ kind: "unknown", token: "yolo --task" });
  });

  it("documented non-yolo aliases still round-trip (ask→default, edit→auto-edit)", () => {
    expect(resolveTuiPermissionModeTarget("ask")).toEqual({ kind: "set", mode: "default" });
    expect(resolveTuiPermissionModeTarget("edit")).toEqual({ kind: "set", mode: "auto-edit" });
    expect(resolveTuiPermissionModeTarget("readonly")).toEqual({ kind: "set", mode: "plan" });
  });

  it("/mode yolo|bypass|all is refused — it must not silently grant full-access", () => {
    for (const token of ["yolo", "YOLO", "bypass", "all"]) {
      expect(resolveTuiPermissionModeTarget(token)).toEqual({ kind: "refuse-hidden-full-access", token: token.toLowerCase() });
    }
    expect(tuiHiddenFullAccessRefusal("yolo")).toContain("/yolo does not turn off approvals");
    expect(tuiHiddenFullAccessRefusal("yolo")).toContain("/mode full-access");
  });

  it("no normalizer maps a hidden alias to full access, and every surface words the refusal the same way", () => {
    for (const token of ["yolo", "bypass", "all"]) {
      expect(normalizePermissionMode(token), token).toBeUndefined();
      expect(isHiddenFullAccessAlias(token.toUpperCase()), token).toBe(true);
    }
    expect(normalizePermissionMode("full-access")).toBe("full-access");
    // One rule, one sentence; only the surface's name differs. The TUI's words are pinned by the
    // sweep corpus (flow f0021 flow-yolo-launch, f0024) and the flow inventory: keep them exact.
    expect(tuiHiddenFullAccessRefusal("yolo")).toBe(hiddenFullAccessRefusal("yolo", "TUI"));
    expect(tuiHiddenFullAccessRefusal("yolo")).toBe(
      '"yolo" is not a TUI mode name. /yolo does not turn off approvals. To opt into full auto-approve, type /mode full-access (loud, named).',
    );
    expect(hiddenFullAccessRefusal("yolo")).toMatch(/^"yolo" is not a mode name\. \/yolo does not turn off approvals\./);
  });

  it("unknown tokens stay unknown", () => {
    expect(resolveTuiPermissionModeTarget("stealth")).toEqual({ kind: "unknown", token: "stealth" });
  });
});

describe("every spelling of the permission-mode command reaches the native /mode handler", () => {
  it("/permission-mode <word> is the native mode action, so the hidden full-access words are refused", () => {
    // Sweep flow f0024: the backend alias accepted `yolo` and granted FULL ACCESS.
    for (const token of ["yolo", "bypass", "all"]) {
      expect(resolveTuiSlash(`/permission-mode ${token}`)).toEqual({ kind: "mode", target: token });
      expect(resolveTuiPermissionModeTarget(token).kind).toBe("refuse-hidden-full-access");
    }
    expect(resolveTuiSlash("/PERMISSION-MODE Yolo")).toEqual({ kind: "mode", target: "yolo" });
    expect(resolveTuiSlash("/permission-mode full-access")).toEqual({ kind: "mode", target: "full-access" });
    expect(resolveTuiSlash("/permission-mode")).toEqual({ kind: "mode" });
  });

  it("only the read-only receipt reaches the backend", () => {
    expect(resolveTuiSlash("/permission-mode --json")).toEqual({ kind: "passthrough", text: "/mode --json" });
    expect(resolveTuiSlash("/permission-mode yolo --json")).toEqual({ kind: "mode", target: "yolo" });
  });
});
