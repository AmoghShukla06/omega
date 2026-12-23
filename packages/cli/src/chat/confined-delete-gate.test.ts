import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSandbox, MACOS_SEATBELT_EXECUTABLE, type ToolApprovalRequest } from "@omega/core";
import { makeChatApproveTool, quickShellEscalation } from "./approval-gate.js";
import { handleQuickShell } from "./input-workflow.js";
import { admitScheduleTrigger, ScheduleRefusedError } from "./schedule-monitor-admission.js";
import { CHAT_CONFINED_DELETE_PROGRAMS, chatConfinedDeletePosture, chatSandboxPolicy } from "./sandbox-policy.js";
import { describeApprovalFactor } from "./approval-risk-gloss.js";
import type { ChatConfirmRequest } from "./types.js";
import { asBuiltInCall } from "./built-in-request.test-helper.js";

/**
 * `rm` under kernel shell confinement moves from REFUSED to ASKED EVERY TIME — on the model's tools and
 * on the operator's `!`. Release persona simulation (coder-py-cli): a routine test line that removed a
 * temp database was refused outright ("Sandbox command is denied by policy: rm") and the task could not
 * be verified. Without confinement (Linux, `OMEGA_SHELL_CONFINEMENT=off`) it stays refused.
 */
const confinable = process.platform === "darwin" && existsSync(MACOS_SEATBELT_EXECUTABLE);
const roots: string[] = [];
afterEach(async () => {
  while (roots.length > 0) await rm(roots.pop()!, { recursive: true, force: true });
});

async function workspace(confineShell: "auto" | "off"): Promise<{ root: string; sandbox: LocalSandbox }> {
  const root = await mkdtemp(path.join(tmpdir(), "omega-confined-delete-gate-"));
  roots.push(root);
  await writeFile(path.join(root, "tmp.db"), "x");
  return { root, sandbox: new LocalSandbox(chatSandboxPolicy(root, { confineShell })) };
}

function call(toolName: "shell" | "terminal_exec", args: ToolApprovalRequest["arguments"]): ToolApprovalRequest {
  return asBuiltInCall({ id: `a-${toolName}`, toolName: toolName as ToolApprovalRequest["toolName"], callId: `c-${toolName}`, arguments: args, reason: "test" });
}

/** What the operator is shown (the gate's decline callback dropped). */
function card(request: ChatConfirmRequest): Pick<ChatConfirmRequest, "command" | "risk" | "factor" | "grants"> {
  return { command: request.command, risk: request.risk, ...(request.factor !== undefined ? { factor: request.factor } : {}), ...(request.grants !== undefined ? { grants: request.grants } : {}) };
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  let text = "";
  return { stdout: { write: (value: string) => { text += value; return true; } }, text: () => text };
}

describe("rm is the chat policy's confined delete program", () => {
  it("names rm, and the /sandbox sentence says exactly what happens in each posture", () => {
    expect(CHAT_CONFINED_DELETE_PROGRAMS).toEqual(["rm"]);
    expect(chatSandboxPolicy("/tmp/x", { confineShell: "off" }).confinedDeletePrograms).toEqual(["rm"]);
    expect(chatConfinedDeletePosture(true)).toMatch(/^asked every time \(high risk; never auto-run; the card opens on deny/u);
    expect(chatConfinedDeletePosture(true)).toContain(".git is write-protected");
    expect(chatConfinedDeletePosture(false)).toMatch(/^refused outright/u);
  });

  // Review of 879254249 (minor): every rm sentence said "what it deletes stays recoverable" because .git
  // is write-denied — true only for COMMITTED content. An untracked file, an uncommitted edit, anything
  // /undo never snapshotted (shell changes) is gone once an approved rm runs. Say exactly that.
  it("every rm sentence says what can and cannot be restored — never that a delete 'stays recoverable'", () => {
    for (const sentence of [chatConfinedDeletePosture(true), describeApprovalFactor("confined_file_delete") ?? ""]) {
      expect(sentence).toContain("committed work can be restored");
      expect(sentence).toContain("untracked or uncommitted files");
      expect(sentence).not.toMatch(/stays recoverable|kept recoverable/u);
    }
    expect(chatConfinedDeletePosture(false)).not.toMatch(/recoverable/u);
  });
});

describe("confinement INACTIVE — rm stays refused, with no prompt", () => {
  it("the model's shell and terminal_exec are refused before any card", async () => {
    const ws = await workspace("off");
    const prompts: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool({ confirm: async (request) => { prompts.push(request); return true; } }, false, ws.sandbox, true, () => []);
    for (const request of [call("shell", { command: "python3 t.py && rm tmp.db" }), call("terminal_exec", { command: "rm", args: ["tmp.db"] })]) {
      const decision = await approve(request);
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/^Sandbox command is denied by policy: rm/u);
    }
    expect(prompts).toEqual([]);
    expect(existsSync(path.join(ws.root, "tmp.db"))).toBe(true);
  });

  it("`! rm tmp.db` is refused outright, and nobody is asked", async () => {
    const ws = await workspace("off");
    const out = capture();
    const prompts: ChatConfirmRequest[] = [];
    await handleQuickShell({ command: "rm tmp.db", sandbox: ws.sandbox, io: { stdout: out.stdout }, json: false, escalation: quickShellEscalation, confirm: async (request) => { prompts.push(request); return true; } });
    expect(out.text()).toContain("Sandbox command is denied by policy: rm");
    expect(prompts).toEqual([]);
    expect(existsSync(path.join(ws.root, "tmp.db"))).toBe(true);
  });
});

describe.runIf(confinable)("confinement ACTIVE (macOS seatbelt) — rm is asked every time", () => {
  it("the model's shell line reaches the card as a high-risk, once-or-deny confined delete; approved, it runs", async () => {
    const ws = await workspace("auto");
    const prompts: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool({ confirm: async (request) => { prompts.push(request); return true; } }, false, ws.sandbox, true, () => []);
    const decision = await approve(call("shell", { command: "rm tmp.db" }));
    expect(decision.approved).toBe(true);
    expect(prompts.map(card)).toEqual([{ command: "rm tmp.db", risk: "high", factor: "confined_file_delete", grants: [] }]);
    await ws.sandbox.run({ command: "bash", args: ["-lc", "rm tmp.db"] });
    expect(existsSync(path.join(ws.root, "tmp.db"))).toBe(false);
  });

  it("denied, nothing runs and the file stays", async () => {
    const ws = await workspace("auto");
    const approve = makeChatApproveTool({ confirm: async () => false }, false, ws.sandbox, true, () => []);
    expect((await approve(call("shell", { command: "python3 t.py && rm tmp.db" }))).approved).toBe(false);
    expect(existsSync(path.join(ws.root, "tmp.db"))).toBe(true);
  });

  it("never auto-runs: not through a session grant for the exact command, and not in /mode full-access", async () => {
    const ws = await workspace("auto");
    const prompts: string[] = [];
    const confirm = async (request: ChatConfirmRequest): Promise<boolean> => { prompts.push(request.command); return false; };
    const withSessionGrant = makeChatApproveTool({ confirm }, false, ws.sandbox, true, () => ["rm tmp.db"]);
    expect((await withSessionGrant(call("terminal_exec", { command: "rm", args: ["tmp.db"] }))).approved).toBe(false);
    const fullAccess = makeChatApproveTool({ confirm }, false, ws.sandbox, true, () => [], undefined, undefined, () => "full-access");
    expect((await fullAccess(call("shell", { command: "rm tmp.db" }))).approved).toBe(false);
    // …while full-access still runs everything else unasked, as it always has.
    expect((await fullAccess(call("shell", { command: "ls" }))).approved).toBe(true);
    expect(prompts).toEqual(["rm tmp.db", "rm tmp.db"]);
    expect(existsSync(path.join(ws.root, "tmp.db"))).toBe(true);
  });

  it("`! rm tmp.db` asks (once-or-deny, named as a confined delete), then runs", async () => {
    const ws = await workspace("auto");
    const out = capture();
    const prompts: ChatConfirmRequest[] = [];
    await handleQuickShell({ command: "rm tmp.db", sandbox: ws.sandbox, io: { stdout: out.stdout }, json: false, escalation: quickShellEscalation, confirm: async (request) => { prompts.push(request); return true; } });
    expect(prompts.map(card)).toEqual([{ command: "rm tmp.db", risk: "high", factor: "confined_file_delete", grants: [] }]);
    expect(existsSync(path.join(ws.root, "tmp.db"))).toBe(false);
  });

  it("a scheduled monitor that runs rm is refused: it would delete unattended on every tick", async () => {
    const ws = await workspace("auto");
    await expect(admitScheduleTrigger(
      { kind: "monitor", check: { kind: "command", command: "rm tmp.db" } },
      { inspect: (command) => ws.sandbox.inspectCommand(command), confirm: async () => true },
      "operator"
    )).rejects.toBeInstanceOf(ScheduleRefusedError);
    expect(existsSync(path.join(ws.root, "tmp.db"))).toBe(true);
  });
});

describe("full access with nobody to ask (a headless run) — rm runs, as the flag says", () => {
  // A sandbox whose shell is kernel-confined, so every rm is reported as a confined delete on any platform.
  const confined = {
    root: "/work",
    inspectCommand: (spawn: { command: string; args?: readonly string[] }) => /(^|[\s;&|])rm(\s|$)/u.test([spawn.command, ...(spawn.args ?? [])].join(" "))
      ? { unresolved: [{ factor: "confined_file_delete" as const, detail: "rm in a confined shell" }] }
      : { unresolved: [] }
  } as unknown as LocalSandbox;
  const headless = { stdout: { write: () => true }, oneShot: true };
  const chain = "npm test && rm -f tmp.log && rm -rf .wip-backup";

  it("full-access approves a build-and-clean-up chain without a prompt", async () => {
    const approve = makeChatApproveTool(headless, false, confined, false, () => [], undefined, undefined, () => "full-access");
    for (const request of [call("shell", { command: chain }), call("terminal_exec", { command: "rm", args: ["-f", "tmp.log"] })]) {
      expect(await approve(request)).toMatchObject({ approved: true, reason: "full-access mode: action auto-approved." });
    }
  });

  it("full-access in an interactive session still asks, once-or-deny", async () => {
    const prompts: ChatConfirmRequest[] = [];
    const approve = makeChatApproveTool({ confirm: async (request) => { prompts.push(request); return false; } }, true, confined, false, () => [], undefined, undefined, () => "full-access");
    expect((await approve(call("shell", { command: chain }))).approved).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({ command: chain, risk: "high", grants: [] });
  });

  it("full-access refuses it when a person is at the terminal but this gate cannot ask them", async () => {
    // `--json` typed at a terminal, and a background lane's own gate in a line-mode session.
    const jsonAtTerminal = makeChatApproveTool({ stdout: { write: () => true }, stdinIsTty: true }, true, confined, true, () => [], undefined, undefined, () => "full-access");
    const lane = makeChatApproveTool({ stdout: { write: () => true }, stdinIsTty: true, operatorOutOfReach: true }, false, confined, false, () => [], undefined, undefined, () => "full-access");
    for (const approve of [jsonAtTerminal, lane]) {
      const decision = await approve(call("shell", { command: chain }));
      expect(decision.approved).toBe(false);
      expect(decision.reason).toMatch(/^no_interactive_channel: /u);
      expect((await approve(call("shell", { command: "npm test" }))).approved).toBe(true);
    }
  });

  it("the default mode headless still refuses it, and says nobody could approve it", async () => {
    const approve = makeChatApproveTool({ stdout: { write: () => true }, stdinIsTty: false }, true, confined, false, () => [], undefined, undefined, () => "default");
    const decision = await approve(call("shell", { command: chain }));
    expect(decision.approved).toBe(false);
    expect(decision.reason).toMatch(/^no_interactive_channel: no interactive channel was available to approve/u);
  });

  it("a shell tool that is not Omega's own does not get the waiver", async () => {
    const approve = makeChatApproveTool(headless, false, confined, false, () => [], undefined, undefined, () => "full-access");
    const borrowed = { ...call("shell", { command: chain }), annotations: { destructive: true, risk: "high" as const, provenance: { kind: "mcp" as const, source: "srv" } } };
    expect((await approve(borrowed)).approved).toBe(false);
  });
});
