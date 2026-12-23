import { readFile } from "node:fs/promises";
import {
  optimizeSociety,
  createModelBidderProvider,
  type ModelProvider,
  OMEGA_SOCIETY_OPTIMIZATION_PROTOCOL,
  type AgentTaskFitness,
  type SocietyAllocation,
  type SocietyOptimizationOptions,
  type OmegaSocietyOptimizationProposal,
  formSociety,
  createCapabilityScorerProvider,
  FIXED_SOCIETY_ROLES,
  OMEGA_SOCIETY_EMERGENCE_PROTOCOL,
  type SocietyCandidate,
  type SocietyRole,
  type FormedSocietyPlan,
} from "@omega/core";
import { resolveSocietyModel, runSocietyRunSubcommand, SOCIETY_RUN_FLAGS, type SocietyModelResolver, type SocietyRunIo } from "./society-run-command.js";

/**
 * `omega society run --goal <text> [--route fixed|elastic|tree] [--model <vendor:model>] ...` runs a society
 * (society-run-command.ts).
 *
 * `omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] [--model <vendor:model>] [--json]`
 * forms one: role bidding with one member per role, by the capability scorer or, with `--model`, the model bidder.
 *
 * `omega society optimize --fitness <fitness.json> [--current <allocation.json>] [--json]`
 *
 * Loads agent-task fitness signals (and an optional current allocation), runs `optimizeSociety`,
 * and prints the resulting PROPOSAL. The proposal carries reassignments (comparative-advantage
 * task assignments), underperformer flags (retrain / retire), and a rollbackRef to the prior
 * allocation. It is NEVER auto-applied — `applied` is always false.
 *
 * Every subcommand refuses a `--flag` it does not read, naming it (exit 2).
 *
 * Exit codes:
 *   0  — proposal produced, society formed (or blocked plan printed), or society run delivered its result
 *   1  — unknown sub-command, or a society run that stopped without its result
 *   2  — usage error (unknown flag, missing/unreadable/invalid file, bad JSON, schema mismatch, no model),
 *        or a formation no candidate fits (status unformed), or a run budget the model cannot measure
 *   3  — a society run that its --token-budget or --cost-budget-usd stopped (SOCIETY_RUN_BUDGET_EXIT)
 */

export interface SocietyCommandIo {
  readonly stdout?: Pick<NodeJS.WriteStream, "write">;
  readonly stderr?: Pick<NodeJS.WriteStream, "write">;
  /** The environment `--model` resolves keys from. Default: `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Resolves `--model` (a scripted model in tests). Default: {@link resolveSocietyModel}. */
  readonly resolveModel?: SocietyModelResolver;
}

function hasFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

// ---------------------------------------------------------------------------
// Strict flags: an unknown --flag is refused, naming it. The same contract as cli-strict-flags.ts's
// strictCommandArgs (R1-safer-defaults-D4), which replaces this block once it lands.
// ---------------------------------------------------------------------------

/** A usage error: printed on stderr, exit 2. */
class SocietyUsageError extends Error {}

interface SocietyFlags {
  readonly valueFlags: readonly string[];
  readonly booleanFlags: readonly string[];
}

const OPTIMIZE_FLAGS: SocietyFlags = { valueFlags: ["--fitness", "--current"], booleanFlags: ["--json", "--help"] };
const FORM_FLAGS: SocietyFlags = { valueFlags: ["--goal", "--roster", "--roles", "--model"], booleanFlags: ["--json", "--help"] };

/**
 * `args` with `--flag=value` split for a flag that takes a value. Throws {@link SocietyUsageError} for a flag the
 * subcommand does not read (naming the nearest one it reads, when one is close), for `=value` on a flag that takes
 * none, and for a value flag with nothing after it. Tokens after `--`, and tokens that do not start with `--`, pass.
 */
function strictSocietyArgs(command: string, args: readonly string[], flags: SocietyFlags): string[] {
  const out: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      out.push(...args.slice(index));
      break;
    }
    if (!arg.startsWith("--")) {
      out.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals > 0 ? arg.slice(0, equals) : arg;
    if (flags.valueFlags.includes(flag)) {
      const value = equals > 0 ? arg.slice(equals + 1) : args[index + 1];
      if (value === undefined) throw new SocietyUsageError(`${command}: ${flag} needs a value.`);
      out.push(flag, value);
      if (equals <= 0) index += 1;
      continue;
    }
    if (flags.booleanFlags.includes(flag)) {
      if (equals > 0) throw new SocietyUsageError(`${command}: ${flag} takes no value (got ${arg}).`);
      out.push(flag);
      continue;
    }
    const suggestion = closestFlag(flag, [...flags.valueFlags, ...flags.booleanFlags]);
    throw new SocietyUsageError(
      `${command}: unknown option ${flag}.` +
        (suggestion !== undefined ? ` Did you mean ${suggestion}?` : ` Run \`${command} --help\` for the options it takes.`)
    );
  }
  return out;
}

/** The known flag nearest to `flag` by edit distance, when it is close enough to be a typo (2 edits, 3 for long flags). */
function closestFlag(flag: string, known: readonly string[]): string | undefined {
  const limit = flag.length > 12 ? 3 : 2;
  let best: { readonly flag: string; readonly distance: number } | undefined;
  for (const candidate of [...new Set(known)].sort()) {
    let previous = Array.from({ length: candidate.length + 1 }, (_, i) => i);
    for (let i = 1; i <= flag.length; i += 1) {
      const current = [i];
      for (let j = 1; j <= candidate.length; j += 1) {
        current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (flag[i - 1] === candidate[j - 1] ? 0 : 1));
      }
      previous = current;
    }
    const distance = previous[candidate.length]!;
    if (distance <= limit && (best === undefined || distance < best.distance)) best = { flag: candidate, distance };
  }
  return best?.flag;
}

export const SOCIETY_RUN_USAGE =
  "omega society run --goal <text> [--route <route>] [--model <vendor:model>] [--max-agents <n>] [--max-depth <n>] [--max-seconds <n>] [--token-budget <n>] [--cost-budget-usd <usd>] [--max-output-tokens <n>] [--sandbox <auto|local|docker>] [--docker-image <image>] [--json] [--goal-file <path>] [--member-timeout <n>] [--max-concurrent-subtasks <n>] [--member-copies] [--copies-dir <path>] [--copies-max-files <n>] [--copies-max-mb <n>]";

const RUN_SECTION = [
  SOCIETY_RUN_USAGE,
  "",
  "  Runs a society of agents on the goal, through the runners omega chat uses for its society turns, and prints",
  "  the members and their roles, the result, the token usage, and why the run stopped (terminatedBy).",
  "",
  "  --goal <text>             What the society works on. Required, unless --goal-file gives it.", "  --goal-file <path>        Reads the goal from a file, for a goal too long for one argument.",
  "  --route <route>           fixed (default): a team with roles from the goal, one synthesized answer, 60 s in all.",
  "                            elastic: members scale to the independent parts of the goal, 120 s in all.", "                            One member per part, up to --max-agents; members read and search the workspace and change", "                            nothing. A member that says it could not do its part, or returns an empty result without", "                            using a tool, is not ok, and the run exits 1, naming the parts not covered. Content the", "                            provider refuses is not sent again.",
  "                            tree: the society tree with omega chat's execution verifier, 180 s in all; a runnable",
  "                            code block runs only when confined (Docker sandbox via --sandbox auto/docker, or Node",
  "                            permission model for js/ts) or with OMEGA_SOCIETY_VERIFY_UNCONFINED=1 (bash locally;",
  "                            python locally only on macOS and Linux 5.13+); otherwise marked unverified.",
  "                            On fixed and tree, members read and search this directory; they change nothing without --member-copies.", "  --model <vendor:model>    The model of every call, resolved as omega run --backend <vendor> --model <model> resolves it;",
  "                            echo runs with no model. Omitted: the model omega chat uses with no flags (a saved backend,",
  "                            else the environment), refused when that is the offline echo fallback.",
  "  --max-agents <n>          The member limit: any whole number, or unlimited (also 0) for none (default 5 on fixed and tree, 8 on elastic).",
  "                            A team of the society tree seats up to that many; elastic runs one member per part of the goal.",
  "  --max-depth <n>           How deep the society tree nests teams on fixed and tree: any whole number, or unlimited (default 2).",
  "  --max-seconds <n>         The whole run's time limit in seconds, 1 to 3600, on every route (default: 60 fixed, 120 elastic, 180 tree).", "  --member-timeout <n>      Fixed and tree: how long one member may work, in seconds, any whole number (default --max-seconds, else 60).",
  "  --token-budget <n>        Stops the run once its model calls have used n tokens (input, output and reasoning), on every route.",
  "                            n is a whole number of at least 1; refused on a model that reports no token usage, such as echo.",
  "  --cost-budget-usd <usd>   Stops the run once its model calls have cost <usd> US dollars, on every route; refused on a model Omega has no price for.",
  "                            usd is a plain decimal amount above 0, such as 0.50; a free model, such as echo, costs 0 and never reaches it.",
  "                            Another value of either flag exits 2 before any call.",
  "                            A spent budget stops the calls still running and starts no other; the call that spends it is counted.",
  "  --max-output-tokens <n>   Caps the output tokens of every model call.",
  "  --sandbox <mode>          Verifier sandbox for --route tree: auto (default; Docker when it runs, else local), local, or docker.",
  "  --docker-image <image>    Container image used with --sandbox docker (default: python:3.12-slim for python/bash, node:22-slim for js/ts).",
  "  --member-copies           Opt-in, off by default, on fixed and tree: members change files and run commands, each in its own copy",
  "                            under .omega/society-copies/<run>; each write and command asks for approval as omega chat asks.",
  "                            At the end one card shows the diff against this directory and any conflicts: approve applies the",
  "                            files here; deny changes nothing here and keeps the staged copy, which the status line names.", "                            Copies are reflinked (copy-on-write) where the file system can, else copied.", "  --copies-dir <path>       With --member-copies: where the copies go (default .omega/society-copies here, or Omega's home", "                            when this directory cannot be written). Outside this directory, or in its .omega folder.", "  --copies-max-files <n>    With --member-copies: the most files this directory may hold to be copied, or unlimited (default 20000).", "  --copies-max-mb <n>       With --member-copies: the most megabytes it may hold to be copied, or unlimited (default 256).",
  "  --max-concurrent-subtasks <n>  Members working at once across the whole run, every team and nested society included: any",
  "                            whole number of at least 1; the others wait their turn, in order (default 4; on elastic with",
  "                            --max-agents, that many up to 32, then min(32, 2 x CPU cores)). With --member-copies, 2 to 32.",
  "  --json                    Print { route, goal, model, members, roles, result, deliverable, usage, terminatedBy } (and inFlightAtStop at a budget stop,", "                            plan on elastic: members started, of how many allowed, and why; error when the run failed).",
].join("\n");

const RUN_EXIT_CODES = [
  "  0  — the run delivered its result",
  "  1  — the run stopped without its result, or on elastic left a part of the goal uncovered (the partial result and terminatedBy, such as \"stopped at the <n> s time limit (--max-seconds)\", are printed)",
  "  2  — usage error: an unknown flag, a bad value, no model to run on, or a budget the model cannot measure",
  "  3  — the run stopped at its --token-budget or --cost-budget-usd (the partial result and terminatedBy, which names the budget, are printed)",
].join("\n");

const RUN_HELP = [RUN_SECTION, "", "Exit codes:", RUN_EXIT_CODES].join("\n");

const HELP = [
  "omega society <subcommand> [options]",
  "",
  "Subcommands:",
  "  run       Run a society of agents on a goal, through the runners omega chat uses.",
  "  optimize  Optimize agent-task fitness assignments and produce a reassignment proposal.",
  "  form      Form a society by emergent role bidding from a candidate roster.",
  "",
  RUN_SECTION,
  "",
  "omega society optimize --fitness <fitness.json> [--current <allocation.json>] [--json]",
  "",
  "  Loads AgentTaskFitness signals from a JSON file, optionally loads the current",
  "  SocietyAllocation, then runs the society optimizer and prints a PROPOSAL.",
  "  The proposal is NEVER auto-applied (applied: false). It carries a rollbackRef",
  "  to restore the prior allocation.",
  "",
  "  --fitness <path>    Required. JSON file: AgentTaskFitness[] (array).",
  "  --current <path>    Optional. JSON file: SocietyAllocation with an 'assignments' array.",
  "  --json              Print the structured JSON proposal instead of human-readable text.",
  "",
  "omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] [--model <vendor:model>] [--json]",
  "",
  "  Loads a candidate roster (SocietyCandidate[]) and optional named roles (SocietyRole[]),",
  "  then runs formSociety, one member per role while the roster has enough candidates, and prints",
  "  the role→agent assignments, all bids, and status. Bids come from the capability scorer (word overlap,",
  "  no model, zero spend), or with --model from the model bidder, which asks the model about each role",
  "  the scorer cannot decide. Fail-closed: empty/invalid roster ⇒ exit 2; a blocked plan prints the block",
  "  reason; a formation no candidate fits (every bid 0) is unformed, exit 2.",
  "",
  "  --goal <text>       Required. Goal or task the society must address.",
  "  --model <spec>      Optional. vendor:model for the model bidder, as omega society run resolves it.",
  "  --roster <path>     Required. JSON file: SocietyCandidate[] (id, name, capabilities).",
  "  --roles <path>      Optional. JSON file: SocietyRole[] (name, description, required?).",
  "                      When omitted, the fixed researcher, implementer and critic roles are used:",
  "                      without --model, bidding calls no model; the roles stay fixed either way",
  "                      (a society run with a model does; see SocietyRunResult.formation).",
  "  --json              Print the structured JSON plan instead of human-readable text.",
  "",
  "Exit codes:",
  "  0  — society formed, or a proposal produced (or a blocked plan printed with its reason)",
  "  1  — unknown subcommand, or a society run that stopped without its result",
  "  2  — usage error (unknown flag, missing/unreadable/invalid file, bad JSON, schema mismatch, no model),",
  "       or a formation no candidate fits (status unformed), or a run budget the model cannot measure",
  "  3  — a society run that its --token-budget or --cost-budget-usd stopped",
  "",
  "Example:",
  "  omega society run --goal 'Compare two rate limiters' --model openrouter:google/gemini-3.5-flash",
  "  omega society optimize --fitness fitness.json --current allocation.json --json",
  "  omega society form --goal 'Build a search engine' --roster agents.json --roles roles.json",
].join("\n");

const FORM_HELP = [
  "omega society form --goal <text> --roster <roster.json> [--roles <roles.json>] [--model <vendor:model>] [--json]",
  "",
  "  Loads a candidate roster (SocietyCandidate[]) and optional named roles (SocietyRole[]),",
  "  then runs formSociety, one member per role, and prints the society: bids from the capability scorer",
  "  (no model, zero spend), or with --model from the model bidder.",
  "",
  "  --goal <text>       Required. Goal or task the society must address.",
  "  --model <spec>      Optional. vendor:model for the model bidder, as omega society run resolves it.",
  "  --roster <path>     Required. JSON file: SocietyCandidate[] (id, name, capabilities).",
  "  --roles <path>      Optional. JSON file: SocietyRole[] (name, description, required?).",
  "                      When omitted, the fixed researcher, implementer and critic roles are used:",
  "                      without --model, bidding calls no model; the roles stay fixed either way",
  "                      (a society run with a model does; see SocietyRunResult.formation).",
  "  --json              Print the structured JSON plan instead of human-readable text.",
  "",
  "Exit codes:",
  "  0  — society formed (or blocked plan printed with reason)",
  "  2  — usage error (unknown flag, missing/unreadable/invalid roster file, bad JSON, schema mismatch, no model),",
  "       or unformed: no candidate fits any role (every bid scored 0)",
  "",
  "Example:",
  "  omega society form --goal 'Build a search engine' --roster agents.json --json",
].join("\n");

/** Empty allocation used when --current is not supplied. */
const EMPTY_ALLOCATION: SocietyAllocation = { assignments: [] };

function isAgentTaskFitnessArray(v: unknown): v is AgentTaskFitness[] {
  if (!Array.isArray(v)) return false;
  return v.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>)["agentId"] === "string" &&
      typeof (item as Record<string, unknown>)["taskType"] === "string" &&
      typeof (item as Record<string, unknown>)["successRate"] === "number" &&
      typeof (item as Record<string, unknown>)["sampleSize"] === "number"
  );
}

function isSocietyAllocation(v: unknown): v is SocietyAllocation {
  if (typeof v !== "object" || v === null) return false;
  const assignments = (v as Record<string, unknown>)["assignments"];
  if (!Array.isArray(assignments)) return false;
  return assignments.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>)["taskType"] === "string" &&
      typeof (item as Record<string, unknown>)["agentId"] === "string"
  );
}

async function loadJsonFile(
  filePath: string,
  label: string,
  err: Pick<NodeJS.WriteStream, "write">,
  context = "society optimize"
): Promise<{ ok: true; value: unknown } | { ok: false; exitCode: number }> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    err.write(`${context}: cannot read ${label} file '${maskEchoedSpan(filePath)}': ${maskCaughtErrorText(e, msg)}\n`);
    return { ok: false, exitCode: 2 };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    err.write(`${context}: ${label} file '${maskEchoedSpan(filePath)}' is not valid JSON\n`);
    return { ok: false, exitCode: 2 };
  }

  return { ok: true, value: parsed };
}

function formatProposal(
  proposal: OmegaSocietyOptimizationProposal,
  fitnessPath: string
): string {
  const lines: string[] = [];

  lines.push(
    `Society Optimization Proposal  [protocol: ${OMEGA_SOCIETY_OPTIMIZATION_PROTOCOL}]`,
    `  Fitness source : ${fitnessPath}`,
    `  Fingerprint    : ${proposal.fingerprint}`,
    `  Rollback ref   : ${proposal.rollbackRef}`,
    `  Applied        : ${String(proposal.applied)}  <-- PROPOSAL ONLY, never auto-applied`,
    ""
  );

  if (proposal.reassignments.length === 0) {
    lines.push("  Reassignments  : none (current allocation is already optimal)");
  } else {
    lines.push(`  Reassignments (${proposal.reassignments.length}):`);
    for (const r of proposal.reassignments) {
      const from = r.fromAgentId !== undefined ? r.fromAgentId : "(unassigned)";
      lines.push(
        `    ${r.taskType}: ${from} -> ${r.toAgentId}  [${r.reason}, gain=${r.fitnessGain}]`
      );
    }
  }

  lines.push("");

  if (proposal.underperformers.length === 0) {
    lines.push("  Underperformers: none");
  } else {
    lines.push(`  Underperformers (${proposal.underperformers.length}):`);
    for (const u of proposal.underperformers) {
      lines.push(
        `    ${u.agentId} on ${u.taskType}: successRate=${u.successRate}  disposition=${u.disposition}`
      );
    }
  }

  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// society form — validators and formatter
// ---------------------------------------------------------------------------

function isSocietyCandidateArray(v: unknown): v is SocietyCandidate[] {
  if (!Array.isArray(v)) return false;
  return v.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>)["id"] === "string" &&
      typeof (item as Record<string, unknown>)["name"] === "string" &&
      typeof (item as Record<string, unknown>)["capabilities"] === "string"
  );
}

function isSocietyRoleArray(v: unknown): v is SocietyRole[] {
  if (!Array.isArray(v)) return false;
  return v.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>)["name"] === "string" &&
      typeof (item as Record<string, unknown>)["description"] === "string"
  );
}

function formatFormedSociety(plan: FormedSocietyPlan, roleSource: "caller" | "fixed"): string {
  const lines: string[] = [];

  lines.push(
    `Society Formation Plan  [protocol: ${OMEGA_SOCIETY_EMERGENCE_PROTOCOL}]`,
    `  Plan ID        : ${plan.planId}`,
    `  Created        : ${plan.createdAt}`,
    `  Goal           : ${plan.goal}`,
    `  Status         : ${isUnformed(plan) ? `unformed (${unformedReason(plan)})` : plan.status}`,
    `  Provider       : ${plan.providerId}`,
    `  Roles from     : ${roleSource === "caller" ? "--roles" : `the fixed set (researcher, implementer, critic): ${plan.providerId.startsWith("model-bidder:") ? "model bids for these roles" : "no model in this command"}`}`,
    ""
  );

  if (plan.status === "blocked") {
    lines.push(`  Blocked reason : ${plan.blockedReason ?? "(unknown)"}`);
    lines.push("");
    return lines.join("\n") + "\n";
  }

  if (plan.assignments.length === 0) {
    lines.push("  Assignments    : none");
  } else {
    lines.push(`  Assignments (${plan.assignments.length}):`);
    for (const a of plan.assignments) {
      lines.push(
        `    ${a.roleName}: ${a.candidateName} (${a.candidateId})  [fitScore=${a.fitScore}]`
      );
      if (a.rationale) {
        lines.push(`      rationale: ${a.rationale}`);
      }
    }
  }

  lines.push("");

  lines.push(`  Bids collected : ${plan.bids.length}`);
  const failedBids = plan.bids.filter((b) => !b.providerOk);
  if (failedBids.length > 0) {
    lines.push(`  Failed bids    : ${failedBids.length}`);
    for (const b of failedBids) {
      lines.push(`    ${b.candidateId} for role ${b.roleName}: ${b.providerError ?? "unknown error"}`);
    }
  }

  return lines.join("\n") + "\n";
}

/** Why a formation is unformed: its best fit is 0, so every seat would go to a candidate that matches nothing. */
const unformedReason = (plan: FormedSocietyPlan): string => `best fit 0: no candidate fits any role; ${!plan.providerId.startsWith("model-bidder:") ? "name the roles in the candidates' words, or bid with --model" : plan.assignments.some((assignment) => assignment.rationale.startsWith("capability scorer used (")) ? "the model's bids failed, so the capability scorer scored them (see each rationale)" : "the model scored every candidate 0"}`;

/** True for a plan formSociety reports formed whose best fit is 0: `omega society form` calls it unformed (exit 2). */
function isUnformed(plan: FormedSocietyPlan): boolean {
  return plan.status === "formed" && plan.assignments.every((assignment) => assignment.fitScore <= 0);
}

/** The plan `--json` prints: an unformed one says so in `status`, with `unformedReason`. */
function formationView(plan: FormedSocietyPlan): FormedSocietyPlan | (Omit<FormedSocietyPlan, "status"> & { status: "unformed"; unformedReason: string }) {
  return isUnformed(plan) ? { ...plan, status: "unformed", unformedReason: unformedReason(plan) } : plan;
}

async function runFormSubcommand(
  args: readonly string[],
  out: Pick<NodeJS.WriteStream, "write">,
  err: Pick<NodeJS.WriteStream, "write">,
  io: SocietyCommandIo = {}
): Promise<number> {
  if (hasFlag(args, "--help") || hasFlag(args, "-h")) {
    out.write(FORM_HELP + "\n");
    return 0;
  }
  const formArgs = strictSocietyArgs("omega society form", args, FORM_FLAGS);

  const goal = valueAfter(formArgs, "--goal");
  if (!goal) {
    err.write("society form: --goal <text> is required\n");
    return 2;
  }

  const rosterPath = valueAfter(formArgs, "--roster");
  if (!rosterPath) {
    err.write("society form: --roster <roster.json> is required\n");
    return 2;
  }

  const rolesPath = valueAfter(formArgs, "--roles");
  const jsonMode = hasFlag(formArgs, "--json");

  // --- Load roster ---
  const rosterResult = await loadJsonFile(rosterPath, "roster", err, "society form");
  if (!rosterResult.ok) return rosterResult.exitCode;

  if (!isSocietyCandidateArray(rosterResult.value)) {
    err.write(
      `society form: '${maskEchoedSpan(rosterPath)}' must be a JSON array of SocietyCandidate ` +
        `objects (each with id, name, capabilities)\n`
    );
    return 2;
  }

  const candidates: SocietyCandidate[] = rosterResult.value;

  if (candidates.length === 0) {
    err.write(`society form: roster '${maskEchoedSpan(rosterPath)}' is empty — at least one candidate is required\n`);
    return 2;
  }

  // --- Load roles (optional) ---
  let roles: SocietyRole[];
  if (rolesPath !== undefined) {
    const rolesResult = await loadJsonFile(rolesPath, "roles", err, "society form");
    if (!rolesResult.ok) return rolesResult.exitCode;

    if (!isSocietyRoleArray(rolesResult.value)) {
      err.write(
        `society form: '${maskEchoedSpan(rolesPath)}' must be a JSON array of SocietyRole ` +
          `objects (each with name, description)\n`
      );
      return 2;
    }
    roles = rolesResult.value;
  } else {
    // Roles stay the integrated fixed set; --model changes the bidder, not their source.
    roles = FIXED_SOCIETY_ROLES.map((role) => ({ ...role }));
  }
  const roleSource = rolesPath !== undefined ? "caller" : "fixed";

  // --- Bid: the capability scorer (no model, zero spend), or with --model the model bidder runSociety uses ---
  // (the scorer for every role it can decide, one model call for each role it cannot). One member per role, as runSociety.
  const modelSpec = valueAfter(formArgs, "--model");
  let provider: ModelProvider = createCapabilityScorerProvider();
  if (modelSpec !== undefined) {
    const model = await (io.resolveModel ?? resolveSocietyModel)(modelSpec, io.env ?? process.env);
    if (!model.ok) {
      err.write(`society form: ${maskEchoedSpan(model.message)}\n`);
      return 2;
    }
    provider = createModelBidderProvider(model.provider, { candidates });
  }
  const plan = await formSociety({ goal, candidates, roles, provider, distinctMembers: true });

  // --- Output ---
  if (jsonMode) {
    out.write(JSON.stringify({ ...formationView(plan), roleSource }, null, 2) + "\n");
  } else {
    out.write(formatFormedSociety(plan, roleSource));
  }

  // A blocked plan is not a usage error — exit 0 so callers can inspect the plan.
  // The caller can check plan.status === "blocked" from the JSON output. An unformed one exits 2.
  return isUnformed(plan) ? 2 : 0;
}

/**
 * `omega society <run|form|optimize> ...`: returns the exit code. A `--flag` the subcommand does not read is
 * refused on stderr with exit 2, naming the flag and the nearest one it reads.
 */
export async function societyCommand(
  args: readonly string[],
  io: SocietyCommandIo = {}
): Promise<number> {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  try {
    return await dispatchSociety(args, io, out, err);
  } catch (error) {
    if (!(error instanceof SocietyUsageError)) throw error;
    err.write(`${maskCaughtErrorText(error, error.message)}\n`);
    return 2;
  }
}

async function dispatchSociety(
  args: readonly string[],
  io: SocietyCommandIo,
  out: Pick<NodeJS.WriteStream, "write">,
  err: Pick<NodeJS.WriteStream, "write">
): Promise<number> {
  const sub = args[0] ?? "help";

  if (sub === "help" || sub === "--help" || sub === "-h") {
    out.write(HELP + "\n");
    return 0;
  }

  if (sub === "run") {
    if (hasFlag(args.slice(1), "--help") || hasFlag(args.slice(1), "-h")) {
      out.write(RUN_HELP + "\n");
      return 0;
    }
    return runSocietyRunSubcommand(strictSocietyArgs("omega society run", args.slice(1), SOCIETY_RUN_FLAGS), {
      stdout: out, stderr: err, env: io.env ?? process.env, resolveModel: io.resolveModel ?? resolveSocietyModel,
      ...(io.confirm !== undefined ? { confirm: io.confirm } : {}), ...(io.isTty !== undefined ? { isTty: io.isTty } : {}), ...(io.workspaceRoot !== undefined ? { workspaceRoot: io.workspaceRoot } : {})
    });
  }

  if (sub === "form") {
    return runFormSubcommand(args.slice(1), out, err, io);
  }

  if (sub !== "optimize") {
    const target = sub.toLowerCase();
    const candidates = ["run", "form", "optimize", "help"] as const;
    let best: string | undefined;
    let bestDist = 3;
    for (const candidate of candidates) {
      if (Math.abs(candidate.length - target.length) > 2) continue;
      let prev = Array.from({ length: candidate.length + 1 }, (_, i) => i);
      for (let i = 1; i <= target.length; i += 1) {
        const curr = [i];
        for (let j = 1; j <= candidate.length; j += 1) {
          curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (target[i - 1] === candidate[j - 1] ? 0 : 1));
        }
        prev = curr;
      }
      const dist = prev[candidate.length]!;
      if (dist > 0 && dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
    const hint = best !== undefined ? ` Did you mean "${best}"?` : "";
    err.write(`Unknown society subcommand: ${maskEchoedSpan(sub)}.${hint} Try: omega society run --goal <text> | omega society optimize --fitness <fitness.json> | omega society form --goal <text> --roster <roster.json>\n`);
    return 1;
  }

  if (hasFlag(args.slice(1), "--help") || hasFlag(args.slice(1), "-h")) {
    out.write(HELP + "\n");
    return 0;
  }
  const optimizeArgs = strictSocietyArgs("omega society optimize", args.slice(1), OPTIMIZE_FLAGS);

  const fitnessPath = valueAfter(optimizeArgs, "--fitness");
  if (!fitnessPath) {
    err.write("society optimize: --fitness <fitness.json> is required\n");
    return 2;
  }

  const currentPath = valueAfter(optimizeArgs, "--current");
  const jsonMode = hasFlag(optimizeArgs, "--json");

  // --- Load fitness ---
  const fitnessResult = await loadJsonFile(fitnessPath, "fitness", err);
  if (!fitnessResult.ok) return fitnessResult.exitCode;

  if (!isAgentTaskFitnessArray(fitnessResult.value)) {
    err.write(
      `society optimize: '${maskEchoedSpan(fitnessPath)}' must be a JSON array of AgentTaskFitness ` +
        `objects (each with agentId, taskType, successRate, sampleSize)\n`
    );
    return 2;
  }

  // --- Load current allocation (optional) ---
  let current: SocietyAllocation = EMPTY_ALLOCATION;
  if (currentPath !== undefined) {
    const allocationResult = await loadJsonFile(currentPath, "allocation", err);
    if (!allocationResult.ok) return allocationResult.exitCode;

    if (!isSocietyAllocation(allocationResult.value)) {
      err.write(
        `society optimize: '${maskEchoedSpan(currentPath)}' must be a SocietyAllocation JSON object ` +
          `with an 'assignments' array (each with taskType + agentId)\n`
      );
      return 2;
    }
    current = allocationResult.value;
  }

  // --- Run optimizer ---
  const options: SocietyOptimizationOptions = {};
  const proposal = optimizeSociety(fitnessResult.value, current, options);

  // --- Output ---
  if (jsonMode) {
    out.write(JSON.stringify(proposal, null, 2) + "\n");
  } else {
    out.write(formatProposal(proposal, fitnessPath));
  }

  return 0;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText, maskEchoedSpan } from "./environment-variable-name.js";

/** The `--member-copies` seams, merged into the `SocietyCommandIo` declared above (declared here so the cited lines keep their numbers). */
export interface SocietyCommandIo {
  /** With `omega society run --member-copies`: answers every approval card. Default: the terminal, or a refusal without one. */
  readonly confirm?: SocietyRunIo["confirm"];
  /** With `--member-copies`: whether a person can answer a card. Default: stdin and stderr are terminals. */
  readonly isTty?: boolean;
  /** With `--member-copies`: the directory the run's changes are applied to. Default: the working directory. */
  readonly workspaceRoot?: string;
}
