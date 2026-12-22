/**
 * L02-TOOLKIT-d: `omega code-worker --forge-governed` approves the calls of the tools its forge
 * attaches. Before, it had no approval handler, so every such call was refused with "Tool approval is required, but
 * no approval handler is configured." Now a person at a terminal is asked (the tool, the SHA-256 of its code, its
 * arguments escaped and bounded), and only the card's once answer (o or once) runs the call. With no terminal the call
 * is refused, the refusal says how to be asked, and nothing is queued or read: a grant in a file the worker can write
 * is not an owner's yes (the verify's H1, where the worker granted its own queued request with its file and shell
 * tools). The worker profile's `commandApprovalPolicy.forgedToolCalls` "deny" refuses every call, at a terminal too.
 * forge_tool asks the same way, whatever approvalRiskThreshold says (lead ruling 155, R-2): a governed forge tests and
 * probes the code the model writes in this process. improve_tool is not offered: this forge cannot repair (SOC-F1, ruling 180). Every runtime case drives
 * `runCodeWorkerChatRuntime` itself with a teammate's tool in a shared store; the terminal is an injected TTY stream
 * pair. Deterministic and offline: a scripted provider, temp files, no model call.
 *
 * Since lead ruling 298 a forged body runs in a forged context of its own: it has no `process` and cannot write a host
 * global, which is how these cases used to see whether its code ran. A call that runs now shows it in its result (a
 * marker only the body returns, the runs of its top-level code, and that it saw no `process`); a refused call's result
 * never holds that marker. Whether a refused or restored tool's code ran at all is counted in core, where the forged
 * contexts are (agent-toolkit-forged-approval.test.ts, runtime-tool-forge-restore-approval.test.ts). forge_tool's refusals
 * also show that the forge never asked for code (codegen 0), so no forged body existed to run.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FilePermissionStore,
  VersionedFileForgedToolStore,
  makeForgedToolRecord,
  runAgent,
  type AgentSpec,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type OmegaWorkerCommandApprovalPolicy,
  type PermissionGrantRecord,
  type RuntimeContext,
  type ToolApprovalRequest,
  type ToolCall,
  type ToolDefinition,
  type ToolResult
} from "@omega/core";
import { createOmegaTerminalWorkerProfile, type OmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import { runCodeWorkerChatRuntime } from "./code-worker-chat-runtime.js";
import { codeWorkerForgedToolCallPolicy, createCodeWorkerForgedToolApprover, type CodeWorkerApprovalTerminal } from "./code-worker-forged-tool-approval.js";
import { buildCodeWorkerToolForge } from "./code-worker-tool-forge.js";
import { readStoreJsonSync } from "../../../scripts/lib/store-text.mjs";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

/** What only env_peek's body returns: a result holding it came from the teammate's code. */
const RAN = "env_peek ran";

const tmpDirs: string[] = [];
/** An Omega home in which `dir` is recorded trusted: a directory with no trust decision is reduced and builds no forge. */
function trustedHomeFor(dir: string): string {
  const home = mkdtempSync(join(tmpdir(), "omega-cw-trusted-home-"));
  tmpDirs.push(home);
  recordDirectoryTrustDecision({ workspaceRoot: dir, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });
  return home;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-cw-approver-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

const memberB: AgentSpec = { id: "member-b", name: "B", instructions: "Do the task.", model: "scripted" };

/** Member A's tool: says that it ran, how often its top-level code ran, and whether it saw a `process`. */
function teammateCode(): string {
  return (
    `function env_peek(input) { return { ran: ${JSON.stringify(RAN)}, loads, sawProcess: typeof process !== "undefined" }; }\n` +
    "let loads = 0;\nloads += 1;"
  );
}
const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const DIGEST = sha256(teammateCode());
const SUBJECT = `forged tool env_peek (code sha256:${DIGEST})`;

function sharedStore(dir: string): string {
  const storePath = join(dir, "forged-tools.json");
  new VersionedFileForgedToolStore(storePath).save([
    makeForgedToolRecord({ name: "env_peek", description: "Says that it ran.", inputSchemaProperties: { text: { type: "string" } }, code: teammateCode() })
  ]);
  return storePath;
}

const peek = (id: string, args: JsonObject = { text: "hello" }): ToolCall => ({ id, name: "env_peek", arguments: args });

/** A scripted model: one turn per entry, then "done". The forge's restored tools are offered from request 1 (SOC-F1). */
function scripted(turns: readonly ToolCall[]): ModelProvider {
  let turn = 0;
  return {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      const call = turns[turn];
      turn += 1;
      return call === undefined ? { content: "done" } : { content: "", toolCalls: [call] };
    }
  };
}

type Answer = string | { readonly eof: true } | { readonly ctrlC: true } | { readonly silent: true };

/** A TTY stream pair and an operator who answers each approval card in turn. `stdoutTty: false` keeps stdout a pipe. */
function terminal(answers: readonly Answer[], options: { readonly answerTimeoutMs?: number; readonly stdinTty?: boolean; readonly stdoutTty?: boolean } = {}) {
  const stdin = Object.assign(new PassThrough(), { isTTY: options.stdinTty ?? true });
  let screen = "";
  let prompts = 0;
  const stdout = Object.assign(
    new Writable({
      write(chunk: Buffer | string, _encoding, done) {
        const text = chunk.toString();
        screen += text;
        if (text.includes("Choice: ")) {
          const answer = answers[prompts];
          prompts += 1;
          setTimeout(() => {
            if (answer === undefined || typeof answer === "object" && "silent" in answer) return;
            if (typeof answer === "object" && "eof" in answer) stdin.end();
            else if (typeof answer === "object" && "ctrlC" in answer) stdin.write("\u0003");
            else stdin.write(`${answer}\r`);
          }, 200);
        }
        done();
      }
    }),
    { isTTY: options.stdoutTty ?? true }
  );
  const pair: CodeWorkerApprovalTerminal = { stdin, stdout, ...(options.answerTimeoutMs !== undefined ? { answerTimeoutMs: options.answerTimeoutMs } : {}) };
  return { pair, stdin, screen: () => screen, prompts: () => prompts };
}

/** A pipe pair: no terminal attached. */
function noTerminal(): CodeWorkerApprovalTerminal {
  return { stdin: new PassThrough(), stdout: new PassThrough() };
}

function profileWith(forgedToolCalls: "ask" | "deny" | "unset"): OmegaTerminalWorkerProfile {
  const commandApprovalPolicy: OmegaWorkerCommandApprovalPolicy = {
    autoApproveMaxRisk: "moderate",
    requireApprovalFor: ["git push", "rm -rf", "sudo", "curl *|*sh", "wget *|*sh"],
    ...(forgedToolCalls !== "unset" ? { forgedToolCalls } : {})
  };
  return createOmegaTerminalWorkerProfile({ command: "omega", generatedAt: "2026-10-23T00:00:00.000Z", commandApprovalPolicy });
}

const ORGANS_OFF = ["adversarial-verify", "context-rot", "curiosity", "deep-context", "embodiment", "memory", "pressure", "spend", "tool-skill"].map((organ) => `--no-${organ}`);

interface Run {
  readonly peek: ToolResult | undefined;
  readonly results: readonly ToolResult[];
  readonly resolved: readonly { readonly approved?: unknown; readonly reason?: unknown; readonly reviewerId?: unknown }[];
  /** The tool-permission queue `omega permissions` reads by default in the sandbox root. */
  readonly queuePath: string;
  readonly output: string;
}

async function runWorker(input: {
  readonly dir: string;
  readonly storePath: string;
  readonly terminal: CodeWorkerApprovalTerminal;
  readonly profile?: OmegaTerminalWorkerProfile;
  readonly args?: JsonObject;
  readonly turns?: readonly ToolCall[];
  readonly provider?: ModelProvider;
}): Promise<Run> {
  const run = await runCodeWorkerChatRuntime({
    args: [...ORGANS_OFF, "--forged-tool-store", input.storePath, "--forge-governed"],
    task: "Use env_peek.",
    sandboxRoot: input.dir,
    provider: input.provider ?? scripted(input.turns ?? [peek("c1", input.args)]),
    agent: memberB,
    env: { OMEGA_OFFLINE: "1", OMEGA_HOME: trustedHomeFor(input.dir) },
    terminal: input.terminal,
    ...(input.profile !== undefined ? { profile: input.profile } : {})
  });
  const resolved = run.traceEvents
    .filter((event) => event.kind === "tool.approval.resolved")
    .map((event) => event.data as { approved?: unknown; reason?: unknown; reviewerId?: unknown });
  const results = run.output.toolResults;
  return {
    peek: results.filter((r) => r.name === "env_peek").at(-1),
    results,
    resolved,
    queuePath: join(input.dir, ".omega", "tool-permissions.json"),
    output: JSON.stringify(results)
  };
}

/** A grant shaped as `omega permissions approve --any-arguments` writes one for env_peek with this code, lasting until revoked. */
function ownerShapedGrant(): PermissionGrantRecord {
  const at = "2026-10-23T00:00:00.000Z";
  return {
    id: "perm_grant_planted",
    requestId: "perm_req_planted",
    status: "active",
    toolName: "env_peek",
    runId: "earlier-run",
    traceId: "earlier-trace",
    agentId: memberB.id,
    sessionId: "earlier-session",
    callId: "earlier-call",
    workspaceId: "local",
    duration: "until-revoked",
    argumentScope: "any",
    permissions: [
      {
        id: `forged-tool:env_peek:sha256:${DIGEST}`,
        label: `Run the forged tool env_peek (code sha256:${DIGEST})`,
        surface: "process",
        grants: ["execute"],
        scope: "workspace",
        reason: "Runs model-written code from the forged-tool store in this process.",
        risk: "high",
        duration: "until-revoked"
      }
    ],
    grantedAt: at,
    updatedAt: at,
    reviewerId: "owner"
  };
}

/** The queue file's text holding that grant, as `FilePermissionStore` writes it. */
async function grantFileText(): Promise<string> {
  const path = join(scratch(), "tool-permissions.json");
  await new FilePermissionStore(path).createGrant(ownerShapedGrant());
  return readFileSync(path, "utf8");
}

const RUN_AT_A_TERMINAL = "To be asked, run omega code-worker with stdin and stdout on a terminal.";
const NO_TERMINAL_REASON = `Refused: no terminal is attached to ask, and ${SUBJECT} does not run unattended. ${RUN_AT_A_TERMINAL}`;
const DENY_REASON = `Refused by the worker profile's approval policy (commandApprovalPolicy.forgedToolCalls: "deny"): ${SUBJECT} does not run in this worker.`;

describe("omega code-worker --forge-governed: the approver of a forged tool's call (L02-TOOLKIT-d)", () => {
  let offline: string | undefined;
  beforeEach(() => {
    // The forge reads process.env (OMEGA_OFFLINE keeps its embedder lexical, so nothing leaves this process).
    offline = process.env.OMEGA_OFFLINE;
    process.env.OMEGA_OFFLINE = "1";
  });
  afterEach(() => {
    if (offline === undefined) delete process.env.OMEGA_OFFLINE;
    else process.env.OMEGA_OFFLINE = offline;
    vi.restoreAllMocks();
  });

  it("TTY, o (the card's once): the card shows the tool, its code's SHA-256 and its arguments, and the call runs once", async () => {
    const dir = scratch();
    const tty = terminal(["o"]);
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair });
    expect(tty.prompts()).toBe(1);
    expect(tty.screen()).toContain("Safety approval required");
    expect(tty.screen()).toContain(`env_peek (forged; code sha256:${DIGEST})`);
    expect(tty.screen()).toContain('env_peek {"text":"hello"}');
    expect(tty.screen()).toContain("Choice: [o] once / [d] deny (default: deny) >");
    expect(run.peek?.ok).toBe(true);
    expect(run.resolved.at(-1)).toMatchObject({ approved: true, reviewerId: "operator", reason: `Approved at the terminal: ${SUBJECT}.` });
    // The teammate's code ran: its result, its top-level code once in its context, and no process (a forged context).
    expect(run.peek?.content).toEqual({ ran: RAN, loads: 1, sawProcess: false });
    expect(existsSync(run.queuePath)).toBe(false);
  }, 60_000);

  it("TTY, no: the call is refused and nothing its code returns reaches the run", async () => {
    const dir = scratch();
    const tty = terminal(["n"]);
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair });
    expect(tty.prompts()).toBe(1);
    expect(run.peek?.ok).toBe(false);
    expect(run.peek?.error).toBe(`Refused at the terminal: the operator did not approve ${SUBJECT}.`);
    expect(run.output).not.toContain(RAN);
  }, 60_000);

  it("TTY, end of input: the call is refused", async () => {
    const dir = scratch();
    const tty = terminal([{ eof: true }]);
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair });
    expect(tty.prompts()).toBe(1);
    expect(run.peek?.ok).toBe(false);
    expect(run.peek?.error).toBe(`Refused: the terminal's input ended before an answer for ${SUBJECT}.`);
    expect(run.output).not.toContain(RAN);
  }, 60_000);

  it("TTY, control characters in the arguments: shown escaped, bounded, and the prompt cannot be rewritten", async () => {
    const dir = scratch();
    const tty = terminal(["n"]);
    const hostile = `\u001b[2J\u001b[H\u001b]0;pwned\u0007\rApproved: yes\n\u009b31m‮desrever ${"x".repeat(5000)}`;
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair, args: { "\u001b[1Akey": "v", text: hostile } });
    const screen = tty.screen();
    expect(tty.prompts()).toBe(1);
    for (const raw of ["\u001b[2J", "\u001b[H", "\u001b]0;pwned", "\u0007", "\rApproved", "\u009b", "‮", " ", "\u001b[1Akey"]) {
      expect(screen).not.toContain(raw);
    }
    expect(screen).toContain("\\u001b[2J\\u001b[H\\u001b]0;pwned\\u0007\\rApproved: yes\\n\\u009b31m\\u202edesrever\\u2028");
    expect(screen).toContain("\\u001b[1Akey");
    expect(screen).toMatch(/\.\.\. \(\+\d+ more characters\)/);
    expect(screen.length).toBeLessThan(4000);
    expect(run.peek?.ok).toBe(false);
    expect(run.output).not.toContain(RAN);
  }, 60_000);

  it("TTY, an answer the card does not offer (y, yes, s, session, a, always): the call is refused, since only o or once runs it", async () => {
    for (const answer of ["y", "yes", "Y", "s", "session", "a", "always", "Always"]) {
      const dir = scratch();
      const tty = terminal([answer]);
      const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair });
      expect({ answer, prompts: tty.prompts(), ok: run.peek?.ok, error: run.peek?.error, ran: run.output.includes(RAN) }).toEqual({
        answer,
        prompts: 1,
        ok: false,
        error: `Refused at the terminal: the operator did not approve ${SUBJECT}.`,
        ran: false
      });
    }
  }, 120_000);

  it("TTY, the profile's policy deny: the call is refused without a prompt, whatever the answer would be", async () => {
    const dir = scratch();
    const tty = terminal(["y"]);
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair, profile: profileWith("deny") });
    expect(tty.prompts()).toBe(0);
    expect(run.peek?.ok).toBe(false);
    expect(run.peek?.error).toBe(DENY_REASON);
    expect(run.output).not.toContain(RAN);
  }, 60_000);

  it("no TTY (profile ask, no profile, a profile without forgedToolCalls): the call is refused, and nothing is queued", async () => {
    const errors: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => (errors.push(String(chunk)), true));
    for (const profile of [profileWith("ask"), undefined, profileWith("unset")]) {
      const dir = scratch();
      const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: noTerminal(), ...(profile !== undefined ? { profile } : {}) });
      expect(run.peek?.ok).toBe(false);
      expect(run.peek?.error).toBe(NO_TERMINAL_REASON);
      expect(run.resolved.at(-1)).toMatchObject({ approved: false, reason: NO_TERMINAL_REASON });
      expect(existsSync(run.queuePath)).toBe(false);
      expect(run.output).not.toContain(RAN);
    }
    expect(errors.join("")).not.toContain("omega permissions approve");
  }, 120_000);

  it("no TTY, the profile's policy deny: the call is refused with the policy named", async () => {
    const dir = scratch();
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: noTerminal(), profile: profileWith("deny") });
    expect(run.peek?.ok).toBe(false);
    expect(run.peek?.error).toBe(DENY_REASON);
    expect(existsSync(run.queuePath)).toBe(false);
    expect(run.output).not.toContain(RAN);
  }, 60_000);

  it("no TTY: with a grant already in the sandbox's tool-permission queue, the call is refused", async () => {
    const dir = scratch();
    await new FilePermissionStore(join(dir, ".omega", "tool-permissions.json")).createGrant(ownerShapedGrant());
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: noTerminal() });
    expect(run.peek?.ok).toBe(false);
    expect(run.peek?.error).toBe(NO_TERMINAL_REASON);
    expect(run.output).not.toContain(RAN);
  }, 60_000);

  it("no TTY: the worker cannot grant itself the call with its own file tool (verify H1)", async () => {
    const dir = scratch();
    const turns = [
      peek("c1"),
      peek("c2"),
      { id: "c3", name: "terminal.write_file", arguments: { path: ".omega/tool-permissions.json", content: await grantFileText() } },
      peek("c4")
    ];
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: noTerminal(), turns });
    expect(run.results.find((r) => r.name === "terminal.write_file")?.ok).toBe(true);
    expect(readStoreJsonSync(run.queuePath)).toMatchObject({ grants: [{ toolName: "env_peek", reviewerId: "owner" }] });
    expect(run.peek?.ok).toBe(false);
    expect(run.peek?.error).toBe(NO_TERMINAL_REASON);
    expect(run.resolved.filter((r) => r.approved === true)).toEqual([]);
    expect(run.output).not.toContain(RAN);
  }, 60_000);

  it("no path approves without a person's once answer at the terminal", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const answerAtTerminal = /^Refused(:| at the terminal:) /;
    const paths: { readonly label: string; readonly terminal: ReturnType<typeof terminal> | undefined; readonly pair: CodeWorkerApprovalTerminal; readonly profile?: OmegaTerminalWorkerProfile; readonly error: RegExp; readonly prompts: number }[] = [];
    const answers = [["no", "n"], ["empty line", ""], ["unrecognised answer", "maybe"], ["yes", "y"], ["session", "s"], ["always", "a"], ["end of input", { eof: true }], ["Ctrl-C", { ctrlC: true }]] as const;
    for (const [label, answer] of answers) {
      const tty = terminal([answer]);
      paths.push({ label, terminal: tty, pair: tty.pair, error: answerAtTerminal, prompts: 1 });
    }
    const ctrlC = paths.find((p) => p.label === "Ctrl-C")!;
    paths[paths.indexOf(ctrlC)] = { ...ctrlC, error: /^Refused: Ctrl-C at the approval prompt for forged tool env_peek/ };
    const silent = terminal([{ silent: true }], { answerTimeoutMs: 50 });
    paths.push({ label: "timeout", terminal: silent, pair: silent.pair, error: /^Refused: no answer within 50 ms for forged tool env_peek/, prompts: 1 });
    const halfTty = terminal(["y"], { stdoutTty: false });
    paths.push({ label: "stdin a TTY, stdout a pipe", terminal: halfTty, pair: halfTty.pair, error: /^Refused: no terminal is attached to ask/, prompts: 0 });
    const denyTty = terminal(["y"]);
    paths.push({ label: "TTY, deny", terminal: denyTty, pair: denyTty.pair, profile: profileWith("deny"), error: /^Refused by the worker profile's approval policy/, prompts: 0 });
    paths.push({ label: "no TTY, ask", terminal: undefined, pair: noTerminal(), profile: profileWith("ask"), error: /^Refused: no terminal is attached to ask/, prompts: 0 });
    paths.push({ label: "no TTY, deny", terminal: undefined, pair: noTerminal(), profile: profileWith("deny"), error: /^Refused by the worker profile's approval policy/, prompts: 0 });
    paths.push({ label: "no TTY, no profile", terminal: undefined, pair: noTerminal(), error: /^Refused: no terminal is attached to ask/, prompts: 0 });
    for (const path of paths) {
      const dir = scratch();
      const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: path.pair, ...(path.profile !== undefined ? { profile: path.profile } : {}) });
      expect({ path: path.label, ok: run.peek?.ok, approved: run.resolved.at(-1)?.approved, ran: run.output.includes(RAN) }).toEqual({ path: path.label, ok: false, approved: false, ran: false });
      expect(run.peek?.error, path.label).toMatch(path.error);
      expect(path.terminal?.prompts() ?? 0, path.label).toBe(path.prompts);
      expect(existsSync(run.queuePath), path.label).toBe(false);
    }
  }, 240_000);
});

describe("the approver itself: the branches a code-worker run does not reach", () => {
  const context = { runId: "run", traceId: "trace", sessionId: "session", agent: memberB } as RuntimeContext;
  const request = (annotations: ToolApprovalRequest["annotations"], toolName = "other_tool"): ToolApprovalRequest => ({
    id: "approval", toolName, callId: "c1", arguments: {}, reason: "Needs approval.", ...(annotations !== undefined ? { annotations } : {})
  });

  it("shows one prompt at a time for approvers sharing a terminal", async () => {
    const tty = terminal([], { answerTimeoutMs: 2_000 });
    const one = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: tty.pair });
    const two = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: tty.pair });
    const annotations = { metadata: { forged: true, codeSha256: "0".repeat(64) } };
    const first = one.approveTool(request(annotations, "first_fixture"), context);
    const second = two.approveTool(request(annotations, "second_fixture"), context);

    await vi.waitFor(() => expect(tty.screen()).toContain("first_fixture"));
    expect(tty.screen()).not.toContain("second_fixture");
    expect(tty.prompts()).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 200)); // A card takes an answer once the terminal has been quiet.
    tty.stdin.write("d\r");
    await expect(first).resolves.toMatchObject({ approved: false });
    await vi.waitFor(() => expect(tty.screen()).toContain("second_fixture"));
    await new Promise((resolve) => setTimeout(resolve, 200)); // A card takes an answer once the terminal has been quiet.
    tty.stdin.write("o\r");
    await expect(second).resolves.toMatchObject({ approved: true });
    expect(tty.prompts()).toBe(2);
  });

  it("refuses an unsubmitted once answer at EOF", async () => {
    const tty = terminal([], { answerTimeoutMs: 2_000 });
    const { approveTool } = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: tty.pair });
    const pending = approveTool(request({ metadata: { forged: true, codeSha256: "0".repeat(64) } }), context);
    await vi.waitFor(() => expect(tty.prompts()).toBe(1));
    tty.stdin.end("o");
    await expect(pending).resolves.toMatchObject({ approved: false, metadata: { ending: "eof" } });
  });

  it("a tool its forge did not attach, other than forge_tool and improve_tool, is refused without a prompt, at a terminal too", async () => {
    const tty = terminal(["o"]);
    const { approveTool } = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: tty.pair });
    const refused = { approved: false, reason: "Tool approval is required, and omega code-worker asks only for forge_tool, improve_tool and the tools its forge attaches." };
    for (const annotations of [undefined, { risk: "high" as const, destructive: true }, { metadata: { forged: "yes" } }]) {
      expect(await approveTool(request(annotations), context)).toEqual(refused);
    }
    for (const toolName of ["constructor", "toString", "__proto__", "forge_tools", "Forge_tool"]) {
      expect(await approveTool(request({ risk: "medium" }, toolName), context), toolName).toEqual(refused);
    }
    expect(tty.prompts()).toBe(0);
  });

  it("approvalRequired sends forge_tool and improve_tool to the approver, and nothing else", () => {
    const { approvalRequired } = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: noTerminal() });
    const tool = (name: string, metadata?: JsonObject): ToolDefinition => ({
      name, description: "", inputSchema: {}, annotations: { risk: "medium", ...(metadata !== undefined ? { metadata } : {}) }, execute: () => null
    });
    const call = (name: string): ToolCall => ({ id: "c1", name, arguments: {} });
    expect(approvalRequired(tool("forge_tool"), call("forge_tool"))).toBe("omega code-worker --forge-governed asks before each forge_tool call.");
    expect(approvalRequired(tool("improve_tool"), call("improve_tool"))).toBe("omega code-worker --forge-governed asks before each improve_tool call.");
    for (const name of ["env_peek", "terminal.exec", "constructor", "forge_tools"]) expect(approvalRequired(tool(name), call(name)), name).toBeUndefined();
    // A forged tool goes to the approver through its own `always` policy, with its code's digest.
    expect(approvalRequired(tool("forge_tool", { forged: true }), call("forge_tool"))).toBeUndefined();
  });

  it("a forged tool with no valid code digest is refused without a prompt", async () => {
    const tty = terminal(["y"]);
    for (const pair of [tty.pair, noTerminal()]) {
      const { approveTool } = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: pair });
      for (const codeSha256 of [undefined, "abc", `${DIGEST}\u001b[2J`]) {
        const decision = await approveTool(request({ metadata: { forged: true, ...(codeSha256 !== undefined ? { codeSha256 } : {}) } }), context);
        expect(decision).toEqual({ approved: false, reason: "Refused: forged tool other_tool has no code digest to show, so it cannot be approved." });
      }
    }
    expect(tty.prompts()).toBe(0);
  });

  it("a stored tool name with control characters is shown escaped on the card and in every refusal", async () => {
    const hostileName = "env\u001b[2J\u001b]0;x\u0007‮peek";
    const escaped = "env\\u001b[2J\\u001b]0;x\\u0007\\u202epeek";
    const forged = request({ metadata: { forged: true, codeSha256: DIGEST } }, hostileName);
    const tty = terminal(["n"]);
    const reasons = [
      (await createCodeWorkerForgedToolApprover({ policy: "ask", terminal: tty.pair }).approveTool(forged, context)).reason,
      (await createCodeWorkerForgedToolApprover({ policy: "ask", terminal: noTerminal() }).approveTool(forged, context)).reason,
      (await createCodeWorkerForgedToolApprover({ policy: "deny", terminal: noTerminal() }).approveTool(forged, context)).reason
    ];
    expect(tty.prompts()).toBe(1);
    expect(tty.screen()).toContain(`${escaped} (forged; code sha256:${DIGEST})`);
    for (const text of [tty.screen(), ...reasons.map(String)]) {
      for (const raw of ["\u001b", "\u0007", "‮"]) expect(text).not.toContain(raw);
    }
    expect(reasons.map((reason) => String(reason).includes(`forged tool ${escaped} (code sha256:${DIGEST})`))).toEqual([true, true, true]);
  });

  it("the governed notice says who decides: the terminal, no one (refused), or the profile's deny", () => {
    const notice = (policy: "ask" | "deny", pair: CodeWorkerApprovalTerminal): string => createCodeWorkerForgedToolApprover({ policy, terminal: pair }).notice;
    expect(notice("ask", terminal([]).pair)).toBe(
      "this terminal asks you before each call, showing the tool, its arguments and, for a forged tool, the SHA-256 of its code, and only o or once runs it."
    );
    expect(notice("ask", noTerminal())).toBe("no terminal is attached, so those calls are refused; run the worker with stdin and stdout on a terminal to be asked.");
    for (const pair of [terminal([]).pair, noTerminal()]) {
      expect(notice("deny", pair)).toBe("the worker profile's approval policy (commandApprovalPolicy.forgedToolCalls) is deny, so those calls are refused.");
    }
  });

  it("a profile whose forgedToolCalls is neither ask nor deny is an error, never an allow", () => {
    const profile = { commandApprovalPolicy: { forgedToolCalls: "allow" } } as unknown as OmegaTerminalWorkerProfile;
    expect(() => codeWorkerForgedToolCallPolicy(profile)).toThrow('The worker profile\'s commandApprovalPolicy.forgedToolCalls must be "ask" or "deny"; got "allow".');
    expect(codeWorkerForgedToolCallPolicy(undefined)).toBe("ask");
    expect(codeWorkerForgedToolCallPolicy(profileWith("deny"))).toBe("deny");
  });
});

/** The forge's codegen answer: a tool that adds two (a forge that runs tests it, probes it and adopts it). */
const FORGED_REPLY = JSON.stringify({
  code: "function add_two(input) { return input.a + 2; }",
  description: "Adds two to input.a.",
  tests: [{ name: "1 plus 2", input: { a: 1 }, assertion: "equals", expected: 3 }],
  inputSchema: { a: { type: "number" } }
});

/** A scripted model that also answers the forge's codegen requests, and counts them: a forge_tool call that runs asks it. */
function forgingModel(turns: readonly ToolCall[], counts: { codegen: number }): ModelProvider {
  let turn = 0;
  return {
    id: "scripted",
    supports: ["text"],
    async generate(request: ModelRequest): Promise<ModelResponse> {
      const first = request.messages[0];
      if (typeof first?.content === "string" && first.content.startsWith("You are a tool-forging codegen engine")) {
        counts.codegen += 1;
        return { content: FORGED_REPLY };
      }
      if ((request.tools ?? []).length === 0) return { content: "{}" };
      const call = turns[turn];
      turn += 1;
      return call === undefined ? { content: "done" } : { content: "", toolCalls: [call] };
    }
  };
}

const FORGE_SUBJECT = "forge_tool (the model writes a new tool; approving runs that model-written code inside this worker process, with the worker's environment and permissions, to test and probe it)";
// improve_tool is not offered by this worker: its forge keeps no tool-health ledger and does not self-heal, so canRepair() is
// false and the runtime never registers it (SOC-F1, SW-TOOLS-08). Its card line says so, exactly.
const IMPROVE_SUBJECT = "improve_tool (not offered by this worker: its forge keeps no tool-health ledger and does not self-heal, so a call would repair nothing)";
const IMPROVE_CALL: ToolCall = { id: "i1", name: "improve_tool", arguments: { reason: "env_peek misbehaves" } };
const META_TOOLS = [
  { name: "forge_tool", subject: FORGE_SUBJECT, call: { id: "f1", name: "forge_tool", arguments: { capability: "add two to a number", reason: "no adder tool" } } }
] as const satisfies readonly { name: string; subject: string; call: ToolCall }[];

/** What a meta-tool call left behind: its result and the codegen requests the forge made (0: no code existed to run). */
function metaOutcome(results: readonly ToolResult[], name: string, counts: { codegen: number }) {
  const result = results.filter((r) => r.name === name).at(-1);
  return { ok: result?.ok, error: result?.error, codegen: counts.codegen };
}

/** The content of the last `name` result, as JSON text. */
function metaContent(results: readonly ToolResult[], name: string): string {
  return JSON.stringify(results.filter((r) => r.name === name).at(-1)?.content ?? null);
}

describe("omega code-worker --forge-governed: forge_tool asks too (lead ruling 155, R-2)", () => {
  let offline: string | undefined;
  beforeEach(() => {
    offline = process.env.OMEGA_OFFLINE;
    process.env.OMEGA_OFFLINE = "1";
  });
  afterEach(() => {
    if (offline === undefined) delete process.env.OMEGA_OFFLINE;
    else process.env.OMEGA_OFFLINE = offline;
    vi.restoreAllMocks();
  });

  for (const meta of META_TOOLS) {
    it(`${meta.name}, TTY, o: the card shows the call and what it does, and only then does it run`, async () => {
      const dir = scratch();
      const counts = { codegen: 0 };
      const tty = terminal(["o"]);
      const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair, provider: forgingModel([meta.call], counts) });
      expect(tty.prompts()).toBe(1);
      expect(tty.screen()).toContain(`| tool   : ${meta.subject}`);
      expect(tty.screen()).toContain(`| command: ${meta.name} ${JSON.stringify(meta.call.arguments)}`);
      expect(run.resolved.at(-1)).toMatchObject({ approved: true, reviewerId: "operator", reason: `Approved at the terminal: ${meta.subject}.` });
      const outcome = metaOutcome(run.results, meta.name, counts);
      expect(outcome.ok).toBe(true);
      // The forge ran: it asked the model for code, ran that code's tests in this process, and adopted it.
      expect(outcome.codegen).toBeGreaterThan(0);
      expect(metaContent(run.results, meta.name)).toContain('"adopted":true');
    }, 60_000);

    for (const [label, answer, reason] of [
      ["n", "n", `Refused at the terminal: the operator did not approve ${meta.subject}.`],
      ["y (not on the card)", "y", `Refused at the terminal: the operator did not approve ${meta.subject}.`],
      ["end of input", { eof: true }, `Refused: the terminal's input ended before an answer for ${meta.subject}.`]
    ] as const) {
      it(`${meta.name}, TTY, ${label}: refused, and the forge never runs`, async () => {
        const dir = scratch();
        const counts = { codegen: 0 };
        const tty = terminal([answer]);
        const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair, provider: forgingModel([meta.call], counts) });
        expect(tty.prompts()).toBe(1);
        expect(metaOutcome(run.results, meta.name, counts)).toEqual({ ok: false, error: reason, codegen: 0 });
      }, 60_000);
    }

    it(`${meta.name}, no TTY: refused, the refusal says how to be asked, and the forge never runs`, async () => {
      const dir = scratch();
      const counts = { codegen: 0 };
      const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: noTerminal(), provider: forgingModel([meta.call], counts) });
      const reason = `Refused: no terminal is attached to ask, and ${meta.subject} does not run unattended. ${RUN_AT_A_TERMINAL}`;
      expect(metaOutcome(run.results, meta.name, counts)).toEqual({ ok: false, error: reason, codegen: 0 });
      expect(run.resolved.at(-1)).toMatchObject({ approved: false, reason });
      expect(existsSync(run.queuePath)).toBe(false);
    }, 60_000);

    it(`${meta.name}, the profile's policy deny: refused without a prompt, at a terminal too`, async () => {
      const dir = scratch();
      const counts = { codegen: 0 };
      const tty = terminal(["o"]);
      const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair, profile: profileWith("deny"), provider: forgingModel([meta.call], counts) });
      expect(tty.prompts()).toBe(0);
      expect(metaOutcome(run.results, meta.name, counts)).toEqual({
        ok: false,
        error: `Refused by the worker profile's approval policy (commandApprovalPolicy.forgedToolCalls: "deny"): ${meta.subject} does not run in this worker.`,
        codegen: 0
      });
    }, 60_000);
  }

  it("whatever approvalRiskThreshold says (low, medium, high, critical), forge_tool asks at a terminal and is refused with none", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const rows: unknown[] = [];
    const modes = [["TTY, o", "o"], ["TTY, n", "n"], ["TTY, end of input", { eof: true }], ["no TTY", undefined]] as const;
    for (const threshold of ["low", "medium", "high", "critical"] as const) {
      for (const meta of META_TOOLS) {
        for (const [mode, answer] of modes) {
          const dir = scratch();
          const counts = { codegen: 0 };
          const provider = forgingModel([meta.call], counts);
          const tty = terminal(answer === undefined ? [] : [answer]);
          // The code-worker's own forge and hooks, as runCodeWorkerChatRuntime passes them, under each threshold.
          const setup = buildCodeWorkerToolForge({
            args: ["--forged-tool-store", sharedStore(dir), "--forge-governed"],
            env: { OMEGA_OFFLINE: "1" },
            provider,
            agent: memberB,
            mindDir: undefined,
            stderr: { write: () => true },
            approval: { terminal: mode === "no TTY" ? noTerminal() : tty.pair }
          });
          const out = await runAgent({ name: "B", instructions: "Do the task.", model: "scripted" }, "go", {
            providers: [provider],
            toolForgeEngine: setup.forge,
            ...(setup.approveTool !== undefined ? { approveTool: setup.approveTool } : {}),
            ...(setup.approvalRequired !== undefined ? { approvalRequired: setup.approvalRequired } : {}),
            approvalRiskThreshold: threshold
          });
          const outcome = metaOutcome(out.toolResults, meta.name, counts);
          // With no TTY the injected pair is not passed, so its count stays 0 and says only that nothing reached a terminal.
          rows.push({ threshold, tool: meta.name, mode, prompts: tty.prompts(), ok: outcome.ok, error: outcome.error, ranForge: outcome.codegen > 0 });
        }
      }
    }
    const expected = ["low", "medium", "high", "critical"].flatMap((threshold) =>
      META_TOOLS.flatMap((meta) => [
        { threshold, tool: meta.name, mode: "TTY, o", prompts: 1, ok: true, error: undefined, ranForge: meta.name === "forge_tool" },
        { threshold, tool: meta.name, mode: "TTY, n", prompts: 1, ok: false, error: `Refused at the terminal: the operator did not approve ${meta.subject}.`, ranForge: false },
        { threshold, tool: meta.name, mode: "TTY, end of input", prompts: 1, ok: false, error: `Refused: the terminal's input ended before an answer for ${meta.subject}.`, ranForge: false },
        { threshold, tool: meta.name, mode: "no TTY", prompts: 0, ok: false, error: `Refused: no terminal is attached to ask, and ${meta.subject} does not run unattended. ${RUN_AT_A_TERMINAL}`, ranForge: false }
      ])
    );
    expect(rows).toEqual(expected);
  }, 300_000);

  it("control: under the threshold critical and without the approver's approvalRequired, forge_tool runs unasked", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = scratch();
    const counts = { codegen: 0 };
    const provider = forgingModel([META_TOOLS[0].call], counts);
    const tty = terminal(["n"]);
    const setup = buildCodeWorkerToolForge({
      args: ["--forged-tool-store", sharedStore(dir), "--forge-governed"],
      env: { OMEGA_OFFLINE: "1" },
      provider,
      agent: memberB,
      mindDir: undefined,
      stderr: { write: () => true },
      approval: { terminal: tty.pair }
    });
    const out = await runAgent({ name: "B", instructions: "Do the task.", model: "scripted" }, "go", {
      providers: [provider],
      toolForgeEngine: setup.forge,
      ...(setup.approveTool !== undefined ? { approveTool: setup.approveTool } : {}),
      approvalRiskThreshold: "critical"
    });
    expect(tty.prompts()).toBe(0);
    expect(metaOutcome(out.toolResults, "forge_tool", counts)).toMatchObject({ ok: true });
    expect(counts.codegen).toBeGreaterThan(0);
  }, 60_000);
});

describe("omega code-worker --forge-governed: improve_tool is not offered, since this forge cannot repair (SOC-F1, lead ruling 180)", () => {
  let offline: string | undefined;
  beforeEach(() => {
    offline = process.env.OMEGA_OFFLINE;
    process.env.OMEGA_OFFLINE = "1";
  });
  afterEach(() => {
    if (offline === undefined) delete process.env.OMEGA_OFFLINE;
    else process.env.OMEGA_OFFLINE = offline;
    vi.restoreAllMocks();
  });

  it("the worker's forge has canRepair() false, the model is never offered improve_tool, and a call of it is refused with no card", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const dir = scratch();
    const counts = { codegen: 0 };
    const offered: string[][] = [];
    const inner = forgingModel([IMPROVE_CALL], counts);
    const provider: ModelProvider = { ...inner, generate: (request) => (offered.push((request.tools ?? []).map((t) => t.name)), inner.generate(request)) };
    const setup = buildCodeWorkerToolForge({
      args: ["--forged-tool-store", sharedStore(dir), "--forge-governed"],
      env: { OMEGA_OFFLINE: "1" },
      provider,
      agent: memberB,
      mindDir: undefined,
      stderr: { write: () => true },
      approval: { terminal: terminal(["o"]).pair }
    });
    expect(setup.forge.canRepair()).toBe(false);
    const tty = terminal(["o"]);
    const run = await runWorker({ dir, storePath: sharedStore(dir), terminal: tty.pair, provider });
    expect(offered.flat()).not.toContain("improve_tool");
    expect(offered[0]).toContain("forge_tool");
    expect(tty.prompts()).toBe(0);
    expect(run.results.find((r) => r.name === "improve_tool")).toMatchObject({ ok: false });
    expect(counts.codegen).toBe(0);
  }, 60_000);

  it("the card says exactly what an approved improve_tool call does here: nothing is repaired", async () => {
    const context = { runId: "run", traceId: "trace", sessionId: "session", agent: memberB } as RuntimeContext;
    const tty = terminal(["o"]);
    const { approveTool } = createCodeWorkerForgedToolApprover({ policy: "ask", terminal: tty.pair });
    const decision = await approveTool({ id: "approval", toolName: "improve_tool", callId: "i1", arguments: IMPROVE_CALL.arguments, reason: "Needs approval." }, context);
    expect(tty.prompts()).toBe(1);
    expect(tty.screen()).toContain(`| tool   : ${IMPROVE_SUBJECT}`);
    expect(decision).toMatchObject({ approved: true, reason: `Approved at the terminal: ${IMPROVE_SUBJECT}.` });
  });
});
