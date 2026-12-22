/**
 * A tool stopped by a rule (a hook, a permission profile, managed settings, the network rule) did not fail, and a tool
 * that failed for its own reason has no connection to check. Each refusal here comes from the code that produces it.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  LocalSandbox,
  type JsonObject,
  type ToolApprovalRequest,
  type ToolResult,
} from "@omega/core";
import { sandboxPolicyRefusalReason } from "../approval-decline-copy.js";
import { makeChatApproveTool } from "../approval-gate.js";
import { createChatLifecycleHooksMiddleware } from "../lifecycle-hooks.js";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import type { PermissionProfile } from "../permission-profiles.js";
import { chatSandboxPolicy } from "../sandbox-policy.js";
import { previewToolResult } from "./tool-output-preview.js";

const roots: string[] = [];

async function folder(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "omega-refusal-card-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function card(name: string, error: string, content: JsonObject | null = null): string {
  return previewToolResult({ id: "c1", name, ok: false, content, error } as unknown as ToolResult)
    .output;
}

/** The card of a call the real approval gate refuses, with the content core records for a rejected call. */
async function gateCard(
  profile: PermissionProfile | undefined,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const root = await folder();
  const approve = makeChatApproveTool(
    {
      env,
      stdout: { write: () => true },
      confirm: async () => false,
      ...(profile !== undefined ? { getPermissionProfile: () => profile } : {}),
    },
    true,
    new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off", env })),
    false,
    () => [],
  );
  const request: ToolApprovalRequest = {
    id: "a1",
    callId: "c1",
    toolName: "fetch_url",
    arguments: { url: "https://blocked.example" },
    reason: "test",
  };
  const decision = await approve(request);
  expect(decision.approved).toBe(false);
  const reason = decision.reason ?? "";
  return card("fetch_url", reason, { approval: "rejected", reason });
}

const CONNECTION = "Check the connection";

describe("a tool stopped by a rule", () => {
  it("names the hook that refused it", async () => {
    const root = await folder();
    await mkdir(join(root, ".omega"));
    await writeFile(
      join(root, ".omega", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "shell",
              hooks: [{ type: "command", command: "echo 'no reads of .env' >&2; exit 2" }],
            },
          ],
        },
      }),
    );
    const middleware = createChatLifecycleHooksMiddleware({ workspaceRoot: root, trusted: true });
    const refused = await middleware.beforeTool?.(
      { id: "c1", name: "shell", arguments: { command: "wc -l .env" } },
      { agent: { id: "omega-chat" } } as unknown as Parameters<
        NonNullable<typeof middleware.beforeTool>
      >[1],
    );
    expect(refused).toMatchObject({ limit: "refuse" });

    const text = card("shell", (refused as { message: string }).message);
    expect(text).toContain("Tool shell was not run — a hook refused it. [TUI-TOOL-011]");
    expect(text).toContain("Blocked by a PreToolUse hook in .omega/hooks.json: no reads of .env");
    expect(text).not.toContain(CONNECTION);
    expect(text).not.toContain("TUI-TOOL-001");
  });

  it("names the permission profile that refused it", async () => {
    const text = await gateCard(
      { name: "paranoid", tools: { deny: ["fetch_url"] } } as unknown as PermissionProfile,
      { ...process.env },
    );
    expect(text).toContain(
      'Tool fetch_url was not run — the permission profile "paranoid" does not allow it. [TUI-TOOL-012]',
    );
    expect(text).toContain("/permission-profile show paranoid");
    expect(text).not.toContain(CONNECTION);
  });

  it("says the managed settings refused it", async () => {
    const root = await folder();
    const file = join(root, "managed-settings.json");
    await writeFile(file, JSON.stringify({ tools: { deny: ["fetch_url"] } }));
    setManagedSettingsSystemPathForTests(file);
    const text = await gateCard(undefined, {
      ...process.env,
      HOME: root,
      OMEGA_HOME: join(root, ".omega"),
    });
    expect(text).toContain(
      "Tool fetch_url was not run — the managed settings on this computer do not allow it. [TUI-TOOL-012]",
    );
    expect(text).not.toContain(CONNECTION);
  });

  it("shows the whole fix when this computer cannot enforce the network rule", () => {
    // sandboxNetworkRefusedError (core sandbox-network-confinement.ts) on a Linux host without user namespaces.
    const fix =
      "run the commands in Docker with OMEGA_SANDBOX=docker, or allow unprivileged user namespaces, or use --sandbox-network full to remove the rule";
    const text = card(
      "shell",
      sandboxPolicyRefusalReason(
        `Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: ${"unshare failed ".repeat(12)}. Fix: ${fix}.`,
      ),
    );
    expect(text).toContain(
      "Tool shell was not run — the sandbox network is off, and this computer can't enforce that for a command. [TUI-TOOL-013]",
    );
    expect(text).toContain(`\nFix: ${fix}\n`);
    expect(text).toContain("--sandbox-network full");
    expect(text).not.toContain(CONNECTION);
  });

  it("does not call another gate rejection a failure", () => {
    const reason = "The tool request was rejected by policy.";
    const text = card("shell", reason, { approval: "rejected", reason });
    expect(text).toContain("Tool shell was not run.");
    expect(text).toContain(reason);
    expect(text).not.toContain(CONNECTION);
  });

  it("offers a read directory only for a refused read", () => {
    expect(card("file_read", "Sandbox path escapes root: ../notes.md")).toContain(
      "/sandbox-add-read-dir",
    );
    for (const [name, error] of [
      ["file_delete", "Sandbox anti-leak policy forbids write of protected path: .git"],
      ["file_write", "Sandbox path escapes root: ../notes.md"],
      ["shell", "Sandbox command is denied by policy: rm"],
    ] as const) {
      expect(card(name, error), name).toContain(
        "Type /sandbox to see what this session may read, write and run.",
      );
      expect(card(name, error), name).not.toContain("/sandbox-add-read-dir");
    }
  });
});

describe("the next step of a failed tool", () => {
  it.each([
    ["an error the MCP server reported", "boom failed on purpose"],
    ["a missing file", "ENOENT: no such file or directory, open 'a.txt'"],
    ["a slow local command", "Command timed out after 120000 ms"],
  ])("%s gets no connection advice", (_case, error) => {
    expect(card("echo_boom", error)).toBe(
      `Tool echo_boom couldn't complete. [TUI-TOOL-001] ${error}`,
    );
  });

  it("a permission error points at the permissions", () => {
    const text = card("file_delete", "EACCES: permission denied, unlink 'main.py'");
    expect(text).toContain(
      "The operating system refused access. Check the permissions of that file or folder.",
    );
    expect(text).not.toContain(CONNECTION);
  });

  it.each([
    "fetch failed: connect ECONNREFUSED 127.0.0.1:9",
    "curl: (28) Connection timed out after 5000 ms",
  ])("a network failure keeps it: %s", (error) => {
    expect(card("fetch_url", error)).toContain(
      "Check the connection and configuration, then retry.",
    );
  });
});
