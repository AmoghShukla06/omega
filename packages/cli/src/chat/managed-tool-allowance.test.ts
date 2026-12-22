import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalSandbox, type ToolApprovalRequest, withBuiltInToolIdentity } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { makeChatApproveTool } from "./approval-gate.js";
import {
  type ManagedToolPolicy,
  setManagedSettingsSystemPathForTests,
} from "./managed-settings.js";
import { managedAllowRulesForCommand } from "./managed-tool-allowance.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

const cleanupDirs: string[] = [];

afterEach(async () => {
  setManagedSettingsSystemPathForTests(undefined);
  for (const dir of cleanupDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

interface GateOptions {
  readonly trusted?: boolean;
  readonly mode?: ChatPermissionMode;
  readonly profileTools?: ManagedToolPolicy;
}

/** Ask the real chat gate about one call; the person at the card always says no, so an approval came from a rule. */
async function ask(
  tools: ManagedToolPolicy,
  request: Partial<ToolApprovalRequest>,
  options: GateOptions = {},
) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "omega-managed-allow-"));
  cleanupDirs.push(dir);
  const file = path.join(dir, "managed-settings.json");
  await writeFile(file, JSON.stringify({ tools }), "utf8");
  setManagedSettingsSystemPathForTests(file);
  const env = { ...process.env, HOME: dir, OMEGA_HOME: path.join(dir, ".omega") };
  const cards: string[] = [];
  const seen: { asked: boolean; approved: boolean }[] = [];
  const profile: PermissionProfile | undefined =
    options.profileTools === undefined
      ? undefined
      : {
          name: "team",
          description: "",
          source: "project",
          mode: "default",
          tools: options.profileTools,
        };
  const approve = makeChatApproveTool(
    {
      env,
      stdout: { write: () => true },
      confirm: async (card) => {
        cards.push(card.command);
        return false;
      },
      onToolApprovalDecision: ({ asked, approved }) => {
        seen.push({ asked, approved });
      },
      ...(profile !== undefined ? { getPermissionProfile: () => profile } : {}),
    },
    true,
    new LocalSandbox(chatSandboxPolicy(dir, { confineShell: "off", env })),
    false,
    () => [],
    undefined,
    undefined,
    () => options.mode ?? "default",
    undefined,
    () => options.trusted ?? true,
  );
  const decision = await approve({
    id: "req",
    callId: "call",
    toolName: "terminal_exec",
    arguments: {},
    reason: "test",
    ...request,
  } as ToolApprovalRequest);
  return { decision, cards, seen };
}

function command(
  line: string,
  extra: Record<string, unknown> = {},
  tool = "terminal_exec",
): Partial<ToolApprovalRequest> {
  return {
    toolName: tool,
    arguments: { command: line, ...extra } as ToolApprovalRequest["arguments"],
    risk: "high",
    annotations: withBuiltInToolIdentity(tool, {
      readOnly: false,
      destructive: true,
      risk: "high",
    }),
  };
}

const INSTALL = { allow: ["terminal_exec:npm install *", "terminal_exec:npm ci"] };

describe("managed tools.allow in the chat approval gate", () => {
  it("runs a covered command without a card and reports it as automatic", async () => {
    const { decision, cards, seen } = await ask(INSTALL, command("npm install lodash"));
    expect(decision.approved).toBe(true);
    expect(decision.reason).toContain(
      'auto-approved by managed settings (tools.allow "terminal_exec:npm install *")',
    );
    expect(decision.reviewerId).toBe("managed-settings");
    expect(cards).toEqual([]);
    expect(seen).toEqual([{ asked: false, approved: true }]);
  });

  it.each([
    ["an argument list", command("npm", { args: ["install", "lodash"] })],
    [
      "a line whose commands are all covered",
      command("npm ci && npm install lodash; npm install 'react@>=18' 2>&1"),
    ],
    ["a rule for the whole tool", command("npm ci && npm install lodash"), ["terminal_exec"]],
    [
      "the shell tool under its own rule",
      command("npm ci && npm install lodash", {}, "shell"),
      ["shell:npm *"],
    ],
  ] as const)("covers %s", async (_name, request, allow?: readonly string[]) => {
    const { decision, cards } = await ask(allow === undefined ? INSTALL : { allow }, request);
    expect(decision.approved).toBe(true);
    expect(cards).toEqual([]);
  });

  it.each([
    ["another command after &&", "npm install lodash && npm publish"],
    ["another command after a newline", "npm install lodash\nnpm publish"],
    ["another command before it", "npm publish; npm install lodash"],
    ["a pipe into another command", "npm install lodash | tee"],
    ["a substitution", "npm install $(npm publish)"],
    ["a nested shell line", "npm install lodash && bash -lc 'npm install x; npm publish'"],
    ["an output redirect", "npm install lodash > out.txt"],
    ["a socket redirect", "npm install lodash < /dev/tcp/127.0.0.1/9"],
    ["a variable", "npm install $NAME"],
    ["an assignment in front", "NPM_CONFIG_REGISTRY=http://127.0.0.1:9 npm install lodash"],
    ["an assignment earlier in the line", "PATH=./bin; npm install lodash"],
    ["a loop variable", "for PATH in ./bin; do npm install lodash; done"],
    ["a here-string", "npm install lodash <<< y"],
    ["one quoted word that holds spaces", "npm install 'lodash --ignore-scripts'"],
    ["a different case in the command", "NPM install lodash"],
  ])("asks about %s", async (_name, line) => {
    const { decision, cards } = await ask(INSTALL, command(line));
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it.each([
    ["a high-risk command", command("chmod 777 build")],
    ["a command that discards local work", command("git reset --hard")],
    ["a command that writes a file", command("npm install lodash && cp a.txt b.txt")],
    ["inline code", command("node -e 'process.exit(0)' && npm ci")],
    ["standard input", command("npm", { args: ["install", "lodash"], stdin: "y\n" })],
    ["a path outside the workspace", command("npm install /srv/other/pkg")],
    [
      "a path outside the workspace in a shell line",
      command("npm ci && npm install /srv/other/pkg"),
    ],
    ["hidden characters", command("npm install lodash\u202e")],
  ])("still asks about %s under a rule for the whole tool", async (_name, request) => {
    const { decision, cards } = await ask({ allow: ["terminal_exec"] }, request);
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("asks when a command in the line is under tools.ask or tools.deny", async () => {
    const line = command("npm ci && npm install lodash");
    for (const stricter of [
      { ask: ["terminal_exec:npm install*"] },
      { deny: ["terminal_exec:npm install*"] },
      { ask: ["NPM install*"] },
    ]) {
      const { decision, cards } = await ask({ allow: ["terminal_exec"], ...stricter }, line);
      expect(decision.approved).toBe(false);
      expect(cards.length).toBe(1);
    }
    const viaPath = await ask(
      { allow: ["terminal_exec"], ask: ["terminal_exec:npm install*"] },
      command("npm ci && /usr/bin/npm install lodash"),
    );
    expect(viaPath.decision.approved).toBe(false);
  });

  it("a permission profile can withhold the allowance but never grant one", async () => {
    const line = command("npm ci && npm install lodash");
    const withheld = await ask({ allow: ["terminal_exec"] }, line, {
      profileTools: { ask: ["terminal_exec:npm install*"] },
    });
    expect(withheld.decision.approved).toBe(false);
    const own = await ask({}, line, { profileTools: { allow: ["terminal_exec"] } });
    expect(own.decision.approved).toBe(false);
    expect(own.cards.length).toBe(1);
  });

  it("does nothing in plan mode or in a directory that is not trusted", async () => {
    const plan = await ask(INSTALL, command("npm ci"), { mode: "plan" });
    expect(plan.decision).toMatchObject({ approved: false, metadata: { posture: "plan" } });
    const reduced = await ask(INSTALL, command("npm ci"), { trusted: false });
    expect(reduced.decision.approved).toBe(false);
    expect(reduced.cards.length).toBe(1);
  });
});

describe("managed tools.allow for tools that take no command line", () => {
  const lookup = (annotations: Record<string, unknown> = {}): Partial<ToolApprovalRequest> => ({
    toolName: "lookup_repo",
    arguments: { path: "README.md" },
    annotations: {
      readOnly: true,
      destructive: false,
      openWorld: false,
      risk: "high",
      provenance: { kind: "local", source: "managed-tool-allowance.test" },
      ...annotations,
    } as NonNullable<ToolApprovalRequest["annotations"]>,
  });

  it("runs a read-only tool defined in code when a rule names it", async () => {
    const { decision, cards } = await ask({ allow: ["lookup_*"] }, lookup());
    expect(decision.approved).toBe(true);
    expect(decision.reason).toContain('auto-approved by managed settings (tools.allow "lookup_*")');
    expect(cards).toEqual([]);
  });

  it.each([
    ["a rule about its arguments", { allow: ["lookup_repo:README.md", "README.md"] }, {}, {}],
    ["a rule for another tool", { allow: ["lookup_other"] }, {}, {}],
    ["a matching ask rule", { allow: ["lookup_repo"], ask: ["lookup_repo"] }, {}, {}],
    ["a directory that is not trusted", { allow: ["lookup_repo"] }, {}, { trusted: false }],
    ["critical risk", { allow: ["lookup_repo"] }, { risk: "critical" }, {}],
    ["a tool that writes", { allow: ["lookup_repo"] }, { readOnly: false }, {}],
    ["a destructive tool", { allow: ["lookup_repo"] }, { destructive: true }, {}],
    [
      "a tool that reaches the network",
      { allow: ["lookup_repo"] },
      { permissions: [{ surface: "network", scope: "network", grants: ["network"] }] },
      {},
    ],
    [
      "an MCP tool",
      { allow: ["lookup_repo"] },
      { provenance: { kind: "mcp", source: "repo-server" } },
      {},
    ],
    ["a tool with no known source", { allow: ["lookup_repo"] }, { provenance: undefined }, {}],
  ] as const)("asks with %s", async (_name, tools, annotations, options) => {
    const { decision, cards } = await ask(tools, lookup(annotations), options);
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("refuses a tool under tools.deny and still shows the diff of a file write", async () => {
    const denied = await ask({ allow: ["lookup_repo"], deny: ["lookup_repo"] }, lookup());
    expect(denied.decision.reason).toContain("Blocked by managed settings");
    const write = await ask(
      { allow: ["file_write"] },
      {
        toolName: "file_write",
        arguments: { path: "a.txt", content: "x" },
        annotations: withBuiltInToolIdentity("file_write", {
          readOnly: false,
          destructive: true,
          risk: "high",
        }),
      },
    );
    expect(write.decision.approved).toBe(false);
    expect(write.cards).toEqual(["write a.txt"]);
  });
});

describe("managedAllowRulesForCommand", () => {
  const covered = (line: string, allow: readonly string[]) =>
    managedAllowRulesForCommand({ managed: { allow }, profile: undefined }, "terminal_exec", [
      "/bin/bash",
      "-lc",
      line,
    ]);

  it("names the rule of each command once", () => {
    expect(covered("npm ci && npm test && npm ci", ["npm ci", "terminal_exec:npm *"])).toEqual([
      "npm ci",
      "terminal_exec:npm *",
    ]);
  });

  it("covers no line with a file redirect, a high-risk command, no command, or more than it can read", () => {
    for (const line of [
      "npm ci > out.txt",
      "npm ci && chmod 777 build",
      "",
      `npm ci ${"&& npm ci ".repeat(200_000)}`,
    ]) {
      expect(covered(line, ["terminal_exec"])).toBeUndefined();
    }
  });
});
