import { realpathSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "@omega/memory/stores";
import { createOmega } from "./framework.js";
import type { ToolApprovalHandler } from "./runtime.js";
import { createSandbox, DockerSandbox, LocalSandbox, type DockerSandboxPolicy, type LocalSandboxPolicy } from "./sandbox.js";
import { SANDBOX_COMMAND_APPROVAL_TOOL_NAME, sandboxCommandApprovalGate, withSandboxCommandApprovalGate } from "./sandbox-command-approval-gate.js";
import { ToolRegistry } from "./tools.js";
import { reservedBuiltInToolNameReason } from "./built-in-tool-identity.js";
import { createOmegaWorkerCommandApproval } from "./worker-command-approval.js";
import type { AgentSpec, ModelProvider, ModelResponse, Sandbox, SandboxRunCommand, ToolApprovalRequest, ToolDefinition, ToolResult } from "./types.js";

/**
 * Known issue (help/known-issues.md, "A command that requires approval is refused without a commandApprover"):
 * a command `commandApproval` grades `requires_approval` goes to the runtime's approval gate (`approveTool`) only when
 * the policy has no `commandApprover` AND opted in (`commandApproval.ask: "approveTool"`). Without the opt-in, or without a
 * gate, it is refused with today's message.
 */
const NO_GATE = /^Sandbox command-approval requires_approval \(risk [a-z]+\): /;
const NOT_APPROVED = /Sandbox command-approval requires_approval, not approved/;

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), "omega-cmd-gate-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const ASK = "approveTool" as const;
const sh = (line: string): SandboxRunCommand => ({ command: "sh", args: ["-c", line] });
const local = (extra: Partial<LocalSandboxPolicy> = {}): LocalSandbox =>
  new LocalSandbox({ mode: "local", root, commandApproval: { requireApprovalFor: ["touch"], ask: ASK }, ...extra });

/** A tool that needs no approval itself and runs `line` in the run's sandbox (or `use(sandbox)`). */
function shellTool(line: string, use?: (sandbox: Sandbox) => Promise<unknown>): ToolDefinition {
  return {
    name: "run_line",
    description: "Runs a fixed shell line in the sandbox.",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    annotations: { approval: { mode: "never" } },
    async execute(_input, context) {
      if (use !== undefined) return JSON.parse(JSON.stringify(await use(context.sandbox!))) ?? null;
      const out = await context.sandbox!.run(sh(line));
      return { exitCode: out.exitCode };
    }
  };
}

/** One scripted call of `tool` through the real runtime over `sandbox`; returns the tool's result and what the gate saw. */
async function runThroughRuntime(tool: ToolDefinition, sandbox: Sandbox, approveTool?: ToolApprovalHandler): Promise<{ result: ToolResult; asked: ToolApprovalRequest[] }> {
  let turn = 0;
  const provider: ModelProvider = {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      return turn === 1 ? { content: "", toolCalls: [{ id: "call-1", name: tool.name, arguments: {} }] } : { content: "done" };
    }
  };
  const asked: ToolApprovalRequest[] = [];
  const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: provider.id, tools: [tool.name] };
  const app = createOmega({
    providers: [provider], memory: new InMemoryMemoryStore(), tools: [tool], agents: [agent], defaultAgent: "a",
    sandboxFactory: () => sandbox,
    ...(approveTool !== undefined ? { approveTool: async (request, context) => { asked.push(request); return approveTool(request, context); } } : {})
  });
  const out = await app.run("go");
  expect(out.toolResults).toHaveLength(1);
  return { result: out.toolResults[0]!, asked };
}

const approve: ToolApprovalHandler = () => ({ approved: true, reason: "reviewer said yes" });
const deny: ToolApprovalHandler = () => ({ approved: false, reason: "reviewer said no" });

describe("LocalSandbox commandApproval without a commandApprover asks the runtime's approval gate", () => {
  it("the gate approves: the command runs, and the gate was asked once about this command line", async () => {
    const { result, asked } = await runThroughRuntime(shellTool("touch made.txt"), local(), approve);
    expect(result.error).toBeUndefined();
    expect(result.ok).toBe(true);
    expect(existsSync(path.join(root, "made.txt"))).toBe(true);
    expect(asked).toHaveLength(1);
    // Its own action, not the tool call's: a grant or remembered decision for run_line does not cover it.
    expect(asked[0]!.toolName).toBe("omega_sandbox_command");
    expect(asked[0]!.callId).toMatch(/^call-1\.sandbox-command-1-nonce_[0-9a-f-]+$/);
    expect(asked[0]!.arguments).toEqual({ command: "sh -c 'touch made.txt'", programs: ["touch made.txt"], cwd: realpathSync(root), envNames: [] });
    expect(asked[0]!.risk).toBeDefined();
    expect(asked[0]!.reason).toMatch(/^Sandbox command requires approval \(risk [a-z]+\): sh -c 'touch made\.txt'/);
  });

  it("the gate denies: refused before it runs", async () => {
    const { result, asked } = await runThroughRuntime(shellTool("touch made.txt"), local(), deny);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(NOT_APPROVED);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
    expect(asked).toHaveLength(1);
  });

  it("an approval that edits the arguments cannot apply to a command, so it refuses", async () => {
    const { result } = await runThroughRuntime(shellTool("touch made.txt"), local(), () => ({ approved: true, arguments: { other: "x" } }));
    expect(result.error).toMatch(NOT_APPROVED);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });

  it("no gate at all (no approveTool): refused with today's message", async () => {
    const { result } = await runThroughRuntime(shellTool("touch made.txt"), local());
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(NO_GATE);
    expect(result.error).not.toMatch(/not approved/);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });

  it("no gate outside a run: a direct sandbox.run is refused with today's message", async () => {
    await expect(local().run(sh("touch made.txt"))).rejects.toThrow(NO_GATE);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });

  it("an explicit commandApprover still wins over the gate, either way", async () => {
    const refusing = await runThroughRuntime(shellTool("touch made.txt"), local({ commandApprover: () => false }), approve);
    expect(refusing.result.error).toMatch(NOT_APPROVED);
    expect(refusing.asked).toHaveLength(0);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
    const approving = await runThroughRuntime(shellTool("touch made.txt"), local({ commandApprover: () => true }), deny);
    expect(approving.result.ok).toBe(true);
    expect(approving.asked).toHaveLength(0);
    expect(existsSync(path.join(root, "made.txt"))).toBe(true);
  });

  it("a denied command is refused without asking the gate", async () => {
    const { result, asked } = await runThroughRuntime(shellTool("touch made.txt"), local({ commandApproval: { deny: ["touch"] } }), approve);
    expect(result.error).toMatch(/Sandbox command-approval denied/);
    expect(asked).toHaveLength(0);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });

  it("a program inside an sh -c line meets its rule, and one approval covers the line", async () => {
    const { result, asked } = await runThroughRuntime(shellTool("cd . && env touch made.txt"), local(), approve);
    expect(result.ok).toBe(true);
    expect(existsSync(path.join(root, "made.txt"))).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it("inspectCommand inside a gate reports that approval is required, and does not ask", async () => {
    const { result, asked } = await runThroughRuntime(shellTool("", (sandbox) => sandbox.inspectCommand!(sh("touch made.txt"))), local(), approve);
    expect(result.ok).toBe(true);
    expect(result.content).not.toHaveProperty("refusal");
    expect(result.content).toHaveProperty("requiresApproval");
    expect(asked).toHaveLength(0);
  });

  it("a commandApprover that is present but not a function (null) refuses, and the gate is not asked", async () => {
    const { result, asked } = await runThroughRuntime(shellTool("touch made.txt"), local({ commandApprover: null as never }), approve);
    expect(result.ok).toBe(false);
    expect(asked).toHaveLength(0);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });

  it("a nested run's own work (not a tool call of its own) does not reach the outer call's gate", async () => {
    const inner = local();
    let innerError: unknown;
    const innerProvider: ModelProvider = {
      id: "inner", supports: ["text"],
      async generate(): Promise<ModelResponse> {
        innerError = await inner.run(sh("touch nested.txt")).then(() => undefined, (error: unknown) => error);
        return { content: "inner done" };
      }
    };
    const nested = createOmega({ providers: [innerProvider], memory: new InMemoryMemoryStore(), agents: [{ id: "i", name: "i", instructions: "x", model: "inner", tools: [] }], defaultAgent: "i" });
    const { result, asked } = await runThroughRuntime(shellTool("", async () => { await nested.run("go"); return {}; }), local(), approve);
    expect(result.error).toBeUndefined();
    expect(String((innerError as Error | undefined)?.message)).toMatch(NO_GATE);
    expect(asked).toHaveLength(0);
    expect(existsSync(path.join(root, "nested.txt"))).toBe(false);
  });

  it("an approval that arrives after the tool call ended does not run the command", async () => {
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    let later: Promise<unknown> | undefined;
    const sandbox = local();
    const tool = shellTool("", async () => {
      later = sandbox.run(sh("touch late.txt"));
      later.catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 20)); // the gate has been asked by now
      return {};
    });
    const { result, asked } = await runThroughRuntime(tool, sandbox, async () => { await answered; return { approved: true }; });
    expect(result.ok).toBe(true);
    expect(asked).toHaveLength(1);
    answer();
    await expect(later).rejects.toThrow(NOT_APPROVED);
    expect(existsSync(path.join(root, "late.txt"))).toBe(false);
  });

  it("the gate ends with its tool call: a command started after the call finished is refused with today's message", async () => {
    let release!: () => void;
    let later: Promise<unknown> | undefined;
    const sandbox = local();
    const tool = shellTool("", async () => {
      const gate = new Promise<void>((resolve) => { release = resolve; });
      later = gate.then(() => sandbox.run(sh("touch late.txt")));
      later.catch(() => undefined);
      return {};
    });
    const { result, asked } = await runThroughRuntime(tool, sandbox, approve);
    expect(result.ok).toBe(true);
    release();
    await expect(later).rejects.toThrow(NO_GATE);
    expect(asked).toHaveLength(0);
    expect(existsSync(path.join(root, "late.txt"))).toBe(false);
  });
});

describe("DockerSandbox commandApproval without a commandApprover asks the runtime's approval gate", () => {
  // The "docker" executable is node itself, so no container starts; what matters is whether approval let it past.
  const docker = (): DockerSandbox =>
    new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath, commandApproval: { requireApprovalFor: ["git push"], ask: ASK } });
  const push = shellTool("git push origin main");

  it("the gate approves: past approval (one prompt for the line and its program)", async () => {
    const { result, asked } = await runThroughRuntime(push, docker(), approve);
    expect(result.error ?? "").not.toMatch(/command-approval/);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.reason).toMatch(/^Sandbox command requires approval \(risk [a-z]+\): /);
    expect((asked[0]!.arguments as { mounts: string[] }).mounts[0]).toBe(`${path.resolve(root)}:/workspace`);
  });

  it("the gate denies: refused", async () => {
    const { result } = await runThroughRuntime(push, docker(), deny);
    expect(result.error).toMatch(NOT_APPROVED);
  });

  it("no gate: refused with today's message", async () => {
    const { result } = await runThroughRuntime(push, docker());
    expect(result.error).toMatch(NO_GATE);
  });

  it("an explicit approver is still asked about the line and each program, as before", async () => {
    const seen: string[] = [];
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath, commandApproval: { requireApprovalFor: ["git push"], ask: ASK }, commandApprover: (approval) => { seen.push(approval.command); return true; } });
    const { result, asked } = await runThroughRuntime(push, sandbox, deny);
    expect(result.error ?? "").not.toMatch(/command-approval/);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(asked).toHaveLength(0);
  });

  it("an explicit commandApprover still wins", async () => {
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath, commandApproval: { requireApprovalFor: ["git push"], ask: ASK }, commandApprover: () => false });
    const { result, asked } = await runThroughRuntime(push, sandbox, approve);
    expect(result.error).toMatch(NOT_APPROVED);
    expect(asked).toHaveLength(0);
  });
});

describe("a DockerSandbox with the host Docker socket asks about every command", () => {
  const SEPARATORS = [["space", " "], ["LF", "\n"], ["CR", "\r"], ["U+2028", "\u2028"], ["U+2029", "\u2029"]] as const;
  /** Policies that would let the command through unasked if any of their fields decided it. */
  const POLICIES: readonly DockerSandboxPolicy["commandApproval"][] = [
    undefined,
    { autoApproveMaxRisk: "critical" },
    { allow: ["*", "docker"], defaultDecision: "allowed", autoApproveMaxRisk: "critical" }
  ];
  let calls: string;
  beforeEach(() => { calls = path.join(root, "docker-calls.txt"); });

  /** The "docker" executable only records that it was called, so no container starts. */
  function hostSocketDocker(extra: Partial<DockerSandboxPolicy>): DockerSandbox {
    const dockerExecutable = path.join(root, "docker-stub");
    writeFileSync(dockerExecutable, `#!/bin/sh\necho "$1" >> '${calls}'\nexit 1\n`, { mode: 0o755 });
    return new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerSocket: "host", dockerExecutable, ...extra });
  }
  const version = (separator: string): SandboxRunCommand => ({ command: "docker", args: ["version", `a${separator}b`] });
  const tool = (separator: string): ToolDefinition => shellTool("", (sandbox) => sandbox.run(version(separator)));

  for (const [name, separator] of SEPARATORS) {
    for (const commandApproval of POLICIES) {
      const policy = commandApproval === undefined ? {} : { commandApproval };
      it(`${name} in an argument, policy ${JSON.stringify(policy)}: a refusing approveTool is asked once and docker is not called`, async () => {
        const { result, asked } = await runThroughRuntime(tool(separator), hostSocketDocker(policy), deny);
        expect(asked.map((request) => request.toolName)).toEqual([SANDBOX_COMMAND_APPROVAL_TOOL_NAME]);
        expect(result.error).toMatch(NOT_APPROVED);
        expect(existsSync(calls)).toBe(false);
      });

      it(`${name} in an argument, policy ${JSON.stringify(policy)}: a refusing commandApprover is asked and docker is not called`, async () => {
        const seen: string[] = [];
        const sandbox = hostSocketDocker({ ...policy, commandApprover: (_approval, context) => { seen.push(context.command); return false; } });
        await expect(sandbox.run(version(separator))).rejects.toThrow(NOT_APPROVED);
        expect(seen).toEqual([`docker version 'a${separator}b'`]);
        expect(existsSync(calls)).toBe(false);
      });
    }

    it(`${name} in an argument: refused when nothing can approve, and an inspection says it would be asked`, async () => {
      const { result } = await runThroughRuntime(tool(separator), hostSocketDocker({}));
      expect(result.error).toMatch(NO_GATE);
      const inspected = await withSandboxCommandApprovalGate(async () => ({ approved: false, reason: "not asked" }), () => hostSocketDocker({}).inspectCommand(version(separator)));
      expect(inspected.requiresApproval).toMatch(/asks about this command first/);
      expect(existsSync(calls)).toBe(false);
    });
  }

  it("a deny rule still refuses without asking, and an approved command reaches docker", async () => {
    const denied = await runThroughRuntime(tool("\r"), hostSocketDocker({ commandApproval: { deny: ["docker *"] } }), approve);
    expect(denied.result.error).toMatch(/^Sandbox command-approval denied /);
    expect(denied.asked).toHaveLength(0);
    expect(existsSync(calls)).toBe(false);
    const approved = await runThroughRuntime(tool("\r"), hostSocketDocker({}), approve);
    expect(approved.asked).toHaveLength(1);
    expect(existsSync(calls)).toBe(true);
  });
});

describe("a DockerSandbox reads the policy fields a class or a base object holds", () => {
  type Held = Partial<DockerSandboxPolicy>;
  const HOLDERS: readonly (readonly [string, (held: object) => object])[] = [
    ["a base object", (held) => Object.create(held) as object],
    ["a class getter", (held) => {
      class Holder {}
      for (const [key, value] of Object.entries(held)) Object.defineProperty(Holder.prototype, key, { get: () => value });
      return new Holder();
    }]
  ];
  const BUILDERS: readonly (readonly [string, (policy: DockerSandboxPolicy) => Sandbox])[] = [
    ["new DockerSandbox", (policy) => new DockerSandbox(policy)],
    ["createSandbox", (policy) => createSandbox(policy)]
  ];
  const CASES = HOLDERS.flatMap(([holder, hold]) => BUILDERS.map(([builder, build]) => ({ holder, hold, builder, build })));
  const remove: SandboxRunCommand = { command: "rm", args: ["x"] };
  const tool = shellTool("", (sandbox) => sandbox.run(remove));
  let calls: string;
  beforeEach(() => { calls = path.join(root, "docker-calls.txt"); });

  /** A stand-in docker CLI: it records each `create` and starts nothing. */
  function stubDocker(): string {
    const docker = path.join(root, "docker-stub");
    writeFileSync(docker, `#!/bin/sh
case "$1:$2" in
  info:*|image:inspect) printf '[]\\n' ;;
  create:*) printf '%s\\n' "$@" >> '${calls}'; exit 17 ;;
  container:inspect) printf 'No such container\\n' >&2; exit 1 ;;
  container:ls) exit 0 ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
    return docker;
  }
  /** The socket, the image and the root are the policy's own; `held` is only on its class or base object. */
  const policyHolding = (hold: (held: object) => object, held: Held): DockerSandboxPolicy =>
    Object.assign(hold(held), { mode: "docker", image: "unused:test", root, dockerSocket: "host", dockerExecutable: stubDocker() } as const);

  const REFUSING: readonly (readonly [string, Held, RegExp])[] = [
    ["commandApproval", { commandApproval: { deny: ["rm"] } }, /^Sandbox command-approval denied /],
    ["commandDenylist", { commandDenylist: ["rm"] }, /denied by policy: rm/],
    ["commandAllowlist", { commandAllowlist: ["true"] }, /not in commandAllowlist: rm/],
    ["antiLeak", { antiLeak: { forbiddenCommandTokens: ["rm"] } }, /anti-leak policy forbids/]
  ];
  for (const { holder, hold, builder, build } of CASES) {
    for (const [field, held, refusal] of REFUSING) {
      it(`${builder}: ${field} held by ${holder} refuses the command and nobody is asked`, async () => {
        const { result, asked } = await runThroughRuntime(tool, build(policyHolding(hold, held)), approve);
        expect(result.error).toMatch(refusal);
        expect(asked).toHaveLength(0);
        expect(existsSync(calls)).toBe(false);
      });
    }

    it(`${builder}: a deny rule held by ${holder} of commandApproval refuses the command and nobody is asked`, async () => {
      const commandApproval = hold({ deny: ["rm"] }) as NonNullable<DockerSandboxPolicy["commandApproval"]>;
      const { result, asked } = await runThroughRuntime(tool, build({ ...policyHolding(hold, {}), commandApproval }), approve);
      expect(result.error).toMatch(/^Sandbox command-approval denied /);
      expect(asked).toHaveLength(0);
      expect(existsSync(calls)).toBe(false);
    });

    it(`${builder}: a refusing commandApprover held by ${holder} is asked, with the policy as this, and approveTool is not`, async () => {
      const seen: unknown[] = [];
      const policy = policyHolding(hold, { commandApprover(this: unknown) { seen.push(this); return false; } });
      const { result, asked } = await runThroughRuntime(tool, build(policy), approve);
      expect(result.error).toMatch(NOT_APPROVED);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(policy);
      expect(asked).toHaveLength(0);
      expect(existsSync(calls)).toBe(false);
    });
  }

  for (const [holder, hold] of HOLDERS) {
    it(`an executed-verifier attempt keeps the commandDenylist held by ${holder}`, async () => {
      const attempt = await new DockerSandbox(policyHolding(hold, { commandDenylist: ["rm"] })).beginExecutedVerificationAttempt();
      try {
        const { result, asked } = await runThroughRuntime(tool, attempt.sandbox, approve);
        expect(result.error).toMatch(/denied by policy: rm/);
        expect(asked).toHaveLength(0);
        expect(existsSync(calls)).toBe(false);
      } finally {
        await attempt.dispose();
      }
    });

    it(`file operations keep the antiLeak held by ${holder}`, async () => {
      writeFileSync(path.join(root, "secret.txt"), "hidden");
      const sandbox = new DockerSandbox(policyHolding(hold, { antiLeak: { forbiddenPaths: ["secret.txt"] } }));
      await expect(sandbox.readFile("secret.txt")).rejects.toThrow(/anti-leak/);
    });
  }

  it("an executed-verifier attempt of a sandbox on a named network runs without a network", async () => {
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerNetwork: "omega-dev", dockerExecutable: stubDocker() });
    const attempt = await sandbox.beginExecutedVerificationAttempt();
    try {
      await attempt.sandbox.run(remove);
      expect(readFileSync(calls, "utf8")).toContain("\n--network\nnone\n");
    } finally {
      await attempt.dispose();
    }
  });
});

describe("routing requires_approval commands to approveTool is an explicit opt-in (P1)", () => {
  const optedOut = (): LocalSandbox => new LocalSandbox({ mode: "local", root, commandApproval: { requireApprovalFor: ["touch"] } });
  it("an approve-all approveTool with no opt-in gets today's refusal, and is not asked", async () => {
    const { result, asked } = await runThroughRuntime(shellTool("touch made.txt"), optedOut(), approve);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(NO_GATE);
    expect(result.error).not.toMatch(/not approved/);
    expect(asked).toHaveLength(0);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });
  it("an approve-low-and-medium handler with no opt-in gets the refusal too", async () => {
    const lowMedium: ToolApprovalHandler = (request) => ({ approved: request.risk === "low" || request.risk === "medium" });
    const { result, asked } = await runThroughRuntime(shellTool("touch made.txt"), optedOut(), lowMedium);
    expect(result.error).toMatch(NO_GATE);
    expect(asked).toHaveLength(0);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });
  it("the same holds for Docker", async () => {
    const sandbox = new DockerSandbox({ mode: "docker", image: "unused:test", root, dockerExecutable: process.execPath, commandApproval: { requireApprovalFor: ["git push"] } });
    const { result, asked } = await runThroughRuntime(shellTool("git push origin main"), sandbox, approve);
    expect(result.error).toMatch(NO_GATE);
    expect(asked).toHaveLength(0);
  });
});

describe("the omega_sandbox_command request (P2 E, C, D, F)", () => {
  it("E: no tool may take the name: registration, the forge and the MCP import refuse it", () => {
    const tool: ToolDefinition = { name: SANDBOX_COMMAND_APPROVAL_TOOL_NAME, description: "x", inputSchema: { type: "object", properties: {} }, execute: () => ({}) };
    expect(() => new ToolRegistry().register(tool)).toThrow(/omega_sandbox_command/);
    expect(reservedBuiltInToolNameReason("omega_sandbox_command")).toBeDefined();
    expect(reservedBuiltInToolNameReason("Omega_Sandbox_Command ")).toBeDefined();
  });

  it("E: every command is asked fresh, under a call id no real call id can equal", async () => {
    const tool = shellTool("", async (sandbox) => { await sandbox.run(sh("touch a.txt")); await sandbox.run(sh("touch b.txt")); return {}; });
    const { asked } = await runThroughRuntime(tool, local(), approve);
    expect(asked.map((request) => request.toolName)).toEqual(["omega_sandbox_command", "omega_sandbox_command"]);
    expect(new Set(asked.map((request) => request.callId)).size).toBe(2);
    for (const request of asked) expect(request.callId).toMatch(/^call-1\.sandbox-command-\d+-nonce_/);
  });

  it("C: the request carries the highest risk over every held program and all their reasons", async () => {
    const policy = { requireApprovalFor: ["touch", "rm"], ask: ASK };
    const lowOnly = createOmegaWorkerCommandApproval({ command: "touch a.txt", policy });
    const heavy = createOmegaWorkerCommandApproval({ command: "rm -rf nothing", policy });
    const order = ["low", "moderate", "high", "critical"];
    expect(order.indexOf(heavy.riskLevel)).toBeGreaterThan(order.indexOf(lowOnly.riskLevel)); // the fixture really has two different risks
    // The mild program comes FIRST: the old request would have shown only it.
    const { asked } = await runThroughRuntime(shellTool("touch a.txt && rm -rf nothing"), local({ commandApproval: policy }), approve);
    expect(asked).toHaveLength(1);
    const risk = { low: "low", moderate: "medium", high: "high", critical: "critical" } as const;
    expect(asked[0]!.risk).toBe(risk[heavy.riskLevel]);
    expect(asked[0]!.reason).toMatch(/touch/);
    expect(asked[0]!.reason).toMatch(/rm -rf/);
    expect((asked[0]!.arguments as { programs: string[] }).programs).toEqual(expect.arrayContaining(["touch a.txt", "rm -rf nothing"]));
  });

  it("D: the request shows env names (never values) and the cwd", async () => {
    const tool = shellTool("", async (sandbox) => { await sandbox.run({ ...sh("touch made.txt"), env: { DEPLOY_TOKEN: "value-must-not-leak-1234" } }); return {}; });
    const { asked } = await runThroughRuntime(tool, local(), approve);
    const args = asked[0]!.arguments as { envNames: string[]; cwd: string };
    expect(args.envNames).toEqual(["DEPLOY_TOKEN"]);
    expect(args.cwd).toBe(realpathSync(root));
    expect(JSON.stringify(asked[0])).not.toContain("value-must-not-leak-1234");
  });

  it("D: a working directory that is swapped for another between the ask and the run refuses", async () => {
    mkdirSync(path.join(root, "one")); mkdirSync(path.join(root, "two"));
    symlinkSync("one", path.join(root, "work"));
    const tool = shellTool("", async (sandbox) => sandbox.run({ ...sh("touch made.txt"), cwd: "work" }).then(() => ({ ran: true })));
    const swap: ToolApprovalHandler = () => { unlinkSync(path.join(root, "work")); symlinkSync("two", path.join(root, "work")); return { approved: true }; };
    const { result } = await runThroughRuntime(tool, local(), swap);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/changed after approval/);
    expect(existsSync(path.join(root, "one", "made.txt"))).toBe(false);
    expect(existsSync(path.join(root, "two", "made.txt"))).toBe(false);
  });

  it("F: credential shapes are redacted in the command, the reason and the programs", async () => {
    const tool = shellTool("touch made.txt https://deploy:hunter2hunter2@example.com/x --token ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    const { asked } = await runThroughRuntime(tool, local(), approve);
    const text = JSON.stringify(asked[0]);
    expect(text).not.toContain("hunter2hunter2");
    expect(text).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    expect(text).toContain("[redacted]");
  });

  it("P3: a synchronous throw inside the gate's body closes the gate", async () => {
    let captured: ReturnType<typeof sandboxCommandApprovalGate>;
    await expect(Promise.resolve().then(() => withSandboxCommandApprovalGate(async () => ({ approved: true }), (() => { captured = sandboxCommandApprovalGate(); throw new Error("boom"); }) as () => Promise<never>))).rejects.toThrow("boom");
    expect(captured).toBeDefined();
    const approval = createOmegaWorkerCommandApproval({ command: "touch x", policy: { requireApprovalFor: ["touch"] } });
    expect(await captured!(approval, { command: "touch x", programs: [], envNames: [] })).toBe(false);
  });
});

describe("r3: opt-in path fixes (fi-security P1 and P2)", () => {
  it("P1: the gate closes between the line grade and the program grade: refused, never spawned (Local, line-only hold)", async () => {
    // The tool starts the command without awaiting it and returns at once, so its call ends (the gate closes) while the
    // sandbox is still between the line grade and the program grade (a forbidden path makes that gap asynchronous).
    // Only the whole line is held (`sh -c`), no single program is.
    mkdirSync(path.join(root, "secret"));
    let later: Promise<unknown> | undefined;
    const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { forbiddenPaths: ["secret"] }, commandApproval: { requireApprovalFor: ["sh -c"], ask: ASK } } as LocalSandboxPolicy);
    const tool = shellTool("", async (box) => { later = box.run(sh("echo hi > made.txt")); later.catch(() => undefined); return {}; });
    const { result, asked } = await runThroughRuntime(tool, sandbox, approve);
    expect(result.ok).toBe(true);
    await expect(later).rejects.toThrow(/Sandbox command-approval requires_approval/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
    expect(asked).toHaveLength(0);
  });

  it("P1 (guard): a held program with the gate closed in the same gap is refused, never run", async () => {
    mkdirSync(path.join(root, "secret"));
    let later: Promise<unknown> | undefined;
    const sandbox = local({ antiLeak: { forbiddenPaths: ["secret"] } } as Partial<LocalSandboxPolicy>);
    const tool = shellTool("", async (box) => { later = box.run(sh("touch made.txt")); later.catch(() => undefined); return {}; });
    await runThroughRuntime(tool, sandbox, approve);
    await expect(later).rejects.toThrow(/Sandbox command-approval requires_approval/);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });

  it("P2: a command line over the shown cap is refused without asking (the yes would cover text the approver never saw)", async () => {
    const long = `touch made.txt # ${"x".repeat(5000)}`;
    const { result, asked } = await runThroughRuntime(shellTool(long), local(), approve);
    expect(result.error).toMatch(NOT_APPROVED);
    expect(asked).toHaveLength(0);
    expect(existsSync(path.join(root, "made.txt"))).toBe(false);
  });

  it("P2: a line under the cap is still asked and runs", async () => {
    const { result, asked } = await runThroughRuntime(shellTool(`touch made.txt # ${"x".repeat(1000)}`), local(), approve);
    expect(result.error).toBeUndefined();
    expect(asked).toHaveLength(1);
  });

  it("P3: inspectCommand reports requiresApproval for a line-only grade under the opt-in", async () => {
    const sandbox = new LocalSandbox({ mode: "local", root, commandApproval: { requireApprovalFor: ["sh -c"], ask: ASK } });
    const { result, asked } = await runThroughRuntime(shellTool("", (box) => box.inspectCommand!(sh("echo hi"))), sandbox, approve);
    expect(result.ok).toBe(true);
    expect(result.content).toHaveProperty("requiresApproval");
    expect(asked).toHaveLength(0);
  });
});
