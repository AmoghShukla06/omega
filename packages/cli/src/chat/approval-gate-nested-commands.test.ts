import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  classifyHardenedCommandRisk,
  defineTool,
  runAgent,
  type ToolApprovalRequest,
  withBuiltInToolIdentity,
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
import { createReadRootSandbox, type ReadRootSandbox } from "./read-root-sandbox.js";
import { admitScheduleTrigger, ScheduleRefusedError } from "./schedule-monitor-admission.js";
import { unfinishedLine } from "./unfinished-line.js";

vi.setConfig({ testTimeout: 60_000 });

/** What opens one more level in a line: groups and expansions, then the words an unread option leaves open. */
const LEVELS = ["(", "${a:-", "@(", ">(", '"${a:-', "-c ", "-e ", "time -f ", "xargs "];
const nested = (level: string): string => `touch made-by-the-line; ${level.repeat(20_000)}`;

let root: string;
let sandbox: ReadRootSandbox;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-nested-commands-"));
  sandbox = createReadRootSandbox({ primaryRoot: root, policyOptions: { confineShell: "off" } });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function shell(command: string): ToolApprovalRequest {
  return asBuiltInCall({
    id: "approval-shell",
    toolName: "shell" as ToolApprovalRequest["toolName"],
    callId: "call-shell",
    arguments: { command },
    reason: "test",
  });
}

/** The chat's gate in a trusted folder, whose person answers `answer` to every card. */
function chatGate(answer: boolean) {
  const cards: string[] = [];
  const io = {
    confirm: async (card: { readonly command: string }) => {
      cards.push(card.command);
      return answer;
    },
  };
  const none = (): readonly never[] => [];
  const approve = makeChatApproveTool(
    io,
    false,
    sandbox,
    true,
    none,
    undefined,
    undefined,
    () => "default",
    none,
    () => true,
  );
  return { approve, cards };
}

describe("a command line with very many levels", () => {
  it.each(LEVELS)("the chat asks about it, and the answer decides, case %#", async (level) => {
    for (const answer of [false, true]) {
      const { approve, cards } = chatGate(answer);
      expect((await approve(shell(nested(level)))).approved).toBe(answer);
      expect(cards).toHaveLength(1);
    }
  });

  it.each(LEVELS)(
    "the turn goes on after a no, and the line has not run, case %#",
    async (level) => {
      const { approve, cards } = chatGate(false);
      const ran: string[] = [];
      const tool = defineTool({
        name: "shell",
        description: "Records the line",
        inputSchema: { type: "object", properties: { command: { type: "string" } } },
        annotations: withBuiltInToolIdentity("shell", {
          risk: "high",
          approval: { mode: "always" },
        }),
        execute: (input: { readonly command?: unknown }) => {
          ran.push(String(input.command));
          return "ran";
        },
      });
      const run = await runAgent(
        { name: "nested", instructions: "Answer.", model: "fixture" },
        "go",
        {
          providers: [
            scripted([{ id: "call", name: "shell", arguments: { command: nested(level) } }]),
          ],
          tools: [tool],
          approveTool: approve,
          approvalRequired: () => "asked",
        },
      );
      expect(cards).toHaveLength(1);
      expect(ran).toEqual([]);
      expect(run.content).toBe("done");
    },
  );

  it.each(LEVELS)("the web, which cannot ask, denies it, case %#", async (level) => {
    const approve = createWebApprovalHandler({
      trustAllowsAutoApprovals: () => true,
      inspect: (request) => inspectBeforeApproval(sandbox, request),
    });
    const decision = await approve(shell(nested(level)));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toContain("web is non-interactive");
  });

  it.each(LEVELS)("a monitor is not scheduled with it unasked, case %#", async (level) => {
    const trigger = {
      kind: "monitor",
      check: { kind: "command", command: nested(level) },
    } as const;
    const deps = {
      inspect: (command: Parameters<ReadRootSandbox["inspectCommand"]>[0]) =>
        sandbox.inspectCommand(command),
      confirm: undefined,
    };
    const refused = admitScheduleTrigger(
      trigger as Parameters<typeof admitScheduleTrigger>[0],
      deps,
      "model",
    );
    await expect(refused).rejects.toThrow(ScheduleRefusedError);
    await expect(refused).rejects.toThrow("explicit confirmation");
  });

  it.each(LEVELS)("it can be read as a line typed after `!`, case %#", (level) => {
    expect(() => quickShellEscalation(nested(level), true)).not.toThrow();
  });

  it.each([
    ["values", `value=abcd; ${"value=$value$value; ".repeat(40)}echo $value`],
    ["loops", `for a in ${"f ".repeat(2_000)}; do echo $a/${"x".repeat(9_000)}; done`],
  ])(
    "a line whose %s make it too long to check is asked about, and the answer decides",
    async (_name, line) => {
      for (const answer of [false, true]) {
        const { approve, cards } = chatGate(answer);
        expect((await approve(shell(line))).approved).toBe(answer);
        expect(cards).toHaveLength(1);
      }
    },
  );

  it("the limit counts the lines nested in it too, not each on its own", async () => {
    const grow = `value=abcd; ${"value=$value$value; ".repeat(18)}`;
    const read = async (line: string) =>
      unfinishedLine(await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] })) ??
      "read";
    expect(await read(grow)).toBe("read");
    for (const line of [
      `${grow} (${grow})`,
      `${grow} echo $(${grow})`,
      `${grow} eval '${grow}'`,
      `${grow} bash -c '${grow}'`,
    ]) {
      expect(await read(`${line}; ${line}`)).toContain("too long to check");
    }
  });

  it("a loop over a thousand files with a long body is still read", async () => {
    const files = Array.from({ length: 1_000 }, (_, index) => `src/file-${index}.ts`).join(" ");
    const line = `for file in ${files}; do ${'echo "checked $file" ; '.repeat(60)}done`;
    const inspection = await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] });
    expect(unfinishedLine(inspection)).toBeUndefined();
    expect(inspection.refusal).toBeUndefined();
  });

  it.each([
    ["many words in braces", `echo ${"{a,b}".repeat(13_000)}`, "brace expansion too large"],
    ["a value cut by a pattern", `value=${"a".repeat(30_000)}; echo \${value%*a*a*b}`, undefined],
  ])("%s is read in one pass", async (_name, line, detail) => {
    const start = performance.now();
    const inspection = await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] });
    expect(unfinishedLine(inspection)).toBeUndefined();
    expect(inspection.refusal).toBeUndefined();
    expect(inspection.unresolved.map((entry) => entry.detail).join()).toContain(detail ?? "");
    expect(performance.now() - start).toBeLessThan(20_000);
  });

  it("cutting many values by a long pattern counts too", async () => {
    const line = `value=${"a".repeat(30_000)}; for i in ${Array.from({ length: 200 }, (_, i) => `v${i}`).join(" ")}; do echo \${value#*${"a".repeat(15_000)}b}; done`;
    const inspection = await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] });
    expect(unfinishedLine(inspection)).toContain("too long to check");
  });

  it("the same word on another pass of a loop is still two words", async () => {
    for (const line of ["grep .omega .omega", "for i in 1 2; do grep .omega .omega; done"]) {
      expect(
        (await sandbox.inspectCommand({ command: "bash", args: ["-lc", line] })).refusal,
        line,
      ).toContain(".omega");
    }
    expect(
      (
        await sandbox.inspectCommand({
          command: "bash",
          args: ["-lc", "for i in 1 2; do grep a.txt a.txt; done"],
        })
      ).refusal,
    ).toBeUndefined();
  });

  it("a start of a new project is still found behind many words", () => {
    for (const level of ["-c ", "-e ", "time -f "]) {
      const command = `env --none ${level.repeat(4_000)}npm init some-package`;
      expect(classifyHardenedCommandRisk({ command }).factors).toContain("remote_code_execution");
    }
  });
});
