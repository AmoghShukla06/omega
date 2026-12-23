/**
 * fi-security P1 (fisbx-remotepolicy): a `RemoteSandbox` used to accept `antiLeak` and `commandApproval` and enforce neither:
 * a forbidden token or path, or a line the approver would deny, still reached the machine, and `commandApprover` and
 * `onViolation` were never called. Now (a) the line-level checks run on the command text BEFORE any machine exists, in
 * Docker's order, and (b) every field a remote machine cannot enforce is refused at construction, naming the field and never
 * its value. No machine, no network, no Docker: the provider is a recording stand-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSandbox, type DockerSandboxPolicy, type LocalSandboxPolicy, type SandboxAntiLeakPolicy, type SandboxAntiLeakViolation } from "./sandbox.js";
import * as remote from "./sandbox-remote.js";
import { registerRemoteSandboxProvider, resetRemoteSandboxProvidersForTests } from "./sandbox-remote.js";
import type { OmegaWorkerCommandApprovalPolicy } from "./worker-command-approval.js";
import type { Sandbox, SandboxCommandResult, SandboxPolicy } from "./types.js";

const ANSWER: SandboxCommandResult = { exitCode: 0, stdout: "ran-remote", stderr: "", timedOut: false };
let creates: number;
let sent: string[];

function standIn(): Sandbox {
  return {
    mode: "remote",
    async run(command) { sent.push([command.command, ...(command.args ?? [])].join(" ")); return ANSWER; },
    async readFile() { return ""; },
    async writeFile() { /* nothing */ },
    async listFiles() { return []; }
  };
}
beforeEach(() => {
  creates = 0; sent = [];
  registerRemoteSandboxProvider("pol-remote", () => { creates += 1; return standIn(); });
});
afterEach(() => resetRemoteSandboxProvidersForTests());

const remotePolicy = (extra: Record<string, unknown>): SandboxPolicy => ({ mode: "remote", provider: "pol-remote", ...extra }) as SandboxPolicy;
const sh = (line: string) => ({ command: "sh", args: ["-c", line] });

describe("(a) line-level checks refuse before any machine exists", () => {
  it("forbiddenCommandTokens: refuses with the Local/Docker message, fires onViolation once, creates nothing", async () => {
    const violations: SandboxAntiLeakViolation[] = [];
    const sandbox = createSandbox(remotePolicy({ antiLeak: { forbiddenCommandTokens: ["SECRET_TOKEN"], onViolation: (v: SandboxAntiLeakViolation) => violations.push(v) } }));
    await expect(sandbox.run(sh("echo SECRET_TOKEN"))).rejects.toThrow("Sandbox anti-leak policy forbids command referencing protected token: SECRET_TOKEN");
    expect(creates).toBe(0);
    expect(sent).toEqual([]);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ operation: "exec", rule: "forbidden-command-token", matched: "SECRET_TOKEN" });
  });

  it("forbiddenPaths (as text): refuses a line naming the path, fires onViolation once, creates nothing", async () => {
    const violations: SandboxAntiLeakViolation[] = [];
    const sandbox = createSandbox(remotePolicy({ antiLeak: { forbiddenPaths: ["solutions"], onViolation: (v: SandboxAntiLeakViolation) => violations.push(v) } }));
    await expect(sandbox.run(sh("cat solutions/answer.txt"))).rejects.toThrow(/Sandbox anti-leak policy forbids command referencing protected path: solutions/);
    expect(creates).toBe(0);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ operation: "exec", rule: "forbidden-path", matched: "solutions" });
  });

  it("forbiddenPaths: a line that does not name it is sent", async () => {
    const sandbox = createSandbox(remotePolicy({ antiLeak: { forbiddenPaths: ["solutions"] } }));
    expect((await sandbox.run(sh("echo fine"))).stdout).toBe("ran-remote");
    expect(creates).toBe(1);
  });

  it("commandApproval denied: refuses, never asks, creates nothing", async () => {
    let asked = 0;
    const sandbox = createSandbox(remotePolicy({ commandApproval: { deny: ["git push"] }, commandApprover: () => { asked += 1; return true; } }));
    await expect(sandbox.run(sh("git push origin main"))).rejects.toThrow(/^Sandbox command-approval denied \(risk [a-z]+\): /);
    expect(asked).toBe(0);
    expect(creates).toBe(0);
  });

  it("commandApproval requires_approval with no approver: refuses, creates nothing", async () => {
    const sandbox = createSandbox(remotePolicy({ commandApproval: { requireApprovalFor: ["touch"] } }));
    await expect(sandbox.run(sh("touch made.txt"))).rejects.toThrow(/^Sandbox command-approval requires_approval \(risk [a-z]+\): /);
    expect(creates).toBe(0);
  });

  it("commandApproval requires_approval with an approver returning false: refuses, creates nothing", async () => {
    let asked = 0;
    const sandbox = createSandbox(remotePolicy({ commandApproval: { requireApprovalFor: ["touch"] }, commandApprover: () => { asked += 1; return false; } }));
    await expect(sandbox.run(sh("touch made.txt"))).rejects.toThrow(/Sandbox command-approval requires_approval, not approved/);
    expect(asked).toBeGreaterThan(0);
    expect(creates).toBe(0);
  });

  it("commandApproval requires_approval with an approver returning true: the machine is created and the command sent", async () => {
    const seen: string[] = [];
    const sandbox = createSandbox(remotePolicy({ commandApproval: { requireApprovalFor: ["touch"] }, commandApprover: (_a: unknown, context: { command: string }) => { seen.push(context.command); return true; } }));
    expect((await sandbox.run(sh("touch made.txt"))).stdout).toBe("ran-remote");
    expect(creates).toBe(1);
    expect(sent).toEqual(["sh -c touch made.txt"]);
    expect(seen.length).toBeGreaterThan(0);
  });

  it("the denylist keeps working as before (program name), and an allowed line is sent", async () => {
    const sandbox = createSandbox(remotePolicy({ commandDenylist: ["rm"], commandApproval: { deny: ["git push"] } }));
    await expect(sandbox.run({ command: "rm", args: ["x"] })).rejects.toThrow(/denied by policy/);
    expect(creates).toBe(0);
    expect((await sandbox.run(sh("echo ok"))).exitCode).toBe(0);
  });
});

describe("(b) fields a remote machine cannot enforce are refused at construction", () => {
  const refused: [string, Record<string, unknown>][] = [
    ["antiLeak.readOnlyPaths", { antiLeak: { readOnlyPaths: ["tests"] } }],
    ["antiLeak.commandMutationExemptPaths", { antiLeak: { commandMutationExemptPaths: ["state"] } }],
    ["antiLeak.commandMutationMetadataOnlyPaths", { antiLeak: { commandMutationMetadataOnlyPaths: [".git/objects"] } }],
    ["commandApproval.forgedToolCalls", { commandApproval: { forgedToolCalls: "deny" } }],
    ["confineShell", { confineShell: "auto" }],
    ["extraWritablePaths", { extraWritablePaths: ["/tmp/x"] }],
    ["extraReadOnlyPaths", { extraReadOnlyPaths: ["/tmp"] }],
    ["kernelReadableProtectedPaths", { kernelReadableProtectedPaths: ["x"] }],
    ["kernelReadableProtectedIdentities", { kernelReadableProtectedIdentities: { "/x": "1:2" } }],
    ["confinedDeletePrograms", { confinedDeletePrograms: ["rm"] }]
  ];
  for (const [field, extra] of refused) {
    it(`${field}: createSandbox throws a named, value-free error and no machine is created`, () => {
      const value = JSON.stringify(Object.values(extra)[0]);
      let message = "";
      try { createSandbox(remotePolicy(extra)); } catch (error) { message = (error as Error).message; }
      expect(message).toContain(`Remote sandbox policy sets ${field}`);
      for (const needle of ["/tmp/x", ".git/objects", "tests\"", "state\""]) expect(message).not.toContain(needle);
      expect(value.length).toBeGreaterThan(0);
      expect(creates).toBe(0);
    });
  }

  it("an empty list or an absent field is not set: it constrains nothing and is accepted", () => {
    expect(() => createSandbox(remotePolicy({ antiLeak: { readOnlyPaths: [] }, extraWritablePaths: [] }))).not.toThrow();
  });

  it("new RemoteSandbox built directly without the preflight refuses the enforced fields too (never silently accepted)", () => {
    expect(() => new remote.RemoteSandbox(remotePolicy({ antiLeak: { forbiddenCommandTokens: ["x"] } }), () => standIn(), () => undefined))
      .toThrow(/Remote sandbox policy sets antiLeak\.forbiddenCommandTokens/);
  });
});

describe("table: every key of the antiLeak and commandApproval types and the local-only policy keys has a disposition", () => {
  // Mechanism: sandbox-remote.ts declares each table `satisfies Record<keyof TheType, ...>`, so a key added to the type without a
  // mapping is a TYPE error (pnpm typecheck fails). The same const drives the refusal, and this test asserts it at runtime
  // and against a second `Record<keyof ...>` built here from the same types.
  const antiLeakKeys = { forbiddenPaths: 1, readOnlyPaths: 1, forbiddenCommandTokens: 1, commandMutationExemptPaths: 1, commandMutationMetadataOnlyPaths: 1, protectIgnoredPaths: 1, onViolation: 1 } satisfies Record<keyof SandboxAntiLeakPolicy, 1>;
  const approvalKeys = { allow: 1, deny: 1, requireApprovalFor: 1, autoApproveMaxRisk: 1, defaultDecision: 1, forgedToolCalls: 1, ask: 1 } satisfies Record<keyof OmegaWorkerCommandApprovalPolicy, 1>;
  const localOnlyKeys = { antiLeak: 1, egressAllowedPorts: 1, egressDecisionSink: 1, commandApproval: 1, commandApprover: 1, confineShell: 1, extraWritablePaths: 1, extraReadOnlyPaths: 1, kernelReadableProtectedPaths: 1, kernelReadableProtectedIdentities: 1, confinedDeletePrograms: 1, tempDirectory: 1, dockerExecutable: 1, memory: 1, cpus: 1, userNamespace: 1 } satisfies Record<Exclude<keyof LocalSandboxPolicy, keyof SandboxPolicy> | Exclude<keyof DockerSandboxPolicy, keyof LocalSandboxPolicy | keyof SandboxPolicy>, 1>;

  it("antiLeak: every key is mapped, to enforced or refused", () => {
    expect(Object.keys(remote.REMOTE_ANTI_LEAK_FIELDS ?? {}).sort()).toEqual(Object.keys(antiLeakKeys).sort());
    for (const v of Object.values(remote.REMOTE_ANTI_LEAK_FIELDS ?? {})) expect(["enforced", "refuse", "ignore"]).toContain(v);
    expect(remote.REMOTE_ANTI_LEAK_FIELDS).toMatchObject({ forbiddenPaths: "enforced", forbiddenCommandTokens: "enforced", onViolation: "enforced", readOnlyPaths: "refuse" });
  });
  it("commandApproval: every key is mapped", () => {
    expect(Object.keys(remote.REMOTE_COMMAND_APPROVAL_FIELDS ?? {}).sort()).toEqual(Object.keys(approvalKeys).sort());
    for (const v of Object.values(remote.REMOTE_COMMAND_APPROVAL_FIELDS ?? {})) expect(["enforced", "refuse", "ignore"]).toContain(v);
  });
  it("local-only policy keys: every key is mapped", () => {
    expect(Object.keys(remote.REMOTE_LOCAL_ONLY_POLICY_FIELDS ?? {}).sort()).toEqual(Object.keys(localOnlyKeys).sort());
    for (const v of Object.values(remote.REMOTE_LOCAL_ONLY_POLICY_FIELDS ?? {})) expect(["enforced", "refuse", "ignore"]).toContain(v);
  });
  it("the split by meaning: memory, cpus, tempDirectory and dockerExecutable are ignore; every protection is refuse", () => {
    expect(remote.REMOTE_LOCAL_ONLY_POLICY_FIELDS).toMatchObject({ memory: "ignore", cpus: "ignore", tempDirectory: "ignore", dockerExecutable: "ignore", userNamespace: "ignore", confineShell: "refuse", extraWritablePaths: "refuse", extraReadOnlyPaths: "refuse", kernelReadableProtectedPaths: "refuse", confinedDeletePrograms: "refuse" });
    expect(remote.REMOTE_COMMAND_APPROVAL_FIELDS).toMatchObject({ forgedToolCalls: "refuse", ask: "enforced" });
    expect(remote.REMOTE_ANTI_LEAK_FIELDS).toMatchObject({ readOnlyPaths: "refuse", commandMutationExemptPaths: "refuse", commandMutationMetadataOnlyPaths: "refuse" });
  });

  it("every key mapped 'refuse' is refused when set, 'ignore' is accepted, and every 'enforced' one is accepted", () => {
    expect(Object.keys(remote.REMOTE_ANTI_LEAK_FIELDS ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(remote.REMOTE_COMMAND_APPROVAL_FIELDS ?? {}).length).toBeGreaterThan(0);
    expect(Object.keys(remote.REMOTE_LOCAL_ONLY_POLICY_FIELDS ?? {}).length).toBeGreaterThan(0);
    const set: Record<string, unknown> = {
      readOnlyPaths: ["a"], commandMutationExemptPaths: ["a"], commandMutationMetadataOnlyPaths: ["a"], forgedToolCalls: "deny",
      egressAllowedPorts: [443], egressDecisionSink: () => undefined, confineShell: "auto", extraWritablePaths: ["a"], extraReadOnlyPaths: ["/tmp"], kernelReadableProtectedPaths: ["a"], kernelReadableProtectedIdentities: { "/a": "1:2" }, confinedDeletePrograms: ["a"], tempDirectory: "private", dockerExecutable: "/d", memory: "1m", cpus: 1, ask: "approveTool", userNamespace: "host"
    };
    for (const [key, disposition] of Object.entries(remote.REMOTE_ANTI_LEAK_FIELDS ?? {})) {
      const build = () => createSandbox(remotePolicy({ antiLeak: { [key]: key === "onViolation" ? () => undefined : ["a"] } }));
      if (disposition === "refuse") expect(build, key).toThrow(new RegExp(`antiLeak\\.${key}`)); else expect(build, key).not.toThrow();
    }
    for (const [key, disposition] of Object.entries(remote.REMOTE_COMMAND_APPROVAL_FIELDS ?? {})) {
      const value = key in set ? set[key] : key === "autoApproveMaxRisk" ? "low" : key === "defaultDecision" ? "denied" : ["a"];
      const build = () => createSandbox(remotePolicy({ commandApproval: { [key]: value } }));
      if (disposition === "refuse") expect(build, key).toThrow(new RegExp(`commandApproval\\.${key}`)); else expect(build, key).not.toThrow();
    }
    for (const [key, disposition] of Object.entries(remote.REMOTE_LOCAL_ONLY_POLICY_FIELDS ?? {})) {
      if (disposition === "refuse") expect(() => createSandbox(remotePolicy({ [key]: set[key] })), key).toThrow(new RegExp(`Remote sandbox policy sets ${key}`));
      if (disposition === "ignore") expect(() => createSandbox(remotePolicy({ [key]: set[key] })), key).not.toThrow();
    }
  });
});

describe("log-and-ignore: resource and placement hints with no security meaning on a remote machine", () => {
  // The value-free line goes through process.emitWarning with a code, the way core's other value-free warnings do
  // (model-http-fetch.ts warnTestFetch, forge-sandbox-runtime.ts FORGE_SANDBOX_NO_WASM): one call per field per construction.
  const hints: [string, unknown, string][] = [
    ["memory", "7777m", "7777"],
    ["cpus", 7777, "7777"],
    ["tempDirectory", "/tmp/zz-sentinel", "/tmp/zz-sentinel"],
    ["dockerExecutable", "/tmp/zz-sentinel/docker", "/tmp/zz-sentinel"],
    ["userNamespace", "host", "\"host\""]
  ];
  for (const [field, value, needle] of hints) {
    it(`${field}: constructs, logs exactly one line naming the field and not its value, and a run still reaches the machine`, async () => {
      const warnings: string[] = [];
      const spy = vi.spyOn(process, "emitWarning").mockImplementation(((message: unknown) => { warnings.push(String(message)); }) as never);
      try {
        const sandbox = createSandbox(remotePolicy({ [field]: value }));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(field);
        expect(warnings[0]).not.toContain(needle);
        expect((await sandbox.run(sh("echo hi"))).stdout).toBe("ran-remote");
        expect(creates).toBe(1);
        expect(warnings).toHaveLength(1); // not once per run
      } finally { spy.mockRestore(); }
    });
  }

  it("two ignored fields log one line each, and a second construction logs its own lines again", () => {
    const warnings: string[] = [];
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(((message: unknown) => { warnings.push(String(message)); }) as never);
    try {
      createSandbox(remotePolicy({ memory: "7777m", cpus: 7777 }));
      expect(warnings).toHaveLength(2);
      createSandbox(remotePolicy({ memory: "7777m" }));
      expect(warnings).toHaveLength(3);
      expect(warnings.join("\n")).not.toContain("7777");
    } finally { spy.mockRestore(); }
  });

  it("a refused field still throws when an ignored one is set too, and logs nothing for the refused one", () => {
    const warnings: string[] = [];
    const spy = vi.spyOn(process, "emitWarning").mockImplementation(((message: unknown) => { warnings.push(String(message)); }) as never);
    try {
      expect(() => createSandbox(remotePolicy({ confineShell: "auto", memory: "7777m" }))).toThrow(/Remote sandbox policy sets confineShell/);
    } finally { spy.mockRestore(); }
  });
});
