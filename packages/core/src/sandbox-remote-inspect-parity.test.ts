import { afterEach, describe, expect, it } from "vitest";
import {
  createSandbox,
  registerRemoteSandboxProvider,
  resetRemoteSandboxProvidersForTests,
  type Sandbox
} from "./index.js";
import { withSandboxCommandApprovalGate } from "./sandbox-command-approval-gate.js";
import type { SandboxRunCommand } from "./types.js";

// Known issue 68: RemoteSandbox.inspectCommand applies exactly the checks run makes before anything
// reaches the machine, in run's order, and no others: the allow and deny list on the program name, the line checks
// (`antiLeak`, then `commandApproval`), the command's and the policy's maxOutputBytes, a disposed sandbox, and a policy field
// only a local or docker sandbox applies. The factory is a spy, so each test also shows inspectCommand creates no machine and
// sends nothing.
describe("RemoteSandbox.inspectCommand parity with run", () => {
  afterEach(() => resetRemoteSandboxProvidersForTests());

  function remote(extra: Record<string, unknown>): { sandbox: Sandbox; created: () => number; sent: () => number } {
    let created = 0, sent = 0;
    registerRemoteSandboxProvider("parity-test", () => {
      created += 1;
      return {
        mode: "remote",
        async run() { sent += 1; return { exitCode: 0, stdout: "", stderr: "" }; },
        async readFile() { return ""; },
        async writeFile() {},
        async listFiles() { return []; }
      } as unknown as Sandbox;
    });
    return { sandbox: createSandbox({ mode: "remote", provider: "parity-test", ...extra } as never), created: () => created, sent: () => sent };
  }

  interface Row {
    readonly name: string;
    readonly policy: Record<string, unknown>;
    readonly command: SandboxRunCommand;
    /** The refusal both must give, else undefined when run sends the command. */
    readonly refusal: string | RegExp | undefined;
    readonly before?: (sandbox: Sandbox) => Promise<void>;
  }

  const rows: readonly Row[] = [
    {
      name: "allowlist miss",
      policy: { commandAllowlist: ["python3"] },
      command: { command: "bash", args: ["-c", "true"] },
      refusal: "Sandbox command is not in commandAllowlist: bash"
    },
    {
      name: "deny hit",
      policy: { commandDenylist: ["rm"] },
      command: { command: "rm", args: ["x"] },
      refusal: "Sandbox command is denied by policy: rm"
    },
    {
      name: "an allowed line",
      policy: { commandDenylist: ["rm"] },
      command: { command: "python3", args: ["-c", "print(1)"] },
      refusal: undefined
    },
    {
      name: "the command's maxOutputBytes out of range",
      policy: {},
      command: { command: "python3", args: ["-c", "print(1)"], maxOutputBytes: 0 },
      refusal: /^Sandbox the command's maxOutputBytes must be a whole number of bytes /
    },
    {
      name: "a policy that sets root",
      policy: { root: "/workspace" },
      command: { command: "python3", args: ["-c", "print(1)"] },
      refusal: /^Remote sandbox policy sets root, which applies only to mode 'local' or 'docker'/
    },
    {
      name: "a disposed sandbox",
      policy: {},
      command: { command: "python3", args: ["-c", "print(1)"] },
      refusal: "Remote sandbox is disposed.",
      before: async (sandbox) => { await sandbox.dispose?.(); }
    },
    {
      name: "allow and deny list first, before maxOutputBytes and root",
      policy: { commandAllowlist: ["python3"], root: "/workspace" },
      command: { command: "bash", args: ["-c", "true"], maxOutputBytes: 0 },
      refusal: "Sandbox command is not in commandAllowlist: bash"
    },
    {
      name: "maxOutputBytes before root",
      policy: { root: "/workspace" },
      command: { command: "python3", args: ["-c", "print(1)"], maxOutputBytes: 0 },
      refusal: /^Sandbox the command's maxOutputBytes must be a whole number of bytes /
    },
    {
      // run's line checks refuse before any machine exists: the forbidden token first, then commandApproval.
      name: "antiLeak and commandApproval, which run applies: the forbidden token first",
      policy: { antiLeak: { forbiddenCommandTokens: ["ki68-probe"] }, commandApproval: { deny: ["echo"] } },
      command: { command: "echo", args: ["ki68-probe"] },
      refusal: "Sandbox anti-leak policy forbids command referencing protected token: ki68-probe"
    },
    {
      name: "a forbidden path named in the line, read as text",
      policy: { antiLeak: { forbiddenPaths: ["solutions"] } },
      command: { command: "sh", args: ["-c", "cat solutions/answer.txt"] },
      refusal: /^Sandbox anti-leak policy forbids command referencing protected path: solutions/
    },
    {
      name: "commandApproval denied",
      policy: { commandApproval: { deny: ["git push"] } },
      command: { command: "sh", args: ["-c", "git push origin main"] },
      refusal: /^Sandbox command-approval denied \(risk [a-z]+\): /
    },
    {
      name: "commandApproval requires_approval with no approver and no gate",
      policy: { commandApproval: { requireApprovalFor: ["touch"] } },
      command: { command: "sh", args: ["-c", "touch a.txt"] },
      refusal: /^Sandbox command-approval requires_approval \(risk [a-z]+\): /
    },
    {
      // run's line checks walk the line for commandAllowlist alone, as Docker does: every program it starts must be listed.
      name: "a line under commandAllowlist alone, walked by run's line checks",
      policy: { commandAllowlist: ["sh"] },
      command: { command: "sh", args: ["-c", "curl x"] },
      refusal: /^Sandbox command is not in commandAllowlist: curl/
    },
    {
      name: "a line under commandDenylist alone, walked by run's line checks",
      policy: { commandDenylist: ["rm"] },
      command: { command: "sh", args: ["-c", "rm -rf project"] },
      refusal: "Sandbox command is denied by policy: rm"
    },
    {
      name: "a listed line under commandAllowlist alone, which run sends",
      policy: { commandAllowlist: ["sh", "echo"] },
      command: { command: "sh", args: ["-c", "echo hi"] },
      refusal: undefined
    },
    {
      // With commandApproval set, run's line checks walk the line and grade every program it starts.
      name: "a line under commandAllowlist and commandApproval, walked by run's line checks",
      policy: { commandAllowlist: ["sh", "curl"], commandApproval: { deny: ["curl"] } },
      command: { command: "sh", args: ["-c", "curl x"] },
      refusal: /^Sandbox command-approval denied \(risk [a-z]+\): /
    },
    {
      name: "the allow and deny list before the line checks",
      policy: { commandAllowlist: ["python3"], antiLeak: { forbiddenCommandTokens: ["ki68-probe"] } },
      command: { command: "bash", args: ["-c", "echo ki68-probe"] },
      refusal: "Sandbox command is not in commandAllowlist: bash"
    },
    {
      name: "the line checks before maxOutputBytes and root",
      policy: { antiLeak: { forbiddenCommandTokens: ["ki68-probe"] }, root: "/workspace" },
      command: { command: "echo", args: ["ki68-probe"], maxOutputBytes: 0 },
      refusal: "Sandbox anti-leak policy forbids command referencing protected token: ki68-probe"
    },
    {
      name: "the line checks before a disposed sandbox",
      policy: { antiLeak: { forbiddenCommandTokens: ["ki68-probe"] } },
      command: { command: "echo", args: ["ki68-probe"] },
      refusal: "Sandbox anti-leak policy forbids command referencing protected token: ki68-probe",
      before: async (sandbox) => { await sandbox.dispose?.(); }
    }
  ];

  for (const row of rows) it(`${row.name}: inspectCommand gives run's refusal, creates no machine and sends nothing`, async () => {
    const { sandbox, created, sent } = remote(row.policy);
    await row.before?.(sandbox);

    const inspection = await sandbox.inspectCommand!(row.command);
    expect(created()).toBe(0);
    expect(sent()).toBe(0);
    if (row.refusal === undefined) expect(inspection).toEqual({ unresolved: [] });
    else {
      expect(inspection.refusal).toMatch(row.refusal);
      expect(inspection.unresolved).toEqual([]);
    }

    const outcome = await sandbox.run(row.command).then(() => undefined, (error: unknown) => error);
    if (inspection.refusal === undefined) {
      expect(outcome).toBeUndefined();
      expect(sent()).toBe(1);
    } else {
      expect(outcome).toBeInstanceOf(Error);
      expect((outcome as Error).message).toBe(inspection.refusal);
      expect(sent()).toBe(0);
    }
  });

  it("refuses a forbidden token as run does, without calling onViolation; run calls it once", async () => {
    let reports = 0;
    const { sandbox, created, sent } = remote({ antiLeak: { forbiddenCommandTokens: ["ki68-probe"], onViolation: () => { reports += 1; } } });
    const command = { command: "echo", args: ["ki68-probe"] };
    const inspection = await sandbox.inspectCommand!(command);
    expect(inspection).toEqual({ refusal: "Sandbox anti-leak policy forbids command referencing protected token: ki68-probe", unresolved: [] });
    expect(reports).toBe(0);
    await expect(sandbox.run(command)).rejects.toThrow(inspection.refusal!);
    expect(reports).toBe(1);
    expect(created()).toBe(0);
    expect(sent()).toBe(0);
  });

  // inspectCommand never asks a person or the run's approval gate, and never uses up an approval: with an approver set, a
  // requires_approval line is the approver's to decide, so inspectCommand reports it runnable (as Docker and Local do), and
  // run asks the approver once. The gate is open and opted in, so a gate spy shows neither path reaches it.
  it("never calls commandApprover or the run's open gate; run calls the approver exactly once", async () => {
    let approverCalls = 0, gateCalls = 0;
    const { sandbox, created, sent } = remote({
      commandApproval: { requireApprovalFor: ["touch"], ask: "approveTool" },
      commandApprover: () => { approverCalls += 1; return false; }
    });
    const command = { command: "sh", args: ["-c", "touch a.txt"] };
    await withSandboxCommandApprovalGate(async () => { gateCalls += 1; return { approved: true }; }, async () => {
      expect(await sandbox.inspectCommand!(command)).toEqual({ unresolved: [] });
      expect(approverCalls).toBe(0);
      expect(gateCalls).toBe(0);
      await expect(sandbox.run(command)).rejects.toThrow(/^Sandbox command-approval requires_approval, not approved /);
      expect(approverCalls).toBe(1);
      expect(gateCalls).toBe(0);
    });
    expect(created()).toBe(0);
    expect(sent()).toBe(0);
  });

  // Under the approveTool opt-in with the run's gate open and no approver, run asks the gate before the machine;
  // inspectCommand says so in requiresApproval, as Docker and Local do, and never asks it.
  it("reports requiresApproval for a line run would put to the run's open approval gate, and never asks the gate", async () => {
    let gateCalls = 0;
    const { sandbox, created, sent } = remote({ commandApproval: { requireApprovalFor: ["touch"], ask: "approveTool" } });
    const command = { command: "sh", args: ["-c", "touch a.txt"] };
    await withSandboxCommandApprovalGate(async () => { gateCalls += 1; return { approved: true }; }, async () => {
      const inspection = await sandbox.inspectCommand!(command);
      expect(inspection.refusal).toBeUndefined();
      expect(inspection.unresolved).toEqual([]);
      expect(inspection.requiresApproval).toMatch(/^The run's approval gate asks about this command first \(risk [a-z]+\): /);
      expect(gateCalls).toBe(0);
      expect(created()).toBe(0);
      await sandbox.run(command);
      expect(gateCalls).toBe(1);
      expect(sent()).toBe(1);
    });
  });
});
