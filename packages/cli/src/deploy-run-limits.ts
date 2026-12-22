// `omega deploy run-limits show|set`: a deployment's run-admission limits on an EE control plane (the customer
// contract's getWorkspaceDeployment runLimits field and putWorkspaceDeploymentRunLimits). Every option is checked
// against the contract's bounds before the token is read or any request is made; set needs --yes, sends ONE PUT with
// an Idempotency-Key (a fresh UUID, or --idempotency-key to retry the same change) and is never retried. The route
// takes no revision or generation fence. Usage errors exit 2; refusals exit 1 with what to do next.
import { randomUUID } from "node:crypto";
import { DeploymentClientError, type DeploymentRunLimits, type DeploymentRunLimitsChange } from "@omega/agent-server";
import { parseDeployArgsWithConnection, type DeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { managementFailure, managementName, openManagementSession } from "./deploy-list.js";
import { cutForDisplay } from "./display-cut.js";
import { regExpTest } from "./own-fields.js";
import { deployProfileConnectionIo, resolveDeployProfileConnection } from "./deploy-profile-connection.js";
import { ProfileTokenFileError } from "./profile-token-file.js";

type RunLimitsVerb = "show" | "set";
/** Every run-limits verb; each has a profile choice in DEPLOY_PROFILE_FALLBACK. */
export const VERBS: readonly RunLimitsVerb[] = ["show", "set"];
const TARGET = "--control-plane <url> --token-file <path> --name <name>";
const PER_REPLICA = { least: 1, most: 1000 }, QUEUE_DEPTH = { least: 0, most: 10_000 };

/** The synopses `omega deploy --help` and `omega help` print. */
export const DEPLOY_RUN_LIMITS_USAGE: readonly string[] = [
  `omega deploy run-limits show ${TARGET} [--json] [--region <name>]`,
  `omega deploy run-limits set ${TARGET} (--per-replica <n> --queue-depth <n> | --clear) --yes [--idempotency-key <key>] [--json] [--region <name>]`
];

export function deployRunLimitsHelp(): string[] {
  const [show, set] = DEPLOY_RUN_LIMITS_USAGE;
  return [
    `  ${show}`,
    "                     the deployment's run-admission limits, one line each; unset when the deployment has none.",
    `  ${set}`,
    "                     cap the public endpoint's concurrent calls at --per-replica (1 to 1000) per ready replica, within the",
    "                     operator's cap, with up to --queue-depth (0 to 10000) more waiting in order; a full queue answers 429.",
    "                     --clear removes the limits (the operator's cap, no queue). No revision is made and nothing restarts.",
    "                     One PUT with an Idempotency-Key: a fresh UUID, or --idempotency-key <key> (1 to 256 printable characters)",
    "                     to retry the same change. Any workspace member reads; only owners and admins set limits.",
    "                     --target <name>, or the active profile's controlPlane and controlPlaneTokenFile, may replace --control-plane and --token-file; --timeout <seconds> bounds each request."
  ];
}

const COMMON = ["--control-plane", "--token-file", "--region", "--target", "--name", "--json", "--timeout"];
const BOOLEAN = ["--json", "--yes", "--clear"];
const SET_FLAGS = ["--per-replica", "--queue-depth", "--clear", "--idempotency-key", "--yes"];

/** A mistake in the command line itself: printed and exit 2, before any request. */
class RunLimitsUsageError extends Error {}

function usageError(message: string): RunLimitsUsageError {
  return new RunLimitsUsageError(`${message} Usage:\n  ${DEPLOY_RUN_LIMITS_USAGE.join("\n  ")}`);
}

export async function deployRunLimitsCommand(args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor()): Promise<number> {
  try {
    return await runLimitsCommand(args, io, output);
  } catch (error) {
    if (!(error instanceof RunLimitsUsageError)) throw error;
    io.printError(output.text(error.message));
    return 2;
  }
}

async function runLimitsCommand(args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const verb = VERBS.find((item) => item === args[1]);
  if (verb === undefined) throw usageError("omega deploy run-limits takes show or set.");
  const allowed = [...COMMON, ...(verb === "set" ? SET_FLAGS : [])];
  const flags = new Map<string, string>(), remote: string[] = [];
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index]!;
    const equals = arg.indexOf("="), key = equals < 0 ? arg : arg.split("=", 1)[0]!, boolean = BOOLEAN.includes(key);
    if (!allowed.includes(key)) throw usageError(`Unknown omega deploy run-limits ${verb} option ${JSON.stringify(cutForDisplay(key, 40, "…"))}.`);
    if (flags.has(key)) throw usageError(`${key} is given more than once.`);
    if (boolean && equals >= 0) throw usageError(`${key} takes no value.`);
    const value = boolean ? "true" : equals < 0 ? args[++index] : arg.substring(equals + 1);
    if (value === undefined || value === "" || value.startsWith("--")) throw usageError(`${key} requires a value.`);
    flags.set(key, value);
    if (COMMON.includes(key)) remote.push(key, ...(boolean ? [] : [value]));
  }
  // Every check before the token is read or any request is made.
  const limits = verb === "set" ? limitsFrom(flags) : undefined;
  const key = verb === "set" ? idempotencyKey(flags.get("--idempotency-key")) : undefined;
  const confirmation = verb === "set" && !flags.has("--yes")
    ? new DeployConfirmationRequired(limits === null
      ? "omega deploy run-limits set --clear removes the deployment's run limits at once. Repeat with --yes to confirm."
      : "omega deploy run-limits set changes how many calls the deployment's public endpoint admits, at once. Repeat with --yes to confirm.")
    : undefined;
  // A missing or malformed --name, or a bad connection option, is a usage mistake (exit 2) like the others above. The
  // connection is the active profile's when nothing else selects one; a profile rule's refusal (exit 2) is printed as it
  // is. The --yes refusal follows them, still before the token is read, so it can name a profile connection.
  const connection = await resolveDeployProfileConnection((fallback, scopedEnv) => {
    let draft: DeployArgs;
    try { draft = parseDeployArgsWithConnection(["list", ...remote], process.cwd(), scopedEnv, fallback); managementName(draft); }
    catch (error) { throw error instanceof ProfileTokenFileError ? error : runLimitsConnectionError(verb, error); }
    if (confirmation !== undefined) throw confirmation;
    return draft;
  }, io.env, `run-limits ${verb}`);
  const parsed = connection.parsed, name = managementName(parsed);
  const session = openManagementSession(parsed, deployProfileConnectionIo(connection, io, output, verb === "set"), output);
  try {
    const client = session.client;
    if (client.runLimits === undefined || client.changeRunLimits === undefined) throw new Error("This deployment client does not support run limits.");
    const found = await session.find(name), deployment = { id: found.id, name: found.name };
    if (verb === "show") {
      const current = await client.runLimits(found.id);
      session.emit({ deployment, runLimits: current }, limitLines(`${name} run limits`, current));
    } else {
      let reply: DeploymentRunLimitsChange;
      try { reply = await client.changeRunLimits(found.id, limits!, { idempotencyKey: key! }); } catch (error) { throw setFailure(error, name, key!, limits!); }
      // The reply's own record, masked: its identity, revision and status, and the limits it carries (never an access token).
      const changed = reply.runLimits, record = reply.deployment;
      // A replayed key answers with the deployment as it is now, which may no longer hold what this command asked for.
      const asked = sameLimits(changed, limits!);
      const heading = !asked ? `This --idempotency-key was used before; ${name} now has these run limits (not necessarily what this command asked for):`
        : changed === null ? `Cleared the run limits on ${name}:` : `Set the run limits on ${name}:`;
      session.emit({ deployment: { id: record.id, name: record.name, revision: record.revision, status: record.status, liveRevision: record.liveRevision }, idempotencyKey: key!, runLimits: changed },
        limitLines(heading, changed));
    }
    return 0;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}

// ---- inputs ---------------------------------------------------------------------------------------------------------

/** A base-10 whole number within the bounds, without sign, exponent, fraction or leading zero; else a usage error. */
function bounded(flag: string, text: string, bounds: { readonly least: number; readonly most: number }): number {
  const value = regExpTest(/^(?:0|[1-9][0-9]{0,5})$/, text) ? Number(text) : Number.NaN;
  if (!(value >= bounds.least && value <= bounds.most)) throw usageError(`${flag} is a whole number from ${bounds.least} to ${bounds.most}.`);
  return value;
}

/** The limits to send: both values, or null for --clear. */
function limitsFrom(flags: ReadonlyMap<string, string>): DeploymentRunLimits | null {
  const perReplica = flags.get("--per-replica"), queueDepth = flags.get("--queue-depth"), clear = flags.has("--clear");
  if (clear && (perReplica !== undefined || queueDepth !== undefined)) throw usageError("--clear takes no --per-replica or --queue-depth.");
  if (clear) return null;
  if (perReplica === undefined && queueDepth === undefined) throw usageError("omega deploy run-limits set needs --per-replica and --queue-depth, or --clear.");
  if (perReplica === undefined || queueDepth === undefined) {
    throw usageError("omega deploy run-limits set needs both --per-replica and --queue-depth: the control plane replaces the whole policy.");
  }
  return { perReplica: bounded("--per-replica", perReplica, PER_REPLICA), queueDepth: bounded("--queue-depth", queueDepth, QUEUE_DEPTH) };
}

/** --idempotency-key as given (1 to 256 printable ASCII characters, no space at either end), else a fresh UUID. */
function idempotencyKey(given: string | undefined): string {
  if (given === undefined) return randomUUID();
  if (given.length > 256 || given.trim() !== given || !regExpTest(/^[\x20-\x7e]+$/, given)) {
    throw usageError("--idempotency-key is 1 to 256 printable characters without a space at either end.");
  }
  return given;
}

// ---- refusals -------------------------------------------------------------------------------------------------------

function sameLimits(a: DeploymentRunLimits | null, b: DeploymentRunLimits | null): boolean {
  return a === null || b === null ? a === b : a.perReplica === b.perReplica && a.queueDepth === b.queueDepth;
}

function setFailure(error: unknown, name: string, key: string, limits: DeploymentRunLimits | null): unknown {
  if (!(error instanceof DeploymentClientError)) return error;
  switch (error.serverCode) {
    case "idempotency_conflict": return new Error("That --idempotency-key was used for a different change; repeat with a new --idempotency-key (or none) for this change.");
    case "deployment_busy": return new Error(`Another change to ${name} is running; try again shortly.`);
    case "deployment_quarantined": return new Error(`${name}'s record was set aside as unreadable; only delete acts on it now.`);
  }
  if (error.code === "conflict") return new Error(`${name} changed while its run limits were being set; read them again with omega deploy run-limits show and decide again.`);
  if (error.code === "forbidden") return new Error(`Only workspace owners and admins can change run limits on ${name}; ask one, or sign in with an owner or admin account.`);
  if (error.code === "bad_request" && error.serverCode !== "wrong_region") {
    return new Error(limits === null ? `The control plane refused to clear the run limits on ${name} (${error.serverCode ?? "HTTP 400"}).`
      : `The control plane refused the run limits (${error.serverCode ?? "HTTP 400"}): --per-replica is 1 to 1000 and --queue-depth 0 to 10000; check them and repeat.`);
  }
  // The change may have been made: repeating it with the same key cannot apply another one.
  if (error.code === "network" || error.code === "timeout") return new Error(`${error.message} To retry the same change, repeat the command with --idempotency-key ${key}.`);
  return error;
}

// ---- output ---------------------------------------------------------------------------------------------------------

function limitLines(heading: string, limits: DeploymentRunLimits | null): string[] {
  return [heading, `  per-replica  ${limits === null ? "unset" : String(limits.perReplica)}`, `  queue-depth  ${limits === null ? "unset" : String(limits.queueDepth)}`];
}

function runLimitsConnectionError(verb: RunLimitsVerb, error: unknown): RunLimitsUsageError {
  const message = error instanceof Error ? error.message : "The connection options are not valid.";
  const usage = DEPLOY_RUN_LIMITS_USAGE[VERBS.indexOf(verb)]!;
  return message.startsWith("omega deploy list") ? new RunLimitsUsageError(`omega deploy run-limits ${verb} needs a control plane: ${usage}`) : usageError(message);
}
