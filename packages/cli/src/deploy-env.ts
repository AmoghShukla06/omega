// `omega deploy env list|pull|set|unset`: read a live deployment's setting and secret-reference NAMES, or change its settings
// without a new bundle (EE's changeWorkspaceDeploymentEnv: POST /workspace/deployments/{id}/revisions/{revision}/env,
// which starts a new revision from the one named in the path). A change reads the live revision first and sends ONE
// POST fenced on it; a 409 revision_conflict prints the revision that is live now and exits 1 without retrying. Set and
// unset need --yes before the token is read or any request is made. Values are sent, never printed: not in a result,
// an error or JSON. Secret references are names in the workspace's vault (--secret NAME), never values. pull is the one verb that writes
// values, and only into the local file it is asked for (deploy-env-pull.ts).
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { LiveRevisionUnproven, recordedReleaseProvenHere, refuseUnprovenLiveEnvChange, withLocalRecordLocked } from "@omega/agent-server";
import { changeLocalDockerEnv, deployEnvNameProblem, localDockerEnv, readLocalRecord, recordRelease, ReleaseCommandUnproven, escapeReleaseCommandForDisplay, DeploymentClientError, RESERVED_ENV_NAMES, type DeploymentDetail, type DeploymentEnvChange } from "@omega/agent-server";
import { isSensitiveSecretFieldName } from "@omega/core";
import { looksLikeSecretArgument } from "./environment-variable-name.js";
import { createDeployOutputRedactor, PROFILE_REGISTRY_NOTE, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { parseEnvFile } from "./deploy-command.js";
import { DeployConfirmationRequired, requireDeployConfirmation } from "./deploy-confirmation.js";
import { DeployEnvPullUsageError, pullEnv } from "./deploy-env-pull.js";
import { managementFailure, managementName, openManagementSession, type DeploymentClientFactory } from "./deploy-list.js";
import { ownField, setOwn } from "./own-fields.js";
import { callWithEnvironmentSecrets, localCommand, location, printUndoRollback, recordedSecretNames, omittableKeptSecrets, withSecretsInvocation, type UndoInverse, notFoundLine } from "./deploy-local-management.js";
import { LocalDeploySecretsRefused, LocalSecretsNeededError, ReleaseCommandFailed } from "@omega/agent-server";
import { keptValues, LocalSecretInputRefused, secretScope } from "./deploy-local-kept-secrets.js";
import { mayBePrinted, revisionIsThisMachines, WITHHELD_NAMES_NOTE } from "./deploy-local-record-proof.js";
import { failureMessage, previousReleaseRun, releaseFailureLines, retryScope } from "./deploy-release.js";

/** The env verbs. */
export type DeployEnvAction = "list" | "pull" | "set" | "unset";

const ENV_ACTIONS: readonly string[] = ["list", "pull", "set", "unset"];

/** A value this long or longer is also masked wherever text from the control plane is shown (shorter ones would mask numbers). */
const MASKED_VALUE_LENGTH = 4;

const TARGET = "--control-plane <url> --token-file <path>";

/** The local Docker env verbs' synopses. */
const LOCAL_USAGE: readonly string[] = [
  "omega deploy env list --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--json]",
  // `(a | b)...` is one or more of them, mixed: set needs a setting or a secret, unset a NAME or a secret. A setting is NAME=value
  // or --env NAME=value (the parser takes both); --timeout is the /health wait, the release command keeps its recorded limit.
  "omega deploy env set --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] (NAME=value | --env NAME=value | --secret NAME)... --yes [--skip-release-command] [--timeout <seconds>] [--json]",
  "omega deploy env unset --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] (NAME | --secret NAME)... --yes [--skip-release-command] [--timeout <seconds>] [--json]"
];

/** The control-plane env verbs' synopses. */
const CONTROL_PLANE_USAGE: readonly string[] = [
  `omega deploy env list ${TARGET} --name <name> [--json] [--region <name>]`,
  `omega deploy env pull ${TARGET} --name <name> [--out <file>] [--yes] [--json] [--region <name>]`,
  `omega deploy env set ${TARGET} --name <name> (NAME=value | --env NAME=value | --env-file <file> | --secret NAME)... --yes [--idempotency-key <key>] [--json] [--region <name>]`,
  `omega deploy env unset ${TARGET} --name <name> (NAME | --secret NAME)... --yes [--idempotency-key <key>] [--json] [--region <name>]`
];

/** The env verbs' synopses, both targets, as the full reference and the refusals print them. */
export function deployEnvUsage(): string {
  return [CONTROL_PLANE_USAGE[0], CONTROL_PLANE_USAGE[1], ...LOCAL_USAGE, CONTROL_PLANE_USAGE[2], CONTROL_PLANE_USAGE[3]].join("\n  ");
}

/** The local env verbs' flags, as `omega deploy env --help` prints them: only flags a local env verb takes. */
const LOCAL_ENV_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ["--local-docker", "the deployment on this machine's Docker (required)"],
  ["--project <dir>", "the deployment's project folder (default: this directory)"],
  ["--name <name>", "the deployment's name (default: the project's name)"],
  ["--env-name <env>", "a named local environment of --name (or of the project)"],
  ["--prefix <prefix>", "set, unset: Docker resource prefix (default omega-deploy)"],
  ["--revision <n>", "list: the revision to read (default: the live one)"],
  ["--env <NAME=value>", "set: a setting, the same as a NAME=value argument (repeatable)"],
  ["--secret <NAME>", "set: from this shell, else the kept value; unset: drop it (repeatable)"],
  ["--yes", "set, unset: confirm the change (required)"],
  ["--skip-release-command", "set, unset: skip the recorded release command for this change"],
  ["--timeout <seconds>", "set, unset: wait for the new revision's /health (default 120)"],
  ["--json", "print the result as one JSON object"]
];

/** The control-plane env verbs' flags, as `omega deploy env --control-plane --help` prints them. */
const CONTROL_PLANE_ENV_FLAGS: ReadonlyArray<readonly [string, string]> = [
  ["--control-plane <url>", "the deployment on a control plane (with --token-file)"],
  ["--token-file <path>", "the control plane's bearer token"],
  ["--region <name>", "select a control plane from OMEGA_DEPLOY_REGION_ENDPOINTS"],
  ["--name <name>", "the deployment's name"],
  ["--env <NAME=value>", "set: a setting, the same as a NAME=value argument (repeatable)"],
  ["--env-file <file>", "set: settings from a dotenv file"],
  ["--secret <NAME>", "set: a reference to a secret in the workspace's vault, by name; unset: drop that reference (repeatable)"],
  ["--out <file>", "pull: the dotenv file to write (default .env.<name>)"],
  ["--yes", "set, unset: confirm the change; pull: replace an existing file"],
  ["--idempotency-key <key>", "set, unset: repeat an earlier change's key"],
  ["--json", "print the result as one JSON object"]
];

function renderEnvPage(usage: readonly string[], about: readonly string[], flags: ReadonlyArray<readonly [string, string]>, pointer: string, title: string, examples: readonly string[]): string {
  return [
    "Usage:", ...usage.map((line) => `  ${line}`), "",
    ...about, "",
    "Flags:", ...flags.map(([flag, help]) => `  ${flag.padEnd(26)} ${help}`), "",
    pointer, "",
    title, ...examples.map((line) => `  ${line}`)
  ].join("\n");
}

/**
 * `omega deploy env --help` (also after list): the local Docker page, which lists only the flags a local env verb takes. With
 * --control-plane, --token-file, --region or --target, or for pull (a control-plane verb), the control-plane page.
 */
export function deployEnvHelp(args: readonly string[] = []): string {
  const remote = args.some((arg) => arg === "--control-plane" || arg === "--token-file" || arg === "--region" || arg === "--target" || arg.startsWith("--control-plane="))
    || args.slice(1).find((arg) => ENV_ACTIONS.includes(arg)) === "pull";
  return remote ? controlPlaneEnvHelp() : localEnvHelp();
}

function localEnvHelp(): string {
  const usage = ["omega deploy env list --local-docker [--name <name>] [--revision <n>] [--json] [flags]",
    "omega deploy env set --local-docker [--name <name>] [NAME=value | --secret NAME]... --yes [flags]",
    "omega deploy env unset --local-docker [--name <name>] (NAME | --secret NAME)... --yes [flags]"];
  return renderEnvPage(usage, ["Read or change the settings of a deployment on this machine's Docker.", ...localEnvHelpLines()], LOCAL_ENV_FLAGS,
    "With --control-plane: omega deploy env --control-plane --help", "Examples (local Docker):", [
      "omega deploy env set --local-docker --name ux FEATURE=on LOG_LEVEL=debug --yes",
      "omega deploy env set --local-docker --name ux --env FEATURE=on --skip-release-command --yes",
      "omega deploy env unset --local-docker --name ux FEATURE --yes",
      "omega deploy env list --local-docker --name ux"
    ]);
}

function controlPlaneEnvHelp(): string {
  return renderEnvPage(CONTROL_PLANE_USAGE, ["Read or change the settings of a deployment on a control plane.", ...controlPlaneEnvHelpLines()], CONTROL_PLANE_ENV_FLAGS,
    "With --local-docker: omega deploy env --help", "Examples (control plane):", [
      "omega deploy env list --control-plane https://deploy.example.com --token-file ~/.omega/token --name ux",
      "omega deploy env set --control-plane https://deploy.example.com --token-file ~/.omega/token --name ux LOG_LEVEL=debug --yes",
      "omega deploy env pull --control-plane https://deploy.example.com --token-file ~/.omega/token --name ux --out .env.ux"
    ]);
}

/** What the local env verbs do. */
function localEnvHelpLines(): string[] {
  return [
    "list reads the live or selected revision's settings from the local record without a Docker call.",
    "It prints settings as NAME=value and secrets as NAME (secret), without secret values.",
    "set and unset start a revision from the live image (no rebuild) with the given changes.",
    "Secret values are kept for the deployment once a change succeeds;",
    "--secret NAME replaces a kept value.",
    "A secret is not set as NAME=value. Both unset NAME and unset --secret NAME drop it.",
    "A local env change does not take --env-file.",
    "A recorded release command runs again before traffic moves; the confirmation says so.",
    "--skip-release-command skips it for this change. The command keeps its recorded limit",
    "(--release-timeout is for omega deploy --local-docker)."
  ];
}

/** What the control-plane env verbs do. */
function controlPlaneEnvHelpLines(): string[] {
  return [
    "list prints the live revision's setting and secret reference names; it does not print a value.",
    "set and unset start a new revision from the live one with the change (no new bundle): the live",
    "revision is read first and sent as a fence, so the control plane refuses (revision_conflict) if",
    "another revision went live in between; the live revision is printed and nothing is retried.",
    "set takes NAME=value (or --env NAME=value) and/or --env-file <file> (arguments win); --secret NAME adds a",
    "reference to a secret in the workspace's vault by name (unset --secret NAME removes one). Values are sent,",
    "not printed, in results, errors or JSON. A too-large environment (env_budget_exceeded) is",
    "reported with names and byte counts. Each invocation uses a fresh Idempotency-Key unless",
    "--idempotency-key <key> repeats an earlier one; a repeat replays only while the same revision is",
    "live (otherwise idempotency_conflict: check omega deploy env list before changing again).",
    "pull writes the live revision's settings to a local dotenv file (--out, default .env.<name>; an",
    "existing file is replaced only with --yes; mode 0600). It does not write a secret's value: a secret",
    "reference is listed as a comment, and no value is printed in the result or the JSON.",
    "--env-file reads such a file back: inside double quotes \\\\ \\\" \\n \\r \\$ and \\` are unescaped, and single",
    "quotes are literal."
  ];
}

/** The help lines below the synopses in the full reference: both targets. */
export function deployEnvHelpLines(): string[] {
  return [...localEnvHelpLines(), ...controlPlaneEnvHelpLines()].map((line) => `                     ${line}`);
}

/** An argument `omega deploy env` takes in place of an option: the verb, then NAME=value (set) or NAME (unset). */
export function takeEnvArgument(draft: DeployArgs, arg: string): boolean {
  if (ownField(draft, "action") !== "env" || arg.startsWith("-")) return false;
  const verb = ownField(draft, "envAction");
  if (verb === undefined) {
    if (!ENV_ACTIONS.includes(arg)) throw new Error(`omega deploy env takes list, pull, set or unset: ${deployEnvUsage()}`);
    setOwn(draft, "envAction", arg);
    return true;
  }
  if (verb === "pull") throw new DeployEnvPullUsageError("omega deploy env pull takes no NAME arguments.");
  if (verb === "list") throw new Error("omega deploy env list takes no NAME arguments.");
  const at = arg.indexOf("=");
  if (verb === "set") {
    // The argument holds a value: refuse without repeating any of it.
    if (at <= 0) throw new Error("omega deploy env set takes NAME=value arguments; an argument is not NAME=value.");
    addEnvQuietly(ownField(draft, "env") as Record<string, string>, arg);
    return true;
  }
  if (at >= 0) throw new Error("omega deploy env unset takes setting NAMEs, not NAME=value.");
  quietEnvName(arg, "omega deploy env unset");
  const names = ownField(draft, "envUnset") ?? [];
  setOwn(draft, "envUnset", names.includes(arg) ? names : [...names, arg]);
  return true;
}

/**
 * create's name rule (deployEnvNameProblem) without repeating the text: an argument that is not a name may be a value
 * typed in the wrong place. A reserved name is a name, so its own message stands.
 */
export function quietEnvName(value: string, where: string): string {
  const problem = deployEnvNameProblem(value);
  if (problem === undefined) return value;
  if (RESERVED_ENV_NAMES.includes(value)) throw new Error(problem);
  throw new Error(`${where}: an argument is not an environment variable name (letters, digits and underscores, not starting with a digit); it is not repeated.`);
}

/** NAME=value into `env`, refusing without repeating the argument. */
export function addEnvQuietly(env: Record<string, string>, arg: string): void {
  const at = arg.indexOf("=");
  if (at <= 0) throw new Error("omega deploy env set takes NAME=value arguments; an argument is not NAME=value.");
  env[quietEnvName(arg.split("=", 1)[0]!, "omega deploy env set")] = arg.slice(at + 1);
}

/** --idempotency-key: env set and unset only; the same shape the deployments client sends. */
export function idempotencyKeyArgument(draft: DeployArgs, value: string): void {
  if (ownField(draft, "action") !== "env") throw new Error("--idempotency-key is for omega deploy env set and unset.");
  let printable = value.length >= 1 && value.length <= 256 && value.trim() === value;
  for (let index = 0; printable && index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    printable = code >= 32 && code <= 126;
  }
  if (!printable) throw new Error("--idempotency-key: an Idempotency-Key is 1 to 256 printable characters without spaces at either end.");
  setOwn(draft, "idempotencyKey", value);
}

/** What `omega deploy env` needs beyond a control plane, a credential and --name; checked before anything is read. */
export function checkEnvArgs(draft: DeployArgs): void {
  const verb = ownField(draft, "envAction");
  if (verb === undefined) throw new Error(`omega deploy env takes list, pull, set or unset: ${deployEnvUsage()}`);
  const settings = Object.keys(ownField(draft, "env") ?? {}).length;
  const secrets = (ownField(draft, "secrets") ?? []).length;
  const revision = ownField(draft, "revision");
  if (revision !== undefined && !(verb === "list" && ownField(draft, "target") === "local-docker")) {
    const message = "--revision is for omega deploy env list --local-docker.";
    throw verb === "pull" ? new DeployEnvPullUsageError(message) : new Error(message);
  }
  if (verb === "list" || verb === "pull") {
    if (verb === "list" && ownField(draft, "envFile") !== undefined) throw new Error("--env-file is for omega deploy env set.");
    if (settings > 0 || secrets > 0) {
      if (verb === "pull") throw new DeployEnvPullUsageError("omega deploy env pull takes no --env or --secret; it writes the deployment's settings to a file.");
      throw new Error("omega deploy env list takes no --env or --secret; it prints names only.");
    }
    if (ownField(draft, "idempotencyKey") !== undefined) {
      if (verb === "pull") throw new DeployEnvPullUsageError("--idempotency-key is for omega deploy env set and unset.");
      throw new Error("--idempotency-key is for omega deploy env set and unset.");
    }
    if (verb === "list" && ownField(draft, "out") !== undefined) throw new Error("--out is for omega deploy env pull.");
    return;
  }
  if (ownField(draft, "out") !== undefined) throw new Error("--out is for omega deploy env pull.");
  if (ownField(draft, "target") === "local-docker" && ownField(draft, "envFile") !== undefined) throw new Error("--env-file is not taken by a local env set: secret values come from this shell (--secret NAME), settings from NAME=value.");
  if (verb === "unset" && settings > 0) throw new Error("omega deploy env unset takes setting NAMEs, not --env NAME=value.");
  const unset = (ownField(draft, "envUnset") ?? []).length;
  const replayKept = ownField(draft, "target") === "local-docker" && ownField(draft, "yes") === true;
  if (verb === "set" && settings === 0 && secrets === 0 && ownField(draft, "envFile") === undefined && !replayKept) {
    throw new Error(`omega deploy env set needs at least one NAME=value, --env-file or --secret NAME: ${deployEnvUsage()}`);
  }
  if (verb === "unset" && unset === 0 && secrets === 0) {
    throw new Error(`omega deploy env unset needs at least one NAME or --secret NAME: ${deployEnvUsage()}`);
  }
  // unset --secret NAME drops the secret NAME, as on a control plane: locally it is the same as the argument NAME, so no value is read for
  // it. The recorded secrets that stay are read from this shell's environment, as for any recorded secret not given.
  if (verb === "unset" && ownField(draft, "target") === "local-docker" && secrets > 0) {
    const names = [...(ownField(draft, "envUnset") ?? [])];
    for (const secret of ownField(draft, "secrets") ?? []) if (!names.includes(secret)) names.push(secret);
    setOwn(draft, "envUnset", names);
    setOwn(draft, "secrets", []);
  }
}

export async function deployEnvCommand(
  parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor(), connect?: DeploymentClientFactory
): Promise<number> {
  const verb = ownField(parsed, "envAction");
  if (verb === undefined) throw new Error(`omega deploy env takes list, pull, set or unset: ${deployEnvUsage()}`);
  if (verb === "list") return listEnv(parsed, io, output, connect);
  if (verb === "pull") return pullEnv(parsed, io, output, connect);
  // Consent first: no file, token or request is read before --yes.
  requireDeployConfirmation(parsed);
  const change = changeOf(parsed, verb);
  // Values are masked only in failure text (from the control plane or this client), never in the success lines, which
  // hold names and numbers only: masking there could hide a name or revision that happens to equal a short value.
  const values = Object.values(change.set ?? {}).filter((value) => value.length >= MASKED_VALUE_LENGTH).sort((a, b) => b.length - a.length);
  const masked = (error: unknown): unknown => {
    if (!(error instanceof Error) || values.length === 0) return error;
    let message = error.message;
    for (const value of values) message = message.split(value).join("[redacted]");
    if (message === error.message) return error;
    const copy = new Error(message);
    return copy;
  };
  const name = managementName(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  const client = session.client;
  if (client.changeEnv === undefined) throw new Error("This deployments client cannot change settings.");
  // Made here, not in the client, so the result and a no-answer failure can name it (--idempotency-key is checked as parsed).
  const key = ownField(parsed, "idempotencyKey") ?? `omega-env-${randomUUID()}`;
  let live: number;
  let after: DeploymentDetail;
  let sent = false;
  try {
    const found = await session.find(name);
    const before = await client.get(found.id);
    if (before.liveRevision === null) throw new Error(`${name} has no live revision whose settings could change; deploy it first.`);
    live = before.liveRevision;
    sent = true;
    after = await client.changeEnv(found.id, live, change, { expectLive: live, idempotencyKey: key });
  } catch (error) {
    if (error instanceof DeploymentClientError && error.serverCode === "revision_conflict") {
      throw new Error(error.liveRevision === null
        ? `The control plane refused the change to ${name} (HTTP 409, revision_conflict): no revision is live now, so its settings cannot change. Nothing was changed.`
        : `The control plane refused the change to ${name} (HTTP 409, revision_conflict): revision ${error.liveRevision} is live now, ` +
          "not the revision this change was based on. Nothing was changed; read the settings again and decide again.");
    }
    if (error instanceof DeploymentClientError && error.serverCode === "idempotency_conflict") {
      throw new Error(`The control plane refused the change to ${name} (HTTP 409, idempotency_conflict): this Idempotency-Key was used for a different ` +
        "request, such as the same change based on a revision that was live then. That earlier change may already be applied: check with " +
        "omega deploy env list before changing again, and use a new key (or none) for a new change.");
    }
    // Only the change itself can have been made without an answer; a failed read before it sent nothing.
    if (sent && error instanceof DeploymentClientError && (error.code === "network" || error.code === "timeout")) {
      throw masked(new Error(`${error.message} The change may or may not have been made: check it with omega deploy env list, and if it was not, ` +
        `repeat the same command with --idempotency-key ${key}.`));
    }
    throw masked(managementFailure(error, parsed));
  }
  const set = Object.keys(change.set ?? {}).sort(), unset = [...(change.unset ?? [])].sort();
  const add = [...(change.secretRefs?.add ?? [])].sort(), remove = [...(change.secretRefs?.remove ?? [])].sort();
  const check = session.statusCommand(name);
  const hint = check === undefined ? PROFILE_REGISTRY_NOTE : session.safe(check) === check ? `Check it with: ${check}` : "";
  const headline = after.status === "live" && after.liveRevision === after.revision
    ? `Changed the settings of ${name}: revision ${after.revision} is live (from live revision ${live}).`
    : `Changed the settings of ${name}: revision ${after.revision} is ${after.status}, started from live revision ${live}.`;
  // Built from names and numbers only: no value, and no free text the control plane sent.
  session.emit({
    deployment: { id: after.id, name: after.name, revision: after.revision, status: after.status, liveRevision: after.liveRevision, url: after.url },
    idempotencyKey: key,
    env: { from: live, revision: after.revision, set, unset, secretRefs: { add, remove } }
  }, [
    headline,
    ...(set.length === 0 ? [] : [`  Set       ${set.join(", ")}`]),
    ...(unset.length === 0 ? [] : [`  Unset     ${unset.join(", ")}`]),
    ...(add.length + remove.length === 0 ? [] : [`  Secrets   ${[...add.map((item) => `+${item}`), ...remove.map((item) => `-${item}`)].join(", ")}`]),
    ...(hint === "" ? [] : [`  ${hint}`])
  ]);
  return 0;
}

/** `omega deploy env list --local-docker`: the live (or --revision n) revision's recorded environment, from the record alone. */
export async function localEnvCommand(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, secrets: () => Record<string, string> = () => ({})): Promise<number> {
  const verb = ownField(parsed, "envAction");
  if (verb === "set" || verb === "unset") return localEnvChange(parsed, io, output, verb, secrets);
  const { projectRoot, name } = location(parsed), revision = ownField(parsed, "revision");
  let found;
  try { found = await localDockerEnv({ projectRoot, name, ...(revision === undefined ? {} : { revision }) }); } catch (error) {
    io.printError(output.text(error instanceof Error ? error.message : "Could not read the recorded environment."));
    return 1;
  }
  if (found === undefined) { io.printError(output.text(notFoundLine(name, projectRoot))); return 1; }
  // The record lives in the project directory, so a cloned repository can plant names on any revision: THAT revision's names are listed
  // only once it is proven written on this machine (revisionIsThisMachines; asked only when it recorded a name), and never a process
  // name (mayBePrinted), as status lists them. Otherwise text says names were withheld and --json carries none, with secretsWithheld.
  const withheld = found.recorded && found.secrets.length > 0 && !await revisionIsThisMachines(projectRoot, name, found.revision);
  const shown = !found.recorded || withheld ? [] : found.secrets.filter((key) => mayBePrinted(key));
  if (ownField(parsed, "json") === true) {
    const { name: deployment, ...rest } = found;
    io.print(JSON.stringify(output.value({ deployment: { name: deployment }, ...rest, ...(found.recorded ? { secrets: shown } : {}), ...(withheld ? { secretsWithheld: true } : {}) })));
    return 0;
  }
  if (!found.recorded) { io.print(output.text(`environment not recorded for revision ${found.revision} (deployed before this version)`)); return 0; }
  const settings = Object.entries(found.env);
  io.print(output.text([`${name}: revision ${found.revision}${found.live ? " (live)" : ""}`,
    ...settings.map(([key, value]) => `  ${key}=${value}`), ...shown.map((key) => `  ${key} (secret)`),
    ...(withheld ? [`  secrets recorded, names not shown: revision ${found.revision} is not proven written on this machine`] : []),
    ...(settings.length + found.secrets.length === 0 ? ["  no settings or secrets"] : [])].join("\n")));
  return 0;
}

/** Said instead of a recorded release command the record cannot vouch for (recordedReleaseProvenHere): the record is the project's. */
const RELEASE_NOT_SHOWN = "the live revision's release command is not shown: its record is not proven written on this machine";

/** What an env change of this local deployment re-runs, said before it asks for --yes: its recorded release command (first 60 characters), unless skipped.
 * Shown only when proven written on this machine (recordedReleaseProvenHere); otherwise RELEASE_NOT_SHOWN and nothing from the record. */
async function rerunNotice(parsed: DeployArgs, secrets: () => Record<string, string>, output: DeployOutputRedactor): Promise<string | undefined> {
  if (ownField(parsed, "skipReleaseCommand") === true) return undefined;
  try {
    // One read: the command shown is taken from the very record the proof is handed, so a record swapped on disk after this read (a
    // proven one replacing a planted one) cannot make the planted command look proven.
    const { projectRoot, name, record } = location(parsed), recorded = recordRelease(record);
    if (recorded === undefined) return undefined;
    if (!await recordedReleaseProvenHere({ projectRoot, name, record }).catch(() => false)) return `This re-runs a recorded release command; ${RELEASE_NOT_SHOWN}`;
    // Masked before the 60-character cut, with the values of the secrets this invocation was given and every value this invocation's
    // redactor remembers (a cut can split one so that neither half matches any more), then every known secret shape.
    let values: string[] = [];
    try { values = Object.values(secrets()); } catch { /* a secret not set in this shell is refused later; the shapes are masked either way */ }
    return recorded === undefined ? undefined : `This re-runs the release command: ${escapeReleaseCommandForDisplay(output.text(recorded.command), values)}`;
  } catch { return undefined; }
}

/** `omega deploy env set|unset --local-docker --yes`: a new revision with the change and values for its required secrets. */
async function localEnvChange(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, verb: "set" | "unset", secrets: () => Record<string, string>): Promise<number> {
  // A pasted confirmation whose NAME=<value> placeholder was not filled in would go live with the text "<value>": refused first (exit 2).
  const unfilled = verb === "set" ? Object.entries(ownField(parsed, "env") ?? {}).find(([, value]) => value === VALUE_PLACEHOLDER)?.[0] : undefined;
  if (unfilled !== undefined) {
    throw new DeployEnvPlaceholderError(`${unfilled}=${VALUE_PLACEHOLDER} is an unfilled placeholder; nothing was changed. Put the real value of ${unfilled} in its place, then run the command again.`);
  }
  try { requireDeployConfirmation(parsed); } catch (error) {
    // A recorded release command is re-run by this change: the confirmation says so before it asks for --yes.
    if (!(error instanceof DeployConfirmationRequired)) throw error;
    const notice = await rerunNotice(parsed, secrets, output);
    const omit = await omittableKeptSecrets(parsed, io, output);
    // The command to paste is this one with --yes; with a release command to re-run, also the one that skips it. The secret values this
    // invocation names are read first (as rerunNotice does), so a setting that holds one prints as the placeholder.
    try { secrets(); } catch { /* a secret not set in this shell is refused once confirmed */ }
    const again = envChangeCommand(parsed, verb, output, [], omit);
    throw new DeployConfirmationRequired([`${error.message.replace(" Repeat with --yes to confirm.", "")}${notice === undefined ? "" : ` ${notice}.`}`,
      `To confirm: ${again.command}`,
      ...(notice === undefined ? [] : [`To change the settings without running the release command: ${envChangeCommand(parsed, verb, output, ["--skip-release-command"], omit).command}`]),
      ...(again.withheld.length === 0 ? [] : [`Replace ${VALUE_PLACEHOLDER} with the value of ${again.withheld.join(", ")}; it is not printed.`])].join("\n"));
  }
  const { projectRoot, name } = location(parsed), prefix = ownField(parsed, "prefix"), timeout = ownField(parsed, "timeoutSeconds");
  const set = verb === "set" ? { ...(ownField(parsed, "env") ?? {}) } : {};
  if (verb === "set" && Object.keys(set).length === 0 && (ownField(parsed, "secrets") ?? []).length === 0) {
    const recorded = await recordedSecretNames(projectRoot, name);
    if (Object.keys(keptValues(secretScope(projectRoot, name, prefix), recorded.names.filter(mayBePrinted))).length === 0) {
      io.printError("Give NAME=value or --secret NAME to env set when the deployment has no verified kept values.");
      return 2;
    }
  }
  let unset = verb === "unset" ? [...(ownField(parsed, "envUnset") ?? [])] : [];
  const json = ownField(parsed, "json") === true;
  // An unset of a name the live revision does not have changes nothing for it: noted, and with no name left, no new revision.
  // A record that cannot answer (no deployment, no recorded environment) leaves the names to the deployer's own refusals.
  let notSet: string[] = [], revisionTold = false;
  if (verb === "unset") {
    // The live revision's recorded environment answers nothing (not even "not set") until it is proven this machine's own: the same
    // refusal the change itself meets (refuseUnprovenReuse), first, so a planted record never exits 0 from here. The proof and the read
    // are one read of the record, taken under the deployment's lifecycle lock (withLocalRecordLocked): the environment answered from is
    // the one proven, never a record swapped in after the proof. The lock is released before the change below, which takes it itself.
    let live: Awaited<ReturnType<typeof localDockerEnv>>;
    try {
      live = await withLocalRecordLocked(projectRoot, name, async (record) => {
        await refuseUnprovenLiveEnvChange({ projectRoot, name, record });
        return localDockerEnv({ projectRoot, name, record }).catch(() => undefined);
      });
    } catch (error) {
      // Fail closed: a check that could not run (no docker, an unreadable record, the lock held by another operation) answers nothing
      // from the record either.
      io.printError(output.text(error instanceof LiveRevisionUnproven ? error.message : "The live revision could not be checked as this machine's own, so its recorded environment is not read and nothing was changed."));
      return 2;
    }
    if (live !== undefined && live.live && live.recorded) {
      notSet = unset.filter((key) => !Object.hasOwn(live.env, key) && !live.secrets.includes(key));
      unset = unset.filter((key) => !notSet.includes(key));
      const names = notSet.length === 1 ? `${notSet[0]} is` : `${notSet.slice(0, -1).join(", ")} and ${notSet.at(-1)} are`;
      if (unset.length === 0 && notSet.length > 0) {
        io.print(json ? JSON.stringify(output.value({ deployment: { name, revision: live.revision }, env: { changed: false, unset: [], notSet } }))
          : output.text(`${names} not set on ${name}; nothing changed.`));
        return 0;
      }
      if (notSet.length > 0 && !json) {
        // The revision line comes first, even before this note about the names that change nothing.
        const upcoming = nextRevisionOf(projectRoot, name);
        if (upcoming !== undefined) { io.print(`Settings are part of a revision, so this starts revision ${upcoming}`); revisionTold = true; }
        io.print(output.text(`${names} not set on ${name}; skipping ${notSet.length === 1 ? "it" : "them"}.`));
      }
    }
  }
  let done, supplied: Record<string, string> = {}, fromEnvironment: readonly string[] = [];
  const next = json || revisionTold ? undefined : nextRevisionOf(projectRoot, name);
  if (next !== undefined) io.print(`Settings are part of a revision, so this starts revision ${next}`);
  try {
    supplied = secrets();
    const result = await callWithEnvironmentSecrets(parsed, io, output, supplied, (withSecrets, keptSecretNames) => changeLocalDockerEnv({ projectPath: projectRoot, name, set, unset, secrets: withSecrets, keepSecretValues: true, ...(keptSecretNames.length === 0 ? {} : { keptSecretNames }), ...(prefix === undefined ? {} : { prefix }),
      ...(ownField(parsed, "skipReleaseCommand") === true ? { skipReleaseCommand: true } : {}),
      healthTimeoutMs: (timeout ?? 120) * 1000, ...(json ? {} : { log: (line: string) => io.print(output.text(`  ${line}`)) }) }));
    done = result.result; supplied = result.supplied; fromEnvironment = result.fromEnvironment;
  } catch (caught) {
    const error = await withSecretsInvocation(caught, parsed, supplied, projectRoot, name);
    io.printError(output.text(failureMessage(error, retryScope(parsed), "Could not change the environment.")));
    // The retry is a deploy, which must pass the live revision's recorded secrets or drop them: their names only when the live revision
    // is proven to be this machine's (recordedSecretNames), and never a process name (mayBePrinted).
    if (error instanceof ReleaseCommandFailed) {
      const recorded = await recordedSecretNames(projectRoot, name), names = recorded.names.filter(mayBePrinted);
      const stored = keptValues(secretScope(projectRoot, name, prefix), names);
      const explicitRetry = (ownField(parsed, "secrets") ?? []).filter((key) =>
        !Object.hasOwn(stored, key) || (Object.hasOwn(supplied, key) && supplied[key] !== stored[key]));
      const retry = releaseFailureLines(error, { env: true, scope: retryScope(parsed), output,
        secrets: [...new Set([...explicitRetry, ...names.filter((key) => !Object.hasOwn(stored, key))])].filter((key) => !unset.includes(key)),
        previousRun: previousReleaseRun(error, projectRoot) });
      for (const line of retry) io.printError(output.text(line));
      if (recorded.withheld && retry.length > 0) io.printError(output.text(WITHHELD_NAMES_NOTE));
    }
    // A recorded release command this machine cannot vouch for is refused before anything starts: a refusal, as a usage error is.
    return error instanceof ReleaseCommandUnproven || error instanceof LiveRevisionUnproven || error instanceof LocalSecretsNeededError || error instanceof LocalSecretInputRefused || error instanceof LocalDeploySecretsRefused ? 2 : 1;
  }
  const changed = { set: Object.keys(set).sort(), unset: [...unset].sort(), secrets: Object.keys(supplied).sort(), ...(notSet.length === 0 ? {} : { notSet }) };
  if (json) {
    io.print(JSON.stringify(output.value({ deployment: { name: done.name, revision: done.revision, url: done.url }, env: { from: done.previousRevision, revision: done.revision, ...changed },
      ...(done.droppedSecrets === undefined ? {} : { droppedSecrets: done.droppedSecrets }), secretsFromEnvironment: fromEnvironment })));
    return 0;
  }
  const skipped = ownField(parsed, "skipReleaseCommand") === true && releaseRecorded(projectRoot, done.name);
  // The secrets this command named with --secret (one read from the environment was said on its own line, "Using ... from your environment").
  const given = [...new Set(ownField(parsed, "secrets") ?? [])].sort();
  const effect = envEffect(recordedEnvironment(projectRoot, done.name, done.previousRevision), set, unset, given);
  const clauses = [...effect.clauses, ...(skipped ? ["release command skipped"] : [])];
  io.print(output.text(`Revision ${done.revision} of ${done.name} is live; ${clauses.length === 0 ? "settings unchanged" : clauses.join("; ")}.`));
  await printUndoRollback(io, output, parsed, projectRoot, done.name, done.previousRevision, envInverse(parsed, output, effect, done.revision));
  return 0;
}

/** A revision's recorded settings and secret names, from the record; undefined when the record cannot say. */
function recordedEnvironment(projectRoot: string, name: string, revision: unknown): { readonly env: Readonly<Record<string, string>>; readonly secrets: readonly string[] } | undefined {
  try {
    const revisions = ownField(readLocalRecord(projectRoot, name), "revisions");
    const entry: unknown = Array.isArray(revisions) ? revisions.find((item: unknown) => item !== null && typeof item === "object" && ownField(item as { revision?: unknown }, "revision") === revision) : undefined;
    const environment: unknown = entry === undefined ? undefined : ownField(entry as { environment?: unknown }, "environment");
    if (environment === null || typeof environment !== "object") return undefined;
    const env: unknown = ownField(environment as { env?: unknown }, "env"), secrets: unknown = ownField(environment as { secrets?: unknown }, "secrets");
    if (env === null || typeof env !== "object" || Array.isArray(env) || !Array.isArray(secrets)) return undefined;
    const settings: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) { if (typeof value !== "string") return undefined; settings[key] = value; }
    return { env: settings, secrets: secrets.filter((key): key is string => typeof key === "string") };
  } catch { return undefined; }
}

/** Whether the deployment records a release command (one an env change with --skip-release-command skipped). */
function releaseRecorded(projectRoot: string, name: string): boolean {
  try { return recordRelease(readLocalRecord(projectRoot, name)) !== undefined; } catch { return false; }
}

/** What an env change did, by name, against the revision it started from (`before`; undefined when the record cannot say). */
interface EnvEffect {
  readonly clauses: readonly string[];
  /** The settings it added, and the ones it changed or removed with their previous values; undefined when no direct inverse exists. */
  readonly inverse?: { readonly added: readonly string[]; readonly restore: Readonly<Record<string, string>> } | undefined;
}

/**
 * The result line's clauses, names only (never a value): `A, B added`, `C changed`, `D removed`, `E unchanged` (set to the value it had),
 * `F given again` (a recorded secret supplied again). Without the earlier revision's environment, `A set` and `D removed`. A change that
 * added or dropped a secret name has no direct inverse (a secret's value is never recorded).
 */
function envEffect(before: ReturnType<typeof recordedEnvironment>, set: Readonly<Record<string, string>>, unset: readonly string[], secrets: readonly string[]): EnvEffect {
  const list = (names: readonly string[], word: string) => names.length === 0 ? [] : [`${names.join(", ")} ${word}`];
  if (before === undefined) return { clauses: [...list(Object.keys(set), "set"), ...list(unset, "removed"), ...list(secrets, "given")] };
  const added: string[] = [], changed: string[] = [], unchanged: string[] = [], restore: Record<string, string> = {};
  for (const [key, value] of Object.entries(set).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    if (!Object.hasOwn(before.env, key)) added.push(key);
    else if (before.env[key] === value) unchanged.push(key);
    else { changed.push(key); restore[key] = before.env[key]!; }
  }
  for (const key of [...unset].sort()) if (Object.hasOwn(before.env, key)) restore[key] = before.env[key]!;
  const newSecrets = secrets.filter((key) => !before.secrets.includes(key)), again = secrets.filter((key) => before.secrets.includes(key));
  // A dropped secret, a new one, or an unset name the earlier revision did not record as a setting: no direct inverse.
  const noInverse = newSecrets.length > 0 || unset.some((key) => !Object.hasOwn(before.env, key));
  return {
    clauses: [...list([...added, ...newSecrets], "added"), ...list(changed, "changed"), ...list([...unset].sort(), "removed"), ...list(unchanged, "unchanged"), ...list(again, "given again")],
    ...(noInverse ? {} : { inverse: { added, restore } })
  };
}

/**
 * An env change's direct inverse, or undefined for the rollback form: `env unset` of the names it added, or `env set NAME=<previous value>`
 * of the ones it changed or removed, never both (that is two changes). A previous value is echoed only when it prints as it is (the
 * redactor, which holds this invocation's secret values, would not mask it, it has no control character and is not the placeholder), as
 * envChangeCommand echoes a setting; any other means the rollback form. It carries --skip-release-command when the change did.
 */
function envInverse(parsed: DeployArgs, output: DeployOutputRedactor, effect: EnvEffect, revision: number): UndoInverse | undefined {
  const inverse = effect.inverse;
  if (inverse === undefined) return undefined;
  const restore = Object.entries(inverse.restore);
  if ((inverse.added.length === 0) === (restore.length === 0)) return undefined;
  if (restore.some(([key, value]) => value === VALUE_PLACEHOLDER || output.text(value) !== value || /[\u0000-\u001f\u007f-\u009f]/u.test(value)
    || credentialLike(key, value))) return undefined;
  const tail = ownField(parsed, "skipReleaseCommand") === true ? ["--skip-release-command"] : [];
  return inverse.added.length > 0 ? { verb: ["env", "unset"], args: [...inverse.added], tail, revision }
    : { verb: ["env", "set"], args: restore.map(([key, value]) => `${key}=${value}`), tail, revision };
}

/** A setting the undo line must not echo even though this invocation's redactor would not mask it: a name that reads as a credential
 * (core's sensitive field names, or KEY, TOKEN, SECRET, PASS, PWD, CREDENTIAL, AUTH, DSN, PRIVATE, CERT, SESSION or COOKIE in it), or a value
 * with a secret shape (a vendor key, credentials in a URL, a generated-looking token). The rollback form is printed then, which names no value. */
function credentialLike(key: string, value: string): boolean {
  return isSensitiveSecretFieldName(key) || /KEY|TOKEN|SECRET|PASS|PWD|CREDENTIAL|AUTH|DSN|PRIVATE|CERT|SESSION|COOKIE/iu.test(key) || looksLikeSecretArgument(value);
}

/** An env set given the printed NAME=<value> placeholder as a value: a usage refusal (exit 2, as a confirmation refusal is). */
export class DeployEnvPlaceholderError extends DeployConfirmationRequired {}

/** What a printed env set shows in place of a value it cannot echo so that it pastes back as given (the redactor would mask it, or it holds a control character). */
const VALUE_PLACEHOLDER = "<value>";

/**
 * This env change as a command to paste: `omega deploy env set|unset --local-docker [--project <dir>] --name <name> [--prefix <prefix>] NAME=value... NAME...
 * --secret NAME... [--skip-release-command] [--timeout <s>] [--json] <extra> --yes`. A setting's value is the user's own and env list prints it, so it is
 * echoed, shell-quoted; one the redactor would mask, or with a control character, prints as NAME=<value> (shell-quoted) and is named in `withheld`. A secret is a
 * name only (--secret NAME): its value is read from the shell again.
 */
function envChangeCommand(parsed: DeployArgs, verb: "set" | "unset", output: DeployOutputRedactor, extra: readonly string[] = [], omit: ReadonlySet<string> = new Set()): { command: string; withheld: string[] } {
  const { projectRoot, name } = location(parsed), withheld: string[] = [], timeout = ownField(parsed, "timeoutSeconds");
  const settings = verb === "set" ? Object.entries(ownField(parsed, "env") ?? {}).map(([key, value]) => {
    if (output.text(value) === value && !/[\u0000-\u001f\u007f-\u009f]/u.test(value)) return `${key}=${value}`;
    withheld.push(key);
    return `${key}=${VALUE_PLACEHOLDER}`;
  }) : [...(ownField(parsed, "envUnset") ?? [])];
  const args = [...settings, ...(ownField(parsed, "secrets") ?? []).filter((key) => !omit.has(key)).flatMap((key) => ["--secret", key]),
    ...(ownField(parsed, "skipReleaseCommand") === true ? ["--skip-release-command"] : []), ...(timeout === undefined ? [] : ["--timeout", String(timeout)]),
    ...(ownField(parsed, "json") === true ? ["--json"] : []), ...extra];
  return { command: localCommand(["env", verb], parsed, projectRoot, name, args), withheld };
}

/** The number the next revision of this local deployment takes: one past the highest recorded, a failed one included; undefined when the record cannot say. */
function nextRevisionOf(projectRoot: string, name: string): number | undefined {
  try {
    const revisions = ownField(readLocalRecord(projectRoot, name), "revisions");
    const numbers = Array.isArray(revisions) ? revisions.map((item) => Number(ownField(item as object, "revision"))).filter((number) => Number.isSafeInteger(number)) : [];
    return numbers.length === 0 ? undefined : Math.max(...numbers) + 1;
  } catch { return undefined; }
}

async function listEnv(parsed: DeployArgs, io: DeployCommandIo, output: DeployOutputRedactor, connect?: DeploymentClientFactory): Promise<number> {
  const name = managementName(parsed);
  const session = openManagementSession(parsed, io, output, connect);
  const client = session.client;
  if (client.envNames === undefined) throw new Error("This deployments client cannot read setting names.");
  try {
    const found = await session.find(name);
    const names = await client.envNames(found.id);
    if (names.liveRevision === null) {
      io.printError(session.safe(`${name} has no live revision; nothing serves its settings yet.`));
      return 1;
    }
    session.emit({ deployment: { id: names.id, name: names.name }, liveRevision: names.liveRevision, env: names.env, secretRefs: names.secretRefs }, [
      `${name}: live revision ${names.liveRevision}`,
      `  Settings  ${names.env.length === 0 ? "none" : names.env.join(", ")}`,
      `  Secrets   ${names.secretRefs.length === 0 ? "none" : names.secretRefs.join(", ")}`
    ]);
    return 0;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}

/** The change body from the arguments: --env-file first, then NAME=value arguments. */
function changeOf(parsed: DeployArgs, verb: "set" | "unset"): DeploymentEnvChange {
  const secrets = [...new Set(ownField(parsed, "secrets") ?? [])];
  if (verb === "unset") {
    const unset = ownField(parsed, "envUnset") ?? [];
    return { ...(unset.length === 0 ? {} : { unset }), ...(secrets.length === 0 ? {} : { secretRefs: { remove: secrets } }) };
  }
  const set: Record<string, string> = {};
  const file = ownField(parsed, "envFile");
  if (file !== undefined) Object.assign(set, readSettingsFile(file));
  Object.assign(set, ownField(parsed, "env") ?? {});
  return { ...(Object.keys(set).length === 0 ? {} : { set }), ...(secrets.length === 0 ? {} : { secretRefs: { add: secrets } }) };
}

/** A dotenv file's settings; a refusal names the file and the line number, never a line's text. */
function readSettingsFile(file: string): Record<string, string> {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (error) {
    const code = error !== null && typeof error === "object" ? ownField(error as { code?: unknown }, "code") : undefined;
    throw new Error(`--env-file ${file}: could not read it (${typeof code === "string" ? code : "unknown error"}).`);
  }
  let settings: Record<string, string>;
  try { settings = parseEnvFile(text, file); } catch {
    const lines = text.split(/\r?\n/);
    const bad = lines.findIndex((raw) => { try { parseEnvFile(raw, file); return false; } catch { return true; } });
    throw new Error(`--env-file ${file}: line ${bad + 1} is not NAME=value.`);
  }
  for (const name of Object.keys(settings)) {
    const problem = deployEnvNameProblem(name);
    if (problem !== undefined) throw new Error(`--env-file ${file}: ${problem}`);
  }
  return settings;
}
