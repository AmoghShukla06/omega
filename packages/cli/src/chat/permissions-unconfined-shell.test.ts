// where this host gives chat's shell no Linux mount namespace, /permissions says every command asks.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDefaultChatOperatorState, operatorSnapshot, type ChatPermissionMode } from "./operator-state.js";
import { formatPermissionsStatus, UNCONFINED_SHELL_GATE, type ChatPermissionsStatusInput } from "./status-formatters.js";

// vitest.setup.ts pins a confined host; this file switches the report reading per test.
const host = vi.hoisted(() => ({ unconfined: false }));
vi.mock("./shell-confinement-posture.js", () => ({ chatShellUnconfined: () => host.unconfined, confinementReportUnconfined: () => host.unconfined }));

const roots: string[] = [];
afterEach(async () => {
  host.unconfined = false;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function input(mode: ChatPermissionMode, json: boolean): Promise<ChatPermissionsStatusInput> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-permissions-unconfined-"));
  roots.push(root);
  return {
    json, workspaceRoot: root, preactionDeny: false, deniedCommands: ["rm"], forbiddenPaths: [".env"], tools: [],
    mcpToolNames: new Set(), operator: { ...operatorSnapshot(createDefaultChatOperatorState()), permissionMode: mode }
  };
}

async function shellGate(mode: ChatPermissionMode): Promise<string> {
  return (JSON.parse(formatPermissionsStatus(await input(mode, true))) as { permissions: { approval: { shell: string } } }).permissions.approval.shell;
}

describe("/permissions on a host without chat's mount namespace", () => {
  it("default and auto-edit say every command asks; plan and full-access keep their line", async () => {
    host.unconfined = true;
    expect(await shellGate("default")).toBe(UNCONFINED_SHELL_GATE);
    expect(await shellGate("auto-edit")).toBe(UNCONFINED_SHELL_GATE);
    expect(await shellGate("plan")).toBe("blocked (read-only mode)");
    expect(await shellGate("full-access")).toBe("runs without asking");
    const text = formatPermissionsStatus(await input("auto-edit", false));
    expect(text).toContain(`    Shell commands: ${UNCONFINED_SHELL_GATE}\n`);
  });

  it("where the namespace holds, the line is unchanged", async () => {
    expect(await shellGate("default")).toBe("only clearly safe (low-risk) commands run on their own; everything else asks");
    expect(await shellGate("auto-edit")).toBe("only clearly safe (low-risk) commands run on their own; everything else asks");
    expect(formatPermissionsStatus(await input("default", false))).not.toContain("Shell commands:");
  });
});
