// Serve mode (opt-in): OMEGA_JOURNEY_SERVE=1 with OMEGA_RUNS_SERVER and OMEGA_RUNS_TOKEN_FILE sends every agent
// run of the journey's measurements (agent.ts measure(), step 5's held-out replays) to an `omega serve` with the
// shipped CLI, `omega runs create --entry <entry> --json`, and waits for it with `omega runs join <id> --json`.
// The server runs it: serve-entry.ts calls the shipped runAgent in the server's worker, with the version's spec,
// its model calls sent to this journey's relay (the same per-run relay URL as in-process) and its tool calls sent
// back here (ToolHost), where the journey's own tools run. The whole RunOutput and the run's trace events come
// back too, so the journey grades the same answers and step 2 reads the same trace events.
//
// The server must serve the project serve-project.ts writes (one entry per version, set and case, so each run
// is named by its entry: "v1.held-out.h-closed-keep", label "v1 · held-out · h-closed-keep"): the runs API has
// no title field, and `omega serve` loads its entries when it starts.
//
// Without OMEGA_JOURNEY_SERVE the journey runs every agent in this process, exactly as before (agentRun()).
// Stays in this process in serve mode too: step 4's forging run (it needs the forge engine and the review
// gate in this process) and the omega CLI commands of steps 2 and 3, which are not agent runs.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent, type AgentSpec, type JsonObject, type RunOutput, type ToolDefinition, type TraceEvent, type TraceSink } from "@omega/core";
import type { ModelRelay } from "./relay.ts";
import { omega, type CommandRun } from "./journey.ts";

export const SERVE_VARIABLE = "OMEGA_JOURNEY_SERVE";

export interface ServeConfig {
  /** The omega serve URL (OMEGA_RUNS_SERVER). */
  readonly server: string;
  /** The file holding the server's bearer token (OMEGA_RUNS_TOKEN_FILE). Never read here: the omega CLI reads it. */
  readonly tokenFile: string;
}

/** Serve mode from the environment: undefined when OMEGA_JOURNEY_SERVE is not 1, else the server or what is missing. */
export function serveConfig(env: NodeJS.ProcessEnv = process.env): ServeConfig | { readonly missing: string } | undefined {
  if (env[SERVE_VARIABLE] !== "1") return undefined;
  const missing = ["OMEGA_RUNS_SERVER", "OMEGA_RUNS_TOKEN_FILE"].filter((name) => (env[name] ?? "") === "");
  if (missing.length > 0) return { missing: missing.join(", ") };
  return { server: env.OMEGA_RUNS_SERVER!.replace(/\/+$/, ""), tokenFile: env.OMEGA_RUNS_TOKEN_FILE! };
}

/** The one line serve mode prints at the start: where the runs are, and what Console does and does not show. */
export const serveLine = (url: string) =>
  `runs are recorded on omega serve at ${url}; Console shows them under Operate > Core runs; versions appear as titled runs, not as a version history`;

// ---- run names --------------------------------------------------------------------------------------

/** One run's name: the version of the agent, the case set, the case. */
export interface RunName { readonly version: string; readonly set: string; readonly caseId: string }
/** The entry a run is created on: "v1.held-out.h-closed-keep" (an entry id allows letters, digits, ".", "_" and "-"). */
export const entryIdOf = (name: RunName) => `${name.version}.${name.set}.${name.caseId}`;
/** The run's title, the entry's label: "v1 · held-out · h-closed-keep". */
export const titleOf = (name: RunName) => `${name.version} · ${name.set} · ${name.caseId}`;

/** Step 5's names for the versions it replays, by version hash (set by step5-living.ts; empty in-process). */
const versionNames = new Map<string, string>();
export function nameVersion(hash: string, name: string): void {
  versionNames.set(hash, name);
}

/**
 * The name of the run with this relay run key ("<prefix>/<case id>"): which version of the agent, on which set.
 * Steps 1 to 4 name a version by the step that made it; step 5 by its living-agent version (v0, v1) or candidate.
 */
export function runNameOf(runKey: string): RunName {
  const [prefix = "", caseId = ""] = runKey.split("/");
  const fixed: Record<string, readonly [string, string]> = {
    "s1-baseline-heldout": ["step1", "held-out"],
    "s2-fit": ["step1", "fit"],
    "s2-candidate-heldout": ["step2-candidate", "held-out"],
    "s3-heldout": ["step3", "held-out"],
    "s4-heldout": ["step4", "held-out"],
    "s5-serve-day1": ["v0", "day-1"],
    "s5-serve-day2": ["v1", "day-2"]
  };
  const known = fixed[prefix];
  if (known !== undefined) return { version: known[0], set: known[1], caseId };
  const hash = /^s5-heldout-([0-9a-f]{8})$/.exec(prefix)?.[1];
  const version = hash === undefined ? undefined : versionNames.get(hash);
  if (version === undefined) throw new Error(`serve mode: no version name for the run ${runKey}`);
  return { version, set: "held-out", caseId };
}

// ---- the tool host: the journey's tools, run here for the server's runs -------------------------------

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (text += chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(text || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

/** What the server's run sends back at its end: its RunOutput and trace events, as JSON. */
interface Returned { readonly output: RunOutput; readonly events: TraceEvent[] }

interface Ticket {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly tools: ReadonlyMap<string, ToolDefinition<any, any>>;
  returned?: Returned;
}

/** A loopback HTTP server that runs the journey's tools for the server's runs, one ticket per run. */
export class ToolHost {
  private readonly tickets = new Map<string, Ticket>();
  private server: Server | undefined;
  origin = "";

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const match = /^\/(t|r)\/([^/]+)(?:\/([^/]+))?$/.exec(req.url ?? "");
      const decode = (part: string | undefined) => {
        try {
          return decodeURIComponent(part ?? "");
        } catch {
          return undefined;
        }
      };
      const id = match === null ? undefined : decode(match[2]);
      const ticket = id === undefined ? undefined : this.tickets.get(id);
      if (req.method !== "POST" || match === null || ticket === undefined) {
        send(404, { error: "no such run" });
        return;
      }
      readJson(req).then(async (body) => {
        if (match[1] === "r") {
          ticket.returned = body as Returned;
          send(200, { ok: true });
          return;
        }
        const tool = ticket.tools.get(decode(match[3]) ?? "");
        if (tool === undefined) {
          send(404, { error: "no such tool" });
          return;
        }
        try {
          // The journey's tools read only their input (the forged tool runs in its own forge sandbox).
          const value: unknown = await tool.execute((body as { input?: unknown }).input, {} as never);
          send(200, { ok: true, value });
        } catch (error) {
          send(200, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
      }).catch(() => send(400, { error: "bad request" }));
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  open(tools: readonly ToolDefinition<any, any>[]): string {
    const id = randomUUID();
    this.tickets.set(id, { tools: new Map(tools.map((t) => [t.name, t])) });
    return id;
  }

  /** What the run sent back, and the ticket closed. */
  take(id: string): Returned | undefined {
    const returned = this.tickets.get(id)?.returned;
    this.tickets.delete(id);
    return returned;
  }

  async close(): Promise<void> {
    if (this.server === undefined) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
  }
}

// ---- the session ------------------------------------------------------------------------------------

/** What one serve-mode run carries as its input (serve-entry.ts CaseInput). */
export interface ServeRunInput {
  readonly title: string;
  readonly question: string;
  readonly spec: AgentSpec;
  readonly maxTurns: number;
  readonly wire: "anthropic" | "chat-completions";
  readonly model: string;
  readonly providerId: string;
  readonly baseUrl: string;
  readonly toolHost: string;
  readonly ticket: string;
  readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: JsonObject }[];
}

/** The omega CLI arguments of one serve-mode run: create it on its entry, then wait for it. */
export const createArgs = (entryId: string, inputFile: string) => ["runs", "create", "--entry", entryId, "--input-file", inputFile, "--json"];
export const joinArgs = (runId: string, timeoutSeconds: number) => ["runs", "join", runId, "--timeout", String(timeoutSeconds), "--json"];
/** How long `omega runs join` waits for one run (a live model run of up to 6 turns). */
export const JOIN_TIMEOUT_S = 900;

/** One recorded run: its id on the server, its entry and title. */
export interface ServedRun { readonly runId: string; readonly entryId: string; readonly title: string }

export class ServeSession {
  readonly host = new ToolHost();
  /** Every run this session created on the server, in the order they were created. */
  readonly runs: ServedRun[] = [];
  private readonly dir = mkdtempSync(join(tmpdir(), "omega-rsi-journey-serve-"));

  constructor(readonly config: ServeConfig, private readonly relay: ModelRelay) {}

  async start(): Promise<void> {
    await this.host.start();
  }

  async close(): Promise<void> {
    try {
      await saveWalkEvaluations(this, this.runs);
    } finally {
      try {
        await this.host.close();
      } finally {
        rmSync(this.dir, { recursive: true, force: true });
      }
    }
  }

  /** An environment for the omega CLI: the relay's (no model route, no key) plus the server pair. */
  private env(): NodeJS.ProcessEnv {
    return { ...this.relay.cliEnv(join(this.dir, "home")), OMEGA_RUNS_SERVER: this.config.server, OMEGA_RUNS_TOKEN_FILE: this.config.tokenFile };
  }

  private async cli(args: readonly string[], timeoutMs?: number): Promise<{ run: CommandRun; json: { run?: { id?: string; status?: string; output?: unknown; error?: unknown } } }> {
    const run = await omega(args, this.dir, this.env(), timeoutMs);
    let json: { run?: { id?: string; status?: string; output?: unknown; error?: unknown } } = {};
    try {
      json = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}") as typeof json;
    } catch {
      // the message below names the command and its stderr
    }
    return { run, json };
  }

  /** One agent run on the server: created on its entry, joined, and its RunOutput and trace events returned. */
  async run(
    runKey: string,
    spec: AgentSpec,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tools: readonly ToolDefinition<any, any>[],
    question: string,
    options: { readonly trace?: TraceSink; readonly maxTurns: number }
  ): Promise<RunOutput> {
    const name = runNameOf(runKey);
    const entryId = entryIdOf(name);
    const title = titleOf(name);
    const ticket = this.host.open(tools);
    try {
      const input: ServeRunInput = {
        title, question, spec, maxTurns: options.maxTurns,
        wire: this.relay.choice.wire, model: this.relay.choice.model, providerId: this.relay.modelId, baseUrl: this.relay.baseUrl(runKey),
        toolHost: this.host.origin, ticket,
        tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: JSON.parse(JSON.stringify(t.inputSchema ?? {})) as JsonObject }))
      };
      mkdirSync(join(this.dir, "inputs"), { recursive: true });
      const file = join(this.dir, "inputs", `${ticket}.json`);
      writeFileSync(file, JSON.stringify(input));
      const created = await this.cli(createArgs(entryId, file));
      const runId = created.json.run?.id;
      if (created.run.exit !== 0 || runId === undefined) {
        throw new Error(`omega runs create --entry ${entryId} exited ${created.run.exit}: ${(created.run.stderr || created.run.stdout).trim().split("\n")[0] ?? ""}`);
      }
      this.runs.push({ runId, entryId, title });
      // The process gets a minute more than the join's own wait, so a run that does not stop in time is reported as such.
      const joined = await this.cli(joinArgs(runId, JOIN_TIMEOUT_S), (JOIN_TIMEOUT_S + 60) * 1000);
      if (joined.run.exit !== 0 || joined.json.run?.status !== "succeeded") {
        throw new Error(`omega runs join ${runId} (${title}): ${joined.json.run?.status ?? `exit ${joined.run.exit}`} ${JSON.stringify(joined.json.run?.error ?? joined.run.stderr.trim().split("\n")[0] ?? "")}`);
      }
      const returned = this.host.take(ticket);
      if (returned === undefined) throw new Error(`serve mode: run ${runId} (${title}) succeeded but sent no result back`);
      // The answer the server recorded as the run's output is the answer graded here.
      // The run's output is the tool step's result: { id, name, ok, content: { title, answer, tools } }.
      const shown = ((joined.json.run.output ?? {}) as { content?: { answer?: unknown } }).content ?? {};
      const answer = typeof returned.output.content === "string" ? returned.output.content : JSON.stringify(returned.output.content ?? "");
      if (shown.answer !== answer) throw new Error(`serve mode: run ${runId} (${title}) recorded another answer than it sent back`);
      for (const event of returned.events) options.trace?.record(event);
      return returned.output;
    } finally {
      this.host.take(ticket);
    }
  }

  /** Runs an omega CLI command through this session's runner and server/token environment. */
  async runCli(args: readonly string[], timeoutMs?: number): Promise<WalkCliResult> {
    const { run, json } = await this.cli(args, timeoutMs);
    const parsed: unknown = json;
    return {
      run,
      json: parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
    };
  }
}

let active: ServeSession | undefined;
/** The serve session of the current journey run (demo.ts sets it in serve mode), or undefined in-process. */
export const serveSession = () => active;
export function setServeSession(session: ServeSession | undefined): void {
  active = session;
}

/**
 * One agent run of the journey. In-process (the default): the shipped runAgent on the relay's provider for the
 * run key, exactly as the journey always ran it. In serve mode: the same run, on the server (ServeSession.run).
 */
export function agentRun(
  relay: ModelRelay,
  runKey: string,
  spec: AgentSpec,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tools: readonly ToolDefinition<any, any>[],
  question: string,
  options: { readonly trace: TraceSink; readonly maxTurns: number }
): Promise<RunOutput> {
  if (active !== undefined) return active.run(runKey, spec, tools, question, options);
  return runAgent({ spec, tools: [...tools] }, question, {
    providers: [relay.provider(runKey)],
    trace: options.trace,
    streaming: "off",
    maxTurns: options.maxTurns
  });
}

// ---- walk evaluations --------------------------------------------------------------------

/** How long `omega evaluators add` may run before timing out. */
export const WALK_EVALUATOR_ADD_TIMEOUT_S = 60;
/** How long `omega evaluators push` may run before timing out. */
export const WALK_EVALUATOR_PUSH_TIMEOUT_S = 60;
/** How long `omega runs evaluate` may run for one walked run before timing out. */
export const WALK_EVALUATOR_EVALUATE_TIMEOUT_S = 120;

export type WalkCliResult = { readonly run: CommandRun; readonly json: Record<string, unknown> };
export type WalkCliRunner = (args: readonly string[], timeoutMs?: number) => Promise<WalkCliResult>;

export interface WalkEvaluationSession {
  readonly config: ServeConfig;
  readonly dir?: string | undefined;
  readonly cli: WalkCliRunner;
  readonly print?: ((line: string) => void) | undefined;
}

export interface WalkEvaluationOutcome {
  readonly runId: string;
  readonly entryId: string;
  readonly evaluator: string;
  readonly ok: boolean;
  readonly passed?: boolean | undefined;
  readonly score?: number | undefined;
  readonly error?: string | undefined;
  readonly line: string;
}

/**
 * Serve mode only: registers and pushes the walk evaluator once (idempotent: `--force` on add, and `push`
 * exits 0 for both new and unchanged evaluators), then runs `omega runs evaluate` for the walked v0 and v1
 * `h-closed-keep` runs using the session's CLI runner with explicit timeouts. Prints one plain line per saved
 * evaluation; any failure prints one plain line with the cause and never throws.
 */
export async function saveWalkEvaluations(
  session: ServeSession | WalkEvaluationSession,
  served: readonly ServedRun[],
  print?: (line: string) => void
): Promise<{ readonly lines: readonly string[]; readonly results: readonly WalkEvaluationOutcome[] }> {
  const lines: string[] = [];
  const results: WalkEvaluationOutcome[] = [];
  const emit = (line: string) => {
    lines.push(line);
    const sessionPrint = session instanceof ServeSession ? undefined : session.print;
    const writer = print ?? sessionPrint ?? ((text: string) => { process.stdout.write(`${text}\n`); });
    writer(line);
  };
  let evaluatorName = "rsi-walk-closed-account";
  let scrub = (text: string) => text;
  const cleanCause = (raw: string): string => {
    const first = scrub(raw).trim().split("\n")[0]?.trim() ?? "";
    return (first || "unknown error").slice(0, 240);
  };
  const cliFailureCause = (run: CommandRun, timeoutS: number): string => {
    const raw = run.stderr.trim() || run.stdout.trim();
    if (run.exit === null) {
      if (raw === "") return `timed out after ${timeoutS} s`;
      const first = cleanCause(raw);
      if (/timed?\s*out/i.test(first)) return first;
      const suffix = ` (timed out after ${timeoutS} s)`;
      return `${first.slice(0, Math.max(0, 240 - suffix.length))}${suffix}`;
    }
    return cleanCause(raw || `exit ${String(run.exit)}`);
  };
  try {
    const { WALK_ENTRIES, WALK_EVALUATOR_NAME, buildWalkEvaluator, evaluatorCliArgs } = await import("./walk-evaluator.ts");
    const { scrubPaths } = await import("./paths.ts");
    evaluatorName = WALK_EVALUATOR_NAME;
    scrub = scrubPaths;
    const targets = [WALK_ENTRIES.v0, WALK_ENTRIES.v1]
      .map((entryId) => served.find((r) => r.entryId === entryId))
      .filter((r): r is ServedRun => r !== undefined);
    if (targets.length === 0) return { lines, results };
    const runCli: WalkCliRunner = session instanceof ServeSession
      ? (args, timeoutMs) => session.runCli(args, timeoutMs)
      : (args, timeoutMs) => session.cli(args, timeoutMs);
    const spec = buildWalkEvaluator();
    const evalTempDir = mkdtempSync(join(tmpdir(), "omega-rsi-journey-eval-"));
    let added: WalkCliResult;
    try {
      const evalFile = join(evalTempDir, `${WALK_EVALUATOR_NAME}.json`);
      writeFileSync(evalFile, `${JSON.stringify(spec, null, 2)}\n`);
      added = await runCli(evaluatorCliArgs.add(evalFile, WALK_EVALUATOR_NAME), WALK_EVALUATOR_ADD_TIMEOUT_S * 1000);
    } finally {
      rmSync(evalTempDir, { recursive: true, force: true });
    }
    if (added.run.exit !== 0) {
      const cause = cliFailureCause(added.run, WALK_EVALUATOR_ADD_TIMEOUT_S);
      emit(`serve mode: walk evaluator ${WALK_EVALUATOR_NAME} not registered: ${cause}`);
      return { lines, results };
    }
    const pushed = await runCli(
      evaluatorCliArgs.push(session.config.server, session.config.tokenFile, WALK_EVALUATOR_NAME),
      WALK_EVALUATOR_PUSH_TIMEOUT_S * 1000
    );
    if (pushed.run.exit !== 0) {
      const cause = cliFailureCause(pushed.run, WALK_EVALUATOR_PUSH_TIMEOUT_S);
      emit(`serve mode: walk evaluator ${WALK_EVALUATOR_NAME} not pushed: ${cause}`);
      return { lines, results };
    }
    for (const target of targets) {
      try {
        const evaluated = await runCli(
          evaluatorCliArgs.evaluate(target.runId, WALK_EVALUATOR_NAME),
          WALK_EVALUATOR_EVALUATE_TIMEOUT_S * 1000
        );
        if (evaluated.run.exit !== 0) {
          const cause = cliFailureCause(evaluated.run, WALK_EVALUATOR_EVALUATE_TIMEOUT_S);
          const line = `serve mode: evaluation not saved for ${target.runId} (${WALK_EVALUATOR_NAME}): ${cause}`;
          emit(line);
          results.push({ runId: target.runId, entryId: target.entryId, evaluator: WALK_EVALUATOR_NAME, ok: false, error: cause, line });
          continue;
        }
        const rawJson: unknown = evaluated.json;
        let body: Record<string, unknown> = rawJson !== null && typeof rawJson === "object" && !Array.isArray(rawJson)
          ? (rawJson as Record<string, unknown>)
          : {};
        if (typeof body["passed"] !== "boolean" || typeof body["score"] !== "number") {
          try {
            const parsed = JSON.parse(evaluated.run.stdout.trim().split("\n").at(-1) ?? "{}") as unknown;
            if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
              body = parsed as Record<string, unknown>;
            }
          } catch {
            // handled below
          }
        }
        const rawPassed = body["passed"];
        const rawScore = body["score"];
        if (typeof rawPassed !== "boolean" || typeof rawScore !== "number" || !Number.isFinite(rawScore)) {
          const cause = "invalid evaluation JSON response";
          const line = `serve mode: evaluation not saved for ${target.runId} (${WALK_EVALUATOR_NAME}): ${cause}`;
          emit(line);
          results.push({ runId: target.runId, entryId: target.entryId, evaluator: WALK_EVALUATOR_NAME, ok: false, error: cause, line });
          continue;
        }
        const line = `serve mode: evaluation ${target.runId} (${WALK_EVALUATOR_NAME}): passed: ${rawPassed}, score: ${rawScore}`;
        emit(line);
        results.push({ runId: target.runId, entryId: target.entryId, evaluator: WALK_EVALUATOR_NAME, ok: true, passed: rawPassed, score: rawScore, line });
      } catch (error) {
        const cause = cleanCause(error instanceof Error ? error.message : String(error));
        const line = `serve mode: evaluation not saved for ${target.runId} (${WALK_EVALUATOR_NAME}): ${cause}`;
        emit(line);
        results.push({ runId: target.runId, entryId: target.entryId, evaluator: WALK_EVALUATOR_NAME, ok: false, error: cause, line });
      }
    }
    return { lines, results };
  } catch (error) {
    const cause = cleanCause(error instanceof Error ? error.message : String(error));
    emit(`serve mode: walk evaluations not saved (${evaluatorName}): ${cause}`);
    return { lines, results };
  }
}
