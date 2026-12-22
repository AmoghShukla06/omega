// `omega deploy alerts list|create|delete|targets`: a deployment's alert rules on an EE control plane (the customer
// contract's listWorkspaceDeploymentAlerts, createWorkspaceDeploymentAlert, deleteWorkspaceDeploymentAlert and
// listWorkspaceDeploymentAlertNotificationTargets). Every option is checked before the token is read or any request
// is made; each request is sent once and never retried; create sends an Idempotency-Key (a fresh UUID, or
// --idempotency-key to retry the same create); create and delete need --yes. A notification target's label is shown
// with URLs cut to their host and credential-like text masked, in the table and in --json alike.
import { randomUUID } from "node:crypto";
import {
  DeploymentClientError, type DeploymentAlert, type DeploymentAlertCreated, type DeploymentAlertNotificationTarget, type DeploymentAlertRule, type DeploymentAlertRuleInput,
  type DeploymentAlertWindow
} from "@omega/agent-server";
import { parseDeployArgsWithConnection, type DeployArgs, type DeployCommandIo } from "./deploy-command.js";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import { managementFailure, managementName, openManagementSession } from "./deploy-list.js";
import { cutForDisplay, cutShaped, DATE_SHAPE } from "./display-cut.js";
import { terminalText } from "./deploy-endpoint-output.js";
import { redactSecretValuesInText } from "@omega/core";
import { regExpReplace, regExpTest } from "./own-fields.js";
import { deployProfileConnectionIo, resolveDeployProfileConnection } from "./deploy-profile-connection.js";
import { ProfileTokenFileError } from "./profile-token-file.js";

type AlertsVerb = "list" | "create" | "delete" | "targets";
/** Every alerts verb; each has a profile choice in DEPLOY_PROFILE_FALLBACK. */
export const VERBS: readonly AlertsVerb[] = ["list", "create", "delete", "targets"];
const TARGET = "--control-plane <url> --token-file <path> --name <name>";
const RULE = "--metric <error_rate|p95_ms|restarts> --threshold <n> --window <5|15|60> [--min-calls <n>] [--notify <target-id>]";

/** The synopses `omega deploy --help` and `omega help` print. */
export const DEPLOY_ALERTS_USAGE: readonly string[] = [
  `omega deploy alerts list ${TARGET} [--json] [--region <name>]`,
  `omega deploy alerts create ${TARGET} ${RULE} --yes [--idempotency-key <key>] [--json] [--region <name>]`,
  `omega deploy alerts delete <alertId> ${TARGET} --yes [--json] [--region <name>]`,
  `omega deploy alerts targets ${TARGET} [--json] [--region <name>]`
];

export function deployAlertsHelp(): string[] {
  const [list, create, remove, targets] = DEPLOY_ALERTS_USAGE;
  return [
    `  ${list}`,
    "                     the deployment's alert rules (at most ten) and their state: ok, firing or insufficient_data.",
    `  ${create}`,
    "                     add one rule: alert when the metric over the last --window minutes is above --threshold (restarts: at or",
    "                     above). error_rate is a fraction above 0, at most 1 (0.05 is 5%); p95_ms whole milliseconds, 1 to 600000;",
    "                     restarts a whole count from 1. --min-calls (1 to 100000; the control plane's default 20) is the fewest",
    "                     requests a window needs to be judged; it does not apply to restarts. --notify sends transitions to a target",
    "                     from omega deploy alerts targets; without it they reach the revision log only. One POST with an",
    "                     Idempotency-Key: a fresh UUID, or --idempotency-key <key> (1 to 256 printable characters) to retry the same create.",
    `  ${remove}`,
    "                     delete one rule, without a recovery notification; a missing rule exits 1.",
    `  ${targets}`,
    "                     where alerts can notify: id, channel and a label (URLs cut to their host, credential-like text masked).",
    "                     Any workspace member reads rules and targets; only owners and admins create or delete rules.",
    "                     --target <name>, or the active profile's controlPlane and controlPlaneTokenFile, may replace --control-plane and --token-file; --timeout <seconds> bounds each request."
  ];
}

const COMMON = ["--control-plane", "--token-file", "--region", "--target", "--name", "--json", "--timeout"];
const BOOLEAN = ["--json", "--yes"];
const RULE_FLAGS = ["--metric", "--threshold", "--window", "--min-calls", "--notify", "--idempotency-key"];

/** An argument refusal, before the token is read or any request is made: the command exits 2, as omega deploy domains does. */
export class DeployAlertsUsageError extends Error {}

function usageError(message: string): DeployAlertsUsageError {
  return new DeployAlertsUsageError(`${message} Usage:\n  ${DEPLOY_ALERTS_USAGE.join("\n  ")}`);
}

export async function deployAlertsCommand(args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor = createDeployOutputRedactor()): Promise<number> {
  try {
    return await runDeployAlerts(args, io, output);
  } catch (error) {
    if (!(error instanceof DeployAlertsUsageError)) throw error;
    io.printError(output.text(error.message));
    return 2;
  }
}

async function runDeployAlerts(args: readonly string[], io: DeployCommandIo, output: DeployOutputRedactor): Promise<number> {
  const verb = VERBS.find((item) => item === args[1]);
  if (verb === undefined) throw usageError("omega deploy alerts takes list, create, delete or targets.");
  const allowed = [...COMMON, ...(verb === "create" ? [...RULE_FLAGS, "--yes"] : verb === "delete" ? ["--yes"] : [])];
  const flags = new Map<string, string>(), remote: string[] = [];
  let alertId: string | undefined;
  for (let index = 2; index < args.length; index += 1) {
    const arg = args[index]!;
    if (!arg.startsWith("-") && verb === "delete" && alertId === undefined) { alertId = arg; continue; }
    const equals = arg.indexOf("="), key = equals < 0 ? arg : arg.split("=", 1)[0]!, boolean = BOOLEAN.includes(key);
    if (!allowed.includes(key)) throw usageError(`Unknown omega deploy alerts ${verb} option ${JSON.stringify(cutForDisplay(key, 40, "…"))}.`);
    if (flags.has(key)) throw usageError(`${key} is given more than once.`);
    if (boolean && equals >= 0) throw usageError(`${key} takes no value.`);
    const value = boolean ? "true" : equals < 0 ? args[++index] : arg.substring(equals + 1);
    // An explicit --flag=value may start with "--" (a key such as --retry-1); a following option is still no value.
    if (value === undefined || value === "" || (value.startsWith("--") && equals < 0)) throw usageError(`${key} requires a value.`);
    flags.set(key, value);
    if (COMMON.includes(key)) remote.push(key, ...(boolean ? [] : [value]));
  }
  // Every check before the token is read or any request is made.
  const rule = verb === "create" ? ruleFrom(flags) : undefined;
  const key = verb === "create" ? idempotencyKey(flags.get("--idempotency-key")) : undefined;
  if (verb === "delete" && (alertId === undefined || !regExpTest(/^alert-[0-9a-f-]{36}$/, alertId))) {
    throw usageError("omega deploy alerts delete needs the rule's id (alert- and 36 lowercase hex digits or dashes), as omega deploy alerts list prints it.");
  }
  const confirmation = (verb === "create" || verb === "delete") && !flags.has("--yes")
    ? new DeployConfirmationRequired(verb === "create" ? "omega deploy alerts create adds an alert rule to the deployment. Repeat with --yes to confirm."
      : "omega deploy alerts delete removes the alert rule, without a recovery notification. Repeat with --yes to confirm.")
    : undefined;
  // The connection options and --name are arguments too: their refusals exit 2 like the rest. The connection is the
  // active profile's when nothing else selects one; a profile rule's refusal (exit 2) is printed as it is.
  // The --yes refusal follows them, still before the token is read, so it can name a profile connection.
  const connection = await resolveDeployProfileConnection((fallback, scopedEnv) => {
    let draft: DeployArgs;
    try { draft = parseDeployArgsWithConnection(["list", ...remote], process.cwd(), scopedEnv, fallback); managementName(draft); }
    catch (error) { throw error instanceof ProfileTokenFileError ? error : alertsConnectionError(verb, error); }
    if (confirmation !== undefined) throw confirmation;
    return draft;
  }, io.env, `alerts ${verb}`);
  const parsed = connection.parsed, name = managementName(parsed);
  const session = openManagementSession(parsed, deployProfileConnectionIo(connection, io, output, verb === "create" || verb === "delete"), output);
  try {
    const client = session.client;
    if (client.alerts === undefined || client.createAlert === undefined || client.deleteAlert === undefined || client.alertNotificationTargets === undefined) {
      throw new Error("This deployment client does not support alerts.");
    }
    const found = await session.find(name), deployment = { id: found.id, name: found.name };
    if (verb === "list") {
      const alerts = await client.alerts(found.id);
      session.emit({ deployment, alerts }, alertLines(name, alerts));
    } else if (verb === "create") {
      let answer: DeploymentAlertCreated;
      try { answer = await client.createAlert(found.id, rule!, { idempotencyKey: key! }); } catch (error) { throw createFailure(error, name, key!, rule!); }
      const { alert, created } = answer;
      // A 200 is an Idempotency-Key replay: the original answer, never a new rule, even when that rule was deleted since.
      session.emit({ deployment, alert, created, idempotencyKey: key! }, [created ? `Created alert ${alert.id} on ${name}: ${ruleText(alert)}.`
        : `That --idempotency-key was already used for this rule, so this is the control plane's original answer: alert ${alert.id} on ${name}: ` +
          `${ruleText(alert)}. No new rule was made, and the rule may since have been deleted; check omega deploy alerts list.`]);
    } else if (verb === "delete") {
      let deleted: string;
      try { deleted = await client.deleteAlert(found.id, alertId!); } catch (error) {
        if (error instanceof DeploymentClientError && error.code === "not_found") throw new Error(`No alert ${alertId!} on ${name}; list the rules with omega deploy alerts list.`);
        throw error;
      }
      session.emit({ deployment, deleted }, [`Deleted alert ${deleted} from ${name}.`]);
    } else {
      let targets: readonly DeploymentAlertNotificationTarget[];
      try { targets = await client.alertNotificationTargets(found.id); } catch (error) {
        if (error instanceof DeploymentClientError && error.serverCode === "notification_targets_unavailable") {
          throw new Error(`Notification targets are unavailable on this control plane for now; try again${error.retryAfterSeconds === null ? " later" : ` in ${error.retryAfterSeconds} s`}.`);
        }
        throw error;
      }
      const shown = targets.map((target) => ({ id: target.id, name: safeLabel(target.name), channel: safeLabel(target.channel) }));
      session.emit({ deployment, targets: shown }, targetLines(name, shown));
    }
    return 0;
  } catch (error) {
    throw managementFailure(error, parsed);
  }
}

// ---- inputs ---------------------------------------------------------------------------------------------------------

function ruleFrom(flags: ReadonlyMap<string, string>): DeploymentAlertRuleInput {
  const metric = flags.get("--metric"), threshold = flags.get("--threshold"), window = flags.get("--window");
  if (metric === undefined || threshold === undefined || window === undefined) {
    throw usageError("omega deploy alerts create needs --metric, --threshold and --window.");
  }
  if (metric !== "error_rate" && metric !== "p95_ms" && metric !== "restarts") throw usageError("--metric is error_rate, p95_ms or restarts.");
  let value: number;
  if (metric === "error_rate") {
    value = regExpTest(/^(?:0|[1-9][0-9]*)?(?:\.[0-9]+)?$/, threshold) && threshold !== "." ? Number(threshold) : Number.NaN;
    if (!(Number.isFinite(value) && value > 0 && value <= 1)) throw usageError("--threshold for error_rate is a fraction above 0, at most 1 (0.05 is 5%).");
  } else {
    value = regExpTest(/^[1-9][0-9]*$/, threshold) ? Number(threshold) : Number.NaN;
    if (metric === "p95_ms" && !(Number.isSafeInteger(value) && value <= 600_000)) throw usageError("--threshold for p95_ms is whole milliseconds from 1 to 600000.");
    if (metric === "restarts" && !Number.isSafeInteger(value)) throw usageError(`--threshold for restarts is a whole count from 1 to ${Number.MAX_SAFE_INTEGER}.`);
  }
  if (window !== "5" && window !== "15" && window !== "60") throw usageError("--window is 5, 15 or 60 (minutes).");
  const minCallsText = flags.get("--min-calls"), notify = flags.get("--notify");
  let minCalls: number | undefined;
  if (minCallsText !== undefined) {
    minCalls = regExpTest(/^[1-9][0-9]{0,5}$/, minCallsText) ? Number(minCallsText) : Number.NaN;
    if (!(minCalls <= 100_000)) throw usageError("--min-calls is a whole number from 1 to 100000.");
  }
  if (notify !== undefined && !regExpTest(/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,255}$/, notify)) {
    throw usageError("--notify takes a target id as omega deploy alerts targets prints it.");
  }
  return {
    metric, threshold: value, windowMinutes: Number(window) as DeploymentAlertWindow,
    ...(minCalls === undefined ? {} : { minCalls }), ...(notify === undefined ? {} : { notificationSubscriptionId: notify })
  };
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

function createFailure(error: unknown, name: string, key: string, rule: DeploymentAlertRuleInput): unknown {
  if (!(error instanceof DeploymentClientError)) return error;
  switch (error.serverCode) {
    case "limit_reached": return new Error(`${name} already has ten alert rules, the most a deployment can have; delete one with omega deploy alerts delete first.`);
    case "notification_subscription_not_found":
      return new Error(`No notification target ${rule.notificationSubscriptionId ?? ""} for this account; list them with omega deploy alerts targets.`);
    case "notification_subscription_inactive": return new Error("That notification target is disabled; choose an active one from omega deploy alerts targets.");
    case "notification_subscription_unsigned": return new Error("That notification target has no signing secret, so alerts cannot be sent to it; choose another from omega deploy alerts targets.");
    case "idempotency_conflict": return new Error("That --idempotency-key was used for a different alert rule; use a new key for a new rule.");
  }
  // The create may have been made (or saved before the answer failed): repeating it with the same key cannot make a second rule.
  if (error.code === "network" || error.code === "timeout" || error.code === "invalid_response" || error.code === "server_error") return new Error(`${error.message} To retry without making a second rule, repeat the command with --idempotency-key ${key}.`);
  return error;
}

// ---- output ---------------------------------------------------------------------------------------------------------

function percent(value: number): string {
  return `${Number((value * 100).toFixed(2))}%`;
}

function thresholdText(rule: DeploymentAlertRule): string {
  return rule.metric === "error_rate" ? percent(rule.threshold) : rule.metric === "p95_ms" ? `${rule.threshold} ms` : String(rule.threshold);
}

function ruleText(rule: DeploymentAlertRule): string {
  const notify = rule.notificationSubscriptionId === null ? "revision log only" : `notify ${rule.notificationSubscriptionId}`;
  return `${rule.metric} ${rule.metric === "restarts" ? "at or above" : "above"} ${thresholdText(rule)} over ${rule.windowMinutes} min` +
    `${rule.metric === "restarts" ? "" : `, at least ${rule.minCalls} calls`}, ${notify}`;
}

function table(rows: readonly (readonly string[])[]): string[] {
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  return rows.map((row) => `  ${row.map((cell, column) => column === row.length - 1 ? cell : cell.padEnd(widths[column]!)).join("  ")}`.trimEnd());
}

function alertLines(name: string, alerts: readonly DeploymentAlert[]): string[] {
  if (alerts.length === 0) return [`No alert rules on ${name}. Add one with omega deploy alerts create.`];
  const rows = alerts.map((alert) => [
    alert.id, alert.metric, thresholdText(alert), `${alert.windowMinutes}m`, alert.metric === "restarts" ? "-" : String(alert.minCalls), alert.state,
    cutShaped(alert.since, 16, DATE_SHAPE),
    alert.value === null ? "-" : alert.metric === "error_rate" ? percent(alert.value) : alert.metric === "p95_ms" ? `${Math.round(alert.value)} ms` : String(alert.value),
    alert.notificationSubscriptionId === null ? "-" : cutForDisplay(alert.notificationSubscriptionId, 40, "…")
  ]);
  return [`${name}: ${alerts.length} alert rule${alerts.length === 1 ? "" : "s"}`,
    ...table([["ID", "METRIC", "THRESHOLD", "WINDOW", "MIN CALLS", "STATE", "SINCE", "VALUE", "NOTIFY"], ...rows])];
}

function targetLines(name: string, targets: readonly DeploymentAlertNotificationTarget[]): string[] {
  if (targets.length === 0) return [`No notification targets for alerts on ${name}; alerts without --notify reach the revision log only.`];
  return [`${name}: ${targets.length} notification target${targets.length === 1 ? "" : "s"}`,
    ...table([["ID", "CHANNEL", "NAME"], ...targets.map((target) => [target.id, cutForDisplay(target.channel, 24, "…"), cutForDisplay(target.name, 60, "…")])])];
}

/**
 * A label safe to show: a URL, with or without a scheme, becomes its host (no user, password, path or query, where
 * webhook secrets live), known token shapes are masked whole, and `token=...`-style values and long opaque runs are masked.
 */
export function safeLabel(text: string): string {
  // Control characters go first: one inside a token or URL would split it past every rule below.
  let label = regExpReplace(terminalText(text), /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s]*/g, (url: string) => {
    try { const parsed = new URL(url); return parsed.hostname === "" ? "[url]" : `${parsed.protocol}//${parsed.hostname}/…`; } catch { return "[url]"; }
  });
  // A URL without a scheme (`hooks.example.com/services/...`, a `:port`, an IPv4 host, optionally `user:pass@` first): keep the
  // host only. A bare host or a plain `name@host` address is left as it is; credentials or a path are not.
  label = regExpReplace(label, /(?<![\w.@-])(?:([^\s@/]+)@)?((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(:\d{1,5})?(\/[^\s]*)?/g,
    (match: string, user: string | undefined, host: string, _port: string | undefined, rest: string | undefined) =>
      rest !== undefined || (user !== undefined && user.includes(":")) ? `${host}/…` : match);
  // Known token shapes whole, prefix included, then the shared shapes.
  label = regExpReplace(label, /\b(?:xox[abposr]-|sk-|gh[pousr]_|github_pat_)[A-Za-z0-9_-]{10,}/g, () => "[redacted]");
  label = redactSecretValuesInText(label);
  label = regExpReplace(label, /\b(token|secret|password|passwd|pwd|key|apikey|api[_-]key|signature|sig|auth|authorization)(\s*[=:]\s*)[^\s&]+/gi,
    (_match: string, field: string, separator: string) => `${field}${separator}[redacted]`);
  label = regExpReplace(label, /\b(bearer|basic)\s+[^\s]+/gi, (_match: string, scheme: string) => `${scheme} [redacted]`);
  // Labels are human names, so hiding a 24+ character run (even letters only) costs at most a label, never a credential.
  return regExpReplace(label, /[A-Za-z0-9+/_=-]{24,}/g, () => "[redacted]");
}

function alertsConnectionError(verb: AlertsVerb, error: unknown): DeployAlertsUsageError {
  const message = error instanceof Error ? error.message : String(error);
  const usage = DEPLOY_ALERTS_USAGE[VERBS.indexOf(verb)]!;
  return new DeployAlertsUsageError(message.startsWith("omega deploy list") ? `omega deploy alerts ${verb} needs a control plane: ${usage}` : message);
}
