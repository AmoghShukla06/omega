/**
 * A tool stopped by a rule (a hook, a permission profile, managed settings, the network rule) did not fail, and a tool
 * that failed for its own reason has no connection to check. Each refusal here comes from the code that produces it.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DECLINED_WRITE_REFUSAL_PREFIX,
  LocalSandbox,
  type JsonObject,
  type ToolApprovalDecision,
  type ToolResult,
} from "@omega/core";
import { sandboxPolicyRefusalReason } from "../approval-decline-copy.js";
import { makeChatApproveTool } from "../approval-gate.js";
import { asBuiltInCall } from "../built-in-request.test-helper.js";
import { enforceDeclinedWrites } from "../declined-write-gate.js";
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

interface GateCall {
  readonly name: string;
  readonly arguments: JsonObject;
}

const FETCH: GateCall = { name: "fetch_url", arguments: { url: "https://blocked.example" } };
const EDIT: GateCall = {
  name: "edit_file",
  arguments: { path: "note.txt", oldString: "before", newString: "after" },
};
const SHELL_WRITE: GateCall = { name: "shell", arguments: { command: "touch made.txt" } };
const SHELL_READ: GateCall = { name: "shell", arguments: { command: "ls" } };

/** The approval gate as every chat builds it: the gate itself, inside the wrapper that remembers declined writes. */
async function chatGate(
  profile: PermissionProfile | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{
  readonly decide: (call: GateCall) => Promise<ToolApprovalDecision>;
  readonly declinedWritePaths: readonly string[];
  readonly questions: () => number;
}> {
  const root = await folder();
  await writeFile(join(root, "note.txt"), "before\n");
  const declinedWritePaths: string[] = [];
  let asked = 0;
  const approve = enforceDeclinedWrites({
    approveTool: makeChatApproveTool(
      {
        env,
        stdout: { write: () => true },
        confirm: async () => {
          asked += 1;
          return false;
        },
        ...(profile !== undefined ? { getPermissionProfile: () => profile } : {}),
      },
      true,
      new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off", env })),
      false,
      () => [],
    ),
    declinedWritePaths,
    workspaceRoot: root,
    permissionMode: () => "default",
  });
  return {
    decide: async (call) =>
      await approve(
        asBuiltInCall({
          id: "a1",
          callId: "c1",
          toolName: call.name,
          arguments: call.arguments,
          reason: "test",
        }),
        undefined,
      ),
    declinedWritePaths,
    questions: () => asked,
  };
}

/** The card of a refused call, with the content core records for a rejected call. */
function decisionCard(call: GateCall, decision: ToolApprovalDecision): string {
  expect(decision.approved).toBe(false);
  const reason = decision.reason ?? "";
  return card(call.name, reason, { approval: "rejected", reason });
}

/** The card of a call the real approval gate refuses. */
async function gateCard(
  profile: PermissionProfile | undefined,
  env: NodeJS.ProcessEnv,
  call: GateCall = FETCH,
): Promise<string> {
  return decisionCard(call, await (await chatGate(profile, env)).decide(call));
}

function denies(...tools: readonly string[]): PermissionProfile {
  return { name: "paranoid", tools: { deny: tools } } as unknown as PermissionProfile;
}

/** The environment of a computer whose managed settings are `settings`. */
async function managedBy(settings: JsonObject): Promise<NodeJS.ProcessEnv> {
  const root = await folder();
  const file = join(root, "managed-settings.json");
  await writeFile(file, JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(file);
  return { ...process.env, HOME: root, OMEGA_HOME: join(root, ".omega") };
}

/** What the model and the card say about a shell call a PreToolUse hook refused in `root`. */
async function hookRefusal(
  root: string,
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly message: string; readonly text: string }> {
  const middleware = createChatLifecycleHooksMiddleware({
    workspaceRoot: root,
    trusted: true,
    env,
  });
  const refused = await middleware.beforeTool?.(
    { id: "c1", name: "shell", arguments: { command } },
    { agent: { id: "omega-chat" } } as unknown as Parameters<
      NonNullable<typeof middleware.beforeTool>
    >[1],
  );
  expect(refused).toMatchObject({ limit: "refuse" });
  const { message } = refused as { message: string };
  return { message, text: card("shell", message) };
}

/** A PreToolUse hook that refuses every shell call whose input contains `word`. */
function hooksRefusing(word: string, reason: string): JsonObject {
  return {
    PreToolUse: [
      {
        matcher: "shell",
        hooks: [
          { type: "command", command: `if grep -q ${word}; then echo '${reason}' >&2; exit 2; fi` },
        ],
      },
    ],
  };
}

async function writeWorkspaceHooks(root: string, hooks: JsonObject): Promise<void> {
  await mkdir(join(root, ".omega"));
  await writeFile(join(root, ".omega", "hooks.json"), JSON.stringify({ hooks }));
}

const CONNECTION = "Check the connection";

describe("a tool stopped by a rule", () => {
  it("names the hook that refused it", async () => {
    const root = await folder();
    await writeWorkspaceHooks(root, hooksRefusing("env", "no reads of .env"));
    const { text } = await hookRefusal(root, "wc -l .env");
    expect(text).toContain("Tool shell was not run — a hook refused it. [TUI-TOOL-011]");
    expect(text).toContain("Blocked by a PreToolUse hook in .omega/hooks.json: no reads of .env");
    expect(text).toContain("The rule is in this folder's .omega/hooks.json.");
    expect(text).not.toContain(CONNECTION);
    expect(text).not.toContain("TUI-TOOL-001");
  });

  it("names the managed settings when the hook comes from them, in a folder with no hooks file", async () => {
    const root = await folder();
    const env = await managedBy({ hooks: hooksRefusing("env", "company rule says no") });
    const { message, text } = await hookRefusal(root, "wc -l .env", env);
    expect(message).toBe(
      "Blocked by a PreToolUse hook in the managed settings of this computer: company rule says no",
    );
    expect(text).toContain("Tool shell was not run — a hook refused it. [TUI-TOOL-011]");
    expect(text).toContain(message);
    expect(text).toContain("Ask whoever manages these settings if you need it.");
    expect(text).not.toContain("hooks.json");
    expect(text).not.toContain(CONNECTION);
  });

  it("names the right one when the managed settings and the folder both have hooks", async () => {
    const root = await folder();
    await writeWorkspaceHooks(root, hooksRefusing("folderword", "folder rule"));
    const env = await managedBy({ hooks: hooksRefusing("companyword", "company rule") });

    const managed = await hookRefusal(root, "echo companyword", env);
    expect(managed.text).toContain("in the managed settings of this computer: company rule");
    expect(managed.text).not.toContain("hooks.json");

    const own = await hookRefusal(root, "echo folderword", env);
    expect(own.text).toContain("in .omega/hooks.json: folder rule");
    expect(own.text).not.toContain("managed settings");
  });

  it("names the permission profile that refused it", async () => {
    const text = await gateCard(denies("fetch_url"), { ...process.env });
    expect(text).toContain(
      'Tool fetch_url was not run — the permission profile "paranoid" does not allow it. [TUI-TOOL-012]',
    );
    expect(text).toContain("/permission-profile show paranoid");
    expect(text).not.toContain(CONNECTION);
  });

  it("says the managed settings refused it", async () => {
    const text = await gateCard(undefined, await managedBy({ tools: { deny: ["fetch_url"] } }));
    expect(text).toContain(
      "Tool fetch_url was not run — the managed settings on this computer do not allow it. [TUI-TOOL-012]",
    );
    expect(text).not.toContain(CONNECTION);
  });

  // A call that writes a file passes the wrapper that remembers declined writes, which rewrites a person's "no".
  describe.each([
    ["an edit", EDIT],
    ["a shell command that writes", SHELL_WRITE],
    ["a shell command that only reads", SHELL_READ],
  ])("%s", (_case, call) => {
    it.each([
      ["the permission profile", 'the permission profile "paranoid" does not allow it.'],
      ["the managed settings", "the managed settings on this computer do not allow it."],
    ])("gets the card of %s, which asked nobody", async (source, why) => {
      const byProfile = source === "the permission profile";
      const gate = await chatGate(
        byProfile ? denies(call.name) : undefined,
        byProfile ? { ...process.env } : await managedBy({ tools: { deny: [call.name] } }),
      );
      const text = decisionCard(call, await gate.decide(call));
      expect(text).toContain(`Tool ${call.name} was not run — ${why} [TUI-TOOL-012]`);
      expect(text).not.toMatch(/declin|confirmation|Ask again/iu);
      expect(gate.questions()).toBe(0);
    });
  });

  it("says the managed settings refused an edit when their file cannot be read", async () => {
    const env = await managedBy({});
    await writeFile(join(env.HOME!, "managed-settings.json"), "{ not json");
    const gate = await chatGate(undefined, env);
    const text = decisionCard(EDIT, await gate.decide(EDIT));
    expect(text).toContain(
      "Tool edit_file was not run — the managed settings on this computer do not allow it. [TUI-TOOL-012]",
    );
    expect(text).toContain("managed settings failed closed");
    expect(text).not.toMatch(/declin|confirmation|Ask again/iu);
    expect(gate.declinedWritePaths).toEqual([]);
  });

  it("names the sandbox when it refuses a command that writes and that a profile would ask about", async () => {
    const call: GateCall = {
      name: "shell",
      arguments: { command: "echo x > made.txt; sudo reboot" },
    };
    const gate = await chatGate(
      { name: "careful", tools: { ask: ["shell"] } } as unknown as PermissionProfile,
      { ...process.env },
    );
    const decision = await gate.decide(call);
    expect(decision.reason).toMatch(/^Sandbox command is denied by policy: sudo/u);
    const text = decisionCard(call, decision);
    expect(text).toContain("Tool shell was blocked by the sandbox");
    expect(text).toContain("[TUI-TOOL-004]");
    expect(gate.questions()).toBe(0);
    expect(gate.declinedWritePaths).toEqual([]);
  });

  it("is not remembered as a write the operator declined", async () => {
    const gate = await chatGate(denies("edit_file"), { ...process.env });
    await gate.decide(EDIT);
    expect(gate.declinedWritePaths).toEqual([]);
    // A later command asks on its own approval card, and only that answer is a decline.
    const shell: GateCall = { name: "shell", arguments: { command: "echo after > note.txt" } };
    const asked = await gate.decide(shell);
    expect(gate.questions()).toBe(1);
    expect(asked.reason).toMatch(/^Declined: /u);
    expect(asked.reason).not.toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    expect((await gate.decide(shell)).reason).toContain(DECLINED_WRITE_REFUSAL_PREFIX);
    expect(gate.questions()).toBe(1);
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
