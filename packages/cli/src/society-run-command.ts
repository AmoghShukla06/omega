/**
 * `omega society run`: one society on one goal, through the runners `omega chat` uses for its society turns, and
 * the model resolution `omega society form --model` shares.
 *
 * - `--route fixed` (the default) is `runSocietyChatTurn`: a roster from the goal, the members, one synthesized
 *   answer, inside the chat's one-minute bound for the whole run.
 * - `--route elastic` is `runElasticSocietyChatTurn`: members scale to the independent parts of the goal (fork,
 *   solve, join), inside the chat's two-minute bound.
 * - `--route tree` is the society tree (`runSociety`, which runs `runSocietyTree`) with the chat's execution verifier:
 *   a node's answer that holds a runnable code block is run, and its exit code is the node's verdict. The block runs
 *   in a scratch directory under the chat's sandbox policy, and the directory is removed after the run. The whole
 *   tree gets 180 s, where the society runtime's own default is 60 s.
 *
 * `--max-seconds <n>` sets the whole run's time limit on every route ({@link SOCIETY_RUN_DEFAULT_SECONDS} otherwise).
 * `--token-budget <n>` and `--cost-budget-usd <usd>` set the whole run's budget on every route (society/run-budget.ts):
 * every model call of the run counts, and a spent budget stops the run. `<n>` is a whole number of at least 1 and
 * `<usd>` a plain decimal amount above 0; any other value, `--cost-budget-usd` on a model with no price, and
 * `--token-budget` on a model that reports no token usage (echo) are refused before any call.
 *
 * What it prints: the members with their roles, the result, the token usage the runner counted, and why the run
 * stopped (`terminatedBy`, absent when it delivered; {@link societyRunTimeLimitStop} at the time limit, and
 * {@link societyRunBudgetStopText} at a budget). Exit codes: 0 when the run delivered its result, 1 when it ran and
 * stopped without one (a partial result is still printed), 2 for a usage error or no model, and
 * {@link SOCIETY_RUN_BUDGET_EXIT} (3) when its budget stopped it.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DockerSandbox, LocalSandbox, OMEGA_FAN_OUT_MAX_CONCURRENCY, resolveSocietyFanOutConcurrency, type ModelProvider, type Sandbox } from "@omega/core";
import { parseMaxOutputTokens, withMaxOutputTokens } from "./cli-model-providers.js";
import type { SocietyEvent, SocietyTree } from "./society/contract.js";
import type { ExecutionVerdict, RunnableLang } from "./society/execution-verifier.js";
import { societyWorkingNotesFinalAnswer } from "./society/final-answer.js";
import {
  createSocietyRunBudget,
  societyRunBudgetStopText,
  societyRunModelReportsNoUsage,
  societyRunModelUnpricedReason,
  type SocietyRunBudget,
  type SocietyRunBudgetInFlight
} from "./society/run-budget.js";

/** The flags `omega society run` reads; any other `--flag` is refused (society-command.ts). */
export const SOCIETY_RUN_FLAGS = Object.freeze({
  valueFlags: Object.freeze(["--goal", "--route", "--model", "--max-agents", "--max-seconds", "--token-budget", "--cost-budget-usd", "--max-output-tokens", "--max-concurrent-subtasks", "--sandbox", "--docker-image"]),
  booleanFlags: Object.freeze(["--json", "--help", "--member-copies"])
});

export const SOCIETY_RUN_SANDBOX_MODES = Object.freeze(["auto", "local", "docker"] as const);
export type SocietyRunSandboxMode = (typeof SOCIETY_RUN_SANDBOX_MODES)[number];

export const SOCIETY_RUN_ROUTES = Object.freeze(["fixed", "elastic", "tree"] as const);
export type SocietyRunRoute = (typeof SOCIETY_RUN_ROUTES)[number];

/**
 * The largest `--max-agents` on each route. `fixed` and `tree` run the society tree, and runSociety passes the value
 * as the survival carrying capacity, which core refuses above the tree's flat role limit (spanOfControl, 5 unless set;
 * society-tree.ts); `elastic` takes up to the shared fan-out ceiling of 32 members.
 */
export const SOCIETY_RUN_MAX_AGENTS: Readonly<Record<SocietyRunRoute, number>> = Object.freeze({
  fixed: 5,
  elastic: OMEGA_FAN_OUT_MAX_CONCURRENCY,
  tree: 5
});

/**
 * Each route's whole-run time limit in seconds when `--max-seconds` is absent. `fixed` and `elastic` keep the bounds
 * of omega chat's society turns (60 s and 120 s); `tree` gets 180 s, where the society runtime's own default (60 s,
 * `DEFAULT_SOCIETY_MAX_WALL_CLOCK_MS` in core) stopped a real-model tree before its critic had answered.
 */
export const SOCIETY_RUN_DEFAULT_SECONDS: Readonly<Record<SocietyRunRoute, number>> = Object.freeze({
  fixed: 60,
  elastic: 120,
  tree: 180
});

/** The largest `--max-seconds`: one hour. */
export const SOCIETY_RUN_MAX_SECONDS = 3_600;

/** What `terminatedBy` says when a run stops at its whole-run time limit of `seconds`: the limit and the flag that sets it. */
export function societyRunTimeLimitStop(seconds: number): string {
  return `stopped at the ${seconds} s time limit (--max-seconds)`;
}

/** The exit code of a run that its `--token-budget` or `--cost-budget-usd` stopped. */
export const SOCIETY_RUN_BUDGET_EXIT = 3;

/** The model a `--model` value names (`model`: its name, when the resolver knows it), or why there is none. */
export type SocietyModelResolution =
  | { readonly ok: true; readonly provider: ModelProvider; readonly model?: string }
  | { readonly ok: false; readonly message: string };

/** Resolves `--model` (undefined when the flag is absent). Injected by tests; {@link resolveSocietyModel} otherwise. */
export type SocietyModelResolver = (spec: string | undefined, env: NodeJS.ProcessEnv) => Promise<SocietyModelResolution>;

const NO_MODEL =
  "no model to run on. Pass --model <vendor:model>, such as openrouter:google/gemini-3.5-flash, with that vendor's key " +
  "stored by omega login or in its key variable (--model echo runs the plumbing with no model).";

/**
 * `--model vendor:model` resolved as `omega run --backend <vendor> --model <model>` resolves it (a key from
 * `omega login` or the vendor's key variable; a custom provider by its id); `echo` (no colon) is the echo model. With
 * no `--model`, the model `omega chat` uses when given no flags: the backend and model saved by omega setup in
 * `<workspace>/.omega/chat.config.json`, or in `~/.omega/config.json`, otherwise what the environment gives; refused when that
 * is its offline echo fallback.
 */
export async function resolveSocietyModel(
  spec: string | undefined,
  env: NodeJS.ProcessEnv,
  workspace: string = process.cwd()
): Promise<SocietyModelResolution> {
  if (spec === undefined) {
    const [{ resolveChatBackend }, { augmentArgsWithConfig, loadChatConfig }] = await Promise.all([
      import("./chat/backend-resolution.js"),
      import("./chat/config.js")
    ]);
    // As omega chat with no flags (chat/startup-runtime.ts): the saved config becomes its --backend/--model. Read
    // only: unlike the chat's startup load, this never migrates the project config file.
    const config = loadChatConfig(workspace, env);
    const chat = await resolveChatBackend({ env }, augmentArgsWithConfig([], config), { config });
    if (!chat.ok) return { ok: false, message: chat.message };
    if (chat.keylessFallback === true) return { ok: false, message: NO_MODEL };
    const { wrapCliModelRetry } = await import("./backend-provider.js");
    return { ok: true, provider: wrapCliModelRetry(chat.provider, env), ...(chat.model !== undefined ? { model: chat.model } : {}) };
  }
  const colon = spec.indexOf(":");
  const vendor = (colon < 0 ? spec : spec.slice(0, colon)).trim();
  const model = colon < 0 ? undefined : spec.slice(colon + 1).trim();
  if (vendor === "" || model === "") {
    return { ok: false, message: `--model needs vendor:model, such as openrouter:google/gemini-3.5-flash (got ${JSON.stringify(spec)}).` };
  }
  const { resolveBackendProvider } = await import("./backend-provider.js");
  const resolved = await resolveBackendProvider(["--backend", vendor, ...(model !== undefined ? ["--model", model] : [])], env);
  return resolved.ok
    ? { ok: true, provider: resolved.provider, ...(resolved.model !== undefined ? { model: resolved.model } : {}) }
    : { ok: false, message: resolved.message };
}

/** The model name a cost budget prices: the resolver's, else the model part of `--model`, else the provider's. */
function societyRunModelId(spec: string | undefined, resolution: { readonly provider: ModelProvider; readonly model?: string }): string {
  const colon = spec?.indexOf(":") ?? -1;
  return resolution.model ?? (colon >= 0 ? spec!.slice(colon + 1).trim() : undefined) ?? resolution.provider.route?.modelId ?? resolution.provider.id;
}

export interface SocietyRunIo {
  readonly stdout: Pick<NodeJS.WriteStream, "write">;
  readonly stderr: Pick<NodeJS.WriteStream, "write">;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveModel: SocietyModelResolver;
}

/** One member of the run: its id, its role (the label the society tree shows), its node and how it ended. */
export interface SocietyRunMember {
  readonly id: string;
  readonly role: string;
  readonly nodeId: string;
  readonly status: string;
  /** Short failure reason when status is "failed". */
  readonly reason?: string;
}

/** Execution-verification summary for `--route tree` when a runnable code block is present. */
export interface SocietyRunVerificationReport {
  readonly status: "passed" | "failed" | "unverified";
  readonly verified: boolean;
  readonly executed: boolean;
  readonly language?: RunnableLang;
  readonly reason: string;
  readonly hint?: string;
}

/** What `--json` prints. `terminatedBy` is null when the run delivered its result. */
export interface SocietyRunReport {
  readonly route: SocietyRunRoute;
  readonly goal: string;
  readonly model: string;
  readonly members: readonly SocietyRunMember[];
  readonly roles: readonly string[];
  readonly result: string;
  readonly deliverable: boolean;
  readonly verified?: boolean;
  readonly unverified?: boolean;
  readonly verification?: SocietyRunVerificationReport;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly terminatedBy: string | null;
  /** At a spent budget: the calls already sent and still running, stopped uncounted (run-budget.ts inFlightAtStop). */
  readonly inFlightAtStop?: SocietyRunBudgetInFlight;
}

interface RouteOutcome {
  readonly text: string;
  readonly tree: SocietyTree;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly deliverable: boolean;
  readonly verification?: SocietyRunVerificationReport;
  /** Why it stopped, in the runner's own words, when it did not deliver. */
  readonly stopReason?: string;
  /** True when the runner says its whole-run wall clock ended the run. */
  readonly timeLimit?: boolean;
}

/** A runner's reason that names its wall clock: core's `maxWallClockMs:<ms>`, or the chat bound's "wall-clock deadline". */
const WALL_CLOCK_REASON = /\bmaxWallClockMs:\d+|\bwall-clock deadline\b/u;

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function usage(err: Pick<NodeJS.WriteStream, "write">, message: string): number {
  err.write(`society run: ${maskEchoedSpan(message)}\n`);
  return 2;
}

/** The reason a chat runner wrote into a result it could not finish ("_Partial result: <why>._", "I stopped ...: <why>"). */
function reasonInText(text: string): string | undefined {
  const partial = [...text.matchAll(/_Partial result: ([^\n]+?)\._/g)].at(-1)?.[1];
  if (partial !== undefined) return partial;
  return /I stopped before (?:producing an answer|completing the answer): ([^\n(]+?)(?: \(|\.(?:\s|$))/u.exec(text)?.[1]?.trim();
}

function membersOf(tree: SocietyTree): SocietyRunMember[] {
  const members: SocietyRunMember[] = [];
  for (const node of tree.nodes.values()) {
    for (const agent of node.agents) {
      // One reason source: the status line, --json and the stderr "failed:" line all use societyRunFailureReason.
      const reason = agent.status === "failed" ? societyRunFailureReason(agent.activity) : undefined;
      members.push({ id: agent.id, role: agent.label, nodeId: node.id, status: agent.status, ...(reason !== undefined ? { reason } : {}) });
    }
  }
  return members;
}

/**
 * `omega society run`, on arguments society-command.ts has already checked against {@link SOCIETY_RUN_FLAGS}.
 */
export async function runSocietyRunSubcommand(args: readonly string[], io: SocietyRunIo): Promise<number> {
  const { stdout: out, stderr: err } = io;
  const goal = valueAfter(args, "--goal");
  if (goal === undefined || goal.trim() === "") return usage(err, "--goal <text> is required");
  const route = (valueAfter(args, "--route") ?? "fixed") as SocietyRunRoute;
  if (!SOCIETY_RUN_ROUTES.includes(route)) return usage(err, `--route must be fixed, elastic or tree, not ${JSON.stringify(route)}.`);
  const agentsArg = valueAfter(args, "--max-agents");
  const maxAgents = agentsArg === undefined ? undefined : /^[1-9][0-9]*$/u.test(agentsArg) ? Number(agentsArg) : Number.NaN;
  const agentLimit = SOCIETY_RUN_MAX_AGENTS[route];
  if (maxAgents !== undefined && !(maxAgents >= 1 && maxAgents <= agentLimit)) {
    const other = route === "elastic" ? "" : ` (the society tree seats at most ${agentLimit}; --route elastic takes up to ${SOCIETY_RUN_MAX_AGENTS.elastic})`;
    return usage(err, `--max-agents needs a whole number from 1 to ${agentLimit} on --route ${route}${other}, not ${JSON.stringify(agentsArg)}.`);
  }
  const secondsArg = valueAfter(args, "--max-seconds");
  const maxSeconds = secondsArg === undefined ? undefined : /^[1-9][0-9]*$/u.test(secondsArg) ? Number(secondsArg) : Number.NaN;
  if (maxSeconds !== undefined && !(maxSeconds >= 1 && maxSeconds <= SOCIETY_RUN_MAX_SECONDS)) {
    return usage(err, `--max-seconds needs a whole number of seconds from 1 to ${SOCIETY_RUN_MAX_SECONDS}, not ${JSON.stringify(secondsArg)}.`);
  }
  const limitSeconds = maxSeconds ?? (args.includes("--member-copies") ? SOCIETY_RUN_MEMBER_COPIES_DEFAULT_SECONDS : SOCIETY_RUN_DEFAULT_SECONDS[route]);
  const tokenArg = valueAfter(args, "--token-budget");
  const tokenBudget = tokenArg === undefined ? undefined
    : /^[1-9][0-9]*$/u.test(tokenArg) && Number(tokenArg) <= Number.MAX_SAFE_INTEGER ? Number(tokenArg) : Number.NaN;
  if (Number.isNaN(tokenBudget)) return usage(err, `--token-budget needs a whole number of tokens of at least 1, not ${JSON.stringify(tokenArg)}.`);
  const costArg = valueAfter(args, "--cost-budget-usd");
  const costBudgetUsd = costArg === undefined ? undefined
    : /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$/u.test(costArg) && Number(costArg) > 0 ? Number(costArg) : Number.NaN;
  if (Number.isNaN(costBudgetUsd)) return usage(err, `--cost-budget-usd needs an amount in US dollars above 0, such as 0.50, not ${JSON.stringify(costArg)}.`);
  const cap = parseMaxOutputTokens(valueAfter(args, "--max-output-tokens"));
  if (!cap.ok) return usage(err, cap.message);
  const json = args.includes("--json"); const copies = parseSocietyRunMemberCopies(args, route); if (!copies.ok) return usage(err, copies.message); if (copies.memberCopies !== undefined && !canAnswerCards(io)) return usage(err, NO_TERMINAL_FOR_CARDS);
  const sandboxArg = (valueAfter(args, "--sandbox") ?? "auto") as SocietyRunSandboxMode;
  if (!SOCIETY_RUN_SANDBOX_MODES.includes(sandboxArg)) {
    return usage(err, `--sandbox must be auto, local or docker, not ${JSON.stringify(sandboxArg)}.`);
  }
  const explicitDockerImage = valueAfter(args, "--docker-image") ?? io.env.OMEGA_SOCIETY_DOCKER_IMAGE;
  const dockerImage = explicitDockerImage ?? "python:3.12-slim";

  try {
    resolveSocietyFanOutConcurrency(io.env);
  } catch (e) {
    return usage(err, e instanceof Error ? e.message : String(e));
  }

  const spec = valueAfter(args, "--model");
  const model = await io.resolveModel(spec, io.env);
  if (!model.ok) return usage(err, model.message);
  const modelId = societyRunModelId(spec, model);
  const unpriced = costBudgetUsd !== undefined ? societyRunModelUnpricedReason(model.provider, modelId) : undefined;
  if (unpriced !== undefined) {
    return usage(err, `--cost-budget-usd needs a model Omega has a price for, and ${JSON.stringify(modelId)} has none (${unpriced}); --token-budget bounds a run on any model.`);
  }
  // A model whose calls report no token usage (echo) gives a token budget nothing to count: refused, never silent.
  if (tokenBudget !== undefined && societyRunModelReportsNoUsage(model.provider)) {
    return usage(err, `--token-budget needs a model that reports its token usage, and ${JSON.stringify(modelId)} reports none, so the budget could never be measured; drop --token-budget, or use --cost-budget-usd.`);
  }
  // One budget over every call of the run, on every route: the model is wrapped before any route sees it.
  const budget = tokenBudget !== undefined || costBudgetUsd !== undefined
    ? createSocietyRunBudget({ ...(tokenBudget !== undefined ? { tokens: tokenBudget } : {}),
      ...(costBudgetUsd !== undefined ? { costUsd: costBudgetUsd } : {}) }, modelId)
    : undefined;
  const capped = cap.tokens !== undefined ? withMaxOutputTokens(model.provider, cap.tokens) : model.provider;
  const provider = budget?.wrap(capped) ?? capped;

  let rootRollup: string | undefined;
  const onEvent = (event: SocietyEvent): void => {
    if (event.kind === "rollup") rootRollup = event.summary; // the root's rollup is the last one
    if (json) return;
    if (event.kind === "agent.start") err.write(`  [society] ${event.label} started${event.task !== undefined ? `: ${cutForDisplay(maskForDisplay(event.task).replace(/\s+/gu, " "), 100)}` : ""}\n`);
    if (event.kind === "agent.end") err.write(`  [society] ${event.agentId} ${event.ok ? "finished" : `failed: ${maskForDisplay(societyRunFailureReason(event.summary))}`}\n`);
  };

  const startedAt = Date.now();
  const interruptController = new AbortController();
  let interrupted = false;
  const onSigint = (): void => {
    interrupted = true;
    interruptController.abort(new Error("interrupted by SIGINT"));
  };
  process.on("SIGINT", onSigint);
  let ran: RouteOutcome; let live = EMPTY_SOCIETY_TREE; const used = { inputTokens: 0, outputTokens: 0 }; const cards: MemberCopiesWatch = {}; // what Ctrl-C keeps: the tree so far and the usage
  try {
    ran = await runRoute(route, goal, provider, { onUsage: (usage) => { used.inputTokens += usage.inputTokens ?? 0; used.outputTokens += usage.outputTokens ?? 0; }, maxAgents, maxWallClockMs: limitSeconds * 1000, budget, env: io.env, sandboxMode: sandboxArg, dockerImage, signal: interruptController.signal, ...(explicitDockerImage !== undefined ? { explicitDockerImage } : {}), ...(copies.memberCopies !== undefined ? { memberCopies: { ...copies.memberCopies, io, signal: interruptController.signal, watch: cards } } : {}) }, (event) => { live = foldSocietyEvent(live, event); onEvent(event); });
  } catch (error) { if (!interrupted) throw error; ran = interruptedSocietyRun(live, { ...used }); } finally { // fixed and tree throw on Ctrl-C: report the finished members' work, exit 130
    process.off("SIGINT", onSigint); cards.close?.();
  } ran = withMemberCopiesOutcome(ran, cards, interrupted);
  const elapsedMs = Date.now() - startedAt;
  // A spent budget stopped the run, whatever the runner made of the calls it refused.
  const budgetStop = budget?.stopped();
  // The fixed and tree routes close with this text, and no deliverable, when the assembly read as working notes; the
  // fixed runner does not mark it (its `deliverable` stays true), so it is checked here.
  // The fixed route can append the plan-substitution notice to the working-notes refusal. It stays
  // non-deliverable with that notice. Echo is a plumbing provider, never evidence of a completed goal.
  const notesOnly = ran.text.trim().startsWith(societyWorkingNotesFinalAnswer()) || ran.text.trim() === "" || model.provider.id === "echo";
  const outcome: RouteOutcome = notesOnly && ran.deliverable
    ? { ...ran, deliverable: false, stopReason: "the assembled answer read as working notes, not a final answer" }
    : ran;
  const runnerReason = outcome.stopReason ?? (rootRollup !== undefined && rootRollup !== "assembled" ? rootRollup : undefined)
    ?? reasonInText(outcome.text);
  // A run that did not deliver stopped at its time limit when its runner says the wall clock ended it, or when it used
  // its whole time (the runner's own bound and the tree's deadline both fire at the limit).
  const atTimeLimit = !outcome.deliverable && outcome.copiesStopReason !== true
    && (outcome.timeLimit === true || WALL_CLOCK_REASON.test(runnerReason ?? "") || elapsedMs >= limitSeconds * 1000);
  const stoppedBy = budgetStop !== undefined ? societyRunBudgetStopText(budgetStop)
    : outcome.deliverable ? undefined
    : atTimeLimit ? societyRunTimeLimitStop(limitSeconds) : runnerReason ?? "no deliverable";
  const members = membersOf(outcome.tree);
  const report: SocietyRunReport = {
    route,
    goal,
    model: model.provider.id,
    members,
    // An elastic member is a lane of the goal ("member 1/3"), not a named role.
    roles: route === "elastic" ? [] : [...new Set(members.map((member) => member.role))],
    result: outcome.text,
    deliverable: outcome.deliverable && budgetStop === undefined,
    ...(outcome.verification !== undefined
      ? {
        verified: outcome.verification.verified,
        unverified: !outcome.verification.verified,
        verification: outcome.verification
      }
      : {}),
    usage: { inputTokens: outcome.usage.inputTokens, outputTokens: outcome.usage.outputTokens },
    terminatedBy: stoppedBy ?? null, ...(budgetStop !== undefined && budget?.inFlightAtStop() !== undefined ? { inFlightAtStop: budget.inFlightAtStop()! } : {}), ...(ran.memberCopies !== undefined ? { memberCopies: societyRunMemberCopiesReport(ran.memberCopies) } : {})
  };
  out.write(json ? `${JSON.stringify(report, null, 2)}\n` : formatSocietyRun(report));
  return interrupted ? 130 : budgetStop !== undefined ? SOCIETY_RUN_BUDGET_EXIT : outcome.deliverable ? 0 : 1;
}

/** What every route is given: `--max-agents` (when set), the whole run's wall clock in milliseconds and its budget. */
interface RouteLimits {
  readonly maxAgents: number | undefined;
  readonly maxWallClockMs: number;
  /** The run's budget, when one is set. Its model calls are already counted (the provider is wrapped); on `fixed`
   *  and `tree` it is also the society tree's work-block reason, so no subtask is dispatched once it is spent. */
  readonly budget: SocietyRunBudget | undefined;
  readonly env?: NodeJS.ProcessEnv;
  readonly sandboxMode?: SocietyRunSandboxMode;
  readonly dockerImage?: string;
  readonly explicitDockerImage?: string;
  readonly signal?: AbortSignal;
}

function isDockerDaemonReachable(): boolean {
  // One synchronous `docker info` (about 50 ms, up to 1.5 s) answers every run that starts within
  // DOCKER_PROBE_REUSE_MS of it: a burst of 1,000 tree runs in one process blocked the event loop for 50 s otherwise.
  const now = Date.now();
  if (dockerProbe !== undefined && now - dockerProbe.at < DOCKER_PROBE_REUSE_MS) return dockerProbe.reachable;
  let reachable = false;
  try {
    const probe = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], {
      stdio: "ignore",
      timeout: 1500
    });
    reachable = probe.status === 0;
  } catch {
    reachable = false;
  }
  dockerProbe = { at: now, reachable };
  return reachable;
}

const DOCKER_PROBE_REUSE_MS = 10_000;
let dockerProbe: { readonly at: number; readonly reachable: boolean } | undefined;

export function createDockerVerifierSandbox(scratch: string, defaultImage: string, explicitImage?: string): Sandbox {
  const pythonSandbox = new DockerSandbox({ mode: "docker", root: scratch, image: explicitImage ?? defaultImage, network: "none", timeoutMs: 30_000 });
  if (explicitImage !== undefined) {
    return pythonSandbox;
  }
  const nodeSandbox = new DockerSandbox({ mode: "docker", root: scratch, image: "node:22-slim", network: "none", timeoutMs: 30_000 });
  const targetFor = (command: { readonly command: string }): DockerSandbox => {
    const cmd = command.command.trim();
    return cmd === "node" || cmd === "npx" || cmd === "npm" ? nodeSandbox : pythonSandbox;
  };
  return {
    mode: "docker",
    readFile: (target) => pythonSandbox.readFile(target),
    writeFile: (target, content) => pythonSandbox.writeFile(target, content),
    listFiles: (dir) => pythonSandbox.listFiles(dir),
    inspectCommand(command) {
      return targetFor(command).inspectCommand(command);
    },
    run(command) {
      return targetFor(command).run(command);
    }
  };
}

function createTreeVerifierSandbox(
  scratch: string,
  sandboxMode: SocietyRunSandboxMode,
  dockerImage: string,
  policy: ReturnType<typeof import("./chat/sandbox-policy.js").chatSandboxPolicy>,
  env: NodeJS.ProcessEnv,
  explicitDockerImage?: string
): Sandbox {
  if (sandboxMode === "docker") {
    return createDockerVerifierSandbox(scratch, dockerImage, explicitDockerImage);
  }
  if (
    sandboxMode === "auto"
    && env.OMEGA_SOCIETY_VERIFY_UNCONFINED !== "1"
    && env.OMEGA_SOCIETY_SANDBOX !== "local"
    && env.VITEST === undefined
    && isDockerDaemonReachable()
  ) {
    return createDockerVerifierSandbox(scratch, dockerImage, explicitDockerImage);
  }
  return new LocalSandbox(policy);
}

function summarizeTreeVerification(lang: RunnableLang, verdict: ExecutionVerdict): SocietyRunVerificationReport {
  if (verdict.verified === false) {
    const hint = lang === "python"
      ? "Pass --sandbox docker (when Docker is running) to execute python code blocks; OMEGA_SOCIETY_VERIFY_UNCONFINED=1 runs python locally on macOS only."
      : "Pass --sandbox docker (when Docker is running) or set OMEGA_SOCIETY_VERIFY_UNCONFINED=1 to execute bash/js code blocks.";
    return {
      status: "unverified",
      verified: false,
      executed: false,
      language: lang,
      reason: verdict.reason ?? `not run (${lang})`,
      hint
    };
  }
  if (!verdict.ok) {
    return {
      status: "failed",
      verified: false,
      executed: true,
      language: lang,
      reason: verdict.reason ?? `execution FAILED (${lang})`
    };
  }
  return {
    status: "passed",
    verified: true,
    executed: true,
    language: lang,
    reason: verdict.reason ?? `execution passed (${lang})`
  };
}

async function runRoute(
  route: SocietyRunRoute,
  goal: string,
  provider: ModelProvider,
  { maxAgents, maxWallClockMs, budget, env, sandboxMode = "auto", dockerImage = "python:3.12-slim", explicitDockerImage, memberCopies, signal, onUsage }: RouteLimits,
  onEvent: (event: SocietyEvent) => void
): Promise<RouteOutcome> {
  const blocked = budget !== undefined ? { getWorkBlockReason: budget.blockReason } : {}; const copying = memberCopies !== undefined ? await societyRunMemberCopiesOptions(memberCopies, provider, maxWallClockMs) : {}; // --member-copies: tool-capable members in their own copies, one card at the end
  if (route === "fixed") {
    const { runSocietyChatTurn } = await import("./society/society-turn.js");
    const result = await runSocietyChatTurn({ text: goal, provider, onEvent, maxWallClockMs, ...blocked, ...(onUsage !== undefined ? { spend: { add: onUsage, blockReason: () => undefined } } : {}),
      ...(signal !== undefined ? { signal } : {}), ...(maxAgents !== undefined ? { budget: { maxAgents } } : {}), ...copying });
    const deadline = result.execution?.["outcome"] === "deadline";
    return { text: result.text, tree: result.tree, usage: result.usage, deliverable: result.deliverable !== false,
      ...(deadline ? { timeLimit: true } : {}), ...(result.memberCopies !== undefined ? { memberCopies: result.memberCopies } : {}) };
  }
  if (route === "elastic") {
    const { runElasticSocietyChatTurn } = await import("./society/elastic-turn.js");
    // As omega chat's elastic route: the decomposition sets the width, at most --max-agents members.
    const explicitEnvWidth = env?.OMEGA_SOCIETY_FAN_OUT_CONCURRENCY;
    const maxConcurrent = explicitEnvWidth !== undefined && explicitEnvWidth.trim().length > 0
      ? resolveSocietyFanOutConcurrency(env)
      : maxAgents !== undefined
        ? Math.min(maxAgents, OMEGA_FAN_OUT_MAX_CONCURRENCY)
        : undefined;
    const result = await runElasticSocietyChatTurn({ text: goal, provider, onEvent, minimumIndependentMembers: 1,
      deadlineMs: maxWallClockMs, ...(signal !== undefined ? { signal } : {}), ...(maxAgents !== undefined ? { maxMembers: maxAgents } : {}), ...(maxConcurrent !== undefined ? { maxConcurrent } : {}) });
    return { text: result.text, tree: result.tree, usage: result.usage, deliverable: result.deliverable !== false };
  }
  const [{ runSociety }, { createExecutionVerifier, extractRunnableBlock }, { createUsageCountingProvider }, { chatSandboxPolicy }] = await Promise.all([
    import("./society/run-society.js"),
    import("./society/execution-verifier.js"),
    import("./society/usage-counter.js"),
    import("./chat/sandbox-policy.js")
  ]);
  const counted = createUsageCountingProvider(provider, onUsage === undefined ? undefined : (usage) => { if (usage !== undefined) onUsage(usage); });
  const scratch = await mkdtemp(path.join(tmpdir(), "omega-society-verify-"));
  try {
    const verifierEnv = env !== undefined && Object.hasOwn(env, "OMEGA_SOCIETY_VERIFY_UNCONFINED")
      ? env
      : process.env;
    const verifierSandbox = createTreeVerifierSandbox(
      scratch,
      sandboxMode,
      dockerImage,
      chatSandboxPolicy(scratch),
      verifierEnv,
      explicitDockerImage
    );
    const rawVerifyNode = createExecutionVerifier(verifierSandbox, {
      env: verifierEnv
    });
    const recordedVerdicts: Array<{ readonly lang: RunnableLang; readonly artifact: string; readonly verdict: ExecutionVerdict }> = [];
    const verifyNode: typeof rawVerifyNode = async (input) => {
      const verdict = await rawVerifyNode(input);
      const block = input.artifact.split("\n---\n").reverse().map(extractRunnableBlock).find((b) => b !== undefined);
      if (block !== undefined) {
        recordedVerdicts.push({ lang: block.lang, artifact: input.artifact, verdict });
      }
      return verdict;
    };
    const result = await runSociety({ text: goal }, { provider: counted, verifyNode, maxWallClockMs, ...blocked,
      ...(signal !== undefined ? { signal } : {}), ...(maxAgents !== undefined ? { budget: { maxAgents } } : {}), ...copying }, onEvent);
    let verification: SocietyRunVerificationReport | undefined;
    const finalBlock = result.text.split("\n---\n").reverse().map(extractRunnableBlock).find((b) => b !== undefined);
    if (finalBlock !== undefined) {
      const matching = [...recordedVerdicts].reverse().find((entry) => entry.artifact === result.text);
      const finalVerdict = matching?.verdict ?? await rawVerifyNode({ goal, artifact: result.text, nodeId: "final", depthRemaining: 0 });
      verification = summarizeTreeVerification(finalBlock.lang, finalVerdict);
    } else if (recordedVerdicts.length > 0) {
      const last = recordedVerdicts.at(-1)!;
      if (last.verdict.verified === false || !last.verdict.ok) {
        verification = summarizeTreeVerification(last.lang, last.verdict);
      }
    }
    const verificationFailed = verification?.status === "failed";
    const deliverable = !verificationFailed && result.stoppedEarly === undefined && result.text.trim().length > 0;
    const stopReason = verificationFailed && verification?.reason !== undefined
      ? verification.reason
      : result.stoppedEarly;
    return {
      text: withSocietyMemberCopiesStatus(result.text, result.memberCopies),
      tree: result.tree,
      usage: counted.totals(),
      deliverable,
      ...(verification !== undefined ? { verification } : {}),
      ...(stopReason !== undefined ? { stopReason } : {}),
      ...(result.memberCopies !== undefined ? { memberCopies: result.memberCopies } : {})
    };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The text `omega society run` prints without `--json`. */
export function formatSocietyRun(report: SocietyRunReport): string {
  const lines = [
    `Society run  [route: ${report.route}]`,
    `  Goal        : ${report.goal}`,
    `  Model       : ${report.model}`,
    `  Members (${report.members.length})${report.members.length === 0 ? "  : none ran" : ":"}`
  ];
  const width = Math.max(0, ...report.members.map((member) => member.role.length));
  for (const member of report.members) lines.push(`    ${member.role.padEnd(width)}  ${member.id}  ${member.status}${member.reason !== undefined ? ` (${maskForDisplay(member.reason)})` : ""}`);
  const verificationLines: string[] = [];
  if (report.verification !== undefined) {
    if (report.verification.status === "unverified") {
      verificationLines.push(`  Verified    : no — code not run: ${report.verification.reason}`);
      if (report.verification.hint !== undefined) {
        verificationLines.push(`  Hint        : ${report.verification.hint}`);
      }
    } else if (report.verification.status === "failed") {
      verificationLines.push(`  Verified    : failed — ${report.verification.reason}`);
    } else {
      verificationLines.push(`  Verified    : yes (${report.verification.reason})`);
    }
  }
  const terminatedText = report.terminatedBy
    ?? (report.verification?.status === "unverified"
      ? "no (result returned, unverified — code not run)"
      : "no (the run delivered its result)");
  lines.push(
    `  Roles       : ${report.roles.length > 0 ? report.roles.join(", ") : report.route === "elastic" ? "none (elastic members are lanes of the goal)" : "none"}`,
    `  Usage       : ${report.usage.inputTokens} input tokens, ${report.usage.outputTokens} output tokens`,
    ...(report.inFlightAtStop !== undefined && report.inFlightAtStop.calls > 0 ? [inFlightLine(report.inFlightAtStop)] : []),
    ...verificationLines,
    `  Terminated  : ${terminatedText}`,
    "",
    "Result:",
    maskForDisplay(report.result).trimEnd(), // masked whole BEFORE trimming: a registered value ending in whitespace keeps its spelling (review R32S10-SEC-FINAL-ANSWER-TRIM-RELEASES-A-REGISTERED-START)
    ""
  );
  return lines.join("\n");
}

/** The Terminated line's companion at a spent budget: the calls already sent, which the stop and Usage do not count. */
function inFlightLine(inFlight: SocietyRunBudgetInFlight): string {
  const calls = inFlight.calls === 1 ? "1 model call was" : `${inFlight.calls} model calls were`;
  return `  In flight   : ${calls} already sent when the budget was spent; stopped and not in Usage, but a provider may still bill them (prompts about ${inFlight.estimatedInputTokens} input tokens)`;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskEchoedSpan } from "./environment-variable-name.js";

// Display cuts are masked as cut. Imported last (hoisted) so the lines above keep their numbers.
import { cutForDisplay, maskForDisplay } from "./display-cut.js";

/** `confirm`, `isTty` and `workspaceRoot`, merged into the `SocietyRunIo` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunIo {
  /** With `--member-copies`: answers every approval card (the members' writes and commands, and the end-of-run card). */
  readonly confirm?: ChatCommandIo["confirm"];
  /** With `--member-copies`: whether a person can answer a card at this terminal. Default: stdin and stderr are terminals. */
  readonly isTty?: boolean;
  /** With `--member-copies`: where the cards are shown and answered. Default: standard input and standard error. */
  readonly terminal?: CodeWorkerApprovalTerminal;
  /** With `--member-copies`: the directory the run's changes are applied to. Default the working directory. */
  readonly workspaceRoot?: string;
}

/** `memberCopies`, merged into the `SocietyRunReport` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyRunReport {
  /** With `--member-copies`: what reached this directory, the conflicts, what was kept, and the status line. */
  readonly memberCopies?: {
    readonly runId: string;
    readonly approved: boolean;
    readonly applied: readonly string[];
    readonly conflicts: readonly string[];
    readonly kept: string | null;
    readonly status: string;
  };
}

interface RouteOutcome {
  /** With `--member-copies`: the run's member-copies outcome. */
  readonly memberCopies?: SocietyMemberCopiesOutcome;
  /** With `--member-copies`: `stopReason` says how the copies ended, so the time the run took does not replace it. */
  readonly copiesStopReason?: true;
}

/** What a `--member-copies` run leaves for its report, whichever way the runner ends. */
interface MemberCopiesWatch {
  settled?: SocietyMemberCopiesOutcome;
  refused?: () => number;
  failedWrites?: () => number;
  close?: () => void;
  /** Whether the run's time limit has passed: it closes the end-of-run card. */
  timeUp?: () => boolean;
}

/** The whole-run limit with `--member-copies`, on `fixed` and `tree`: the time spent waiting for the user's answers counts. */
export const SOCIETY_RUN_MEMBER_COPIES_DEFAULT_SECONDS = 1_800;

const NO_TERMINAL_FOR_CARDS =
  "--member-copies asks you to approve each write and command, and there is no terminal to ask at, so nothing was run. " +
  "Run it with standard input and standard error on a terminal (standard output can go to a file), or drop --member-copies.";

/** Whether anyone can answer a card: a host's `confirm`, or a person at the terminal. */
function canAnswerCards(io: SocietyRunIo): boolean {
  return io.confirm !== undefined || cardsAtTerminal(io);
}

function cardsAtTerminal(io: SocietyRunIo): boolean {
  const { stdin, stdout } = io.terminal ?? { stdin: process.stdin, stdout: process.stderr };
  return io.isTty ?? (stdin.isTTY === true && stdout.isTTY === true);
}

/**
 * The run with its copies' outcome, also when a time limit or Ctrl-C stopped the runner after the copies settled. A run
 * whose members proposed changes did not deliver when none reached the directory: it says why, and exits 1. A refused
 * write or command counts as proposed (a command can write files), and so does a write that failed. A run that proposed no change keeps its runner's
 * verdict, as a run without `--member-copies` does.
 */
function withMemberCopiesOutcome(ran: RouteOutcome, watch: MemberCopiesWatch, interrupted: boolean): RouteOutcome {
  const settled = ran.memberCopies ?? watch.settled;
  if (settled === undefined) return ran;
  const refused = watch.refused?.() ?? 0;
  const memberCopies = settled.applied.length > 0 && refused > 0
    ? { ...settled, status: `${settled.status} ${refusedText(refused)}.` } : settled;
  const text = ran.text.includes(settled.status) ? ran.text.replace(settled.status, () => memberCopies.status) : withSocietyMemberCopiesStatus(ran.text, memberCopies);
  const conflicts = new Set(memberCopies.conflicts.map((conflict) => conflict.path)).size;
  const vague = /^(?:the team stopped early \()?(?:failed|partial)?\)?$/u.test(ran.stopReason ?? reasonInText(ran.text) ?? "");
  if (!ran.deliverable && !interrupted && ran.timeLimit !== true && conflicts > 0 && vague) {
    const left = `${files(conflicts)} had conflicts and ${conflicts === 1 ? "was" : "were"} left as in your tree`;
    return { ...ran, text, memberCopies, copiesStopReason: true, stopReason: memberCopies.applied.length > 0
      ? `applied ${files(memberCopies.applied.length)}, but ${left}` : `nothing was applied to this directory: ${left}` };
  }
  if (!ran.deliverable || memberCopies.applied.length > 0) return { ...ran, text, memberCopies };
  if (memberCopies.kept !== undefined && !interrupted && watch.timeUp?.() === true) return { ...ran, text, memberCopies, deliverable: false, timeLimit: true };
  const failed = watch.failedWrites?.() ?? 0;
  const lost = [
    ...(refused > 0 ? [refusedText(refused)] : []),
    ...(failed > 0 ? [`${failed} member ${failed === 1 ? "write" : "writes"} failed`] : []),
  ];
  const why = memberCopies.kept !== undefined ? "the staged changes were not applied"
    : lost.length > 0 ? `${lost.join(", ")} and no file changed`
    : undefined;
  if (why === undefined) return { ...ran, text, memberCopies };
  return { ...ran, text, memberCopies, deliverable: false, copiesStopReason: true,
    stopReason: interrupted ? SOCIETY_RUN_INTERRUPTED : `nothing was applied to this directory: ${why}` };
}

function refusedText(count: number): string {
  return `${count} member ${count === 1 ? "write or command was" : "writes or commands were"} refused`;
}

function files(count: number): string {
  return `${count} ${count === 1 ? "file" : "files"}`;
}

interface RouteLimits {
  /** With `--member-copies`: the width, the run's io (its cards), its signal, and what the report reads. */
  readonly memberCopies?: { readonly width: number | undefined; readonly io: SocietyRunIo; readonly signal: AbortSignal; readonly watch: MemberCopiesWatch };
}

/** `--member-copies [--max-concurrent-subtasks <2-32>]`, checked before any model is resolved. */
function parseSocietyRunMemberCopies(args: readonly string[], route: SocietyRunRoute):
  | { readonly ok: true; readonly memberCopies?: { readonly width: number | undefined } }
  | { readonly ok: false; readonly message: string } {
  const on = args.includes("--member-copies");
  const raw = valueAfter(args, "--max-concurrent-subtasks");
  if (!on) {
    return raw === undefined ? { ok: true } : { ok: false, message: "--max-concurrent-subtasks needs --member-copies (members working at once, each in its own copy)." };
  }
  if (route === "elastic") return { ok: false, message: "--member-copies needs --route fixed or --route tree; the elastic route has no member copies." };
  const width = parseSocietyMemberCopiesWidth(raw);
  if (Number.isNaN(width)) {
    return { ok: false, message: `--max-concurrent-subtasks needs a whole number from ${SOCIETY_MEMBER_COPIES_MIN_WIDTH} to ${SOCIETY_MEMBER_COPIES_MAX_WIDTH}, not ${JSON.stringify(raw)}.` };
  }
  return { ok: true, memberCopies: { width } };
}

/** The society options of a `--member-copies` run: the flag, the width, this directory, the members and the card. */
async function societyRunMemberCopiesOptions(copies: NonNullable<RouteLimits["memberCopies"]>, provider: ModelProvider, maxWallClockMs: number): Promise<{
  readonly memberCopies: true;
  readonly maxConcurrentSubtasks?: number;
  readonly workspaceRoot: string;
  readonly workerExecutor: FixedSocietyMemberRunner;
  readonly confirmMemberCopies: (request: ChatConfirmRequest) => Promise<boolean>;
  readonly onMemberCopiesSettled: (outcome: SocietyMemberCopiesOutcome) => void;
}> {
  const { createSocietyRunMemberCopies } = await import("./society/member-copies-runtime.js");
  const workspaceRoot = path.resolve(copies.io.workspaceRoot ?? process.cwd());
  const isTty = cardsAtTerminal(copies.io);
  const limit = AbortSignal.timeout(maxWallClockMs);
  const members = createSocietyRunMemberCopies({
    provider,
    workspaceRoot,
    io: { stdout: copies.io.stderr as NonNullable<ChatCommandIo["stdout"]>, env: copies.io.env, isTty, ...(copies.io.confirm !== undefined ? { confirm: copies.io.confirm } : {}) },
    isTty,
    signal: AbortSignal.any([copies.signal, limit]),
    ...(copies.io.terminal !== undefined ? { terminal: copies.io.terminal } : {}),
  });
  Object.assign(copies.watch, { refused: members.refused, failedWrites: members.failedWrites, close: members.close, timeUp: () => limit.aborted });
  return {
    memberCopies: true,
    ...(copies.width !== undefined ? { maxConcurrentSubtasks: copies.width } : {}),
    workspaceRoot,
    workerExecutor: members.workerExecutor,
    confirmMemberCopies: members.confirm,
    onMemberCopiesSettled: (outcome) => { copies.watch.settled = outcome; },
  };
}

function societyRunMemberCopiesReport(outcome: SocietyMemberCopiesOutcome): NonNullable<SocietyRunReport["memberCopies"]> {
  return {
    runId: outcome.runId,
    approved: outcome.approved,
    applied: outcome.applied,
    conflicts: [...new Set(outcome.conflicts.map((conflict) => conflict.path))],
    kept: outcome.kept ?? null,
    status: outcome.status,
  };
}

/** What a run stopped by Ctrl-C says stopped it, in its result and its `terminatedBy`. */
const SOCIETY_RUN_INTERRUPTED = "interrupted by Ctrl-C (SIGINT)";

/**
 * The outcome of a run that Ctrl-C stopped while its runner threw (the fixed and tree runners throw on an outer abort;
 * elastic returns its own partial result). It is rebuilt from the events the run streamed: members still running are
 * closed as failed with the interrupt as their reason, and the result is the work of each member that finished (its
 * completion summary, as the runner reported it), or says that none finished.
 */
function interruptedSocietyRun(live: SocietyTree, usage: RouteOutcome["usage"]): RouteOutcome {
  let tree = live;
  for (const node of live.nodes.values()) {
    for (const agent of node.agents) {
      if (agent.status === "running") tree = foldSocietyEvent(tree, { kind: "agent.end", nodeId: node.id, agentId: agent.id, ok: false, summary: SOCIETY_RUN_INTERRUPTED, at: Date.now() });
    }
  }
  const agents = [...tree.nodes.values()].flatMap((node) => node.agents);
  const finished = agents.filter((agent) => agent.status === "ok");
  const stop = `I stopped before completing the answer: ${SOCIETY_RUN_INTERRUPTED}.`;
  const parts = finished.map((agent) => `### ${agent.label} (${agent.id})\n\n${(agent.activity ?? "(no output recorded)").trim()}`);
  const text = agents.length === 0 ? stop
    : finished.length === 0 ? `${stop}\n\nPartial result: no member finished before the interrupt.`
    : `${stop}\n\nPartial result: the work ${finished.length} of ${agents.length} members finished before the interrupt.\n\n${parts.join("\n\n")}`;
  return { text, tree: foldSocietyEvent(tree, { kind: "final", text }), usage, deliverable: false, stopReason: SOCIETY_RUN_INTERRUPTED };
}

interface RouteLimits {
  /** Told each model call's usage as the route records it, so a run Ctrl-C stops still reports what it used. */
  readonly onUsage?: (usage: ModelUsage) => void;
}

// Imports for the Ctrl-C partial report, at the end so the cited lines above do not move.
import type { ModelUsage } from "@omega/core";
import { EMPTY_SOCIETY_TREE } from "./society/contract.js";
import { foldSocietyEvent } from "./society/fold-tree.js";

// Imports for --member-copies, at the end so the cited lines above do not move.
import type { ChatCommandIo, ChatConfirmRequest } from "./chat/types.js";
import type { CodeWorkerApprovalTerminal } from "./code-worker-forged-tool-approval.js";
import type { FixedSocietyMemberRunner } from "./society/tool-member-runner.js";
import {
  parseSocietyMemberCopiesWidth,
  SOCIETY_MEMBER_COPIES_MAX_WIDTH,
  SOCIETY_MEMBER_COPIES_MIN_WIDTH,
  withSocietyMemberCopiesStatus,
  type SocietyMemberCopiesOutcome,
} from "./society/member-copies.js";

/** A failed member's reason, on one line: its completion summary (without a leading "member failed:"), else that none was reported. */
function societyRunFailureReason(summary: string | undefined): string {
  const line = summary?.replace(/^\s*member failed:\s*/iu, "").replace(/\s+/gu, " ").trim();
  return line === undefined || line === "" ? "no reason reported" : cutForDisplay(line, 160);
}
