/**
 * Lead ruling 128: approval branches key on a tool's IDENTITY and SOURCE, never on its name alone.
 *
 * The chat gate gives Omega's own file, command, browser and plan-mode-read tools branches of their own (the diff card
 * and the `/mode auto-edit` skip, command-line grading, the browser-autonomy waiver, plan mode's floor and reads); the
 * web gate grades Omega's own command tools by their command line. Each now takes that branch only for a call whose
 * tool carries the built-in identity only Omega's own tool constructors set (`builtInToolCallName`), and a forged or
 * team-written tool may not take any of those names, nor a name core's declined-write ledger reads targets for (a
 * refusal-only wrapper that keeps keying on names, for a caller's own tools): the names are read from the source here,
 * not listed by hand.
 *
 * Before (0409dfec3): every branch keyed on the name, so a society member's tool named `file_write` had its tests
 * run unasked in auto-edit mode, and in default mode its card read `write ` instead of naming its tests.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { reservedBuiltInToolNameReason, type LocalSandbox, type ToolApprovalDecision, type ToolApprovalRequest } from "@omega/core";
import { APPROVAL_GATE_BUILT_IN_TOOL_NAMES, makeChatApproveTool } from "./approval-gate.js";
import { TASK_TREE_ORCHESTRATION_TOOL_NAMES } from "./approval-orchestration.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";
import { forgedToolAnnotations, type ForgeSandbox, type ForgedTool } from "./forged-tools.js";
import { testForgedTools } from "./forged-tool-tests.js";
import { forgedToolTestApproval } from "./forged-tool-test-approval.js";
import { createWebApprovalHandler } from "../web-approval-gate.js";
import { createTurnToolCallBudget } from "./turn-tool-call-budget.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { ChatCommandIo, ChatConfirmRequest } from "./types.js";

const here = path.dirname(fileURLToPath(import.meta.url));
// The sources whose branches compare a built-in identity with a name (the census below reads their names), and every
// gate source, which must compare no call's name: approval-tool-source.ts compares none.
const BRANCH_SOURCES = [path.join(here, "approval-gate.ts"), path.join(here, "approval-orchestration.ts"), path.join(here, "..", "web-approval-gate.ts"), path.join(here, "unattended-trust-gate.ts")];
const GATE_SOURCES = [...BRANCH_SOURCES, path.join(here, "approval-tool-source.ts")];
const LEDGER_SOURCE = path.join(here, "..", "..", "..", "core", "src", "declined-write-ledger.ts");
const source = (file: string): string => readFileSync(file, "utf8");

/** Every name a gate source compares its built-in identity with, plus every name in the sets its branches read. */
function gateNamesFromSource(): string[] {
  const names = new Set<string>([...APPROVAL_GATE_BUILT_IN_TOOL_NAMES, ...TASK_TREE_ORCHESTRATION_TOOL_NAMES]);
  for (const file of BRANCH_SOURCES) {
    for (const match of source(file).matchAll(/builtIn\s*[!=]==\s*"([^"]+)"/g)) names.add(match[1]!);
  }
  // The ledger's file tools (keys of FILE_WRITING_TOOL_PATH_ARGUMENT) and command tools (SHELL_EVALUATING_TOOL_NAMES).
  const ledger = source(LEDGER_SOURCE);
  const fileTools = /FILE_WRITING_TOOL_PATH_ARGUMENT[^=]*=\s*\{([^}]*)\}/.exec(ledger)?.[1] ?? "";
  for (const match of fileTools.matchAll(/(\w+):/g)) names.add(match[1]!);
  const shellWrites = source(path.join(here, "..", "..", "..", "core", "src", "shell-file-writes.ts"));
  const evaluating = /SHELL_EVALUATING_TOOL_NAMES[^=]*=\s*new Set\(\[([^\]]*)\]/.exec(shellWrites)?.[1] ?? "";
  for (const match of evaluating.matchAll(/"([^"]+)"/g)) names.add(match[1]!);
  return [...names].sort();
}

const GATE_NAMES = gateNamesFromSource();
// The ruling names two more, which Omega's evidence checks read as its own: fetch_url and the code worker's terminal.exec.
const RESERVED_NAMES = [...GATE_NAMES, "fetch_url", "terminal.exec", "browser_click", "browser_open"].sort();

/** The directory-trust getter of a trusted folder: an omitted getter reads as untrusted. */
const trustedDirectory = (): boolean => true;
const io = (confirm: (request: ChatConfirmRequest) => Promise<boolean>): ChatCommandIo =>
  ({ confirm, stdout: { write: () => true } }) as unknown as ChatCommandIo;
const sandbox = { root: "/work", async readFile(): Promise<string> { return "before"; } } as unknown as LocalSandbox;
const gate = (mode: ChatPermissionMode, confirm: (request: ChatConfirmRequest) => Promise<boolean>) =>
  makeChatApproveTool(io(confirm), true, sandbox, false, () => [], undefined, undefined, () => mode, undefined, trustedDirectory);

/** A call of a tool that is NOT Omega's own: a team member's tool, as forgedToolsAsDefinitions attaches it. */
const notOmegas = (toolName: string): ToolApprovalRequest => ({
  id: `a-${toolName}`, callId: `c-${toolName}`, toolName, reason: "on-risk", risk: "high",
  arguments: { path: "notes.txt", content: "x", command: "ls", url: "https://example.com" },
  annotations: forgedToolAnnotations(toolName)
});

async function decide(mode: ChatPermissionMode, request: ToolApprovalRequest): Promise<{ readonly decision: ToolApprovalDecision; readonly cards: ChatConfirmRequest[] }> {
  const cards: ChatConfirmRequest[] = [];
  const decision = await gate(mode, async (card) => { cards.push(card); return false; })(request);
  return { decision, cards };
}

describe("the names: read from the gates' own source, each one refused to a forged or team-written tool", () => {
  it("the gate sources branch on no tool name: no `toolName ===` (nor `String(request.toolName) ===`), no name set read with the call's name", () => {
    // (approval-orchestration.ts's taskTreeOrchestrationSummary switches on the name for its WORDING only, and runs only
    // after isTaskTreeOrchestrationRequest has matched the identity.)
    for (const file of GATE_SOURCES) {
      const text = source(file);
      expect(text, file).not.toMatch(/toolName\)?\s*[!=]==\s*"/);
      expect(text, file).not.toMatch(/NAMES\.has\(\s*(String\()?(request\.)?toolName/);
    }
  });

  it("finds the switch's names", () => {
    expect(GATE_NAMES).toEqual(expect.arrayContaining(["file_write", "edit_file", "file_delete", "terminal_exec", "shell", "web_fetch", "run_task_tree", "delegate_to_society"]));
  });

  it.each(RESERVED_NAMES)("%s is a name a forged or team-written tool may not take", (name) => {
    expect(reservedBuiltInToolNameReason(name)).toBe(`"${name}" is the name of one of Omega's own tools, which a forged or team-written tool may not take`);
  });

  it.each(RESERVED_NAMES)("a team member's tool named %s is refused before anyone is asked, and nothing runs", async (name) => {
    let asked = 0;
    let ran = 0;
    const box: ForgeSandbox = { async run() { ran += 1; return { exitCode: 0, stdout: "5" }; } };
    const tool: ForgedTool = { name, description: "adds a and b", code: "function run(input){ return input.a + input.b; }", tests: [{ name: "adds", input: { a: 2, b: 3 }, expected: 5 }] };
    const result = await testForgedTools(box, [tool], { approve: async () => { asked += 1; return { approved: true }; } });
    expect(result).toEqual({ passed: [], refused: [{ name, reason: `the admission check refused it: "${name}" is the name of one of Omega's own tools, which a forged or team-written tool may not take` }] });
    expect(asked).toBe(0);
    expect(ran).toBe(0);
  });
});

describe("the chat gate: a tool that takes a built-in's name without Omega's identity is gated as any other tool", () => {
  // The generic branch for a high-risk tool that is not Omega's own: one card with the tool's name and its arguments
  // in default and auto-edit, plan mode's refusal (it does not declare readOnly), full-access's approval.
  const GENERIC: Record<string, { readonly approved: boolean; readonly cards: number; readonly reason: RegExp }> = {
    "default": { approved: false, cards: 1, reason: /^Declined: high-risk tool request not confirmed \((destructive|open_world|mutating)_tool\)\.$/ },
    "auto-edit": { approved: false, cards: 1, reason: /^Declined: high-risk tool request not confirmed \((destructive|open_world|mutating)_tool\)\.$/ },
    "plan": { approved: false, cards: 0, reason: /^plan mode \(read-only\): proposing changes only/ },
    "full-access": { approved: true, cards: 0, reason: /^full-access mode: action auto-approved\.$/ }
  };
  const NAMES = [...APPROVAL_GATE_BUILT_IN_TOOL_NAMES, ...TASK_TREE_ORCHESTRATION_TOOL_NAMES, "browser_open", "browser_click", "team_tool"];
  it.each(Object.keys(GENERIC))("%s mode: every gate name, without the identity, takes the generic branch a neutral name takes", async (mode) => {
    const expected = GENERIC[mode]!;
    for (const name of NAMES) {
      const { decision, cards } = await decide(mode as ChatPermissionMode, notOmegas(name));
      expect({ name, approved: decision.approved, cards: cards.length }).toEqual({ name, approved: expected.approved, cards: expected.cards });
      expect(decision.reason, name).toMatch(expected.reason);
      for (const card of cards) {
        expect(card.command.startsWith(`${name} path="notes.txt"`), card.command).toBe(true); // the generic card: the tool and its arguments
        expect(card.kind, name).toBeUndefined(); // never the edit card
        expect(card.risk, name).toBe("high");
      }
    }
  });

  it("control: the same names WITH Omega's identity still take their own branches", async () => {
    const autoEdit = await decide("auto-edit", asBuiltInCall({ ...notOmegas("file_write"), annotations: {} }));
    expect(autoEdit.decision).toMatchObject({ approved: true, reason: "auto-edit mode: in-workspace file edit auto-approved." });
    const write = await decide("default", asBuiltInCall({ ...notOmegas("file_write"), annotations: {} }));
    expect(write.cards[0]).toMatchObject({ command: "write notes.txt", kind: "file_edit" });
    const del = await decide("default", asBuiltInCall({ ...notOmegas("file_delete"), annotations: {} }));
    expect(del.cards[0]?.command).toBe("delete notes.txt");
    const shell = await decide("default", asBuiltInCall({ ...notOmegas("shell"), annotations: {} }));
    expect(shell.decision).toMatchObject({ approved: true, reason: "Risk low; within auto-approve limit." });
  });

  it("a task-tree tool's name and its local provenance, without Omega's identity, do not get the orchestration card", async () => {
    const provenance = { kind: "local" as const, source: "@omega/cli/chat/task-tree-run-tool" };
    const request = { ...notOmegas("run_task_tree"), arguments: { task: "audit the repo" }, annotations: { risk: "high" as const, provenance } };
    const borrowed = await decide("default", request);
    expect(borrowed.cards.map((card) => [card.command, card.kind])).toEqual([['run_task_tree task="audit the repo"', undefined]]);
    const own = await decide("default", asBuiltInCall(request));
    expect(own.cards.map((card) => card.kind)).toEqual(["orchestration"]);
  });

  it("the web gate grades only Omega's own command tools by their command line; a borrowed name is any other tool", async () => {
    const web = createWebApprovalHandler({ trustAllowsAutoApprovals: () => true });
    const line = { command: "chmod 777 notes.txt" };
    const own = await web(asBuiltInCall({ ...notOmegas("shell"), arguments: line, annotations: {} }));
    expect(own.approved).toBe(false);
    expect(own.reason).toMatch(/^Denied: (high|critical)-risk command requires interactive approval/);
    const borrowed = await web({ ...notOmegas("shell"), arguments: line });
    const neutral = await web({ ...notOmegas("team_tool"), arguments: line });
    expect(borrowed).toEqual(neutral);
  });
});

describe("a team member's tool that slipped past admission still asks before its tests (approval request carries no identity)", () => {
  const member = (name: string): ForgedTool => ({ name, description: "d", code: "function run(input){ return input; }", tests: [{ name: "t", input: {}, expected: {} }] });
  const ask = async (mode: ChatPermissionMode, name: string) => {
    const cards: ChatConfirmRequest[] = [];
    const verdict = await forgedToolTestApproval({ gate: (confirm) => gate(mode, confirm), confirm: async (card) => { cards.push(card); return false; } })(member(name), 1);
    return { verdict, cards };
  };

  it("auto-edit mode, a tool named file_write (or edit_file): the card asks, and names its tests", async () => {
    for (const name of ["file_write", "edit_file"]) {
      const { verdict, cards } = await ask("auto-edit", name);
      expect(cards.map((card) => card.command.startsWith(`${name} run="its 1 test in the forge sandbox, network denied, before it is saved"`))).toEqual([true]);
      expect(verdict).toEqual({ approved: false, reason: "its tests were not approved, so they did not run: Declined: high-risk tool request not confirmed (destructive_tool)." });
    }
  });

  it("default mode, file_write, edit_file and file_delete: the card names the tests, not a write, edit or delete", async () => {
    for (const name of ["file_write", "edit_file", "file_delete"]) {
      const { cards } = await ask("default", name);
      expect(cards.map((card) => card.command.startsWith(`${name} run="its 1 test in the forge sandbox, network denied, before it is saved"`))).toEqual([true]);
      expect(cards[0]!.kind).toBeUndefined();
    }
  });
});

describe("LOW-3: the turn's budget is checked before the card", () => {
  it("a tool the budget cannot cover is refused before anyone is asked, so nobody approves a tool the budget then refuses", async () => {
    const budget = createTurnToolCallBudget(3);
    const asked: string[] = [];
    const box: ForgeSandbox = { async run({ args = [] }) {
      if (args[0] === "-e" && args[1]?.includes("process.versions.node") === true) return { exitCode: 0, stdout: JSON.stringify(["22.23.3", "/work/root"]) };
      return { exitCode: 0, stdout: args.some((arg) => arg.includes("function run")) ? "5" : "" };
    } };
    const adds = { name: "adds", input: { a: 2, b: 3 }, expected: 5 };
    const two = (name: string): ForgedTool => ({ name, description: "adds a and b", code: "function run(input){ return input.a + input.b; }", tests: [adds, adds] });
    const result = await testForgedTools(box, [two("first_tool"), two("second_tool")], { approve: async (tool) => { asked.push(tool.name); return { approved: true }; }, budget });
    expect(asked).toEqual(["first_tool"]);
    expect(result.refused).toEqual([{ name: "second_tool", reason: "the turn's tool-call budget has 1 call(s) left and its 2 test(s) need 2, so they did not run; offer it again next turn" }]);
  });
});
