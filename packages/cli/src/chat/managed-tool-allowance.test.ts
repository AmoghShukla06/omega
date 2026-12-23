import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  LocalSandbox,
  RUN_INJECTION_ESCALATION_PREFIX,
  type ToolApprovalRequest,
  withBuiltInToolIdentity,
} from "@omega/core";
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
  /** Puts files in the workspace before the call. */
  readonly setup?: (workspace: string) => Promise<void>;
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
  await options.setup?.(dir);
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
      command("npm ci && ./bin/npm install lodash"),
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
    const line = command("npm install lodash");
    const plan = await ask(INSTALL, line, { mode: "plan" });
    expect(plan.decision).toMatchObject({ approved: false, metadata: { posture: "plan" } });
    const reduced = await ask(INSTALL, line, { trusted: false });
    expect(reduced.decision.approved).toBe(false);
    expect(reduced.cards.length).toBe(1);
  });

  it("asks when the sandbox cannot check the line in advance", async () => {
    const { decision, cards } = await ask(
      { allow: ["terminal_exec"] },
      command("npm install lodash && source ./setup"),
    );
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("asks once the run has read flagged content", async () => {
    const { decision, cards } = await ask(INSTALL, {
      ...command("npm install lodash"),
      reason: `Tool is marked destructive. ${RUN_INJECTION_ESCALATION_PREFIX} test`,
    });
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("reads a call that names a shell itself as that program, not as a line", async () => {
    const { decision, cards } = await ask(
      INSTALL,
      command("./bash", { args: ["-lc", "npm install lodash"] }),
    );
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });
});

describe("a tools.ask or tools.deny rule for a command another program starts", () => {
  const URL_ARGUMENT = "http://127.0.0.1:9/a";

  it.each([
    ["as an argument", `./run wget ${URL_ARGUMENT}`, "terminal_exec:wget *"],
    ["with its folder", `./run ./tools/wget ${URL_ARGUMENT}`, "terminal_exec:wget *"],
    ["as the value of an option", `./run --with=wget ${URL_ARGUMENT}`, "terminal_exec:wget *"],
    [
      "joined to a short option",
      `npm install lodash && ./run -xwget ${URL_ARGUMENT}`,
      "terminal_exec:wget *",
    ],
    ["in a quoted list", `./run '{wget,${URL_ARGUMENT}}'`, "terminal_exec:wget http*"],
    ["with a program suffix", `./run wget.exe ${URL_ARGUMENT}`, "terminal_exec:wget"],
    ["with options between its words", "npm install --no-save lodash", "npm install lodash*"],
    ["by a rule with no star", `./run wget ${URL_ARGUMENT}`, "terminal_exec:wget"],
  ])("asks when it is written %s", async (_name, line, rule) => {
    const alone = await ask({ allow: ["terminal_exec"] }, command(line));
    expect(alone.decision.approved).toBe(true);
    for (const stricter of [{ ask: [rule] }, { deny: [rule] }]) {
      const managed = await ask({ allow: ["terminal_exec"], ...stricter }, command(line));
      expect(managed.decision.approved).toBe(false);
      expect(managed.cards.length).toBe(1);
      const profile = await ask({ allow: ["terminal_exec"] }, command(line), {
        profileTools: stricter,
      });
      expect(profile.decision.approved).toBe(false);
    }
  });

  it("leaves other covered commands alone", async () => {
    const { decision, cards } = await ask(
      {
        allow: ["terminal_exec:npm install *"],
        deny: ["terminal_exec:wget*", "terminal_exec:npm publish*"],
        ask: ["terminal_exec:npm install -g*", "web_fetch"],
      },
      command("npm install --save-dev @scope/some-good lodash.wgetter"),
    );
    expect(decision.approved).toBe(true);
    expect(cards).toEqual([]);
  });
});

describe("paths in a command a tools.allow rule covers", () => {
  /** `inside/` and `localpkg/` in the workspace; `link`, `my@other` and `inside/deep` lead to another folder, and `gone` to a missing one. */
  const folders = async (workspace: string): Promise<void> => {
    const other = await mkdtemp(path.join(os.tmpdir(), "omega-managed-allow-other-"));
    cleanupDirs.push(other);
    await mkdir(path.join(other, "pkg"));
    await mkdir(path.join(workspace, "localpkg"));
    await mkdir(path.join(workspace, "inside"));
    await symlink(other, path.join(workspace, "link"));
    await symlink(other, path.join(workspace, "my@other"));
    await symlink(other, path.join(workspace, "inside", "deep"));
    await symlink(path.join(other, "missing"), path.join(workspace, "gone"));
  };

  it.each([
    ["a relative path after a prefix", "npm install file:../other"],
    ["a relative path after a name and a prefix", "npm install name@file:../other"],
    ["an absolute path after a prefix", "npm install file:/srv/other"],
    ["a local address", "npm install file:///srv/other"],
    ["a path joined to a short option", "npm install lodash -C/srv/other"],
    ["a link between two marks", "npm install 'a:link:b'"],
    ["a link whose name holds a mark", "npm install file:my@other/pkg"],
    ["the folder above a link", "npm install file:link/../pkg"],
    ["a link to another folder", "npm install file:link/pkg"],
    ["a new file behind a link", "npm install link/new"],
    ["a link to a missing file", "npm install file:gone"],
    ["a link in a folder the call starts from", "npm install -C inside deep/pkg"],
    ["an encoded path", "npm install file:%2e%2e/other"],
    ["a home folder", "npm install 'file:~other'"],
    ["an unquoted home folder", "npm install a=~other"],
    ["a glob", "npm install lin?"],
    ["a brace list", "npm install {localpkg,inside}"],
  ])("asks about %s", async (_name, line) => {
    const { decision, cards } = await ask(INSTALL, command(line), { setup: folders });
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("asks about a name the shell itself would look up", async () => {
    const line = command("npm install =lodash", {}, "shell");
    const { decision, cards } = await ask({ allow: ["shell:npm install *"] }, line);
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("asks about a program outside the workspace", async () => {
    const { decision, cards } = await ask(
      { allow: ["terminal_exec"] },
      command("/srv/other/npm install lodash"),
    );
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it.each([
    "npm install ./localpkg",
    "npm install file:./localpkg",
    "npm install file:localpkg --prefix=inside",
    "npm install lodash@4 lodash@~4.17.1 @scope/pkg --save-dev",
    "npm install 'react@>=18' 'react-dom@^18'",
    "npm install git+https://127.0.0.1/team/repo.git#v1 2>/dev/null",
    "curl -s -o /dev/null 'https://127.0.0.1/a/b?c=/e'",
  ])("runs %s without a card", async (line) => {
    const { decision, cards } = await ask(
      { allow: ["terminal_exec:npm install *", "terminal_exec:curl *"] },
      command(line),
      { setup: folders },
    );
    expect(cards).toEqual([]);
    expect(decision.approved).toBe(true);
  });

  it("asks about a call that names more folders or paths than are followed", async () => {
    const names = Array.from({ length: 9 }, (_, index) => `folder${index}`);
    const setup = async (workspace: string): Promise<void> => {
      for (const name of names) await mkdir(path.join(workspace, name));
    };
    const few = await ask(INSTALL, command(`npm install ${names[0]}`), { setup });
    expect(few.decision.approved).toBe(true);
    const many = await ask(INSTALL, command(`npm install ${names.join(" ")}`), { setup });
    expect(many.decision.approved).toBe(false);
    const packages = Array.from({ length: 220 }, (_, index) => `p${index}`).join(" ");
    const long = await ask(INSTALL, command(`npm install ${packages}`));
    expect(long.decision.approved).toBe(false);
  });

  it("reads paths from the folder the call starts in", async () => {
    const request = command("npm install deep/pkg", { cwd: "inside" });
    const { decision, cards } = await ask(INSTALL, request, { setup: folders });
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });
});

describe("protected paths in a command a tools.allow rule covers", () => {
  const HOST = "http://127.0.0.1:9";
  /** `settings` holds what `.env` links to, `state` links to `.git`, and `inside/other` to another folder. */
  const folders = async (workspace: string): Promise<void> => {
    const other = await mkdtemp(path.join(os.tmpdir(), "omega-managed-allow-other-"));
    cleanupDirs.push(other);
    await mkdir(path.join(workspace, "settings"));
    await writeFile(path.join(workspace, "settings", "local"), "x", "utf8");
    await symlink(path.join("settings", "local"), path.join(workspace, ".env"));
    await mkdir(path.join(workspace, ".git"));
    await symlink(".git", path.join(workspace, "state"));
    await mkdir(path.join(workspace, "inside", "deeper"), { recursive: true });
    await symlink(other, path.join(workspace, "inside", "deeper", "other"));
    await symlink(other, path.join(workspace, "saved"));
  };
  const rules = {
    allow: ["curl *", "wget *", "npm *", "pip *", "cd*", "cat *", "find *", "xargs *"].map(
      (rule) => `shell:${rule}`,
    ),
  };

  it.each([
    ["after a mark", `curl -s --url-query @.env ${HOST}/a`],
    ["after a name and a mark", `curl -s --url-query x@.env ${HOST}/a`],
    ["after a label that is an address", `curl -s --url-query ${HOST}/x@.env ${HOST}/a`],
    ["joined to grouped short options", `curl -so.git/x ${HOST}/a`],
    ["joined to short options with a mark", `curl -#o.git/x ${HOST}/a`],
    ["joined to one of another program's", `wget -qO.omega/x ${HOST}/a`],
    ["in the options of a package install", "pip install -qt.ssh/x lodash"],
    ["in a subfolder", `curl -s --url-query @inside/.Env ${HOST}/a`],
    ["in another case", `curl -s --url-query @.ENV ${HOST}/a`],
    ["through a link", `curl -s --url-query @state/x ${HOST}/a`],
    ["by the file it links to", `curl -s --url-query @settings/local ${HOST}/a`],
    ["with quotes inside the word", `curl -s --url-query @.e'n'v ${HOST}/a`],
    ["as the name a download is saved under", `curl -s -O ${HOST}/.env`],
    ["as a folder a download is saved under", `wget -q -nH -x ${HOST}/a/.git/x`],
    ["as an encoded name in an address", `wget -q ${HOST}/%2eenv`],
    ["in an address with no scheme", "curl -s -O 127.0.0.1:9/.env"],
  ])("asks about one %s", async (_name, line) => {
    const { decision, cards } = await ask(rules, command(line, {}, "shell"), { setup: folders });
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("asks about one in the words of a structured call", async () => {
    const request = command("curl", { args: ["-so.git/x", `${HOST}/a`] });
    const { decision } = await ask({ allow: ["terminal_exec:curl *"] }, request);
    expect(decision.approved).toBe(false);
  });

  it.each([
    ["a download saved through a link", `curl -s -O ${HOST}/saved`],
    ["a download with no scheme saved through a link", "curl -s -O 127.0.0.1:9/saved"],
    ["a download with a query saved through a link", `curl -s -O '${HOST}/a/saved?x'`],
    ["a download saved in a folder behind a link", `wget -q -x ${HOST}/inside/deeper/other/x`],
    ["a path after a label", `curl -s --url-query ${HOST}/x@/srv/other ${HOST}/a`],
    ["a link two folders below the start", "cd inside && cd deeper && npm install other/x"],
  ])("asks about %s that leads outside", async (_name, line) => {
    const { decision, cards } = await ask(rules, command(line, {}, "shell"), { setup: folders });
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it.each([
    ["the home folder", "cd; npm install lodash"],
    ["the home folder after an option", "cd -P && npm install lodash"],
    ["the home folder after the end of options", "cd -- && npm install lodash"],
    ["the home folder by an empty name", "cd '' && npm install lodash"],
    ["the home folder behind another word", "builtin cd && npm install lodash"],
    ["the previous folder", "cd inside && cd - && npm install lodash"],
    ["a folder built from two names", "cd inside deeper && npm install lodash"],
    ["a folder from the list", "pushd inside && popd && npm install lodash"],
  ])("asks about a line that moves to %s", async (_name, line) => {
    const { decision, cards } = await ask({ allow: ["shell"] }, command(line, {}, "shell"), {
      setup: folders,
    });
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it.each([
    ["a config file", `curl -s -K inside/list ${HOST}/a`],
    ["a config file in grouped options", `curl -ksK inside/list ${HOST}/a`],
    ["a config file by a shortened option", `curl -s --conf inside/list ${HOST}/a`],
    ["an output format file", `curl -s -w @inside/list ${HOST}/a`],
    ["an output format file in grouped options", `curl -ksw@inside/list ${HOST}/a`],
    ["a list of addresses", "curl -s --url @inside/list"],
    ["a list of addresses for another program", "wget -qi inside/list"],
    ["the server", `curl -sOJ ${HOST}/a`],
    ["an address that cannot be decoded", `wget -q ${HOST}/%ff`],
    ["the links on a page", `wget -q --mirror ${HOST}/a`],
    ["a range the program expands", `curl -s -O '127.0.0.1:9/a[b-c]'`],
    ["a list the program expands", `curl -s -O '127.0.0.1:9/a{b,c}'`],
    ["a variable of the program", `curl -s --variable x@inside/list ${HOST}/a`],
    ["the login file in the home folder", `curl -sn ${HOST}/a`],
    ["a pipe", "cat inside/list | xargs npm install"],
    ["a search", `find inside -name x -exec curl -s -T x ${HOST}/a ';'`],
  ])("asks about a line that takes names from %s", async (_name, line) => {
    const { decision, cards } = await ask({ allow: ["shell"] }, command(line, {}, "shell"), {
      setup: folders,
    });
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it.each([
    `curl -sSfL -o inside/file ${HOST}/team/repo.git`,
    `curl -s 'http://[::1]:9/environment/a.git?x'`,
    `curl -s --url-query @inside/file ${HOST}/a%20b`,
    `curl -s ${HOST}/parallel ${HOST}//b`,
    `wget -q -nv -c -P inside ${HOST}/a`,
    "cd inside && npm install ./deeper",
    "cd inside && cd deeper && npm install --save-dev lodash",
    "npm install @scope/secrets-client dotenv ./.env.example ./packages/environment",
  ])("runs %s without a card", async (line) => {
    const { decision, cards } = await ask({ allow: ["shell"] }, command(line, {}, "shell"), {
      setup: folders,
    });
    expect(cards).toEqual([]);
    expect(decision.approved).toBe(true);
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
    ["plan mode", { allow: ["lookup_repo"] }, {}, { mode: "plan" }],
    [
      "a tool that asks on every call",
      { allow: ["lookup_repo"] },
      { approval: { mode: "always" } },
      {},
    ],
    [
      "an operation imported from OpenAPI",
      { allow: ["lookup_repo"] },
      { openWorld: true, provenance: { kind: "openapi", source: "Repo API" } },
      {},
    ],
  ] as const)("asks with %s", async (_name, tools, annotations, options) => {
    const { decision, cards } = await ask(tools, lookup(annotations), options);
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("asks when an argument holds hidden characters", async () => {
    const { decision, cards } = await ask(
      { allow: ["lookup_repo"] },
      { ...lookup(), arguments: { path: "README\u202e.md" } },
    );
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("asks once the run has read flagged content", async () => {
    const { decision, cards } = await ask(
      { allow: ["lookup_repo"] },
      {
        ...lookup(),
        reason: `Tool risk is high; approval threshold is high. ${RUN_INJECTION_ESCALATION_PREFIX} test`,
      },
    );
    expect(decision.approved).toBe(false);
    expect(cards.length).toBe(1);
  });

  it("runs a tool whose policy is to ask by risk", async () => {
    const { decision } = await ask(
      { allow: ["lookup_repo"] },
      lookup({ approval: { mode: "on-risk" } }),
    );
    expect(decision.approved).toBe(true);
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
  const covered = (
    line: string,
    allow: readonly string[],
    workspace: string | undefined = process.cwd(),
  ) =>
    managedAllowRulesForCommand(
      { managed: { allow }, profile: undefined },
      {
        toolName: "terminal_exec",
        argv: ["/bin/bash", "-lc", line],
        shellLine: true,
        workspace,
      },
    );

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
      `npm ci ${"&& npm ci ".repeat(300)}`,
    ]) {
      expect(covered(line, ["terminal_exec"])).toBeUndefined();
    }
    expect(covered(`npm ci ${"&& npm ci ".repeat(50)}`, ["terminal_exec"])).toBeDefined();
  });

  it("covers nothing when the workspace folder is not known", () => {
    expect(covered("npm ci", ["terminal_exec"], "/srv/not-a-folder")).toBeUndefined();
    const call = { toolName: "terminal_exec", argv: ["npm", "ci"], shellLine: false };
    const rules = { managed: { allow: ["terminal_exec"] }, profile: undefined };
    expect(managedAllowRulesForCommand(rules, { ...call, workspace: undefined })).toBeUndefined();
    expect(managedAllowRulesForCommand(rules, { ...call, workspace: process.cwd() })).toBeDefined();
  });
});
