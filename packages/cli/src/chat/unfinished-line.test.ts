import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  createBaselineBashTools,
  LocalSandbox,
  runAgent,
  type SandboxRunCommand,
  type ToolApprovalRequest,
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWebApprovalHandler } from "../web-approval-gate.js";
import {
  inspectBeforeApproval,
  makeChatApproveTool,
  quickShellEscalation,
} from "./approval-gate.js";
import { scripted } from "./approval-sanitize-test-support.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { handleQuickShell } from "./input-workflow.js";
import { setManagedSettingsSystemPathForTests } from "./managed-settings.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { PermissionProfile } from "./permission-profiles.js";
import { createReadRootSandbox, type ReadRootSandbox } from "./read-root-sandbox.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import { admitScheduleTrigger, checkMonitorTick } from "./schedule-monitor-admission.js";
import type { ChatConfirmRequest } from "./types.js";

vi.setConfig({ testTimeout: 60_000 });

/** A line the check does not read to its end, though the shell runs it in a moment. */
const LINE = `touch made; value=${"a".repeat(2_000)}; ${": $value; ".repeat(3_500)}`;
const TOO_LONG = "too long to check";
const CARD = { risk: "high", factor: "line_not_fully_checked", grants: [] };

let root: string;
let admin: string;
let sandbox: ReadRootSandbox;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-unfinished-line-"));
  admin = mkdtempSync(path.join(tmpdir(), "omega-unfinished-admin-"));
  setManagedSettingsSystemPathForTests(path.join(admin, "none.json"));
  sandbox = chatSandbox();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  setManagedSettingsSystemPathForTests(undefined);
  for (const folder of [root, admin]) rmSync(folder, { recursive: true, force: true });
});

const chatSandbox = (): ReadRootSandbox =>
  createReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });
const ran = (): boolean => existsSync(path.join(root, "made"));

function profile(deny: readonly string[]): PermissionProfile {
  return { name: "team", description: "", source: "user", mode: "default", tools: { deny } };
}

function manage(settings: Record<string, unknown>): void {
  const file = path.join(admin, "managed.json");
  writeFileSync(file, JSON.stringify(settings));
  setManagedSettingsSystemPathForTests(file);
}

interface Gate {
  readonly sandbox?: LocalSandbox;
  /** What the person answers; undefined: nobody is there. */
  readonly answer: boolean | undefined;
  readonly mode?: ChatPermissionMode;
  readonly deny?: readonly string[];
}

function chatGate({ answer, mode = "default", deny, sandbox: used = sandbox }: Gate) {
  const cards: ChatConfirmRequest[] = [];
  const io = {
    ...(answer === undefined
      ? {}
      : {
          confirm: async (card: ChatConfirmRequest) => {
            cards.push(card);
            return answer;
          },
        }),
    ...(deny === undefined ? {} : { getPermissionProfile: () => profile(deny) }),
  };
  const none = (): readonly never[] => [];
  const approve = makeChatApproveTool(
    io,
    false,
    used,
    true,
    none,
    undefined,
    undefined,
    () => mode,
    none,
    () => true,
  );
  return { approve, cards };
}

function shell(command: string): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-shell",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    callId: "call-shell",
    arguments: { command },
    reason: "test",
  });
}

/** One turn of an agent whose model calls Omega's own shell tool with each line, then answers. */
async function turn(gate: Gate, lines: readonly string[] = [LINE]) {
  const { approve, cards } = chatGate(gate);
  const results: string[] = [];
  const run = await runAgent({ name: "lines", instructions: "Answer.", model: "fixture" }, "go", {
    providers: [
      scripted(
        lines.map((command, index) => ({
          id: `call-${index}`,
          name: "shell",
          arguments: { command },
        })),
      ),
    ],
    tools: createBaselineBashTools().filter((tool) => tool.name === "shell"),
    sandboxFactory: () => gate.sandbox ?? sandbox,
    approveTool: async (request) => {
      const decision = await approve(request);
      results.push(decision.approved ? "yes" : (decision.reason ?? ""));
      return decision;
    },
    approvalRequired: () => "asked",
  });
  return { cards, results, content: run.content };
}

describe("a line Omega could not check to its end, in the chat", () => {
  it.each(["default", "full-access"] as const)(
    "is asked about in %s mode, and runs after a yes",
    async (mode) => {
      const { cards, content } = await turn({ answer: true, mode });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject(CARD);
      expect(cards[0]?.command).toBe(LINE.trim());
      expect(cards[0]?.onApprovalScope).toBeUndefined();
      expect(ran()).toBe(true);
      expect(content).toBe("done");
    },
  );

  it.each(["default", "full-access"] as const)(
    "does not run after a no in %s mode, and the turn goes on",
    async (mode) => {
      const { cards, content } = await turn({ answer: false, mode });
      expect(cards).toHaveLength(1);
      expect(ran()).toBe(false);
      expect(content).toBe("done");
    },
  );

  it("is asked about again the next time", async () => {
    const { cards } = await turn({ answer: true }, [LINE, LINE]);
    expect(cards).toHaveLength(2);
  });

  it.each(["default", "full-access"] as const)(
    "is refused in %s mode when nobody can answer, and the answer says what to do",
    async (mode) => {
      const { results, content } = await turn({ answer: undefined, mode });
      expect(results).toHaveLength(1);
      expect(results[0]).toContain(TOO_LONG);
      expect(results[0]).toContain("Save it as a script file");
      expect(ran()).toBe(false);
      expect(content).toBe("done");
    },
  );

  it.each(["default", "full-access"] as const)(
    "is refused in %s mode, unasked, where a deny rule for commands is set",
    async (mode) => {
      const { cards, results } = await turn({ answer: true, mode, deny: ["shell:*deploy*"] });
      expect(cards).toEqual([]);
      expect(results[0]).toContain(TOO_LONG);
      expect(ran()).toBe(false);
    },
  );

  it.each(["default", "full-access"] as const)(
    "is refused in %s mode, unasked, under a managed policy",
    async (mode) => {
      manage({ tools: { ask: ["web_fetch"] } });
      const { cards, results } = await turn({ answer: true, mode });
      expect(cards).toEqual([]);
      expect(results[0]).toContain(TOO_LONG);
      expect(ran()).toBe(false);
    },
  );

  it("is still asked about when the profile only denies another tool", async () => {
    expect((await turn({ answer: true, deny: ["web_fetch"] })).cards).toHaveLength(1);
  });

  it("is asked about when the profile asks for every command", async () => {
    const { approve, cards } = chatGate({ answer: true });
    expect((await approve(shell(LINE))).approved).toBe(true);
    expect(cards[0]).toMatchObject(CARD);
  });

  it("is refused when a denied program or a protected path is found in it", async () => {
    for (const line of [`sudo id; ${LINE}`, `cat .omega/auth.json; ${LINE}`]) {
      const { cards } = await turn({ answer: true, mode: "full-access" }, [line]);
      expect(cards, line.slice(0, 20)).toEqual([]);
      expect(ran()).toBe(false);
    }
  });

  it("is asked about when a tool that is not Omega's own carries it", async () => {
    for (const mode of ["default", "full-access"] as const) {
      const foreign = {
        ...shell(LINE),
        toolName: "remote_shell" as ToolApprovalRequest["toolName"],
        tool: undefined,
        annotations: { risk: "high" },
      } as unknown as ToolApprovalRequest;
      const { approve, cards } = chatGate({ answer: true, mode });
      expect((await approve(foreign)).approved).toBe(true);
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject(CARD);
      const ruled = chatGate({ answer: true, mode, deny: ["*deploy*"] });
      expect((await ruled.approve(foreign)).approved).toBe(false);
      expect(ruled.cards).toEqual([]);
    }
  });
});

describe("a line Omega could not check to its end, elsewhere", () => {
  it("is refused, unasked, in a sandbox that is not the chat's own", async () => {
    for (const mode of ["default", "full-access"] as const) {
      const other = new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" }));
      const { cards, results, content } = await turn({ answer: true, mode, sandbox: other });
      expect(cards).toEqual([]);
      if (mode === "default") expect(results[0]).toContain(TOO_LONG); // full access leaves it to the sandbox
      expect(ran()).toBe(false);
      expect(content).toBe("done");
    }
  });
  it("is asked about when typed after `!`, and refused where a deny rule is set", async () => {
    for (const [answer, deny, asked, runs] of [
      [false, undefined, 1, false],
      [true, ["shell:*deploy*"], 0, false],
      [true, undefined, 1, true],
    ] as const) {
      const cards: ChatConfirmRequest[] = [];
      let printed = "";
      await handleQuickShell({
        command: LINE.trim(),
        sandbox,
        io: {
          stdout: {
            write: (text: unknown) => {
              printed += String(text);
              return true;
            },
          },
          ...(deny === undefined ? {} : { getPermissionProfile: () => profile(deny) }),
        },
        json: false,
        escalation: quickShellEscalation,
        confirm: async (card) => {
          cards.push(card);
          return answer;
        },
      });
      expect(cards).toHaveLength(asked);
      if (asked === 1) expect(cards[0]).toMatchObject(CARD);
      else expect(printed).toContain(TOO_LONG);
      expect(ran()).toBe(runs);
    }
  });

  it("is refused by the web and by a monitor, which cannot ask", async () => {
    const web = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => true,
      inspect: (request) =>
        inspectBeforeApproval(
          new LocalSandbox(chatSandboxPolicy(root, { confineShell: "off" })),
          request,
        ),
    });
    const decision = await web(shell(LINE));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain(TOO_LONG);
    const inspect = (command: SandboxRunCommand) => sandbox.inspectCommand(command);
    const confirm = vi.fn(async () => true);
    const check = { kind: "command", command: LINE } as const;
    await expect(
      admitScheduleTrigger({ kind: "monitor", check }, { inspect, confirm }, "operator"),
    ).rejects.toThrow(TOO_LONG);
    expect(confirm).not.toHaveBeenCalled();
    expect(await checkMonitorTick(check, inspect)).toMatchObject({ run: false });
  });
});

describe("the yes to a line that was not checked to its end", () => {
  /** What the gate asked the sandbox about; the tool then runs exactly this. */
  let shown: SandboxRunCommand;
  /** One yes, from a person who saw the card. */
  const sayYes = async (io: Pick<Gate, "deny"> = {}, more: Record<string, string> = {}) => {
    const inspect = vi.spyOn(sandbox, "inspectCommand");
    const { approve, cards } = chatGate({ answer: true, ...io });
    const request = shell(LINE);
    const decision = await approve({ ...request, arguments: { ...request.arguments, ...more } });
    expect(decision.approved).toBe(true);
    expect(cards).toHaveLength(1);
    shown = inspect.mock.calls[0]![0];
    inspect.mockRestore();
  };
  const refused = async (command: SandboxRunCommand, by = sandbox): Promise<void> => {
    await expect(by.run(command)).rejects.toThrow(TOO_LONG);
    expect(ran()).toBe(false);
  };

  it("is needed: an approval that asked nobody runs nothing", async () => {
    const run = await runAgent({ name: "lines", instructions: "Answer.", model: "fixture" }, "go", {
      providers: [scripted([{ id: "call-0", name: "shell", arguments: { command: LINE } }])],
      tools: createBaselineBashTools().filter((tool) => tool.name === "shell"),
      sandboxFactory: () => sandbox,
      approveTool: async () => ({ approved: true, reason: "a hook said yes" }),
      approvalRequired: () => "asked",
    });
    expect(ran()).toBe(false);
    expect(run.content).toBe("done");
  });
  it("covers one run", async () => {
    await sayYes();
    expect((await sandbox.run(shown)).exitCode).toBe(0);
    rmSync(path.join(root, "made"));
    await refused(shown);
  });
  it("covers one of two runs that start at the same moment", async () => {
    await sayYes();
    const runs = await Promise.allSettled([sandbox.run(shown), sandbox.run(shown)]);
    expect(runs.map((run) => run.status).sort()).toEqual(["fulfilled", "rejected"]);
  });
  it("covers that line, folder and input only, and only that sandbox", async () => {
    mkdirSync(path.join(root, "sub"));
    await sayYes();
    await refused({ ...shown, args: ["-lc", `${LINE} :`] });
    await refused({ ...shown, stdin: "x" });
    await refused({ ...shown, cwd: "sub" });
    await refused(shown, chatSandbox());
    expect((await sandbox.run(shown)).exitCode).toBe(0);
  });
  it("is used up by a run that does not start", async () => {
    await sayYes();
    const start = vi
      .spyOn(
        sandbox as unknown as { resolveInsideRoot(folder: string): string },
        "resolveInsideRoot",
      )
      .mockImplementationOnce(() => {
        throw new Error("no such folder");
      });
    await expect(sandbox.run(shown)).rejects.toThrow("no such folder");
    start.mockRestore();
    await refused(shown);
  });
  it("does not count once a deny rule or a managed policy was added, and is then used up", async () => {
    const deny: string[] = [];
    await sayYes({ deny });
    deny.push("shell:*deploy*");
    await refused(shown);
    deny.length = 0;
    await refused(shown);
    await sayYes();
    manage({ tools: { ask: ["web_fetch"] } });
    await refused(shown);
    setManagedSettingsSystemPathForTests(path.join(admin, "none.json"));
    await refused(shown);
  });
  it("does not count once the saved profile denies commands, though the session holds an older copy", async () => {
    await sayYes({ deny: [] });
    vi.stubEnv("OMEGA_HOME", admin);
    writeFileSync(
      path.join(admin, "permission-profiles.json"),
      JSON.stringify({ profiles: { team: { mode: "default", tools: { deny: ["shell:*"] } } } }),
    );
    await refused(shown);
  });
  it("ends when it is not used for some minutes", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await sayYes();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    await refused(shown);
  });
  it("is made by the chat's two cards for a command and by nothing else", () => {
    const source = path.resolve(import.meta.dirname, "..");
    const makers = (readdirSync(source, { recursive: true }) as string[])
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
      .filter((file) =>
        readFileSync(path.join(source, file), "utf8").includes("yesToUnfinishedLine"),
      )
      .map((file) => file.split(path.sep).join("/"));
    expect(makers.sort()).toEqual([
      "chat/approval-gate.ts",
      "chat/input-workflow.ts",
      "chat/unfinished-line.ts",
    ]);
  });
});
