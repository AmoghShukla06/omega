import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createOmegaTerminalWorkerProfile } from "@omega/code-worker-adapter";
import {
  createTerminalBenchOfficialVerifierIsolation,
  createTerminalBenchOfficialHarborRuntimeCapability,
  terminalBenchOfficialVerifierIsolationKwargs,
  type TerminalBenchOfficialHarborRuntimeCapability
} from "@omega/bench";
import type {
  AgentSpec,
  ModelProvider,
  ModelRequest,
  ModelResponse,
  Sandbox,
  SandboxCommandResult,
  SandboxRunCommand,
  ToolResult
} from "@omega/core";
import {
  FAILURE_LESSON_IMPORTANCE,
  NoopSandbox,
  OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
  SandboxExecutedVerificationInconclusiveError,
  failureMemoryFromToolResult
} from "@omega/core";
import {
  ALPHA_PARITY_COMPLETION_INSTRUCTIONS,
  assertAlphaParityOfficialGraderHandoff
} from "@omega/agent-harness/agent";
import {
  CodeWorkerChatRuntimeError,
  DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY,
  codeWorkerChatRuntimeRunInput,
  codeWorkerChatSandboxPolicy,
  codeWorkerChatToolRegistry,
  codeWorkerTerminalToolOptions,
  resolveCodeWorkerChatRuntimeLimits,
  runCodeWorkerChatRuntime
} from "./code-worker-chat-runtime.js";
import { buildEmbodimentProfile } from "./code-worker-embodiment.js";
import { codeWorkerProviderFromArgs } from "./code-worker-provider-setup.js";
import {
  isTrustedTuiReleaseRuntimeObservation,
  isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff
} from "./chat/tui/release-runtime-observation.js";

describe("code-worker chat runtime setup", () => {
  it("keeps normal runs capped and enables unbounded execution only for the exact release gate", () => {
    expect(resolveCodeWorkerChatRuntimeLimits({ args: [], env: {} })).toEqual({
      maxTurns: 1_000,
      unboundedTurns: false,
      releaseGate: false,
      providerOperationDeadline: "300000ms",
      terminalToolTimeoutMs: 60_000,
      progressWatchdog: "none",
      continuationCap: "none"
    });
    expect(resolveCodeWorkerChatRuntimeLimits({
      args: [],
      env: {
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0"
      }
    })).toEqual({
      maxTurns: 1_000,
      unboundedTurns: false,
      releaseGate: false,
      providerOperationDeadline: "300000ms",
      terminalToolTimeoutMs: 60_000,
      progressWatchdog: "none",
      continuationCap: "none"
    });
    expect(resolveCodeWorkerChatRuntimeLimits({
      args: [],
      env: {
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0"
      }
    })).toEqual({
      unboundedTurns: true,
      releaseGate: true,
      providerOperationDeadline: "none",
      terminalToolTimeoutMs: 0,
      progressWatchdog: "none",
      continuationCap: "none"
    });
    expect(() => resolveCodeWorkerChatRuntimeLimits({
      args: ["--max-turns", "200"],
      env: {
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0"
      }
    })).toThrow("prohibits --max-turns");
    expect(() => resolveCodeWorkerChatRuntimeLimits({
      args: [],
      env: { TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1" }
    })).toThrow("requires OMEGA_TB_LLM_CALL_TIMEOUT_MS=0");
  });

  it("caps ordinary runs and rejects caller-injected release authority before dispatch", async () => {
    const normalProvider = new MoreThanNormalTurnsProvider();
    const normal = await runCodeWorkerChatRuntime({
      args: ["--minimal", "--max-turns", "16"],
      task: "Keep making the requested tool calls.",
      sandboxRoot: "/tmp/omega-code-worker-turn-limit",
      provider: normalProvider,
      agent: agent(normalProvider.id, ["terminal.write_file"]),
      env: {}
    });
    expect(normalProvider.calls).toBe(17);
    expect(normalProvider.finalizationRequests).toBe(1);
    expect(normal.runtimeLimits).toMatchObject({ maxTurns: 16, unboundedTurns: false });

    // Without --max-turns the 1,000-turn default lets the same run finish on its own.
    const defaultProvider = new MoreThanNormalTurnsProvider();
    const defaulted = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Keep making the requested tool calls.",
      sandboxRoot: "/tmp/omega-code-worker-turn-limit",
      provider: defaultProvider,
      agent: agent(defaultProvider.id, ["terminal.write_file"]),
      env: {}
    });
    expect(defaultProvider.finalizationRequests).toBe(0);
    expect(defaulted.runtimeLimits).toMatchObject({ maxTurns: 1_000, unboundedTurns: false });

    const releaseProvider = new MoreThanNormalTurnsProvider();
    await expect(runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Keep making the requested tool calls.",
      sandboxRoot: "/tmp/omega-code-worker-turn-limit",
      provider: releaseProvider,
      agent: agent(releaseProvider.id, ["terminal.write_file"]),
      env: {
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0"
      }
    })).rejects.toThrow("release authority must come from the host process environment");
    expect(releaseProvider.calls).toBe(0);
  });

  it.each([
    ["retryable:false", { retryable: false }],
    ["replaySafe:false", { replaySafe: false }],
    ["AbortError", { name: "AbortError" }],
    ["post-request phase", { phase: "response" }]
  ] as const)("never retries a transient 503 with an absolute %s veto", async (_label, veto) => {
    let calls = 0;
    const provider: ModelProvider = {
      id: "retry-veto-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        calls += 1;
        const error = Object.assign(new Error("provider returned 503"), {
          status: 503,
          replaySafe: true,
          phase: "request",
          ...veto
        });
        throw error;
      }
    };

    await expect(runCodeWorkerChatRuntime({
      args: ["--minimal", "--model-retries", "1"],
      task: "Return one answer.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, [])
    })).rejects.toThrow("503");

    expect(calls).toBe(1);
  });

  it("parses terminal tool runtime limits", () => {
    expect(codeWorkerTerminalToolOptions([
      "--max-stdout-chars",
      "1000",
      "--max-stderr-chars",
      "500",
      "--tool-timeout-ms",
      "2500"
    ])).toEqual({
      maxStdoutChars: 1000,
      maxStderrChars: 500,
      defaultTimeoutMs: 2500
    });
    expect(() => codeWorkerTerminalToolOptions(["--max-stdout-chars", "bad"])).toThrow("Expected numeric value");
    expect(codeWorkerTerminalToolOptions(["--tool-timeout-ms", "2147483647"]).defaultTimeoutMs).toBe(2_147_483_647);
    expect(() => codeWorkerTerminalToolOptions(["--tool-timeout-ms", "2147483648"])).toThrow(
      "no greater than 2147483647"
    );
    expect(() => codeWorkerTerminalToolOptions(["--tool-timeout-ms", "0"])).toThrow("positive safe integer");
    expect(codeWorkerTerminalToolOptions([])).toMatchObject({ defaultTimeoutMs: 60_000 });
  });

  it("rejects caller-injected release authority before an injected local sandbox can dispatch", async () => {
    const provider = new LongTerminalCommandProvider();
    const seenTimeouts: number[] = [];
    const sandbox = {
      mode: "local" as const,
      async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
        seenTimeouts.push(command.timeoutMs ?? -1);
        return { exitCode: 0, stdout: "completed", stderr: "", timedOut: false };
      }
    } as unknown as Sandbox;
    await expect(runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Run the long command.",
      sandboxRoot: "/tmp/omega-code-worker-no-tool-deadline",
      provider,
      agent: agent(provider.id, ["terminal.exec"]),
      sandboxFactory: () => sandbox,
      env: {
        TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
        OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
        OMEGA_TB_MAX_TURNS: "unbounded",
        OMEGA_TB_TOOL_TIMEOUT_MS: "0"
      }
    })).rejects.toThrow("release authority must come from the host process environment");
    expect(provider.calls).toBe(0);
    expect(seenTimeouts).toEqual([]);
    expect(() => codeWorkerTerminalToolOptions(["--tool-timeout-ms", "60001"], {
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
      OMEGA_TB_MAX_TURNS: "unbounded",
      OMEGA_TB_TOOL_TIMEOUT_MS: "0"
    })).toThrow("prohibits --tool-timeout-ms");
  });

  it("exposes the release no-deadline setting only as policy before verified Docker dispatch", () => {
    const releaseEnv = {
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
      OMEGA_TB_MAX_TURNS: "unbounded",
      OMEGA_TB_TOOL_TIMEOUT_MS: "0"
    };
    expect(codeWorkerTerminalToolOptions([], releaseEnv)).toMatchObject({ defaultTimeoutMs: 0 });
  });

  it("rejects zero, negative, malformed, and one-sided custom paid pricing before runtime dispatch", async () => {
    const base = {
      task: "Do not dispatch.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: new CapturingProvider(),
      agent: agent("provider-1", [])
    };
    await expect(runCodeWorkerChatRuntime({
      ...base,
      args: ["--spend-max-usd", "1", "--spend-input-per-million-usd", "0", "--spend-output-per-million-usd", "1"]
    })).rejects.toThrow("positive numeric value");
    await expect(runCodeWorkerChatRuntime({
      ...base,
      args: ["--spend-max-usd", "1", "--spend-input-per-million-usd", "-1", "--spend-output-per-million-usd", "1"]
    })).rejects.toThrow("positive numeric value");
    await expect(runCodeWorkerChatRuntime({
      ...base,
      args: ["--spend-max-usd", "1", "--spend-input-per-million-usd", "nope", "--spend-output-per-million-usd", "1"]
    })).rejects.toThrow("Expected numeric value");
    await expect(runCodeWorkerChatRuntime({
      ...base,
      args: ["--spend-max-usd", "1", "--spend-input-per-million-usd", "1"]
    })).rejects.toThrow("requires both");
  });

  it("uses one hard ledger for the main call and default skeptic verifier", async () => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "cli-hard-free",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async (request) => {
        requests.push(request);
        return { content: "terminal answer", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } };
      }
    };
    const result = await runCodeWorkerChatRuntime({
      args: ["--spend-max-tokens", "11", "--no-model-retry", "--no-memory", "--no-forage"],
      task: "answer once",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, [])
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(6);
    expect(result.output.usage).toMatchObject({ inputTokens: 5, outputTokens: 1, totalTokens: 6, costUsd: 0 });
    expect(result.traceEvents.some((event) => event.kind === "model.spend_budget.blocked")).toBe(true);
  });

  it("honors the hard token ceiling in the `=` encoding too (GATE-CMP-018 residual)", async () => {
    // The control above uses `--spend-max-tokens 11` and blocks. Measured at the shipped pin, the
    // SAME ceiling written `--spend-max-tokens=11` built no ledger at all: no block event, and the
    // run continued unbounded through the adversarial-verify loop. Every spend flag resolved through
    // `valueAfter` -> `args.indexOf(flag)`, an exact-token match blind to `=`. The chat surface
    // refuses this family and points the operator HERE, so this encoding was the silent hole beside
    // the door round 3 locked.
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "cli-hard-free-equals",
      supports: ["text"],
      billing: "free",
      honorsMaxOutputTokens: true,
      hardBudget: { estimateInputTokens: () => 5 },
      generate: async (request) => {
        requests.push(request);
        return { content: "terminal answer", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } };
      }
    };
    const result = await runCodeWorkerChatRuntime({
      args: ["--spend-max-tokens=11", "--no-model-retry", "--no-memory", "--no-forage"],
      task: "answer once",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, [])
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(6);
    expect(result.traceEvents.some((event) => event.kind === "model.spend_budget.blocked")).toBe(true);
  });

  it("refuses a malformed `=` spend value loudly instead of running without a ceiling", async () => {
    // The repair must never convert one silent drop into another: a value the numeric check cannot
    // read has to stop the run, exactly as the bare-token form already does.
    const base = {
      task: "Do not dispatch.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: new CapturingProvider(),
      agent: agent("provider-1", [])
    };
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-usd=5=6"] }))
      .rejects.toThrow("Expected numeric value");
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-usd="] }))
      .rejects.toThrow("Expected a value for --spend-max-usd");
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-usd=1", "--spend-warn=false"] }))
      .rejects.toThrow("switch and takes no value");
    await expect(runCodeWorkerChatRuntime({
      ...base,
      args: ["--spend-max-usd=1", "--spend-input-per-million-usd=1"]
    })).rejects.toThrow("requires both");
  });

  it("refuses a bare spend flag whose value was eaten, instead of the default 4M warn policy", async () => {
    // GATE-CMP-018 round 5 — the neighbour of the `=` repair above, in the encoding the product
    // documents. Measured on this runtime at round 4's tip, free provider, 11-token ceiling:
    //
    //     --spend-max-tokens 11             -> 1 call,  model.spend_budget.blocked
    //     --spend-max-tokens <next flag>    -> 6 calls, spend trace events []
    //     --spend-max-tokens ""             -> 6 calls, spend trace events []
    //     --spend-max-tokens (last token)   -> 6 calls, spend trace events []
    //     --spend-max-usd=                  -> 0 calls, refused out loud
    //
    // All three silent shapes are one operator accident — an unset `$CAP`, quoted or not, or a
    // truncated command line. `valueAfter` returns undefined for each, `codeWorkerSpendBudget` falls
    // through to `{ maxRunTokens: 4_000_000, mode: "warn" }` — byte-identical to typing no spend flag
    // at all — and warn mode builds no pre-inference ledger, so the BLOCKING cap that was typed
    // enforced nothing and said nothing.
    const base = {
      task: "Do not dispatch.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: new CapturingProvider(),
      agent: agent("provider-1", [])
    };
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-usd", "--no-memory", "--no-forage"] }))
      .rejects.toThrow("Expected a value for --spend-max-usd");
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-tokens", "", "--no-memory"] }))
      .rejects.toThrow("Expected a value for --spend-max-tokens");
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--no-memory", "--spend-max-tokens"] }))
      .rejects.toThrow("Expected a value for --spend-max-tokens");
    // The whole family, not the three names in the row: a ceiling flag whose value was eaten used to
    // resolve to the very default it was written to replace.
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-default-ceiling", "--no-memory"] }))
      .rejects.toThrow("Expected a value for --spend-default-ceiling");
    // And the well-formed bare pair is untouched: this is a refusal of missing values, not of the
    // encoding. (The blocking control lives in "uses one hard ledger for the main call…" above.)
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-usd", "5", "--spend-input-per-million-usd", "1"] }))
      .rejects.toThrow("requires both");
  });

  it("refuses a --spend-* flag this runtime cannot read, instead of configuring nothing", async () => {
    // GATE-CMP-018 round 7 — the residual round 6 left open. Rounds 4 and 5 made both ENCODINGS of a
    // declared member loud; a member that is not declared at all stayed silent, because the set the
    // normalizer accepted (a `--spend-` prefix match) and the set this runtime read (six string
    // literals in `codeWorkerSpendBudget`) were two enumerations with a gap between them. Measured on
    // THIS runtime at round 6's tip, free provider, 11-token ceiling:
    //
    //     --spend-max-tokens 11    -> 1 call,  model.spend_budget.blocked   (the cap fired)
    //     --spend-max-tokenss 11   -> 6 calls, empty spend trace, no error  (a typo)
    //     --spend-max-usdd 5       -> 6 calls, empty spend trace, no error
    //     --spend-maxusd 5         -> 6 calls, empty spend trace, no error
    //     --spend-max-requests 3   -> 6 calls, empty spend trace, no error  (added, never wired)
    //     --spend-ceiling-usd 5    -> 6 calls, empty spend trace, no error  (a name nobody listed)
    //     --spend- 5 / --spend-=5  -> 6 calls, empty spend trace, no error  (the degenerate name the
    //                                 normalizer passed on "for the caller's unknown-flag handling",
    //                                 which `code-worker-command.ts` does not have)
    //     no spend flag at all     -> 6 calls, empty spend trace            (the same run, exactly)
    //
    // An operator who caps a hard ceiling and misspells it is in the worst of both worlds: they
    // believe they are capped, and they are running the unbounded default. All of these now refuse
    // BEFORE any inference — the assertion below is on calls, not only on the message.
    const provider = new CapturingProvider();
    const base = {
      task: "Do not dispatch.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent("provider-1", [])
    };
    // Three names invented for this test, in no declaration and no defect row, and deliberately NOT
    // near-typos of a real member: the rule is default-deny over the family namespace, not a longer
    // list and not an edit-distance suggester.
    // A name the CLI does not declare is not shown, whatever ends it: the refusal gives its position (args[0] is argument
    // 2, after the subcommand), and text glued to a declared name is named by that name (lead rulings 244 and 273).
    const notShown = "omega code-worker does not honor an unrecognised option (argument 2): ";
    for (const invented of ["--spend-ceiling-usd", "--spend-limit", "--spend-per-day-usd"]) {
      await expect(runCodeWorkerChatRuntime({ ...base, args: [invented, "5"] }))
        .rejects.toThrow(notShown);
      await expect(runCodeWorkerChatRuntime({ ...base, args: [`${invented}=5`] }))
        .rejects.toThrow(notShown);
    }
    // The typo and the never-wired member the residual named, and the degenerate name.
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-usdd", "5"] }))
      .rejects.toThrow("does not honor --spend-max-usd with text glued to it (not shown): ");
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-max-requests", "3"] }))
      .rejects.toThrow(notShown);
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-", "5"] }))
      .rejects.toThrow(notShown);
    // Refused BEFORE inference, which is the whole difference from the measured behaviour above.
    expect(provider.requests).toHaveLength(0);
    // And the refusal names the family, so the operator can pick the right flag.
    await expect(runCodeWorkerChatRuntime({ ...base, args: ["--spend-limit=5"] }))
      .rejects.toThrow("--spend-max-usd");
  });

  it("builds runtime run input with mailbox session, workspace, profile, and metadata", () => {
    const profile = createOmegaTerminalWorkerProfile({
      profileId: "profile-1",
      command: "omega-code-worker",
      args: ["chat"]
    });

    expect(codeWorkerChatRuntimeRunInput([
      "--workspace-id",
      "workspace-1",
      "--metadata-json",
      "{\"lane\":\"patch\",\"priority\":2}"
    ], {
      task: "Implement a runtime helper.",
      sandboxRoot: "/tmp/omega-workspace",
      profile,
      mailboxBridgeRunSessionId: "mailbox-runtime-session"
    })).toEqual({
      input: "Implement a runtime helper.",
      sessionId: "mailbox-runtime-session",
      workspaceId: "workspace-1",
      metadata: {
        surface: "omega-code-worker-chat",
        sandboxRoot: "/tmp/omega-workspace",
        terminalWorkerProfileId: "profile-1",
        lane: "patch",
        priority: 2
      }
    });
  });

  it("refuses a requires_approval command itself: its unattended approval gate is never asked about one", async () => {
    // A sandbox without a commandApprover would put the command to the runtime's approveTool, which an
    // auto-approve profile answers yes; the worker attests requireApprovalFor as refusals, so it refuses here.
    const policy = codeWorkerChatSandboxPolicy({ args: [], sandboxRoot: "/tmp/omega-workspace" });
    expect(typeof policy.commandApprover).toBe("function");
    // Core calls the approver with (approval, context); the inferred CLI type takes none, so call it the way core does.
    const approver = policy.commandApprover as (...args: readonly unknown[]) => boolean | Promise<boolean>;
    expect(await approver({} as never, { command: "git push origin main" })).toBe(false);
  });

  it("keeps command approval policy in sandbox setup unless explicitly disabled", () => {
    const withApproval = codeWorkerChatSandboxPolicy({
      args: ["--inherit-env"],
      sandboxRoot: "/tmp/omega-workspace"
    });
    expect(withApproval).toMatchObject({
      mode: "local",
      root: "/tmp/omega-workspace",
      inheritEnv: true,
      commandApproval: DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY
    });

    expect(codeWorkerChatSandboxPolicy({
      args: ["--no-command-approval"],
      sandboxRoot: "/tmp/omega-workspace"
    })).toEqual({
      mode: "local",
      root: "/tmp/omega-workspace",
      confineShell: "auto", // `--confine-shell`, default `auto` (audit L05-F18)
      inheritEnv: false,
      unattended: true, // nobody approves its commands one by one
      // Every command it runs carries Omega's tool-call marker; `omega permissions trust-directory` refuses under it.
      env: { OMEGA_TOOL_CALL: "omega code-worker" }
    });
  });

  it("registers the supervisor tool when a mailbox bridge is prepared", () => {
    const registry = codeWorkerChatToolRegistry({
      args: [],
      task: "Ask when blocked.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: new CapturingProvider(),
      agent: agent("provider-1", ["terminal.write_file", "code_worker.ask_supervisor"]),
      preparedMailboxBridge: {
        transport: "file",
        session: { id: "mailbox-session" },
        taskDelivery: { id: "task-delivery" },
        worker: { id: "omega-code-worker", kind: "agent", agentId: "omega-code-worker" },
        main: { id: "agent:main", kind: "agent", agentId: "main" },
        threadId: "thread-1",
        deliveryRefs: [],
        supervisorTurns: []
      } as never
    });

    expect(registry.get("terminal.write_file")).toBeDefined();
    expect(registry.get("code_worker.ask_supervisor")).toBeDefined();
  });

  it("runs OmegaRuntime with terminal tools through an injected sandbox", async () => {
    const sandbox = new MemorySandbox();
    const provider = new CapturingProvider();
    const abortController = new AbortController();
    const result = await runCodeWorkerChatRuntime({
      args: ["--workspace-id", "workspace-1", "--metadata-json", "{\"source\":\"test\"}"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, ["terminal.write_file"]),
      signal: abortController.signal,
      sandboxFactory: () => sandbox
    });

    expect(provider.toolNames).toContain("terminal.write_file");
    expect(provider.lastSignal).toBe(abortController.signal);
    expect(provider.skepticCalls).toBe(1);
    expect(result.output).toMatchObject({
      agentId: "omega-code-worker",
      sessionId: expect.any(String),
      content: "Created runtime-evidence.txt."
    });
    expect(result.output.toolResults).toEqual([
      expect.objectContaining({
        name: "terminal.write_file",
        ok: true
      })
    ]);
    expect(result.traceEvents.length).toBeGreaterThan(0);
    expect(sandbox.files.get("runtime-evidence.txt")).toBe("task:Write the runtime evidence file.");
  });

  it("runs the alpha profile with a static composition reference but no fabricated run receipt", async () => {
    const firstProvider = new CapturingProvider();
    const first = await runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: firstProvider,
      agent: agent(firstProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox(),
      sandboxKind: "local"
    });
    const secondProvider = new CapturingProvider();
    const second = await runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: secondProvider,
      agent: agent(secondProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox(),
      sandboxKind: "local"
    });

    expect(first.agentTaskResult).toBeUndefined();
    expect(first.alphaParityCompositionReference).toEqual(second.alphaParityCompositionReference);
    expect(first.alphaParityCompositionReference).toMatchObject({
      protocol: "omega-alpha-runtime-composition-reference/v1",
      profileId: "alpha-parity-v1",
      compositionFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const rootInstructions = firstProvider.requests
      .filter((request) => request.agent.id === "omega-code-worker")
      .map((request) => request.agent.instructions);
    expect(rootInstructions).not.toHaveLength(0);
    expect(rootInstructions.every((instructions) => instructions.includes(ALPHA_PARITY_COMPLETION_INSTRUCTIONS))).toBe(true);
    expect(rootInstructions.every(
      (instructions) => instructions.split(ALPHA_PARITY_COMPLETION_INSTRUCTIONS).length === 2
    )).toBe(true);
    expect(first.traceEvents.map((event) => event.kind)).toContain("context.assembled");
    expect(firstProvider.toolNames).toContain("terminal.write_file");
    expect(firstProvider.extractionCalls).toBe(1);
    expect(secondProvider.extractionCalls).toBe(1);
    expect(firstProvider.skepticCalls).toBe(0);
    expect(secondProvider.skepticCalls).toBe(0);
  });

  it("fails closed when terminal-bench alpha parity lacks a disposable verifier attempt", async () => {
    const provider = new CapturingProvider();
    let failure: unknown;
    try {
      await runCodeWorkerChatRuntime({
        args: ["--alpha-parity"],
        task: "Return one answer.",
        sandboxRoot: "/tmp",
        provider,
        agent: agent(provider.id, []),
        sandboxFactory: () => new NoopSandbox(),
        sandboxKind: "local"
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(CodeWorkerChatRuntimeError);
    const runtimeFailure = failure as CodeWorkerChatRuntimeError;
    expect(runtimeFailure.message).toContain("executed specification verification was unavailable");
    expect(provider.extractionCalls).toBe(0);
    expect(runtimeFailure.traceEvents.some((event) => event.kind === "model.adversarial_verify.accepted")).toBe(false);
    expect(runtimeFailure.traceEvents.map((event) => event.kind)).toContain("model.adversarial_verify.exhausted");
    expect(runtimeFailure.traceEvents.filter(
      (event) => event.kind === "run.finished" || event.kind === "run.failed"
    ).map((event) => event.kind)).toEqual(["run.failed"]);
    expect(runtimeFailure.agentTaskResult).toBeUndefined();
  });

  it("defers only a typed source-dependency abstention in a named official alpha container trial", async () => {
    const provider = new CapturingProvider();
    const result = await runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Configure the requested system service.",
      sandboxRoot: "/tmp",
      provider,
      agent: agent(provider.id, []),
      sandboxFactory: () => new SourceDependencyInconclusiveSandbox(),
      sandboxKind: "container",
      officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
      env: {
        OMEGA_TB_OFFICIAL_RUN: "1",
        OMEGA_TB_HARBOR_TRIAL_NAME: "official-alpha-trial"
      }
    });

    expect(result.output.content).toBe("Created runtime-evidence.txt.");
    expect(result.output.metadata?.adversarialVerification).toEqual({
      status: "deferred_to_official_grader",
      authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
      executedVerificationStatus: "not-run",
      capability: "isolated_source_dependencies"
    });
    expect(provider.extractionCalls).toBe(1);
    expect(result.traceEvents.find(
      (event) => event.kind === "model.adversarial_verify.deferred_to_official_grader"
    )?.data).toMatchObject({
      authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
      executedVerificationStatus: "not-run",
      unavailableCapability: "isolated_source_dependencies"
    });
  });

  it("rejects official grader authority outside the named official alpha container boundary", async () => {
    const provider = new CapturingProvider();
    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Do not dispatch.",
      sandboxRoot: "/tmp",
      provider,
      agent: agent(provider.id, []),
      sandboxFactory: () => new SourceDependencyInconclusiveSandbox(),
      sandboxKind: "local",
      officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
      env: {
        OMEGA_TB_OFFICIAL_RUN: "1",
        OMEGA_TB_HARBOR_TRIAL_NAME: "official-alpha-trial"
      }
    })).rejects.toThrow("requires an official alpha run bound to a named Harbor trial");
    expect(provider.requests).toHaveLength(0);
  });

  it("refuses to attest an opaque injected alpha sandbox without its selected kind", async () => {
    await expect(runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: new CapturingProvider(),
      agent: agent("provider-1", ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    })).rejects.toThrow("requires an explicit normalized sandboxKind");
  });

  it("refutes a behaviorally correct artifact missing an explicit source directive, then accepts it after repair", async () => {
    const provider = new StructuralAuditProvider();
    const sandbox = new StructuralAuditSandbox();
    const result = await runCodeWorkerChatRuntime({
      args: ["--alpha-parity"],
      task: "Create /app/runner.sh. It must contain the explicit source directive `set -eu`. When run, it must print `ready`. Verify with `sh /app/runner.sh | grep -Fx ready`.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, ["terminal.write_file"]),
      sandboxFactory: () => sandbox,
      sandboxKind: "local"
    });

    expect(result.traceEvents.map((event) => event.kind)).toContain("model.adversarial_verify.refuted");
    expect(provider.extractionCalls).toBe(1);
    expect(provider.repairs).toBe(1);
    expect(sandbox.auditedKinds).toEqual(expect.arrayContaining(["source_text", "runs"]));
    expect(sandbox.files.get("/app/runner.sh")).toContain("set -eu");
    expect(result.output.content).toBe("The script now has the required directive and behavior.");
  });

  it("propagates abort signals through the runtime model request", async () => {
    const provider = new AbortAwareProvider();
    const abortController = new AbortController();
    setTimeout(() => abortController.abort(new Error("bridge attempt timeout")), 10);

    await expect(runCodeWorkerChatRuntime({
      args: [],
      task: "Wait until aborted.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, []),
      signal: abortController.signal
    })).rejects.toThrow("bridge attempt timeout");

    expect(provider.signalSeen).toBe(true);
  });

  it("--deep-context wires the brain-inspired context manager into the runtime", async () => {
    // ON: the flag constructs a RuntimeContextManager → the runtime emits per-turn context events.
    const onProvider = new CapturingProvider();
    const on = await runCodeWorkerChatRuntime({
      args: ["--deep-context"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: onProvider,
      agent: agent(onProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    const onKinds = on.traceEvents.map((e) => e.kind);
    expect(onKinds).toContain("context.assembled");
    expect(onKinds).toContain("context.reviewed");

    // OFF (--minimal): organs are now ON by default, so --minimal is the opt-out that yields the bare
    // runtime ⇒ no context manager ⇒ none of those events fire.
    const offProvider = new CapturingProvider();
    const off = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: offProvider,
      agent: agent(offProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    const offKinds = off.traceEvents.map((e) => e.kind);
    expect(offKinds).not.toContain("context.assembled");
    expect(offKinds).not.toContain("context.reviewed");
  });

  it("--deep-ports: the lane's FOK monitor runs only on trouble, with its own judge spec and a bounded request", async () => {
    const lanePrompt = `LANE_SYSTEM_PROMPT ${"Use terminal tools carefully. ".repeat(2_000)}`;
    const run = async (provider: MonitorAwareProvider) => runCodeWorkerChatRuntime({
      args: ["--deep-context", "--deep-ports", "--context-engage-min-tokens", "0"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: { ...agent(provider.id, ["terminal.write_file"]), instructions: lanePrompt },
      sandboxFactory: () => new MemorySandbox()
    });

    // Healthy: a different file every turn is new progress on every round ⇒ no monitor call.
    const healthy = new MonitorAwareProvider("distinct", 5);
    const healthyRun = await run(healthy);
    expect(healthy.monitorRequests).toHaveLength(0);
    const healthyReviews = healthyRun.traceEvents.filter((event) => event.kind === "context.reviewed");
    expect(healthyReviews.length).toBeGreaterThanOrEqual(5);
    expect(healthyReviews.every((event) => event.data?.["fokSource"] === "proxy")).toBe(true);

    // Fixated: the same write three times ⇒ the repeat signal earns a bounded monitor call.
    const fixated = new MonitorAwareProvider("same", 3);
    await run(fixated);
    expect(fixated.monitorRequests.length).toBeGreaterThanOrEqual(1);
    for (const request of fixated.monitorRequests) {
      expect(request.agent.id).toBe("omega-code-worker-metacognition");
      expect(request.messages[0]).toEqual({
        role: "system",
        content: "Assess the agent's calibrated confidence (feeling-of-knowing) for the current goal."
      });
      const text = request.messages.map((message) => (typeof message.content === "string" ? message.content : "")).join("");
      expect(text.length).toBeLessThanOrEqual(6_000);
      expect(text).not.toContain("LANE_SYSTEM_PROMPT");
    }
  });

  it("--curiosity wires the intrinsic-curiosity organ into the runtime", async () => {
    const onProvider = new CapturingProvider();
    const on = await runCodeWorkerChatRuntime({
      args: ["--curiosity"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: onProvider,
      agent: agent(onProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    expect(on.traceEvents.map((e) => e.kind)).toContain("curiosity.observed");

    const offProvider = new CapturingProvider();
    const off = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: offProvider,
      agent: agent(offProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    expect(off.traceEvents.map((e) => e.kind)).not.toContain("curiosity.observed");
  });

  it("--pressure wires the psychology-grounded pressure organ into the runtime", async () => {
    const onProvider = new CapturingProvider();
    const on = await runCodeWorkerChatRuntime({
      args: ["--pressure"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: onProvider,
      agent: agent(onProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    expect(on.traceEvents.map((e) => e.kind)).toContain("pressure.observed");

    const offProvider = new CapturingProvider();
    const off = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: offProvider,
      agent: agent(offProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    expect(off.traceEvents.map((e) => e.kind)).not.toContain("pressure.observed");
  });

  it("FULL-EMBODIMENT BY DEFAULT: no flags ⇒ organs engage; --minimal ⇒ bare runtime", async () => {
    // DEFAULT (no flags): the in-process organs are constructed and engage by need.
    const onProvider = new CapturingProvider();
    const on = await runCodeWorkerChatRuntime({
      args: [],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: onProvider,
      agent: agent(onProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    const onKinds = on.traceEvents.map((e) => e.kind);
    expect(onKinds).toContain("curiosity.observed");
    expect(onKinds).toContain("pressure.observed");

    // --minimal: the master opt-out yields the bare runtime — none of the organs engage.
    const offProvider = new CapturingProvider();
    const off = await runCodeWorkerChatRuntime({
      args: ["--minimal"],
      task: "Write the runtime evidence file.",
      sandboxRoot: "/tmp/omega-workspace",
      provider: offProvider,
      agent: agent(offProvider.id, ["terminal.write_file"]),
      sandboxFactory: () => new MemorySandbox()
    });
    const offKinds = off.traceEvents.map((e) => e.kind);
    expect(offKinds).not.toContain("curiosity.observed");
    expect(offKinds).not.toContain("pressure.observed");
    expect(offKinds).not.toContain("context.assembled");
  });
});

describe.sequential("strict official Harbor code-worker route", () => {
  it("returns a live pending handoff and its same-run runtime observation", async () => {
    await withStrictOfficialHarborFixture(async (fixture) => {
      const provider = await strictVerifiedOAuthProvider(fixture.delegate);
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const result = await runCodeWorkerChatRuntime({
        args: ["--alpha-parity"],
        task: "Configure the requested system service.",
        sandboxRoot: "/app",
        provider,
        agent: agent(provider.id, []),
        officialHarborRuntimeCapability: capability
      });

      const handoff = result.agentTaskResult?.alphaParityOfficialGraderHandoff;
      const observation = result.runtimeObservation;
      expect(handoff).toBeDefined();
      expect(observation).toBeDefined();
      if (handoff === undefined || observation === undefined) {
        throw new Error("strict Harbor route did not return its runtime evidence");
      }
      assertAlphaParityOfficialGraderHandoff(handoff);
      expect(isTrustedTuiReleaseRuntimeObservation(observation)).toBe(true);
      expect(
        isTuiReleaseRuntimeObservationBoundToOfficialGraderHandoff(observation, handoff)
      ).toBe(true);
      expect(
        observation.providerOperations.attempts.map((attempt) => attempt.role)
      ).toContain("main-turn");
      expect(observation.completedModelTurns).toBeGreaterThan(0);
      expect(handoff).toMatchObject({
        release: {
          taskId: STRICT_HARBOR_TASK_ID,
          taskBindingSha256: STRICT_HARBOR_TASK_BINDING_SHA256
        },
        deferral: {
          status: "deferred_to_official_grader",
          authority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY,
          executedVerificationStatus: "not-run",
          capability: "isolated_source_dependencies"
        },
        officialGrader: {
          status: "pending",
          runtime: {
            trialName: STRICT_HARBOR_TRIAL_NAME,
            containerId: fixture.containerId,
            imageId: fixture.imageId
          }
        }
      });
      expect(observation.officialGraderHandoffBinding).toMatchObject({
        handoffFingerprint: handoff.handoffFingerprint,
        taskId: STRICT_HARBOR_TASK_ID,
        trialName: STRICT_HARBOR_TRIAL_NAME,
        runtimeBindingSha256: handoff.officialGrader.runtime.runtimeBindingSha256
      });
      expect(result.output.metadata?.adversarialVerification).toEqual(handoff.deferral);
      expect(result.runtimeLimits).toMatchObject({
        releaseGate: true,
        unboundedTurns: true,
        providerOperationDeadline: "none",
        terminalToolTimeoutMs: 0
      });
      expect(fixture.delegate.extractionCalls).toBe(1);
    });
  });

  it("preserves the bridge logical provider identity while observing the physical OAuth provider", async () => {
    await withStrictOfficialHarborFixture(async (fixture) => {
      const provider = await strictVerifiedOAuthProvider(fixture.delegate);
      const configuredAgent = agent(provider.id, []);
      expect(provider.id).toBe(STRICT_HARBOR_LOGICAL_PROVIDER_ID);
      expect(configuredAgent.model).toBe(provider.id);

      const result = await runCodeWorkerChatRuntime({
        args: ["--alpha-parity"],
        task: "Configure the requested system service.",
        sandboxRoot: "/app",
        provider,
        agent: configuredAgent,
        officialHarborRuntimeCapability: createTerminalBenchOfficialHarborRuntimeCapability()
      });

      const mainAgentRequests = fixture.delegate.requests.filter(
        (request) => request.agent.id === configuredAgent.id
      );
      expect(mainAgentRequests.length).toBeGreaterThan(0);
      expect(new Set(mainAgentRequests.map((request) => request.agent.model))).toEqual(
        new Set([STRICT_HARBOR_LOGICAL_PROVIDER_ID])
      );

      const attempts = result.runtimeObservation?.providerOperations.attempts ?? [];
      expect(attempts.some((attempt) => attempt.role === "main-turn")).toBe(true);
      expect(new Set(attempts.map((attempt) => attempt.physicalProviderId))).toEqual(
        new Set([STRICT_HARBOR_PHYSICAL_PROVIDER_ID])
      );
    });
  });

  it("rejects generic and copied capability lookalikes before provider dispatch", async () => {
    await withStrictOfficialHarborFixture(async (fixture) => {
      const provider = await strictVerifiedOAuthProvider(fixture.delegate);
      const genuine = createTerminalBenchOfficialHarborRuntimeCapability();
      const candidates = [
        {},
        { ...(genuine as unknown as Record<PropertyKey, unknown>) }
      ] as unknown as TerminalBenchOfficialHarborRuntimeCapability[];

      for (const candidate of candidates) {
        await expect(runCodeWorkerChatRuntime({
          args: ["--alpha-parity"],
          task: "Do not dispatch.",
          sandboxRoot: "/app",
          provider,
          agent: agent(provider.id, []),
          officialHarborRuntimeCapability: candidate
        })).rejects.toThrow("was not issued by this process");
      }
      expect(fixture.delegate.requests).toHaveLength(0);
    });
  });

  it("rejects replay of a consumed official Harbor capability", async () => {
    await withStrictOfficialHarborFixture(async (fixture) => {
      const provider = await strictVerifiedOAuthProvider(fixture.delegate);
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const input = {
        args: ["--alpha-parity"],
        task: "Configure the requested system service.",
        sandboxRoot: "/app",
        provider,
        agent: agent(provider.id, []),
        officialHarborRuntimeCapability: capability
      } as const;

      await expect(runCodeWorkerChatRuntime(input)).resolves.toMatchObject({
        agentTaskResult: { status: "completed" }
      });
      const dispatchedRequests = fixture.delegate.requests.length;
      await expect(runCodeWorkerChatRuntime(input)).rejects.toThrow("single-use");
      expect(fixture.delegate.requests).toHaveLength(dispatchedRequests);
    });
  });

  it("rejects a live capability when the host release gate is absent", async () => {
    await withStrictOfficialHarborFixture(async (fixture) => {
      const provider = await strictVerifiedOAuthProvider(fixture.delegate);
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      const gate = process.env.TUI_SIM_TERMINAL_BENCH_RELEASE_GATE;
      delete process.env.TUI_SIM_TERMINAL_BENCH_RELEASE_GATE;
      try {
        await expect(runCodeWorkerChatRuntime({
          args: ["--alpha-parity"],
          task: "Do not dispatch.",
          sandboxRoot: "/app",
          provider,
          agent: agent(provider.id, []),
          officialHarborRuntimeCapability: capability
        })).rejects.toThrow("requires the host release gate");
      } finally {
        if (gate !== undefined) process.env.TUI_SIM_TERMINAL_BENCH_RELEASE_GATE = gate;
      }
      expect(fixture.delegate.requests).toHaveLength(0);
    });
  });

  it.each([
    ["sandbox", {
      sandboxFactory: () => new NoopSandbox()
    }],
    ["grader authority", {
      officialGraderAuthority: OMEGA_TERMINAL_BENCH_OFFICIAL_GRADER_RELEASE_AUTHORITY
    }]
  ] as const)("rejects injected %s authority before capability claim", async (_label, injected) => {
    await withStrictOfficialHarborFixture(async (fixture) => {
      const provider = await strictVerifiedOAuthProvider(fixture.delegate);
      const capability = createTerminalBenchOfficialHarborRuntimeCapability();
      await expect(runCodeWorkerChatRuntime({
        args: ["--alpha-parity"],
        task: "Do not dispatch.",
        sandboxRoot: "/app",
        provider,
        agent: agent(provider.id, []),
        officialHarborRuntimeCapability: capability,
        ...injected
      })).rejects.toThrow(
        _label === "sandbox"
          ? "generic sandbox or grader authority injection is forbidden"
          : "official grader authority"
      );
      expect(fixture.delegate.requests).toHaveLength(0);
    });
  });
});

describe("executed verify (--executed-verify) actuation", () => {
  it("wires the spec-grounded EXECUTED verifier end-to-end and bounces the agent on a failing executed check", async () => {
    const provider = new ExecutedVerifyProvider();
    const sandbox = new MissingDeliverableSandbox();
    const result = await runCodeWorkerChatRuntime({
      // small retry + turn budget so the run ends after exactly one forced bounce instead of looping
      args: ["--executed-verify", "--executed-verify-retries", "1", "--max-turns", "3"],
      task: "Create /app/out.txt with the required content. Verify it with `test -s /app/out.txt`.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, ["terminal.write_file"]),
      sandboxFactory: () => sandbox
    });

    const kinds = result.traceEvents.map((e) => e.kind);
    // The gate fired: the runtime bounced the agent with the executed refutation.
    expect(kinds).toContain("model.adversarial_verify.refuted");
    // Proof the EXECUTED brain ran, not the model skeptic: the contract extractor was called…
    expect(provider.extractionCalls).toBeGreaterThan(0);
    // …and the framework-composed deliverable check actually ran through the injected sandbox exec.
    expect(
      sandbox.commands.some((c) => (c.args ?? []).some((a) => a.includes("OMEGA_EXISTS")))
    ).toBe(true);
    expect(
      sandbox.commands.some((c) => (c.args ?? []).some((a) => a.includes("OMEGA_PROP=")))
    ).toBe(true);
    expect(result.traceEvents.find((event) => event.kind === "model.adversarial_verify.refuted")?.data).toMatchObject({
      verifierMode: "executed_spec",
      requirementToCheckEvidence: [{
        requirement: "Create /app/out.txt with the required content.",
        checkId: "property:0",
        checkKind: "runs",
        status: "failed"
      }]
    });
    expect(result.traceEvents.find((event) => event.kind === "model.adversarial_verify.accepted")?.data).toMatchObject({
      verifierMode: "executed_spec",
      requirementToCheckEvidence: [{
        requirement: "Create /app/out.txt with the required content.",
        checkId: "property:0",
        checkKind: "runs",
        status: "verified"
      }]
    });
    expect(provider.repairToolCalls).toBe(1);
    expect(provider.correctedAnswerCalls).toBe(1);
    expect(sandbox.verificationAttempts).toBe(2);
    expect(sandbox.disposedVerificationAttempts).toBe(2);
    expect(sandbox.files.get("/app/out.txt")).toBe("required content\n");
    expect(result.output.content).toBe("Created /app/out.txt with the required content.");
  });

  it("does NOT engage the executed verifier without the flag (default path unchanged)", async () => {
    const provider = new ExecutedVerifyProvider();
    const sandbox = new MissingDeliverableSandbox();
    await runCodeWorkerChatRuntime({
      args: ["--max-turns", "3"],
      task: "Create /app/out.txt with the required content. Verify it with `test -s /app/out.txt`.",
      sandboxRoot: "/tmp/omega-workspace",
      provider,
      agent: agent(provider.id, []),
      sandboxFactory: () => sandbox
    });
    // Without --executed-verify the contract extractor is never invoked and no spec check runs.
    expect(provider.extractionCalls).toBe(0);
    expect(sandbox.commands.some((c) => (c.args ?? []).some((a) => a.includes("OMEGA_EXISTS")))).toBe(false);
  });
});

function agent(model: string, tools: readonly string[]): AgentSpec {
  return {
    id: "omega-code-worker",
    name: "Omega Code Worker",
    instructions: "Use terminal tools.",
    model,
    tools: [...tools]
  };
}

const STRICT_HARBOR_TASK_ID = "configure-git-webserver";
const STRICT_HARBOR_TASK_BINDING_SHA256 = "c".repeat(64);
const STRICT_HARBOR_TRIAL_NAME = "tb21-stage1-t-00001";
const STRICT_HARBOR_LOGICAL_PROVIDER_ID = "omega-terminal-bench-code-worker";
const STRICT_HARBOR_PHYSICAL_PROVIDER_ID = "gpt-5.6-terra";
const STRICT_HARBOR_COMPOSE_PROJECT = STRICT_HARBOR_TRIAL_NAME.toLowerCase();
const STRICT_HARBOR_IMAGE_TAG = "alexgshaw/configure-git-webserver:20251031";
const STRICT_HARBOR_DOCKER_CONTEXT = "omega-test";
const STRICT_HARBOR_FAKE_DOCKER_STATE_ENV = "OMEGA_TEST_STRICT_HARBOR_DOCKER_STATE";
const STRICT_HARBOR_ENV_KEYS = [
  "DOCKER_CERT_PATH",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
  "OMEGA_CODE_WORKER_AUTH_MODE",
  "OMEGA_CODE_WORKER_MODEL",
  "OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID",
  "OMEGA_CODE_WORKER_OAUTH_TOKEN",
  "OMEGA_CODE_WORKER_REASONING_EFFORT",
  "OMEGA_HOME",
  "OMEGA_TB_AGENT_PARITY",
  "OMEGA_TB_CONTAINER",
  "OMEGA_TB_HARBOR_DOCKER_BIN",
  "OMEGA_TB_HARBOR_DOCKER_BIN_SHA256",
  "OMEGA_TB_HARBOR_TRIAL_NAME",
  "OMEGA_TB_LLM_CALL_TIMEOUT_MS",
  "OMEGA_TB_MAX_TURNS",
  "OMEGA_TB_OFFICIAL_RUN",
  "OMEGA_TB_TOOL_TIMEOUT_MS",
  "TUI_SIM_RELEASE_TASK_BINDING_SHA256",
  "TUI_SIM_RELEASE_TASK_ID",
  "TUI_SIM_TERMINAL_BENCH_RELEASE_GATE",
  STRICT_HARBOR_FAKE_DOCKER_STATE_ENV
] as const;

const STRICT_HARBOR_FAKE_DOCKER_SOURCE = `#!/usr/bin/env node
const fs = require("node:fs");
const statePath = process.env.${STRICT_HARBOR_FAKE_DOCKER_STATE_ENV};
if (!statePath) process.exit(70);
const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "context" && args[1] === "show") {
  process.stdout.write(state.context.Name + "\\n");
  process.exit(0);
}
if (args[0] === "context" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify(state.context));
  process.exit(0);
}
if (args[0] === "info") {
  process.stdout.write(JSON.stringify(state.daemon));
  process.exit(0);
}
if (args[0] === "container" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify(state.container));
  process.exit(0);
}
if (args[0] === "image" && args[1] === "inspect") {
  process.stdout.write(JSON.stringify(state.image));
  process.exit(0);
}
if (args[0] === "exec") process.exit(0);
process.exit(64);
`;

interface StrictOfficialHarborFixture {
  readonly containerId: string;
  readonly imageId: string;
  readonly delegate: CapturingProvider;
}

async function withStrictOfficialHarborFixture(
  run: (fixture: StrictOfficialHarborFixture) => Promise<void>
): Promise<void> {
  const root = realpathSync(
    mkdtempSync(path.join(tmpdir(), "omega-strict-harbor-runtime-"))
  );
  const dockerPath = path.join(root, "docker");
  const statePath = path.join(root, "state.json");
  const taskRoot = path.join(root, "tasks", STRICT_HARBOR_TASK_ID);
  const trialRoot = path.join(root, "jobs", STRICT_HARBOR_TRIAL_NAME);
  const containerId = sha256StrictHarbor(`${root}:container`);
  const imageId = `sha256:${sha256StrictHarbor(`${root}:image`)}`;
  const previousEnvironment = new Map<string, string | undefined>(
    STRICT_HARBOR_ENV_KEYS.map((key) => [key, process.env[key]])
  );

  try {
    mkdirSync(path.join(taskRoot, "environment"), { recursive: true });
    mkdirSync(path.join(trialRoot, "agent"), { recursive: true });
    mkdirSync(path.join(trialRoot, "verifier"), { recursive: true });
    mkdirSync(
      path.join(trialRoot, "artifacts", "logs", "artifacts"),
      { recursive: true }
    );
    writeFileSync(path.join(taskRoot, "task.toml"), [
      "[task]",
      `name = "terminal-bench/${STRICT_HARBOR_TASK_ID}"`,
      "",
      "[verifier]",
      "",
      "[environment]",
      `docker_image = "${STRICT_HARBOR_IMAGE_TAG}"`,
      "allow_internet = true",
      ""
    ].join("\n"), "utf8");
    const verifierIsolation = createTerminalBenchOfficialVerifierIsolation();
    const verifierKwargs = Object.fromEntries(
      terminalBenchOfficialVerifierIsolationKwargs(verifierIsolation).map((entry) => {
        const separator = entry.indexOf("=");
        return [entry.slice(0, separator), entry.slice(separator + 1)];
      })
    );
    writeFileSync(path.join(path.dirname(trialRoot), "config.json"), JSON.stringify({
      verifier: {
        disable: false,
        import_path: verifierIsolation.verifierImportPath,
        kwargs: verifierKwargs
      },
      plugins: [{
        import_path: verifierIsolation.preflightPluginImportPath,
        kwargs: verifierKwargs
      }],
      environment: {
        type: "docker",
        import_path: null
      }
    }), "utf8");
    writeFileSync(dockerPath, STRICT_HARBOR_FAKE_DOCKER_SOURCE, "utf8");
    chmodSync(dockerPath, 0o700);
    writeFileSync(statePath, JSON.stringify({
      container: {
        Id: containerId,
        Image: imageId,
        Name: `/${STRICT_HARBOR_COMPOSE_PROJECT}-main-1`,
        AppArmorProfile: "docker-default",
        Config: {
          Image: STRICT_HARBOR_IMAGE_TAG,
          WorkingDir: "/app",
          Labels: {
            "com.docker.compose.container-number": "1",
            "com.docker.compose.oneoff": "False",
            "com.docker.compose.project": STRICT_HARBOR_COMPOSE_PROJECT,
            "com.docker.compose.project.working_dir": path.join(taskRoot, "environment"),
            "com.docker.compose.service": "main"
          }
        },
        HostConfig: {
          NetworkMode: `${STRICT_HARBOR_COMPOSE_PROJECT}_default`,
          Privileged: false,
          ReadonlyRootfs: false,
          PidMode: "",
          IpcMode: "private",
          UTSMode: "",
          UsernsMode: "",
          CgroupnsMode: "private",
          CapAdd: null,
          Devices: null,
          DeviceRequests: null,
          SecurityOpt: null,
          Sysctls: null,
          Links: null,
          VolumesFrom: null
        },
        State: { Running: true },
        Mounts: [
          strictHarborBindMount(path.join(trialRoot, "verifier"), "/logs/verifier"),
          strictHarborBindMount(path.join(trialRoot, "agent"), "/logs/agent"),
          strictHarborBindMount(
            path.join(trialRoot, "artifacts", "logs", "artifacts"),
            "/logs/artifacts"
          )
        ]
      },
      image: {
        Id: imageId,
        Architecture: "amd64",
        Os: "linux",
        RepoDigests: [
          `alexgshaw/configure-git-webserver@sha256:${"8".repeat(64)}`
        ],
        RootFS: {
          Layers: [`sha256:${"7".repeat(64)}`]
        }
      },
      context: {
        Name: STRICT_HARBOR_DOCKER_CONTEXT,
        Endpoints: {
          docker: {
            Host: "unix:///tmp/omega-test-docker.sock",
            SkipTLSVerify: false
          }
        }
      },
      daemon: {
        ID: "omega-test-daemon",
        Name: "omega-test-engine",
        ServerVersion: "29.2.1",
        OSType: "linux",
        Architecture: "aarch64"
      }
    }), "utf8");
    delete process.env.DOCKER_CERT_PATH;
    delete process.env.DOCKER_HOST;
    delete process.env.DOCKER_TLS_VERIFY;
    Object.assign(process.env, {
      DOCKER_CONTEXT: STRICT_HARBOR_DOCKER_CONTEXT,
      OMEGA_CODE_WORKER_AUTH_MODE: "oauth",
      OMEGA_CODE_WORKER_MODEL: STRICT_HARBOR_PHYSICAL_PROVIDER_ID,
      OMEGA_CODE_WORKER_OAUTH_ACCOUNT_ID: "strict-harbor-test-account",
      OMEGA_CODE_WORKER_OAUTH_TOKEN: "strict-harbor-test-token",
      OMEGA_CODE_WORKER_REASONING_EFFORT: "xhigh",
      OMEGA_HOME: root,
      OMEGA_TB_AGENT_PARITY: "1",
      OMEGA_TB_CONTAINER: containerId,
      OMEGA_TB_HARBOR_DOCKER_BIN: dockerPath,
      OMEGA_TB_HARBOR_DOCKER_BIN_SHA256: sha256StrictHarbor(STRICT_HARBOR_FAKE_DOCKER_SOURCE),
      OMEGA_TB_HARBOR_TRIAL_NAME: STRICT_HARBOR_TRIAL_NAME,
      OMEGA_TB_LLM_CALL_TIMEOUT_MS: "0",
      OMEGA_TB_MAX_TURNS: "unbounded",
      OMEGA_TB_OFFICIAL_RUN: "1",
      OMEGA_TB_TOOL_TIMEOUT_MS: "0",
      TUI_SIM_RELEASE_TASK_BINDING_SHA256: STRICT_HARBOR_TASK_BINDING_SHA256,
      TUI_SIM_RELEASE_TASK_ID: STRICT_HARBOR_TASK_ID,
      TUI_SIM_TERMINAL_BENCH_RELEASE_GATE: "1",
      [STRICT_HARBOR_FAKE_DOCKER_STATE_ENV]: statePath
    });
    await run({
      containerId,
      imageId,
      delegate: new CapturingProvider()
    });
  } finally {
    for (const [key, value] of previousEnvironment) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function strictHarborBindMount(source: string, destination: string) {
  return {
    Type: "bind",
    Source: source,
    Destination: destination,
    RW: true,
    Propagation: "rprivate"
  };
}

async function strictVerifiedOAuthProvider(delegate: CapturingProvider): Promise<ModelProvider> {
  const provider = await codeWorkerProviderFromArgs([
    "--provider", "openai",
    "--provider-id", STRICT_HARBOR_LOGICAL_PROVIDER_ID,
    "--auth-mode", "oauth",
    "--model", STRICT_HARBOR_PHYSICAL_PROVIDER_ID,
    "--reasoning-effort", "xhigh"
  ], {});
  Object.defineProperty(provider, "generate", {
    configurable: true,
    value: delegate.generate.bind(delegate)
  });
  Object.defineProperty(provider, "stream", {
    configurable: true,
    value: undefined
  });
  return provider;
}

function sha256StrictHarbor(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

class CapturingProvider implements ModelProvider {
  readonly id = "provider-1";
  readonly supports = ["text", "file", "event"] as const;
  readonly toolNames: string[] = [];
  readonly requests: ModelRequest[] = [];
  skepticCalls = 0;
  extractionCalls = 0;
  lastSignal: AbortSignal | undefined;
  private turn = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push(request);
    if (isSpecExtractionRequest(request)) {
      this.extractionCalls += 1;
      return { content: '{"deliverables":[],"statedCheck":null,"properties":[],"sizeLimits":[]}' };
    }
    if (isAdversarialSkepticRequest(request)) {
      this.skepticCalls += 1;
      return { content: "VERDICT: CORRECT" };
    }
    this.lastSignal = request.signal;
    this.toolNames.splice(0, this.toolNames.length, ...request.tools.map((tool) => tool.name));
    this.turn += 1;
    if (this.turn === 1 && request.agent.tools?.includes("terminal.write_file")) {
      return {
        content: "Writing runtime evidence.",
        toolCalls: [
          {
            id: "tool-write-runtime-evidence",
            name: "terminal.write_file",
            arguments: {
              path: "runtime-evidence.txt",
              content: `task:${request.messages.at(-1)?.content}`
            }
          }
        ]
      };
    }
    return { content: "Created runtime-evidence.txt." };
  }
}

/**
 * Writes `turns` files (the same one every time, or a different one each turn), then answers.
 * Tool-less side requests from organ ports are answered benignly; metacognition monitor requests
 * are recorded.
 */
class MonitorAwareProvider implements ModelProvider {
  readonly id = "monitor-aware-provider";
  readonly supports = ["text"] as const;
  readonly monitorRequests: ModelRequest[] = [];
  private turn = 0;

  constructor(private readonly mode: "same" | "distinct", private readonly turns: number) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.tools.length === 0 || request.toolChoice === "none") {
      if (request.messages.some((m) => typeof m.content === "string" && m.content.includes("You are a metacognitive monitor"))) {
        this.monitorRequests.push(request);
        return { content: '{"confidence":0.4,"rationale":"Repeating the same write."}' };
      }
      if (isSpecExtractionRequest(request)) {
        return { content: '{"deliverables":[],"statedCheck":null,"properties":[],"sizeLimits":[]}' };
      }
      if (isAdversarialSkepticRequest(request)) return { content: "VERDICT: CORRECT" };
      if (request.toolChoice === "none") return { content: "Created runtime-evidence.txt." };
      return { content: "{}" };
    }
    this.turn += 1;
    if (this.turn <= this.turns) {
      const file = this.mode === "same" ? "runtime-evidence.txt" : `runtime-evidence-${this.turn}.txt`;
      return {
        content: `Writing ${file}.`,
        toolCalls: [{ id: `write-${this.turn}`, name: "terminal.write_file", arguments: { path: file, content: "evidence" } }]
      };
    }
    return { content: "Created runtime-evidence.txt." };
  }
}

class MoreThanNormalTurnsProvider implements ModelProvider {
  readonly id = "more-than-normal-turns-provider";
  readonly supports = ["text"] as const;
  calls = 0;
  finalizationRequests = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    if (request.toolChoice === "none") {
      this.finalizationRequests += 1;
      return { content: "completed at the bounded final-response boundary" };
    }
    if (this.calls <= 17) {
      return {
        content: `tool turn ${this.calls}`,
        toolCalls: [{
          id: `turn-${this.calls}`,
          name: "terminal.write_file",
          arguments: { path: `turn-${this.calls}.txt`, content: String(this.calls) }
        }]
      };
    }
    return { content: "completed after more than sixteen turns" };
  }
}

class LongTerminalCommandProvider implements ModelProvider {
  readonly id = "long-terminal-command-provider";
  readonly supports = ["text"] as const;
  calls = 0;

  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    return this.calls === 1
      ? {
          content: "Start the command that normally exceeds sixty seconds.",
          toolCalls: [{
            id: "long-command",
            name: "terminal.exec",
            arguments: { cmd: "sleep 61" }
          }]
        }
      : { content: "The long command completed." };
  }
}

class AbortAwareProvider implements ModelProvider {
  readonly id = "abort-provider";
  readonly supports = ["text"] as const;
  signalSeen = false;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.signalSeen = request.signal !== undefined;
    const signal = request.signal;
    if (signal === undefined) {
      throw new Error("missing signal");
    }
    return new Promise((_, reject) => {
      const onAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
      };
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// Drives the --executed-verify path: branches between the agent turn (finish immediately) and the
// independent contract-extraction sub-call (return a deliverable-only contract). The extractor's system
// prompt is the EXTRACT_SYSTEM text, so we detect it by its signature phrase.
class ExecutedVerifyProvider implements ModelProvider {
  readonly id = "executed-verify-provider";
  readonly supports = ["text"] as const;
  extractionCalls = 0;
  repairToolCalls = 0;
  correctedAnswerCalls = 0;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    const isExtraction = request.messages.some(
      (m) => typeof m.content === "string" && m.content.includes("verification-contract extractor")
    );
    if (isExtraction) {
      this.extractionCalls += 1;
      return {
        content: JSON.stringify({
          deliverables: ["/app/out.txt"],
          statedCheck: null,
          properties: [{ kind: "runs", command: "test -s /app/out.txt" }],
          requiredMechanisms: ["Create /app/out.txt with the required content."],
          mechanismGroundings: [{
            mechanism: "Create /app/out.txt with the required content.",
            check: { kind: "property", index: 0 }
          }],
          sizeLimits: []
        })
      };
    }
    if (isAdversarialSkepticRequest(request)) {
      return { content: "VERDICT: CORRECT" };
    }
    const wasRefuted = request.messages.some(
      (message) => typeof message.content === "string" && message.content.startsWith("[ADVERSARIAL-VERIFY]")
    );
    const wroteDeliverable = request.messages.some(
      (message) => message.role === "tool" && typeof message.content === "string" && message.content.includes("/app/out.txt")
    );
    if (wasRefuted && !wroteDeliverable) {
      this.repairToolCalls += 1;
      return {
        content: "Writing the missing required deliverable.",
        toolCalls: [{
          id: "repair-out-file",
          name: "terminal.write_file",
          arguments: { path: "/app/out.txt", content: "required content\n" }
        }]
      };
    }
    if (wroteDeliverable) {
      this.correctedAnswerCalls += 1;
      return { content: "Created /app/out.txt with the required content." };
    }
    // The initial terminal answer is intentionally incomplete so the executed check must refute it.
    return { content: "I have completed the task." };
  }
}

class StructuralAuditProvider implements ModelProvider {
  readonly id = "structural-audit-provider";
  readonly supports = ["text"] as const;
  extractionCalls = 0;
  repairs = 0;
  private initialArtifactWritten = false;
  private repaired = false;

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (isSpecExtractionRequest(request)) {
      this.extractionCalls += 1;
      return {
        content: JSON.stringify({
          deliverables: ["/app/runner.sh"],
          statedCheck: null,
          properties: [
            { kind: "source_text", path: "/app/runner.sh", requiredAll: ["set -eu"] },
            { kind: "runs", command: "sh /app/runner.sh | grep -Fx ready" }
          ],
          requiredMechanisms: [
            "It must contain the explicit source directive `set -eu`.",
            "When run, it must print `ready`."
          ],
          mechanismGroundings: [
            {
              mechanism: "It must contain the explicit source directive `set -eu`.",
              check: { kind: "property", index: 0 }
            },
            {
              mechanism: "When run, it must print `ready`.",
              check: { kind: "property", index: 1 }
            }
          ],
          sizeLimits: []
        })
      };
    }
    const refuted = request.messages.some(
      (message) => typeof message.content === "string" && message.content.startsWith("[ADVERSARIAL-VERIFY]")
    );
    if (refuted && !this.repaired) {
      this.repaired = true;
      this.repairs += 1;
      return {
        content: "Adding the explicit source directive.",
        toolCalls: [{
          id: "repair-runner",
          name: "terminal.write_file",
          arguments: { path: "/app/runner.sh", content: "#!/bin/sh\nset -eu\nprintf 'ready\\n'\n" }
        }]
      };
    }
    if (this.repaired) {
      return { content: "The script now has the required directive and behavior." };
    }
    if (this.initialArtifactWritten) {
      return { content: "The script behavior is complete." };
    }
    this.initialArtifactWritten = true;
    return {
      content: "Writing a runnable script.",
      toolCalls: [{
        id: "write-runner",
        name: "terminal.write_file",
        arguments: { path: "/app/runner.sh", content: "#!/bin/sh\nprintf 'ready\\n'\n" }
      }]
    };
  }
}

function isAdversarialSkepticRequest(request: ModelRequest): boolean {
  return request.agent.id === "harness-skeptic" || request.messages.some(
    (message) => typeof message.content === "string" && message.content.includes("You are an ADVERSARIAL VERIFIER")
  );
}

function isSpecExtractionRequest(request: ModelRequest): boolean {
  return request.messages.some(
    (message) => typeof message.content === "string" && message.content.includes("verification-contract extractor")
  );
}

// The first executed check observes a missing deliverable. The repaired turn writes the file through the
// same sandbox, making the final executed check pass only after the actual artifact exists.
class MissingDeliverableSandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly commands: SandboxRunCommand[];
  readonly files: Map<string, string>;
  verificationAttempts = 0;
  disposedVerificationAttempts = 0;

  constructor(
    files = new Map<string, string>(),
    commands: SandboxRunCommand[] = [],
    private readonly attemptOwner?: MissingDeliverableSandbox
  ) {
    this.files = files;
    this.commands = commands;
  }

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    const script = command.args?.at(-1) ?? "";
    const deliverable = this.files.get("/app/out.txt");
    if (script.includes("OMEGA_PROP=")) {
      return deliverable !== undefined && deliverable.length > 0
        ? { exitCode: 0, stdout: "OMEGA_V_OK", stderr: "", timedOut: false }
        : { exitCode: 1, stdout: "OMEGA_V_PROP_FAIL: required command did not observe an output", stderr: "", timedOut: false };
    }
    return deliverable !== undefined && deliverable.length > 0
      ? { exitCode: 0, stdout: "OMEGA_EXISTS", stderr: "", timedOut: false }
      : { exitCode: 1, stdout: "OMEGA_MISSING", stderr: "", timedOut: false };
  }

  async readFile(): Promise<string> {
    return "";
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async listFiles(): Promise<string[]> {
    return [];
  }

  async beginExecutedVerificationAttempt() {
    const owner = this.attemptOwner ?? this;
    owner.verificationAttempts += 1;
    return {
      sandbox: new MissingDeliverableSandbox(new Map(this.files), this.commands, owner),
      workspaceRoot: "/workspace",
      dispose: async () => {
        owner.disposedVerificationAttempts += 1;
      }
    };
  }
}

class StructuralAuditSandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly files: Map<string, string>;
  readonly commands: SandboxRunCommand[];
  readonly auditedKinds: string[];

  constructor(
    files = new Map<string, string>(),
    commands: SandboxRunCommand[] = [],
    auditedKinds: string[] = []
  ) {
    this.files = files;
    this.commands = commands;
    this.auditedKinds = auditedKinds;
  }

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    const script = command.args?.at(-1) ?? "";
    if (script.includes("OMEGA_EXISTS")) {
      return this.files.has("/app/runner.sh")
        ? { exitCode: 0, stdout: "OMEGA_EXISTS", stderr: "", timedOut: false }
        : { exitCode: 1, stdout: "OMEGA_MISSING", stderr: "", timedOut: false };
    }
    const encoded = /OMEGA_PROP=([A-Za-z0-9+/=]+)/.exec(script)?.[1];
    if (encoded !== undefined) {
      const property = JSON.parse(Buffer.from(encoded, "base64").toString("utf8")) as { kind: string; path?: string };
      this.auditedKinds.push(property.kind);
      const source = this.files.get(property.path ?? "/app/runner.sh") ?? "";
      if (property.kind === "source_text") {
        return source.includes("set -eu")
          ? { exitCode: 0, stdout: "OMEGA_V_OK", stderr: "", timedOut: false }
          : { exitCode: 1, stdout: "OMEGA_V_PROP_FAIL: missing required source literal", stderr: "", timedOut: false };
      }
      if (property.kind === "runs") {
        return source.includes("printf 'ready\\n'")
          ? { exitCode: 0, stdout: "OMEGA_V_OK", stderr: "", timedOut: false }
          : { exitCode: 1, stdout: "OMEGA_V_PROP_FAIL: behavioral command failed", stderr: "", timedOut: false };
      }
    }
    return { exitCode: 1, stdout: "OMEGA_V_PROP_FAIL: unexpected audit", stderr: "", timedOut: false };
  }

  async readFile(filePath: string): Promise<string> {
    return this.files.get(filePath) ?? "";
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }

  async beginExecutedVerificationAttempt() {
    return {
      sandbox: new StructuralAuditSandbox(new Map(this.files), this.commands, this.auditedKinds),
      workspaceRoot: "/app",
      dispose: async () => {}
    };
  }
}

class SourceDependencyInconclusiveSandbox implements Sandbox {
  readonly mode = "docker" as const;

  async run(): Promise<SandboxCommandResult> {
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }

  async readFile(): Promise<string> {
    return "";
  }

  async writeFile(): Promise<void> {}

  async listFiles(): Promise<string[]> {
    return [];
  }

  async beginExecutedVerificationAttempt(): Promise<never> {
    throw new SandboxExecutedVerificationInconclusiveError("source-services-required");
  }
}

class MemorySandbox implements Sandbox {
  readonly mode = "local" as const;
  readonly files: Map<string, string>;
  readonly commands: SandboxRunCommand[];

  constructor(
    files = new Map<string, string>(),
    commands: SandboxRunCommand[] = []
  ) {
    this.files = files;
    this.commands = commands;
  }

  async run(command: SandboxRunCommand): Promise<SandboxCommandResult> {
    this.commands.push(command);
    return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
  }

  async readFile(filePath: string): Promise<string> {
    return this.files.get(filePath) ?? "";
  }

  async writeFile(filePath: string, content: string): Promise<void> {
    this.files.set(filePath, content);
  }

  async listFiles(): Promise<string[]> {
    return [...this.files.keys()].sort();
  }

  async beginExecutedVerificationAttempt() {
    return {
      sandbox: new MemorySandbox(new Map(this.files), this.commands),
      workspaceRoot: "/workspace",
      dispose: async () => {}
    };
  }
}

// ---------------------------------------------------------------------------
// Structured failure lesson wiring tests
// These tests verify that the embodied onToolResult callback distills lessons
// from ToolResults and writes them to the brain (memoryStoreAdapter) — the
// core of "getting better over time" cross-run learning.
// ---------------------------------------------------------------------------

describe("structured failure/success lesson wiring", () => {
  /**
   * Helper: simulate the exact onToolResult callback added in
   * code-worker-chat-runtime.ts. This mirrors the runtime wiring so the tests
   * are falsifiable against the actual code path.
   */
  async function simulateLessonWrite(
    profile: NonNullable<ReturnType<typeof buildEmbodimentProfile>>,
    result: ToolResult
  ): Promise<void> {
    profile.onToolResult(result);
    const lesson = failureMemoryFromToolResult(result);
    if (lesson !== undefined) {
      await profile.memoryStoreAdapter.put({
        scope: "agent",
        // The runtime writes the lesson through recordOperationalLesson with the agent's id; the adapter, like every store's put,
        // refuses an agent-scoped record naming no agent.
        agentId: "code-worker",
        content: lesson.content,
        tags: [...lesson.tags],
        importance: lesson.importance,
        ...(lesson.metadata !== undefined ? { metadata: lesson.metadata } : {})
      });
    }
  }

  it("(1) embodiment ON + tool FAIL → high-importance lesson written naming command and error", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    expect(profile).toBeDefined();

    const failingResult: ToolResult = {
      id: "call-001",
      name: "terminal.exec",
      ok: false,
      content: null,
      error: "command not found: pnpm"
    };

    await simulateLessonWrite(profile!, failingResult);

    // Allow the fire-and-forget put to settle (it's synchronous in InternalBrainLifecycle).
    const memories = await profile!.memoryStoreAdapter.list("agent");
    expect(memories.length).toBe(1);

    const lesson = memories[0]!;
    // Importance must be high (FAILURE_LESSON_IMPORTANCE = 0.9).
    expect(lesson.importance).toBe(FAILURE_LESSON_IMPORTANCE);
    // Content must name the tool and the error.
    expect(lesson.content).toContain("terminal.exec");
    expect(lesson.content).toContain("command not found: pnpm");
    // Content must carry AVOID framing.
    expect(lesson.content).toContain("AVOID");
    // Tags must include "failure".
    expect(lesson.tags).toContain("failure");
  });

  it("(2) embodiment OFF → no lesson put (byte-identical path)", () => {
    // buildEmbodimentProfile without --embodiment returns undefined (DEFAULT-OFF).
    const profile = buildEmbodimentProfile([]);
    expect(profile).toBeUndefined();

    // In runCodeWorkerChatRuntime, when profile is undefined the onToolResult
    // block is skipped entirely — there is no store to put into.
    // This test asserts the precondition: undefined profile = no lesson write path.
    // No assertion on a store is possible (none exists); undefined = off.
  });

  it("(3) trivial success (empty content, no artifacts) → no lesson written", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    expect(profile).toBeDefined();

    // A tool that returned ok:true with no observable outcome (null content, no artifacts)
    // is trivially uninformative — failureMemoryFromToolResult must return undefined.
    const trivialResult: ToolResult = {
      id: "call-002",
      name: "terminal.exec",
      ok: true,
      content: null
    };

    // Verify the distiller itself gates on triviality.
    expect(failureMemoryFromToolResult(trivialResult)).toBeUndefined();

    // Simulate the wiring — no put should happen.
    await simulateLessonWrite(profile!, trivialResult);

    const memories = await profile!.memoryStoreAdapter.list("agent");
    expect(memories).toHaveLength(0);
  });
})
