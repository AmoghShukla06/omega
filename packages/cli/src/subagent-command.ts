import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  InMemorySubagentSessionStore,
  FileSubagentSessionStore,
  SUBAGENT_CONCURRENCY_LIMIT_CODE,
  SUBAGENT_DEPTH_LIMIT_CODE,
  InMemoryTraceSink,
  SubagentSupervisor,
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay,
  inferRuntime,
  subagentRunResultToJson,
  subagentSessionRecordToJson,
  subagentSessionReplayComparisonToJson,
  subagentSessionReplayToJson,
  type JsonObject,
  type SubagentRuntimeKind,
  teeWithDefaultTraceEgress
} from "@omega/core";
import { ownField } from "./own-fields.js";
import { redactingSubagentSessionStore, subagentRedactionSecrets, subagentSandboxFromArgs } from "./subagent-env-policy.js";
import { readStdinBounded } from "./stdin-input.js";

export async function subagentCommand(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help") {
    printSubagentHelp();
    return 0;
  }

  if (command === "run") {
    return subagentRun(commandArgs);
  }

  if (command === "replay") {
    return subagentReplay(commandArgs);
  }

  if (command === "list") {
    return subagentList(commandArgs);
  }

  if (command === "replay-compare") {
    return subagentReplayCompare(commandArgs);
  }

  throw new Error(`Unknown subagent command: ${command}`);
}

async function subagentRun(rawArgs: string[]): Promise<number> {
  // The child's --arg values come out first, verbatim, so a value such as --max-depth is not read as this run's flag.
  const { args, childArgs } = splitSubagentRunArgs(rawArgs);
  if (args.includes("--help")) {
    printSubagentRunHelp();
    return 0;
  }
  const childCommand = valueAfter(args, "--command");
  if (!childCommand) {
    throw new Error(SUBAGENT_RUN_USAGE);
  }
  const task = await subagentTaskFromArgs(args);
  const timeoutMs = optionalInt(args, "--timeout-ms");
  const runtime = subagentRuntimeFromArgs(args, childCommand);
  const cwd = path.resolve(valueAfter(args, "--cwd") ?? process.cwd());
  const env = envFromArgs(args);
  const stdin = valueAfter(args, "--stdin");
  const trace = new InMemoryTraceSink();
  const profile = createShellSubagentProfile({
    id: valueAfter(args, "--profile-id") ?? `cli_${runtime}`,
    name: valueAfter(args, "--profile-name") ?? `${runtime} CLI subagent`,
    runtime,
    command: childCommand,
    args: childArgs,
    cwd: ".",
    ...(env !== undefined ? { env } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {})
  });
  const sandbox = subagentSandboxFromArgs(args, cwd);
  const maxDepth = capFromArgs(args, "--max-depth");
  const maxConcurrent = capFromArgs(args, "--max-concurrent");
  const sessionStorePath = valueAfter(args, "--store") ?? valueAfter(args, "--subagent-session-store");
  // Every run is recorded, to the default store the help shows, so `subagent replay <id>` finds it; --no-record-session opts out, and the caps apply to both.
  const resolvedSessionStorePath = hasFlag(args, "--no-record-session") ? undefined : sessionStorePath ?? ".omega/subagent-sessions.json";
  const supervisor = new SubagentSupervisor({
    store: resolvedSessionStorePath !== undefined ? redactingSubagentSessionStore(new FileSubagentSessionStore(resolvedSessionStorePath), subagentRedactionSecrets(args, profile.env)) : new InMemorySubagentSessionStore(),
    ...(maxDepth !== undefined ? { maxDepth } : {}),
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {})
  });
  if (resolvedSessionStorePath !== undefined) {
    const started = await supervisor.start({
      task,
      profile,
      sandbox,
      trace: teeWithDefaultTraceEgress(trace),
      parent: {
        traceId: "trace_cli_subagent",
        runId: "run_cli_subagent"
      },
      ...(stdin !== undefined ? { stdin } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      metadata: {
        source: "omega-cli",
        workspace: cwd
      }
    });
    const session = await supervisor.wait(started.id);
    supervisor.dispose();

    const traceOut = valueAfter(args, "--trace-out");
    if (traceOut) {
      await mkdir(path.dirname(traceOut), { recursive: true });
      await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
    }

    const fix = refusalFix(session.error, session.metadata);
    const childRefusal = session.result !== undefined && session.status !== "succeeded" ? childRefusalCode(session.result.stdout, session.result.stderr) : undefined;
    if (hasFlag(args, "--json")) {
      writeJson({
        // The fields a script branches on, next to the full session record: the status, the refusal or error code (null on success) and its message.
        status: session.status,
        code: session.error ?? null,
        // The message in the CLI's words (--max-depth, not maxDepth); the session record below and the saved session keep the core text.
        message: session.message !== undefined ? cliRefusalMessage(session.message) : null,
        // On a cap refusal: the flag to change, its limit, and the depth or live count that went past it.
        ...(fix !== undefined ? { fix } : {}),
        // When the child command was itself an omega subagent run that was refused: that run's code.
        ...(childRefusal !== undefined ? { childRefusal } : {}),
        ...(session.result !== undefined ? { result: subagentRunResultToJson(session.result) } : {}),
        subagentSession: subagentSessionRecordToJson(session),
        sessionStore: resolvedSessionStorePath,
        traceEvents: trace.events.length,
        ...(traceOut !== undefined ? { traceOut } : {})
      });
    } else {
      // A refusal leads with what to type, then the status and code, then the core sentence.
      const cliLine = session.error !== undefined ? cliRefusalLine(session.error, session.metadata) : undefined;
      if (cliLine !== undefined) process.stdout.write(`${cliLine}\n`);
      if (session.result !== undefined) {
        printSubagentRunResult({
          result: subagentRunResultToJson(session.result),
          traceEvents: trace.events.length,
          withRunId: false,
          ...(traceOut !== undefined ? { traceOut } : {})
        });
      }
      // A refused spawn has no run result: say it failed, with its code, before the message.
      if (session.result === undefined && session.status === "failed") process.stdout.write(`Status: failed${session.error !== undefined ? ` (${session.error})` : ""}\n`);
      if (session.message !== undefined) process.stdout.write(`${cliRefusalMessage(session.message)}\n`);
      if (childRefusal !== undefined) {
        process.stdout.write(`${childRefusalLine(childRefusal)}\n`);
      }
      // The session id is the one id that replay and list accept.
      const storeFlag = sessionStorePath !== undefined ? ` --store ${resolvedSessionStorePath}` : "";
      process.stdout.write(`Subagent session: ${session.id} (omega subagent replay ${session.id}${storeFlag})\nSession store: ${resolvedSessionStorePath}\n`);
    }

    return session.status === "succeeded" ? 0 : 1;
  }

  const started = await supervisor.start({
    task,
    profile,
    sandbox,
    trace: teeWithDefaultTraceEgress(trace),
    parent: {
      traceId: "trace_cli_subagent",
      runId: "run_cli_subagent"
    },
    ...(stdin !== undefined ? { stdin } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    metadata: {
      source: "omega-cli",
      workspace: cwd
    }
  });
  const session = await supervisor.wait(started.id);
  supervisor.dispose();

  const traceOut = valueAfter(args, "--trace-out");
  if (traceOut) {
    await mkdir(path.dirname(traceOut), { recursive: true });
    await writeFile(traceOut, `${JSON.stringify(trace.events, null, 2)}\n`, "utf8");
  }

  // A refused spawn has no run result: the refusal lines of the recorded path, with no session or store line.
  if (session.result === undefined) {
    const fix = refusalFix(session.error, session.metadata);
    if (hasFlag(args, "--json")) {
      writeJson({
        status: session.status,
        code: session.error ?? null,
        message: session.message !== undefined ? cliRefusalMessage(session.message) : null,
        ...(fix !== undefined ? { fix } : {}),
        traceEvents: trace.events.length,
        ...(traceOut !== undefined ? { traceOut } : {})
      });
    } else {
      const cliLine = session.error !== undefined ? cliRefusalLine(session.error, session.metadata) : undefined;
      if (cliLine !== undefined) process.stdout.write(`${cliLine}\n`);
      process.stdout.write(`Status: failed${session.error !== undefined ? ` (${session.error})` : ""}\n`);
      if (session.message !== undefined) process.stdout.write(`${cliRefusalMessage(session.message)}\n`);
    }
    return 1;
  }

  const result = session.result;
  const childRefusal = result.status !== "succeeded" ? childRefusalCode(result.stdout, result.stderr) : undefined;
  if (hasFlag(args, "--json")) {
    writeJson({
      result: subagentRunResultToJson(result),
      traceEvents: trace.events.length,
      ...(childRefusal !== undefined ? { childRefusal } : {}),
      ...(traceOut !== undefined ? { traceOut } : {})
    });
  } else {
    printSubagentRunResult({
      result: subagentRunResultToJson(result),
      traceEvents: trace.events.length,
      ...(traceOut !== undefined ? { traceOut } : {})
    });
    if (childRefusal !== undefined) {
      process.stdout.write(`${childRefusalLine(childRefusal)}\n`);
    }
  }

  return result.status === "succeeded" ? 0 : 1;
}

/**
 * What a refusal tells a command-line user to do: the core message names the SDK option, this names the flag and a value that
 * admits the spawn (the refused depth, or one more than the live count), or <n> when the session does not carry the number.
 */
function cliRefusalLine(code: string, metadata: JsonObject | undefined): string | undefined {
  const depth = metadata !== undefined ? ownField(metadata, "refusalDepth") : undefined;
  const live = metadata !== undefined ? ownField(metadata, "refusalLive") : undefined;
  if (code === SUBAGENT_DEPTH_LIMIT_CODE) {
    return `From the CLI: pass --max-depth ${typeof depth === "number" ? depth : "<n>"} (or Infinity). The depth comes from OMEGA_SUBAGENT_DEPTH, which a parent Omega process sets.`;
  }
  if (code === SUBAGENT_CONCURRENCY_LIMIT_CODE) {
    return `From the CLI: pass --max-concurrent ${typeof live === "number" ? live + 1 : "<n>"} (or Infinity). The cap counts the sessions of this one omega process.`;
  }
  return undefined;
}

/** The core refusal message in the CLI's words: the SDK option names become the flags that set them. */
export function cliRefusalMessage(message: string): string {
  return message.replace(/\bmaxDepth\b/g, "--max-depth").replace(/\bmaxConcurrent\b/g, "--max-concurrent");
}

/** The `fix` object of a cap refusal in --json: the flag that lifts the cap, its limit, and the depth or the live count. */
function refusalFix(code: string | undefined, metadata: JsonObject | undefined): JsonObject | undefined {
  const limit = metadata !== undefined ? ownField(metadata, "refusalLimit") : undefined;
  if (typeof limit !== "number" || metadata === undefined) {
    return undefined;
  }
  const depth = ownField(metadata, "refusalDepth");
  const live = ownField(metadata, "refusalLive");
  if (code === SUBAGENT_DEPTH_LIMIT_CODE && typeof depth === "number") {
    return { flag: "--max-depth", limit, depth };
  }
  if (code === SUBAGENT_CONCURRENCY_LIMIT_CODE && typeof live === "number") {
    return { flag: "--max-concurrent", limit, live };
  }
  return undefined;
}

/**
 * The refusal code of a child that was itself an `omega subagent run`, read from the two forms that command prints:
 * the text line `Status: failed (<code>)` or the JSON field `"code": "<code>"`. Only the two cap codes match.
 */
function childRefusalCode(stdout: string, stderr: string): string | undefined {
  for (const text of [stdout, stderr]) {
    const match = /^Status: failed \((subagent_(?:depth|concurrency)_limit)\)$/m.exec(text) ?? /^\s*"code": "(subagent_(?:depth|concurrency)_limit)",?$/m.exec(text);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return undefined;
}

function childRefusalLine(code: string): string {
  return `Child subagent refused: ${code}. Its output above gives the reason; omega subagent list --store <the child's store> shows it again.`;
}

/** The value flags of `subagent run`: each takes the next token as its value. */
const SUBAGENT_RUN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--command", "--task", "--task-file", "--timeout-ms", "--runtime", "--cwd", "--env", "--stdin", "--pass-env", "--profile-id", "--profile-name",
  "--max-depth", "--max-concurrent", "--store", "--subagent-session-store", "--trace-out"
]);
const SUBAGENT_RUN_BOOLEAN_FLAGS: ReadonlySet<string> = new Set(["--json", "--inherit-env", "--no-record-session"]);

/**
 * Splits `subagent run` arguments into this run's own and the child's: `--arg <value>` takes the next token verbatim (even one that
 * starts with --), and `--arg=<value>` takes the rest of the token. A trailing `--arg`, or `--flag=value` for another run flag, would be
 * dropped, so each is refused.
 */
function splitSubagentRunArgs(args: readonly string[]): { args: string[]; childArgs: string[] } {
  const own: string[] = [];
  const childArgs: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--arg") {
      if (index + 1 >= args.length) {
        throw new Error("--arg needs a value: write --arg <value> (the next word is passed to the command as it is), or --arg=<value>.");
      }
      childArgs.push(args[index + 1]!);
      index += 1;
    } else if (arg.startsWith("--arg=")) {
      childArgs.push(arg.slice("--arg=".length));
    } else if (SUBAGENT_RUN_VALUE_FLAGS.has(arg)) {
      own.push(arg);
      if (index + 1 < args.length) {
        own.push(args[index + 1]!);
        index += 1;
      }
    } else if (arg.startsWith("--") && arg.includes("=")) {
      const flag = arg.slice(0, arg.indexOf("="));
      if (SUBAGENT_RUN_VALUE_FLAGS.has(flag) || SUBAGENT_RUN_BOOLEAN_FLAGS.has(flag)) {
        throw new Error(`${arg} is not read: write ${SUBAGENT_RUN_VALUE_FLAGS.has(flag) ? `${flag} <value> as two words` : `${flag} with no value`}. Only --arg takes the --arg=<value> form.`);
      }
      own.push(arg);
    } else {
      own.push(arg);
    }
  }
  return { args: own, childArgs };
}

/** `--max-depth` / `--max-concurrent`: a positive whole number or Infinity, else an error that names the flag. */
function capFromArgs(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (value === undefined) {
    return undefined;
  }
  if (value === "Infinity") {
    return Infinity;
  }
  if (/^[1-9][0-9]*$/.test(value) && Number.isSafeInteger(Number(value))) {
    return Number(value);
  }
  throw new Error(`${flag} takes a positive whole number or Infinity, not ${JSON.stringify(value)}.`);
}

/** The statuses a saved session can have, in lifecycle order. */
const SUBAGENT_SESSION_STATUSES: readonly string[] = ["queued", "running", "cancel_requested", "succeeded", "failed", "timed_out", "cancelled"];

async function subagentList(args: string[]): Promise<number> {
  const storePath = valueAfter(args, "--store") ?? valueAfter(args, "--subagent-session-store") ?? ".omega/subagent-sessions.json";
  const status = valueAfter(args, "--status");
  if (status !== undefined && !SUBAGENT_SESSION_STATUSES.includes(status)) {
    throw new Error(`Unknown --status ${JSON.stringify(status)}. Valid statuses: ${SUBAGENT_SESSION_STATUSES.join(", ")}. A refused run is failed, with its code (subagent_depth_limit or subagent_concurrency_limit): use --status failed.`);
  }
  const sessions = (await new FileSubagentSessionStore(storePath).list()).filter((session) => status === undefined || session.status === status);
  const rows = sessions.map((session) => ({
    id: session.id,
    status: session.status,
    // A parent whose child was a refused omega subagent run lists with a code-style label of its own.
    code: session.error ?? (session.result !== undefined && session.status !== "succeeded" && childRefusalCode(session.result.stdout, session.result.stderr) !== undefined ? "child_refused" : null),
    createdAt: session.createdAt,
    message: session.message ?? null
  }));
  if (hasFlag(args, "--json")) {
    writeJson(rows);
  } else if (rows.length === 0) {
    process.stdout.write(status !== undefined ? `No ${status} subagent sessions in ${storePath}.\n` : `No subagent sessions in ${storePath}.\n`);
  } else {
    for (const row of rows) {
      process.stdout.write(`${[row.id, row.status, row.code ?? "-", row.createdAt, ...(row.message !== null ? [row.message] : [])].join("  ")}\n`);
    }
  }
  return 0;
}

async function subagentReplay(args: string[]): Promise<number> {
  const sessionId = valueAfter(args, "--session-id") ?? args[0];
  if (!sessionId) {
    throw new Error("Usage: omega subagent replay <sessionId> [--store .omega/subagent-sessions.json] [--json]");
  }
  const storePath = valueAfter(args, "--store") ?? valueAfter(args, "--subagent-session-store") ?? ".omega/subagent-sessions.json";
  const previewChars = optionalInt(args, "--preview-chars");
  const store = new FileSubagentSessionStore(storePath);
  const session = await store.get(sessionId);
  if (!session) {
    throw new Error(`Unknown subagent session: ${sessionId}`);
  }
  const replay = createSubagentSessionReplay(session, previewChars !== undefined ? { previewChars } : {});
  const payload = {
    replay: subagentSessionReplayToJson(replay),
    store: storePath
  };
  if (hasFlag(args, "--json")) {
    writeJson(payload);
  } else {
    printSubagentSessionReplay(payload);
  }
  return hasFlag(args, "--check") && replay.findings.some((finding) => finding.severity === "critical") ? 1 : 0;
}

async function subagentReplayCompare(args: string[]): Promise<number> {
  const positional = positionalArgs(args, [
    "--baseline",
    "--from",
    "--candidate",
    "--to",
    "--store",
    "--subagent-session-store",
    "--preview-chars",
    "--max-duration-regression-ms",
    "--max-transcript-byte-growth",
    "--out"
  ]);
  const baselineId = valueAfter(args, "--baseline") ?? valueAfter(args, "--from") ?? positional[0];
  const candidateId = valueAfter(args, "--candidate") ?? valueAfter(args, "--to") ?? positional[1];
  if (!baselineId || !candidateId) {
    throw new Error("Usage: omega subagent replay-compare (--baseline <sessionId>|--from <sessionId>) (--candidate <sessionId>|--to <sessionId>) [--store .omega/subagent-sessions.json] [--json] (omega subagent --help lists every flag)");
  }
  const storePath = valueAfter(args, "--store") ?? valueAfter(args, "--subagent-session-store") ?? ".omega/subagent-sessions.json";
  const previewChars = optionalInt(args, "--preview-chars");
  const store = new FileSubagentSessionStore(storePath);
  const baselineSession = await store.get(baselineId);
  if (!baselineSession) {
    throw new Error(`Unknown baseline subagent session: ${baselineId}`);
  }
  const candidateSession = await store.get(candidateId);
  if (!candidateSession) {
    throw new Error(`Unknown candidate subagent session: ${candidateId}`);
  }
  const replayOptions = previewChars !== undefined ? { previewChars } : {};
  const baseline = createSubagentSessionReplay(baselineSession, replayOptions);
  const candidate = createSubagentSessionReplay(candidateSession, replayOptions);
  const maxDurationRegressionMs = optionalInt(args, "--max-duration-regression-ms");
  const maxTranscriptByteGrowth = optionalInt(args, "--max-transcript-byte-growth");
  const comparison = compareSubagentSessionReplays(baseline, candidate, {
    ...(maxDurationRegressionMs !== undefined ? { maxDurationRegressionMs } : {}),
    ...(maxTranscriptByteGrowth !== undefined ? { maxTranscriptByteGrowth } : {}),
    ...(hasFlag(args, "--require-same-profile") ? { requireSameProfile: true } : {})
  });
  const payload = {
    comparison: subagentSessionReplayComparisonToJson(comparison),
    baseline: subagentSessionReplayToJson(baseline),
    candidate: subagentSessionReplayToJson(candidate),
    store: storePath
  };
  const outPath = valueAfter(args, "--out");
  if (outPath !== undefined) {
    await writeJsonFile(outPath, payload);
  }
  if (hasFlag(args, "--json")) {
    writeJson(payload);
  } else {
    printSubagentSessionReplayComparison(payload);
  }
  return hasFlag(args, "--check") && !comparison.passed ? 1 : 0;
}

function printSubagentRunResult(input: {
  readonly result: JsonObject;
  readonly traceEvents: number;
  readonly traceOut?: string;
  /** Print the run's own id; off for a saved session, whose session id is the one replay accepts. */
  readonly withRunId?: boolean;
}): void {
  const evidence = isJsonObject(input.result.evidence) ? input.result.evidence : {};
  const stdout = String(evidence.stdoutPreview ?? "");
  const stderr = String(evidence.stderrPreview ?? "");
  const commandLine = Array.isArray(evidence.commandLine) ? evidence.commandLine.map(String).join(" ") : String(input.result.command ?? "");
  const lines = [
    input.withRunId !== false ? `Subagent: ${String(input.result.id ?? "")}` : undefined,
    `Status: ${String(input.result.status ?? "")}`,
    `Runtime: ${String(input.result.runtime ?? "")}`,
    `Command: ${commandLine}`,
    `Exit code: ${String(input.result.exitCode ?? "")}`,
    `Duration: ${String(input.result.durationMs ?? 0)}ms`,
    `Trace events: ${input.traceEvents}`,
    input.traceOut ? `Trace output: ${input.traceOut}` : undefined,
    "",
    `Summary: ${String(input.result.summary ?? "")}`,
    // Empty output blocks are left out.
    ...(stdout !== "" ? ["", "Stdout:", stdout] : []),
    ...(stderr !== "" ? ["", "Stderr:", stderr] : [])
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printSubagentSessionReplay(input: {
  readonly replay: JsonObject;
  readonly store: string;
}): void {
  const replay = input.replay;
  const profile = isJsonObject(replay.profile) ? replay.profile : {};
  const budget = isJsonObject(replay.budget) ? replay.budget : {};
  const transcript = isJsonObject(replay.transcript) ? replay.transcript : {};
  const timeline = Array.isArray(replay.timeline) ? replay.timeline.filter(isJsonObject) : [];
  const allFindings = Array.isArray(replay.findings) ? replay.findings.filter(isJsonObject) : [];
  // A refused spawn is one finding, the refusal: the failure it implies is not repeated.
  const refused = allFindings.some((finding) => finding.code === "refused_before_start");
  const findings = refused ? allFindings.filter((finding) => finding.code !== "subagent_failed") : allFindings;
  const stdoutPreview = String(transcript.stdoutPreview ?? "");
  const stderrPreview = String(transcript.stderrPreview ?? "");
  const lines = [
    `Subagent replay: ${String(replay.sessionId ?? "")}`,
    `Status: ${String(replay.status ?? "")}`,
    `Profile: ${String(profile.id ?? "")} (${String(profile.runtime ?? "")})`,
    `Store: ${input.store}`,
    `Budget: ${String(budget.maxDurationMs ?? "")}ms${budget.durationMs !== undefined ? `, duration ${String(budget.durationMs)}ms` : ""}`,
    `Timeline: ${timeline.length}`,
    `Findings: ${findings.length}`,
    "",
    `Summary: ${cliRefusalMessage(String(replay.summary ?? ""))}`,
    "",
    "Timeline:",
    ...timeline.map((event) => `- ${String(event.at ?? "")} ${String(event.kind ?? "")}: ${cliRefusalMessage(String(event.summary ?? ""))}`),
    "",
    "Findings:",
    ...(findings.length
      ? findings.map((finding) => `- ${String(finding.severity ?? "")} ${String(finding.code ?? "")}: ${cliRefusalMessage(String(finding.summary ?? ""))}`)
      : ["- none"]),
    // Empty output blocks are left out.
    ...(stdoutPreview !== "" ? ["", "Stdout preview:", stdoutPreview] : []),
    ...(stderrPreview !== "" ? ["", "Stderr preview:", stderrPreview] : [])
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printSubagentSessionReplayComparison(input: {
  readonly comparison: JsonObject;
  readonly baseline: JsonObject;
  readonly candidate: JsonObject;
  readonly store: string;
}): void {
  const comparison = input.comparison;
  const metrics = isJsonObject(comparison.metrics) ? comparison.metrics : {};
  const changes = Array.isArray(comparison.changes) ? comparison.changes.filter(isJsonObject) : [];
  const lines = [
    `Subagent replay comparison: ${String(comparison.id ?? "")}`,
    `Protocol: ${String(comparison.protocol ?? "")}`,
    `Store: ${input.store}`,
    `Baseline: ${String(input.baseline.sessionId ?? "")} (${String(input.baseline.status ?? "")})`,
    `Candidate: ${String(input.candidate.sessionId ?? "")} (${String(input.candidate.status ?? "")})`,
    `Passed: ${String(comparison.passed ?? false)}`,
    `Regressed: ${String(comparison.regressed ?? false)}`,
    `Score: ${String(comparison.score ?? "")}`,
    `Critical findings: ${String(metrics.baselineCriticalFindings ?? 0)} -> ${String(metrics.candidateCriticalFindings ?? 0)}`,
    `Warning findings: ${String(metrics.baselineWarningFindings ?? 0)} -> ${String(metrics.candidateWarningFindings ?? 0)}`,
    metrics.durationDeltaMs !== undefined ? `Duration delta: ${String(metrics.durationDeltaMs)}ms` : undefined,
    `Transcript bytes: ${String(metrics.baselineTranscriptBytes ?? 0)} -> ${String(metrics.candidateTranscriptBytes ?? 0)}`,
    "",
    `Summary: ${String(comparison.summary ?? "")}`,
    "",
    "Changes:",
    ...(changes.length
      ? changes.map((change) => `- ${String(change.severity ?? "")} ${String(change.kind ?? "")}.${String(change.code ?? "")}: ${String(change.summary ?? "")}`)
      : ["- none"])
  ].filter((line): line is string => line !== undefined);
  process.stdout.write(`${lines.join("\n")}\n`);
}

function printSubagentRunHelp(): void {
  process.stdout.write(`${SUBAGENT_RUN_USAGE}

--max-depth <n|Infinity> raises the spawn depth limit (3 by default); OMEGA_SUBAGENT_DEPTH carries the depth from a parent Omega process.
--max-concurrent <n|Infinity> sets the live-session cap (20 by default). It counts the sessions of this one omega process, and each run starts one session.
There is no cap across separate omega processes; --max-concurrent counts the sessions of this one process only. To run several command-line workers under one limit, start them from one process with omega delegated-work worker-pool <sessionId> --worker ... --concurrency N.
A refused run prints the flag and value to use first, then Status: failed with its code and a message, and exits 1. omega subagent --help lists every flag.
`);
}

function printSubagentHelp(): void {
  process.stdout.write(`omega subagent

Commands:
  omega subagent run --command <cli> (--task "..."|--task-file <path|->) [--arg value] [--cwd .] [--stdin "..."] [--env KEY=value] [--inherit-env] [--pass-env NAME] [--timeout-ms 120000] [--max-depth 3] [--max-concurrent 20] [--store .omega/subagent-sessions.json] [--no-record-session] [--json]
  omega subagent list [--store .omega/subagent-sessions.json] [--status <status>] [--json]
  omega subagent replay <sessionId> [--store .omega/subagent-sessions.json] [--preview-chars 4000] [--check] [--json]
  omega subagent replay-compare (--baseline <sessionId>|--from <sessionId>) (--candidate <sessionId>|--to <sessionId>) [--store .omega/subagent-sessions.json] [--preview-chars 4000] [--max-duration-regression-ms N] [--max-transcript-byte-growth 65536] [--require-same-profile] [--out comparison.json] [--check] [--json]

Examples:
  omega subagent run --command agent-cli --arg exec --task "Inspect this repo and summarize risks."
  omega subagent run --command review-cli --arg run --task-file prompt.md --cwd ./workspace
  omega subagent list --status failed
  omega subagent replay subagent_session_123 --json
  omega subagent replay-compare --baseline subagent_session_good --candidate subagent_session_new --check

Subagent commands run through Omega's sandbox abstraction and return bounded stdout/stderr evidence plus trace events.
The task is written to the command's standard input unless --stdin gives other input; --task-file - reads the task from Omega's own standard input.
The worker starts from a minimal environment: PATH, HOME, the temp, locale and terminal variables, and --env values. --pass-env NAME copies one more host variable (repeatable); --inherit-env passes the whole host environment. Session redaction selects host values of at least eight characters from recognized secret-variable names. Explicit worker values with strong secret names are also selected, including shorter values. Saved free-text fields mask selected values; command-line fields require at least eight characters. Other fields are unchanged.
Every run is saved as a supervised session, in .omega/subagent-sessions.json unless --store names another file, so it can be replayed or lowered into delegated-work evidence. --no-record-session runs without saving a session.
Replay turns a persisted supervised session into an omega-subagent-session-replay/v0 timeline with budget, transcript preview, and findings.
Replay comparison turns two persisted sessions into an omega-subagent-session-replay-comparison/v0 regression packet for eval and release review.
The baseline and candidate ids may also be given positionally, in that order. --out writes the packet as JSON.
In the packet, regressed is true on any warning. A candidate slower than the baseline by more than --max-duration-regression-ms is one (by default the larger of 250 ms and 10% of the baseline's duration; pass 0 to flag any slowdown), and transcript growth above --max-transcript-byte-growth (65536 bytes by default) is one too.
--check exits 1 only when passed is false, that is on a critical change such as a candidate that did not succeed where the baseline did; --require-same-profile makes a profile or runtime change critical.
Use repeated --arg flags to pass command arguments without shell evaluation. --arg <value> passes the next word as it is, even one that starts with -- (such as --max-depth for a child omega subagent run); --arg=<value> passes the rest of the word.
The run prints one id, the subagent session id, which replay and list accept. Empty Stdout and Stderr blocks are left out.
A subagent spawn is refused past depth 3; OMEGA_SUBAGENT_DEPTH carries the depth from a parent Omega process, and --max-depth <n|Infinity> raises the limit. A refused run prints the flag to use first, then Status: failed with its code and a message, and exits 1. With --json the top-level status, code and message hold the same facts, and fix holds the flag, its limit and the depth (or the live count).
A parent run whose child was a refused omega subagent run prints Child subagent refused: <code> (childRefusal in --json); the child's store has the full record.
The concurrency cap applies per supervisor process (20 live sessions): separate omega subagent run processes do not count each other's sessions, and --max-concurrent <n|Infinity> changes it for one process. Each run starts one session, so --max-concurrent has no effect on a single run. There is no cap across separate omega processes; to run several command-line workers under one limit, start them from one process with omega delegated-work worker-pool <sessionId> --worker ... --concurrency N.
A refused or finished run is found again with the list command: one line per saved session (id, status, code, time, and the message of a refusal); replay then shows its timeline, and for a refused run the message. --status takes queued, running, cancel_requested, succeeded, failed, timed_out or cancelled; a refused run is failed, with its code.
The task goes to the command's standard input, so a command that reads it (cat, an agent CLI) shows it; echo ignores standard input and prints nothing.
`);
}

export async function subagentTaskFromArgs(args: string[]): Promise<string> {
  const inline = valueAfter(args, "--task");
  if (inline !== undefined) {
    return inline;
  }
  const taskFile = valueAfter(args, "--task-file");
  if (taskFile === "-") {
    return readStdin();
  }
  if (taskFile) {
    return readFile(taskFile, "utf8");
  }
  throw new Error(SUBAGENT_RUN_USAGE);
}

/** The `subagent run` usage, shared by both of its refusals. */
export const SUBAGENT_RUN_USAGE = "Usage: omega subagent run --command <cli> (--task \"...\"|--task-file <path|->) [--arg exec] [--cwd .] [--stdin \"...\"]\nThe task is written to the command's standard input unless --stdin is given; --task-file - reads it from Omega's own standard input.";

export function subagentRuntimeFromArgs(args: string[], command: string): SubagentRuntimeKind {
  const runtime = valueAfter(args, "--runtime");
  if (!runtime) {
    return inferRuntime(command);
  }
  if (
    runtime === "code-agent" ||
    runtime === "review-agent" ||
    runtime === "local-gateway" ||
    runtime === "local-operator" ||
    runtime === "omega" ||
    runtime === "shell" ||
    runtime === "custom"
  ) {
    return runtime;
  }
  throw new Error(`Unsupported subagent runtime: ${runtime}`);
}

export function envFromArgs(args: string[]): Record<string, string> | undefined {
  const entries = valuesAfter(args, "--env");
  if (!entries.length) {
    return undefined;
  }
  const env: Record<string, string> = {};
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    if (separator <= 0) {
      throw new Error(`Invalid --env value: ${entry}. Expected KEY=value.`);
    }
    env[entry.slice(0, separator)] = entry.slice(separator + 1);
  }
  return env;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function positionalArgs(args: string[], valueFlags: readonly string[] = []): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    values.push(arg);
  }
  return values;
}

function optionalInt(args: string[], flag: string): number | undefined {
  const value = valueAfter(args, flag);
  if (!value) {
    return undefined;
  }
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

async function readStdin(): Promise<string> {
  return readStdinBounded(process.stdin);
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function writeJsonFile(outputPath: string, value: unknown): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  const outputDir = path.dirname(outputPath);
  const tempPath = path.join(outputDir, `.${path.basename(outputPath)}.${process.pid}.${randomUUID()}.tmp`);
  await mkdir(outputDir, { recursive: true });
  try {
    await writeFile(tempPath, content, "utf8");
    await rename(tempPath, outputPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw error;
  }
}
