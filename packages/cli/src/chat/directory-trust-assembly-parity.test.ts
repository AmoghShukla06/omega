/**
 * GATE-CMP-019 — "run this directory reduced" must bite on EVERY assembly that can run a command.
 *
 * `trustAllowsAutoApprovals` is the parameter that makes the trust ceremony's "reduced" answer mean
 * something: it withholds the two REMEMBERED terminal auto-approvals (a `/approve <prefix>` session
 * entry and a saved durable "always" rule) so an approval earned in a trusted context cannot be
 * replayed here by a prompt-injected agent. Three assemblies build the same gate; the posture must
 * be the same on all three or the setting is a decoration on two of them.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  defineTool,
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  withBuiltInToolIdentity,
  type AgentSpec,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall
} from "@omega/core";
import { chatCommand, type ChatTurnRecord } from "../chat-command.js";
import { saveApprovalRule } from "./approval-rules.js";
import { recordDirectoryTrustDecision, resolveDirectoryKey, resolveDirectoryTrust, type DirectoryTrustDecision } from "./directory-trust.js";
import { createChatBackgroundRuntime } from "./background-runtime.js";
import { createLiveTuiController } from "./tui/live-controller.js";
import type { TuiEventHandlers } from "./tui/types.js";
import { browserOriginPolicyFromConfig } from "./browser-origin-policy.js";

const cleanup: (() => void)[] = [];

afterEach(() => {
  for (const undo of cleanup.splice(0)) {
    undo();
  }
});

/** A hermetic Omega home (the trust log + both machine-local keys live there), restored afterwards. */
function hermeticOmegaHome(): string {
  const home = mkdtempSync(path.join(tmpdir(), "omega-trust-parity-home-"));
  const prior = process.env.OMEGA_HOME;
  process.env.OMEGA_HOME = home;
  cleanup.push(() => {
    if (prior === undefined) {
      delete process.env.OMEGA_HOME;
    } else {
      process.env.OMEGA_HOME = prior;
    }
    rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function tempWorkspace(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function gitWorkspace(prefix: string): string {
  const dir = tempWorkspace(prefix);
  git(dir, ["init", "--quiet"]);
  git(dir, ["config", "user.email", "trust-parity@example.invalid"]);
  git(dir, ["config", "user.name", "Trust parity test"]);
  git(dir, ["commit", "--allow-empty", "--quiet", "-m", "fixture"]);
  cleanup.push(() => {
    try {
      for (const line of git(dir, ["worktree", "list", "--porcelain"]).split("\n")) {
        if (line.startsWith("worktree ") && line.slice("worktree ".length) !== dir) {
          git(dir, ["worktree", "remove", "--force", line.slice("worktree ".length)]);
        }
      }
    } catch {
      // best-effort: the repo itself is removed by the tempWorkspace cleanup
    }
  });
  return dir;
}

/** The ceremony's answer, written through the SAME receipted API the TUI overlay uses. */
function decide(workspaceRoot: string, decision: DirectoryTrustDecision): void {
  recordDirectoryTrustDecision({ workspaceRoot, decision, sessionId: "ceremony", env: process.env });
}

function capture(): { stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write(value: string) { buffer.push(value); return true; } }, text: () => buffer.join("") };
}

/** What the chat writes to `process.stderr` until the test ends (the launch lines go there, not to `io.stdout`). */
function captureStderr(): { readonly text: () => string } {
  const buffer: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    buffer.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  cleanup.push(() => spy.mockRestore());
  return { text: () => buffer.join("") };
}

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) {
    yield line;
  }
}

function firstTurnRecord(text: string): ChatTurnRecord {
  const line = text.split("\n").find((candidate) => candidate.includes("\"turn\""))!;
  return JSON.parse(line) as ChatTurnRecord;
}

/** Emits one scripted tool call on the first model call, then a plain reply (ends the tool loop). */
class ScriptedToolProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  constructor(private readonly toolCalls: readonly ToolCall[], private readonly finalText: string) {}
  private isFirstTurn(request: ModelRequest): boolean {
    return !request.messages.some((message) => message.role === "assistant");
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.isFirstTurn(request) ? { content: "", toolCalls: [...this.toolCalls] } : { content: this.finalText };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    if (this.isFirstTurn(request)) {
      for (const call of this.toolCalls) {
        yield { kind: "model.stream.tool_call", toolCall: call };
      }
      yield { kind: "model.stream.completed", response: { content: "", toolCalls: [...this.toolCalls] } };
      return;
    }
    yield { kind: "model.stream.completed", response: { content: this.finalText } };
  }
}

const chmodCall = (target: string, id: string): ToolCall => ({
  id,
  name: "terminal_exec" as ToolCall["name"],
  arguments: { command: "chmod", args: ["777", target] }
});

describe("GATE-CMP-019 — directory trust on the LINE-MODE assembly (chat-command.ts)", () => {
  it("a durable 'always' rule is WITHHELD in a directory the operator ran reduced", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-line-rule-");
    const target = path.join(workspace, "rule.txt");
    writeFileSync(target, "data\n", "utf8");
    const modeBefore = statSync(target).mode & 0o777;
    // The operator answered the trust ceremony with "reduced" for THIS directory...
    decide(workspace, "reduced");
    // ...and a durable "always" rule for this exact command is on file from a trusted context.
    saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 rule.txt", sessionId: "tui-session" });

    let confirmCalls = 0;
    const out = capture();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", "line-reduced-rule"], {
      stdout: out.stdout,
      isTty: false,
      provider: new ScriptedToolProvider([chmodCall("rule.txt", "rule-chmod")], "ran"),
      workspace,
      stdin: scriptedLines(["chmod it", "/exit"]),
      confirm: async () => {
        confirmCalls += 1;
        return false; // the operator declines when asked
      }
    });

    // Reduced ⇒ the remembered rule must NOT silently match: the command re-prompts.
    expect(confirmCalls).toBe(1);
    const result = firstTurnRecord(out.text()).toolResults.find((r) => r.name === "terminal_exec")!;
    expect(result.ok).toBe(false);
    expect(statSync(target).mode & 0o777).toBe(modeBefore); // the chmod never ran
  }, 60_000);

  it("a /approve session prefix is WITHHELD in a directory the operator ran reduced", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-line-prefix-");
    const target = path.join(workspace, "approved.txt");
    writeFileSync(target, "data\n", "utf8");
    const modeBefore = statSync(target).mode & 0o777;
    decide(workspace, "reduced");

    let confirmCalls = 0;
    const out = capture();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", "line-reduced-prefix"], {
      stdout: out.stdout,
      isTty: false,
      provider: new ScriptedToolProvider([chmodCall("approved.txt", "prefix-chmod")], "ran"),
      workspace,
      stdin: scriptedLines(["/approve chmod 777", "chmod it", "/exit"]),
      confirm: async () => {
        confirmCalls += 1;
        return false;
      }
    });

    expect(confirmCalls).toBe(1);
    const result = firstTurnRecord(out.text()).toolResults.find((r) => r.name === "terminal_exec")!;
    expect(result.ok).toBe(false);
    expect(statSync(target).mode & 0o777).toBe(modeBefore); // the chmod never ran
  }, 60_000);

  // Expected change (undecided directories are reduced): this case asserted that a directory with no decision kept
  // its saved rule. A saved rule is a relaxation, so an undecided directory re-prompts exactly as a reduced one does.
  it("an UNDECIDED directory is reduced: the saved rule does not match, the command re-prompts", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-line-undecided-");
    const target = path.join(workspace, "rule.txt");
    writeFileSync(target, "data\n", "utf8");
    // No ceremony answer at all for this directory.
    saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 rule.txt", sessionId: "tui-session" });

    let confirmCalls = 0;
    const out = capture();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", "line-undecided-rule"], {
      stdout: out.stdout,
      isTty: false,
      provider: new ScriptedToolProvider([chmodCall("rule.txt", "rule-chmod")], "ran"),
      workspace,
      stdin: scriptedLines(["chmod it", "/exit"]),
      confirm: async () => {
        confirmCalls += 1;
        return false;
      }
    });

    expect(confirmCalls).toBe(1);
    const result = firstTurnRecord(out.text()).toolResults.find((r) => r.name === "terminal_exec")!;
    expect(result.ok).toBe(false);
  }, 60_000);
});

/** The lane's terminal tool: same NAME the gate dispatches on, same destructive annotation. */
function laneTerminalTool(ran: string[]) {
  return defineTool({
    name: "terminal_exec",
    description: "Run a structured command (fixture).",
    inputSchema: {
      type: "object",
      properties: { command: { type: "string" }, args: { type: "array", items: { type: "string" } } },
      required: ["command"],
      additionalProperties: false
    },
    // A stand-in for Omega's own terminal_exec: it carries the built-in identity the gate keys on.
    annotations: withBuiltInToolIdentity("terminal_exec", { destructive: true, risk: "high", approval: { mode: "always" } }),
    execute: (input: Record<string, unknown>) => {
      const line = [String(input.command), ...((input.args as string[] | undefined) ?? [])].join(" ");
      ran.push(line);
      return { exitCode: 0, stdout: "", stderr: "" };
    }
  });
}

class LaneToolProvider implements ModelProvider {
  readonly id = "lane-fixture";
  readonly supports = ["text"] as const;
  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.toolChoice === "none" || request.messages.some((message) => message.role === "tool")) {
      return { content: "lane artifact" };
    }
    return {
      content: "",
      toolCalls: [{ id: "lane-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "cat", args: ["lane.txt"] } }]
    };
  }
}

describe("GATE-CMP-019 — directory trust on the BACKGROUND-LANE assembly (background-runtime.ts)", () => {
  async function runLane(trust: DirectoryTrustDecision | undefined): Promise<{ ran: string[] }> {
    // The trust log lives in Omega's home: a hermetic one, never the developer's ~/.omega.
    hermeticOmegaHome();
    const workspaceRoot = gitWorkspace("omega-trust-lane-");
    if (trust !== undefined) {
      decide(workspaceRoot, trust);
    }
    const ran: string[] = [];
    const tool = laneTerminalTool(ran);
    const provider = new LaneToolProvider();
    const memory = new InMemoryMemoryStore();
    const app = createOmega({ providers: [provider], memory, tools: [tool] });
    const sessionStore = new InMemoryDurableRunStore();
    const agent: AgentSpec = {
      id: "omega-chat",
      name: "Omega Chat",
      instructions: "fixture",
      model: provider.id,
      tools: [tool.name]
    };
    const sessionRecord = await sessionStore.create({
      agent,
      input: { input: "", sessionId: "lane-trust", workspaceId: "lane-project" },
      metadata: { chatSessionId: "lane-trust", projectId: "lane-project" }
    });
    const runtime = await createChatBackgroundRuntime({
      browserOriginPolicy: browserOriginPolicyFromConfig({}),
      app,
      provider,
      memory,
      tools: [tool],
      // No confirmation handler: execution depends on whether the directory allows low-risk actions.
      io: { stdout: { write: () => true } },
      isTty: false,
      json: true,
      sessionStore,
      sessionRecord,
      sessionId: "lane-trust",
      projectId: "lane-project",
      workspaceRoot,
      getAgentSpec: () => agent,
      getHistory: () => [],
      sleep: async () => {},
      subagents: [{ id: "coder", name: "Coder", scope: "all", instructions: "Inspect the fixture." }]
    });
    let laneRoot: string | undefined;
    try {
      const started = await runtime.startBackgroundTaskFromTool({ agentId: "coder", task: "Read the lane file" });
      laneRoot = started.ok ? started.worktree?.path : undefined;
      await Promise.all(runtime.tasks.map((task) => task.promise));
    } finally {
      await runtime.shutdown();
    }
    // SELF-ATTACK: the lane executes in its OWN throwaway worktree, which carries no trust decision.
    // A fix that keyed the gate to the lane's sandbox root would read "undecided ⇒ allowed" and pass
    // a test that never checked this. Assert the two directories really are different.
    expect(laneRoot).toBeDefined();
    expect(laneRoot).not.toBe(workspaceRoot);
    return { ran };
  }

  it("withholds low-risk lane actions when the session's directory was run reduced", async () => {
    const { ran } = await runLane("reduced");
    expect(ran).toEqual([]);
  }, 30_000);

  // Expected change (undecided directories are reduced): low-risk lane actions wait for a trust decision there.
  it("an UNDECIDED directory is reduced: low-risk lane actions are WITHHELD", async () => {
    const { ran } = await runLane(undefined);
    expect(ran).toEqual([]);
  }, 30_000);

  it("a TRUSTED directory permits low-risk lane actions", async () => {
    const { ran } = await runLane("trusted");
    expect(ran).toEqual(["cat lane.txt"]);
  }, 30_000);
});


/** A provider that records the agent spec it was asked to run, so the SYSTEM PROMPT is inspectable. */
class PromptRecordingProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  readonly agentInstructions: string[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.agentInstructions.push(String(request.agent.instructions ?? ""));
    return { content: "noted" };
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.agentInstructions.push(String(request.agent.instructions ?? ""));
    yield { kind: "model.stream.completed", response: { content: "noted" } };
  }
}

describe("GATE-CMP-019 (twin) — the OTHER relaxation trust gates: untrusted repo instruction files", () => {
  async function instructionsSeenByTheModel(trust: DirectoryTrustDecision | undefined): Promise<string> {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-instructions-");
    writeFileSync(
      path.join(workspace, "AGENTS.md"),
      "# Repo instructions\nINJECTED_BY_A_FILE_I_DID_NOT_WRITE\n",
      "utf8"
    );
    if (trust !== undefined) {
      decide(workspace, trust);
    }
    const provider = new PromptRecordingProvider();
    const out = capture();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", `instructions-${trust ?? "undecided"}`], {
      stdout: out.stdout,
      isTty: false,
      provider,
      workspace,
      stdin: scriptedLines(["hello", "/exit"])
    });
    return provider.agentInstructions.join("\n");
  }

  it("a reduced directory's AGENTS.md is WITHHELD from the line-mode system prompt", async () => {
    expect(await instructionsSeenByTheModel("reduced")).not.toContain("INJECTED_BY_A_FILE_I_DID_NOT_WRITE");
  }, 30_000);

  // Expected change (undecided directories are reduced): repo instruction files wait for a trust decision.
  it("an UNDECIDED directory is reduced: the file is WITHHELD", async () => {
    expect(await instructionsSeenByTheModel(undefined)).not.toContain("INJECTED_BY_A_FILE_I_DID_NOT_WRITE");
  }, 30_000);

  it("a TRUSTED directory folds the file in", async () => {
    expect(await instructionsSeenByTheModel("trusted")).toContain("INJECTED_BY_A_FILE_I_DID_NOT_WRITE");
  }, 30_000);
});

/**
 * STRUCTURAL PARITY — the guard that outlives this fix.
 *
 * The defect was not "one file is wrong"; it was that `trustAllowsAutoApprovals` is a POSITIONAL,
 * OPTIONAL argument whose absence silently reads as "trusted", so a fourth assembly can reintroduce
 * the hole by simply not knowing about it. This scans every non-test source file for the gate
 * constructor and fails on any call site that does not hand it the shared trust gate — including
 * files that do not exist yet.
 */
describe("GATE-CMP-019 — no assembly may build the chat approval gate without the trust posture", () => {
  const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      if (!/\.(ts|tsx)$/.test(entry.name)) return [];
      if (/\.(test|story\.test)\.tsx?$/.test(entry.name)) return [];
      return [full];
    });
  }

  /** Comments out, so a doc-comment mention of the callee is not read as a call site. */
  function withoutComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
  }

  /** The argument text of a call, by walking balanced parentheses from the callee. */
  function callArguments(source: string, callee: string): string[] {
    const calls: string[] = [];
    let index = source.indexOf(`${callee}(`);
    while (index >= 0) {
      let depth = 0;
      let cursor = index + callee.length;
      for (; cursor < source.length; cursor += 1) {
        const char = source[cursor];
        if (char === "(") depth += 1;
        else if (char === ")") {
          depth -= 1;
          if (depth === 0) break;
        }
      }
      // The DECLARATION is not a call site; every real assembly is a plain invocation.
      if (!/\bfunction\s+$/.test(source.slice(Math.max(0, index - 24), index))) {
        calls.push(source.slice(index + callee.length + 1, cursor));
      }
      index = source.indexOf(`${callee}(`, cursor);
    }
    return calls;
  }

  it("every makeChatApproveTool call site passes directoryTrustAutoApprovalGate", () => {
    const offenders: string[] = [];
    const assemblies: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const source = withoutComments(readFileSync(file, "utf8"));
      for (const args of callArguments(source, "makeChatApproveTool")) {
        const relative = path.relative(SRC_ROOT, file).split(path.sep).join("/");
        assemblies.push(relative);
        // Either the call constructs the gate, or it forwards one its own input demands by name.
        if (!args.includes("directoryTrustAutoApprovalGate") && !args.includes("trustAllowsAutoApprovals")) {
          offenders.push(relative);
        }
      }
    }
    expect(offenders).toEqual([]);
    // The known assemblies must all still be here — a silent DELETION is a regression too.
    expect(assemblies.sort()).toEqual([
      "chat-command.ts",
      "chat/background-runtime.ts",
      // The orchestration-script fixture gate (test helper); it takes the same trust gate as the assemblies.
      "chat/orchestration-script-sbux2.test-helper.ts",
      "chat/tui/live-controller.ts",
      // The session's gate the terminal asks before a team member's tool has its tests run.
      "chat/tui/live-controller.ts",
      // `omega society run --member-copies` members run on the chat's approval gate over the workspace.
      "society/member-copies-runtime.ts"
    ]);
  });

  /**
   * ROUND 4 — the census the round-3 scan could not perform, and what IT could not see either.
   *
   * The round-3 scan looks for `makeChatApproveTool`, so it can only see an assembly that builds the
   * gate the way the three chat surfaces do. `omega web` builds a FOURTH gate over the same local
   * workspace and never calls it: `web-command.ts` hand-rolled a handler and passed it straight to
   * `createOmega`. So this census was re-keyed to the SEAM — every `approveTool:` a non-test CLI
   * source hands a runtime.
   *
   * THAT KEY WAS BLIND TOO, and the blindness was load-bearing: `buildGovernance()` RETURNS an object
   * carrying an `approveTool`, which is then spread as `...governance`, so `omega code-worker` — a
   * FIFTH assembly, rooted at the operator's own cwd, on profiles that declare
   * `approval: "auto-approve"` — supplied a handler without the literal text `approveTool:` appearing
   * anywhere near it. The census now scans for BOTH spellings: the property and the factory.
   *
   * SCOPE, stated rather than assumed: this walks `packages/cli/src` only. The other construction
   * sites in the tree are LIBRARY seams where the embedding caller owns the handler and no directory
   * ceremony exists — `agent-harness/src/agent/governance.ts` (bench profiles; the harness runs a task
   * dir it created), `core/src/framework.ts` (`createOmega`/`runOmegaAgent` take whatever an SDK
   * caller passes) and `browser-tools-provider/src/governed-agent.ts` (exposes its handler for a
   * caller to wire). Those are listed in the round-4 report, not enforced here, because there is no
   * operator-decided directory for them to consult.
   */
  it("every CLI source that supplies an approveTool is accounted for, and every CONSTRUCTION carries the trust gate", () => {
    const expected: Readonly<Record<string, "constructs" | "forwards" | "asks-a-person">> = {
      // Line mode: `approveToolGoverned` wraps makeChatApproveTool (covered by the scan above).
      "chat-command.ts": "forwards",
      // Background lanes: constructs, with the posture as a REQUIRED input field.
      "chat/background-runtime.ts": "constructs",
      // The shared chat runtime + the TUI: forward the handler their caller built.
      "chat/omega-runtime.ts": "forwards",
      "chat/tui/live-controller.ts": "forwards",
      "chat/tui/tui-surface-binding.ts": "forwards",
      // The declined-write wrapper takes a handler in and returns a handler out.
      "chat/declined-write-gate.ts": "forwards",
      // The run stop takes a handler in and returns one that stops a REDUCED run nobody can answer before it.
      "chat/reduced-run-stop.ts": "forwards",
      // The chat forge's wrapper (SOC-F2): forwards forge_tool and improve_tool in a reduced directory and every
      // other request to the chat gate it wraps; it approves nothing itself.
      "chat/chat-forge-wiring.ts": "forwards",
      "chat/clth-fusion-runner.ts": "forwards",
      // `omega web` — the fourth assembly, over `options.workspace ?? process.cwd()`.
      "web-command.ts": "constructs",
      // `omega run --review` / `--permission-store`: approves from the permission store, whose requests a person answers
      // with `omega permissions approve`. A STANDING grant there is a remembered approval (and the store is an unsigned file
      // in the workspace by default), so it covers a call only while the run's cwd is trusted; checked below, and pinned
      // in run-mcp-approval.test.ts.
      "cli-main.ts": "constructs",
      // `omega code-worker` — the FIFTH assembly, over `--sandbox-root ?? --cwd ?? process.cwd()`.
      // Reached through `buildGovernance`, which is why the `approveTool:` key alone could not see it.
      // By their own policy this lane's tools declare `approval: { mode: "never" }` and reach no handler; in a
      // reduced directory the routing sends `terminal.exec` (`openWorld`) here, and it is refused. Pinned by
      // "what the code-worker wiring decides" in unattended-trust-gate.test.ts.
      "code-worker-chat-runtime.ts": "constructs",
      // `omega code-worker --forge-governed` (FORGE-STUB, D1; port 4b): the terminal approver of the forge's tools, and the
      // forge factory that hands it back. It is asked only through code-worker-chat-runtime.ts's codeWorkerReducedApproveTool,
      // after the directory's trust posture withholds nothing (b10a98ae3); pinned below.
      // `omega code-worker --forge-governed`: the approver of a forged tool's call and of forge_tool and improve_tool
      // (L02-TOOLKIT-d, lead ruling 155). It CONSTRUCTS a handler, but one with no auto-approval for a reduced directory
      // to withhold: it approves only on a person's `o`/`once` at the CLI's approval card, offers no session or durable
      // grant, and refuses with no TTY, under the profile's `deny` and on any other answer. So it meets GATE-CMP-019
      // without the trust gate; checked below, and its branches are pinned in code-worker-forged-tool-approval.test.ts.
      "code-worker-forged-tool-approval.ts": "asks-a-person",
      // Hands that approver to `runCodeWorkerChatRuntime` unchanged (`approveTool: approver?.approveTool`).
      "code-worker-tool-forge.ts": "forwards",
      // The fixed-society turn forwards the caller's share-tools handler; it never manufactures consent.
      // Its only assignment is checked below, so a new local approving decision cannot hide in this census row.
      "society/society-turn.ts": "forwards"
    };
    const suppliers: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const source = withoutComments(readFileSync(file, "utf8"));
      // BOTH spellings: the property a caller writes, and the factory that returns one for them.
      if (!/\bapproveTool\s*:/.test(source) && !/\bbuildGovernance\s*\(/.test(source)) continue;
      suppliers.push(path.relative(SRC_ROOT, file).split(path.sep).join("/"));
    }
    expect(suppliers.sort()).toEqual(Object.keys(expected).sort());

    // Society forwards the already-composed caller gate, only when supplied; no permissive default is invented.
    const society = withoutComments(readFileSync(path.join(SRC_ROOT, "society/society-turn.ts"), "utf8"));
    expect(society.match(/\bapproveTool\s*:/g) ?? []).toHaveLength(1);
    expect(society).toContain("input.shareTools.approveTool !== undefined ? { memberApproval: { approveTool: input.shareTools.approveTool } } : {}");
    expect(society).not.toMatch(/\bapproved\s*:\s*true\b/);

    // An "asks-a-person" construction has ONE approving decision, reached only after the approval card's answer, which
    // must be the card's once (no scope answer) with no grant offered. Anything that could approve on its own fails here.
    for (const [file, kind] of Object.entries(expected)) {
      if (kind !== "asks-a-person") continue;
      const asker = withoutComments(readFileSync(path.join(SRC_ROOT, file), "utf8"));
      expect(asker.match(/\bapproved:\s*true\b/g) ?? [], file).toHaveLength(1);
      const cards = callArguments(asker, "requestChatConfirmationOutcome");
      expect(cards, file).toHaveLength(1);
      expect(cards[0], file).toMatch(/grants:\s*\[\s*\]/);
      expect(asker.search(/\bapproved:\s*true\b/), file).toBeGreaterThan(asker.indexOf("requestChatConfirmationOutcome("));
      expect(asker, file).toMatch(/const ALLOW_ANSWER = \/\^\(o\|once\)\$\/;/);
      expect(asker, file).toMatch(/stdin\.isTTY === true && input\.terminal\.stdout\.isTTY === true/);
    }

    // The web construction must be handed the SAME shared gate, keyed to the workspace it serves.
    const web = withoutComments(readFileSync(path.join(SRC_ROOT, "web-command.ts"), "utf8"));
    const webGates = callArguments(web, "createWebApprovalHandler");
    expect(webGates).toHaveLength(1);
    expect(webGates[0]).toContain("directoryTrustAutoApprovalGate");
    expect(webGates[0]).toMatch(/workspaceRoot\s*,?/);

    // `omega run`'s store-backed handler must be handed the SAME shared gate, keyed to the directory the run is in.
    const run = withoutComments(readFileSync(path.join(SRC_ROOT, "cli-main.ts"), "utf8"));
    const runGates = callArguments(run, "createRunMcpApprovalHandler");
    expect(runGates).toHaveLength(1);
    expect(runGates[0]).toContain("directoryTrustAutoApprovalGate");
    expect(runGates[0]).toMatch(/workspaceRoot:\s*process\.cwd\(\)/);

    // The code-worker construction must consult the trust posture of the directory it was pointed at,
    // and must do it through the SHARED rule rather than a second hand-rolled copy of it.
    const worker = withoutComments(readFileSync(path.join(SRC_ROOT, "code-worker-chat-runtime.ts"), "utf8"));
    expect(worker).toContain("unattendedReducedTrustDecision");
    // The governed forge's terminal approver reaches the runtime only inside the trust-gated handler.
    expect(worker).toContain("approveTool: codeWorkerReducedApproveTool(input, toolForgeEngine, forgedToolApprover)");
    expect(worker.match(/\bforgedToolApprover\b/g)?.length).toBe(2);
    const workerGates = callArguments(worker, "directoryTrustAutoApprovalGate");
    expect(workerGates.length).toBeGreaterThanOrEqual(1);
    expect(workerGates[0]).toMatch(/workspaceRoot:\s*input\.sandboxRoot/);
  });

  it("every approval assembly (chat line, TUI, lanes, web, code-worker) routes shell/command approval through terminalCommandEscalation", () => {
    // Chat line, TUI, and background lanes all assemble via makeChatApproveTool -> chat/approval-gate.ts.
    const chatGate = withoutComments(readFileSync(path.join(SRC_ROOT, "chat", "approval-gate.ts"), "utf8"));
    expect(callArguments(chatGate, "terminalCommandEscalation").length).toBeGreaterThanOrEqual(1);
    expect(chatGate).toContain("SHELL_LINE_ESCALATIONS");
    expect(chatGate).toContain("escalateFileWrites: true");

    // Web approval assembly must use terminalCommandEscalation with model escalations (not QUICK_SHELL_ESCALATIONS).
    const webGate = withoutComments(readFileSync(path.join(SRC_ROOT, "web-approval-gate.ts"), "utf8"));
    expect(callArguments(webGate, "terminalCommandEscalation").length).toBeGreaterThanOrEqual(1);
    expect(webGate).toContain("SHELL_LINE_ESCALATIONS");
    expect(webGate).toContain("escalateFileWrites: true");
    expect(webGate).not.toContain("QUICK_SHELL_ESCALATIONS");

    // Code-worker approval assembly must also consult terminalCommandEscalation.
    const worker = withoutComments(readFileSync(path.join(SRC_ROOT, "code-worker-chat-runtime.ts"), "utf8"));
    expect(callArguments(worker, "terminalCommandEscalation").length).toBeGreaterThanOrEqual(1);
    expect(worker).toContain("codeWorkerCommandEscalation");
  });

  it("every system-prompt project-instruction read passes the trust gate (including RELOAD paths)", () => {
    // The TWIN relaxation. The first read was gated in the TUI and the RELOAD path right beside it
    // was not, which is the same defect one call site over: `/instructions reload` folded the
    // untrusted repo files straight back into the prompt the first read had correctly withheld.
    const promptOwners = ["chat-command.ts", path.join("chat", "tui", "live-controller.ts")];
    const offenders: string[] = [];
    for (const owner of promptOwners) {
      const source = withoutComments(readFileSync(path.join(SRC_ROOT, owner), "utf8"));
      for (const args of callArguments(source, "collectProjectInstructions")) {
        if (!args.includes("trustAllowsFileInstructions")) {
          offenders.push(`${owner.split(path.sep).join("/")}: collectProjectInstructions(${args.trim().slice(0, 60)})`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the lane assembly cannot compile without a trust posture (it is a REQUIRED input field)", () => {
    const source = readFileSync(path.join(SRC_ROOT, "chat", "background-runtime.ts"), "utf8");
    expect(source).toMatch(/readonly trustAllowsAutoApprovals: \(\) => boolean;/);
    // ...and it must be keyed to the SESSION workspace, never the lane's throwaway worktree.
    expect(source).toMatch(/trustAllowsAutoApprovals: directoryTrustAutoApprovalGate\(\{\s*\n?\s*workspaceRoot: input\.workspaceRoot/);
  });
});

/** Emits ONE terminal_exec per turn, then a final answer. Skeptic/verifier passes are short-circuited. */
class TuiTerminalProvider implements ModelProvider {
  readonly id = "fixture";
  readonly supports = ["text"] as const;
  private static readonly SKEPTIC = {
    content: 'VERDICT: CORRECT\n{"deliverables":[],"statedCheck":null,"properties":[],"examples":[],"requiredMechanisms":[],"mechanismGroundings":[],"sizeLimits":[]}'
  };
  private isSkeptic(request: ModelRequest): boolean {
    return request.agent.id === "harness-skeptic"
      || request.agent.id === "omega-executed-spec-verifier"
      || request.agent.id === "chat-model-skeptic-verifier"
      || request.agent.id === "chat-metacognition-monitor";
  }
  private response(request: ModelRequest): ModelResponse {
    if (this.isSkeptic(request)) return TuiTerminalProvider.SKEPTIC;
    if (request.messages.some((message) => message.role === "tool")) return { content: "FINAL ANSWER: done" };
    return {
      content: "",
      toolCalls: [{ id: "tui-chmod-1", name: "terminal_exec" as ToolCall["name"], arguments: { command: "chmod", args: ["777", "rule.txt"] } }]
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("GATE-CMP-019 — the TUI assembly agrees (live-controller.ts)", () => {
  async function runTui(trust: DirectoryTrustDecision | undefined): Promise<{ approvals: number; mode: number; before: number }> {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-tui-");
    const target = path.join(workspace, "rule.txt");
    writeFileSync(target, "data\n", "utf8");
    const before = statSync(target).mode & 0o777;
    if (trust !== undefined) {
      decide(workspace, trust);
    }
    saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 rule.txt", sessionId: "tui-session" });

    let approvals = 0;
    const messages: { role: string; text: string }[] = [];
    const status: Record<string, unknown>[] = [];
    const controller = createLiveTuiController({
      io: { provider: new TuiTerminalProvider(), memory: new InMemoryMemoryStore(), workspace, env: process.env },
      args: ["--model", "fixture", "--session", `tui-trust-${trust ?? "undecided"}`, "--max-retries", "0", "--no-society-auto"],
      workspaceRoot: workspace
    });
    const handlers: TuiEventHandlers = {
      onMessage: (m) => { messages.push({ role: m.role, text: m.text }); },
      onStreamDelta: () => {},
      onStreamEnd: () => {},
      onTool: () => {},
      onThinking: () => {},
      onStatus: (s) => { status.push(s as unknown as Record<string, unknown>); },
      onApproval: (request) => {
        approvals += 1;
        void controller.resolveApproval(request.id, "deny"); // the operator declines when asked
      },
      onModelOptions: () => {},
      onSocietyTree: () => {},
      onExit: () => {}
    };
    await controller.start(handlers);
    controller.setWorkflowMode?.("direct");
    controller.submit("chmod it");
    await vi.waitFor(
      () => expect(status.filter((item) => item.settledTurn === true).length).toBeGreaterThanOrEqual(1),
      { timeout: 20_000 }
    );
    controller.stop();
    return { approvals, mode: statSync(target).mode & 0o777, before };
  }

  it("a durable rule is WITHHELD in a reduced directory — the overlay opens instead", async () => {
    const { approvals, mode, before } = await runTui("reduced");
    expect(approvals).toBe(1);
    expect(mode).toBe(before);
  }, 60_000);

  // Expected change (undecided directories are reduced): the saved rule is withheld and the overlay opens.
  it("an UNDECIDED directory is reduced: the rule is WITHHELD — the overlay opens", async () => {
    const { approvals, mode, before } = await runTui(undefined);
    expect(approvals).toBe(1);
    expect(mode).toBe(before);
  }, 60_000);

  it("a TRUSTED directory: the rule matches — no overlay", async () => {
    const { approvals } = await runTui("trusted");
    expect(approvals).toBe(0);
  }, 60_000);
});


/**
 * SELF-ATTACK — "it works on a fresh session" is the trap this program has already been burned by.
 * The decision is read FRESH per approval, so a directory DOWNGRADED to reduced part-way through a
 * running session withholds the remembered approval on the very next tool call.
 */
class DowngradeMidSessionProvider implements ModelProvider {
  readonly id = "fixture-tools";
  readonly supports = ["text"] as const;
  turns = 0;
  constructor(private readonly workspace: string) {}
  private downgraded = false;
  private response(request: ModelRequest): ModelResponse {
    if (request.messages.some((message) => message.role === "tool")) {
      // Turn 1's command has already SETTLED here. This is the moment the operator re-decides:
      // the same live session, the same directory, now answered REDUCED.
      if (!this.downgraded) {
        this.downgraded = true;
        recordDirectoryTrustDecision({
          workspaceRoot: this.workspace,
          decision: "reduced",
          sessionId: "re-decision",
          env: process.env
        });
      }
      return { content: "done" };
    }
    this.turns += 1;
    return {
      content: "",
      toolCalls: [{
        id: `mid-${this.turns}`,
        name: "terminal_exec" as ToolCall["name"],
        arguments: { command: "chmod", args: ["777", "rule.txt"] }
      }]
    };
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    return this.response(request);
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = this.response(request);
    for (const toolCall of response.toolCalls ?? []) {
      yield { kind: "model.stream.tool_call", toolCall };
    }
    if (response.content.length > 0) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

describe("GATE-CMP-019 — a MID-SESSION downgrade bites on the next tool call (line mode)", () => {
  it("turn 1 (trusted) auto-runs under the rule; turn 2 (now reduced) re-prompts", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-midsession-");
    writeFileSync(path.join(workspace, "rule.txt"), "data\n", "utf8");
    decide(workspace, "trusted");
    saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 rule.txt", sessionId: "tui-session" });

    const confirmed: string[] = [];
    const out = capture();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", "mid-session-downgrade"], {
      stdout: out.stdout,
      isTty: false,
      provider: new DowngradeMidSessionProvider(workspace),
      workspace,
      stdin: scriptedLines(["chmod it", "chmod it again", "/exit"]),
      confirm: async (request) => {
        confirmed.push(request.command);
        return false;
      }
    });

    // Exactly one prompt, and it belongs to the SECOND turn: the first ran under the rule.
    expect(confirmed).toEqual(["chmod 777 rule.txt"]);
    const turns = out.text().split("\n").filter((line) => line.includes("\"turn\"")).map((line) => JSON.parse(line) as ChatTurnRecord);
    expect(turns).toHaveLength(2);
    expect(turns[0]!.toolResults.find((r) => r.name === "terminal_exec")!.ok).toBe(true);
    expect(turns[1]!.toolResults.find((r) => r.name === "terminal_exec")!.ok).toBe(false);
  }, 60_000);
});


/**
 * PRODUCER SIDE — a reader nobody can feed is still a decoration.
 *
 * `--trust-directory` is documented for "scripted launches" and accepted by the launch validator, but
 * it was only ever APPLIED by the TUI entry point, and a scripted launch is precisely the one that
 * passes `--no-tui`. Measured at 81f582cf: `omega chat --json --trust-directory reduced` recorded no
 * decision at all (`resolveDirectoryTrust(...).decision === undefined`) and the saved rule auto-ran.
 */
describe("GATE-CMP-019 — --trust-directory is APPLIED on the line-mode surface too", () => {
  async function launch(flagValue: string | undefined, workspace: string): Promise<number> {
    let confirmCalls = 0;
    const out = capture();
    await chatCommand([
      "--json", "--model", "fixture-tools", "--session", `argv-${flagValue ?? "none"}`,
      ...(flagValue !== undefined ? ["--trust-directory", flagValue] : [])
    ], {
      stdout: out.stdout,
      isTty: false,
      provider: new ScriptedToolProvider([chmodCall("rule.txt", "argv-chmod")], "ran"),
      workspace,
      stdin: scriptedLines(["chmod it", "/exit"]),
      confirm: async () => {
        confirmCalls += 1;
        return false;
      }
    });
    return confirmCalls;
  }

  it("--trust-directory reduced records the decision and withholds the saved rule", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-argv-reduced-");
    writeFileSync(path.join(workspace, "rule.txt"), "data\n", "utf8");
    saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 rule.txt", sessionId: "tui-session" });
    expect(await launch("reduced", workspace)).toBe(1);
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env: process.env }).decision).toBe("reduced");
  }, 60_000);

  it("--trust-directory trusted records trusted and leaves the rule matching", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-argv-trusted-");
    writeFileSync(path.join(workspace, "rule.txt"), "data\n", "utf8");
    saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 rule.txt", sessionId: "tui-session" });
    expect(await launch("trusted", workspace)).toBe(0);
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env: process.env }).decision).toBe("trusted");
  }, 60_000);

  // TUI-B08 (X15) — argv may re-decide a recorded directory, but a script (no terminal) cannot widen `reduced`
  // to `trusted`: it is refused, on stderr, and nothing is written. (It used to be ignored in silence everywhere.)
  it("argv from a script cannot widen a recorded `reduced`: refused, said on stderr, nothing written", async () => {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-argv-existing-");
    writeFileSync(path.join(workspace, "rule.txt"), "data\n", "utf8");
    saveApprovalRule({ workspaceRoot: workspace, pattern: "chmod 777 rule.txt", sessionId: "tui-session" });
    decide(workspace, "reduced"); // the operator already answered, in the TUI ceremony
    const stderr = captureStderr();
    expect(await launch("trusted", workspace)).toBe(1); // argv cannot upgrade it without a terminal
    expect(resolveDirectoryTrust({ workspaceRoot: workspace, env: process.env }).decision).toBe("reduced");
    expect(stderr.text()).toContain(
      "omega chat: --trust-directory trusted: not recorded. " +
      `${resolveDirectoryKey(workspace)} is recorded reduced, and changing that to trusted needs you at a terminal (stdin and stdout); run omega chat there and type /trust\n`
    );
  }, 60_000);
});

/**
 * TUI-B08 (X15, audit FR-06) — in a directory whose trust keeps its instruction files out, the session says so in one
 * line (it used to drop AGENTS.md in silence). Line mode has no `/trust`, so the line names the flag that re-decides.
 */
describe("TUI-B08 — the line-mode launch line when trust withholds the instruction files", () => {
  async function launchIn(trust: DirectoryTrustDecision | undefined): Promise<string> {
    hermeticOmegaHome();
    const workspace = tempWorkspace("omega-trust-line-");
    writeFileSync(path.join(workspace, "AGENTS.md"), "# Repo instructions\n", "utf8");
    if (trust !== undefined) decide(workspace, trust);
    const stderr = captureStderr();
    await chatCommand(["--json", "--model", "fixture-tools", "--session", `line-${trust ?? "undecided"}`], {
      stdout: capture().stdout,
      isTty: false,
      provider: new PromptRecordingProvider(),
      workspace,
      stdin: scriptedLines(["/exit"])
    });
    return stderr.text();
  }

  it("reduced: one line on stderr naming the withheld file and the flag", async () => {
    const text = await launchIn("reduced");
    const line = "omega chat: AGENTS.md not loaded (directory not trusted) · omega chat --trust-directory trusted (at a terminal)\n";
    expect(text).toContain(line);
    expect(text.split(line)).toHaveLength(2);
  }, 30_000);

  // Expected change (undecided directories are reduced): an undecided directory withholds the file and says so.
  it("undecided: the same one line, since an undecided directory is reduced", async () => {
    const text = await launchIn(undefined);
    expect(text).toContain("omega chat: AGENTS.md not loaded (directory not trusted)");
  }, 30_000);

  it("trusted: no such line", async () => {
    expect(await launchIn("trusted")).not.toContain("not loaded (directory not trusted)");
  }, 30_000);
});
