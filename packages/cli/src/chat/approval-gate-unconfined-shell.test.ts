// where this host gives chat's shell no Linux mount namespace, nothing auto-runs.
import { describe, expect, it, vi } from "vitest";
import type { LocalSandbox, ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool } from "./approval-gate.js";
import { chatShellUnconfined } from "./shell-confinement-posture.js";

// vitest.setup.ts pins a confined host for the rest of the suite; this file tests the real helper.
vi.mock("./shell-confinement-posture.js", async () => await vi.importActual("./shell-confinement-posture.js"));
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import type { ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

function sandboxWithMount(mountNamespace: { enforced: boolean } | undefined | "throws"): LocalSandbox {
  return {
    async readFile(): Promise<string> { throw new Error("ENOENT"); },
    describeConfinement() {
      if (mountNamespace === "throws") throw new Error("probe failed");
      return { shell: mountNamespace === undefined ? {} : { mountNamespace: { readOnlyPaths: [], hiddenPaths: [], skipped: [], ...mountNamespace } } };
    }
  } as unknown as LocalSandbox;
}

function terminal(command: string, args: string[]): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-terminal_exec",
    toolName: "terminal_exec" as ToolApprovalRequest["toolName"],
    callId: "call-terminal_exec",
    arguments: { command, args },
    reason: "test approval"
  });
}

const trusted = (): boolean => true;

describe("unconfined chat shell", () => {
  it("reads the sandbox's mount namespace report", () => {
    expect(chatShellUnconfined(sandboxWithMount({ enforced: false }))).toBe(true);
    expect(chatShellUnconfined(sandboxWithMount({ enforced: true }))).toBe(false);
    // Off Linux or with mount confinement off there is no report.
    expect(chatShellUnconfined(sandboxWithMount(undefined))).toBe(false);
    // A report that cannot be read fails closed.
    expect(chatShellUnconfined(sandboxWithMount("throws"))).toBe(true);
  });

  it("asks before a low-risk command in a trusted directory when the shell is unconfined", async () => {
    const asked: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool(
      { confirm: async (request: ChatConfirmRequest) => { asked.push(request); return false; } },
      false, sandboxWithMount({ enforced: false }), true, () => [],
      undefined, undefined, undefined, undefined, trusted
    );
    const decision = await approve(terminal("cat", ["hello.txt"]));
    expect(decision.approved).toBe(false);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.factor).toBe("unconfined_shell");
    expect(describeApprovalFactor("unconfined_shell")).toContain("no filesystem isolation");
  });

  it("offers once or deny only on the card when the shell is unconfined, and session/always where it is confined", async () => {
    const cards: ChatConfirmRequest[] = [];
    const confirm = async (request: ChatConfirmRequest) => { cards.push(request); return false; };
    const addPrefix = (): void => {};
    await makeChatApproveTool({ confirm }, false, sandboxWithMount({ enforced: false }), true, () => [], undefined, addPrefix, undefined, undefined, trusted)(
      terminal("chmod", ["777", "perm.txt"])
    );
    expect(cards[0]?.grants).toEqual([]);
    expect(cards[0]?.onApprovalScope).toBeUndefined();
    await makeChatApproveTool({ confirm }, false, sandboxWithMount({ enforced: true }), true, () => [], undefined, addPrefix, undefined, undefined, trusted)(
      terminal("chmod", ["777", "perm.txt"])
    );
    expect(cards[1]?.grants).toBeUndefined();
    expect(cards[1]?.onApprovalScope).toBeTypeOf("function");
  });

  it("withholds a session /approve grant when the shell is unconfined", async () => {
    let confirms = 0;
    const approve = makeChatApproveTool(
      { confirm: async () => { confirms += 1; return false; } },
      false, sandboxWithMount({ enforced: false }), true, () => ["chmod 777"],
      undefined, undefined, undefined, undefined, trusted
    );
    const decision = await approve(terminal("chmod", ["777", "perm.txt"]));
    expect(decision.approved).toBe(false);
    expect(confirms).toBe(1);
  });

  it("keeps the session grant when the mount namespace is enforced", async () => {
    const approve = makeChatApproveTool(
      { confirm: async () => false },
      false, sandboxWithMount({ enforced: true }), true, () => ["chmod 777"],
      undefined, undefined, undefined, undefined, trusted
    );
    expect((await approve(terminal("chmod", ["777", "perm.txt"]))).approved).toBe(true);
  });

  it("still auto-runs a low-risk command when the mount namespace is enforced", async () => {
    let confirms = 0;
    const approve = makeChatApproveTool(
      { confirm: async () => { confirms += 1; return false; } },
      false, sandboxWithMount({ enforced: true }), true, () => [],
      undefined, undefined, undefined, undefined, trusted
    );
    const decision = await approve(terminal("cat", ["hello.txt"]));
    expect(decision).toEqual({ approved: true, reason: "Risk low; within auto-approve limit." });
    expect(confirms).toBe(0);
  });
});
