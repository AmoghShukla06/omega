import { PERMISSIONS_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { maskEchoedValue } from "./environment-variable-name.js";
import { createInterface } from "node:readline/promises";
import {
  FilePermissionStore,
  FilePersonalAgentProcessStore,
  PermissionController,
  latestPersonalAgentProcess,
  summarizePermissionGrant,
  summarizePermissionRequest,
  type JsonObject,
  type PermissionGrantRecord,
  type PermissionRequestRecord,
  type PermissionRequestStatus
} from "@omega/core";
import { sendDesktopNotification } from "./desktop-notifications.js";
import {
  SseDecoder,
  formatPermissionWatchEvent,
  parsePersonalProcessPermissionEvent,
  permissionEventDesktopNotification,
  permissionRequestIdFromEvent,
  type PersonalProcessPermissionEvent
} from "./permission-watch.js";
import {
  postServerJson,
  readJsonObjectField,
  type OmegaCliServerAuth
} from "./omega-server-client.js";

type ServerAuth = OmegaCliServerAuth;

const PERMISSIONS_SUBCOMMANDS = ["list", "grants", "watch", "approve", "reject", "trust-directory", "revoke", "help"] as const;

function closestPermissionsSubcommand(input: string): string | undefined {
  const target = input.toLowerCase();
  let best: string | undefined;
  let bestDist = 3;
  for (const candidate of PERMISSIONS_SUBCOMMANDS) {
    if (Math.abs(candidate.length - target.length) > 2) continue;
    let prev = Array.from({ length: candidate.length + 1 }, (_, i) => i);
    for (let i = 1; i <= target.length; i += 1) {
      const curr = [i];
      for (let j = 1; j <= candidate.length; j += 1) {
        const cost = target[i - 1] === candidate[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      }
      prev = curr;
    }
    const dist = prev[candidate.length]!;
    if (dist > 0 && dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

export async function permissionsCommand(args: string[]): Promise<number> {
  const command = args[0];
  const commandArgs = args.slice(1);
  if (!command || command === "help" || command === "--help" || command === "-h") {
    printPermissionsHelp();
    return 0;
  }

  if (command === "list") {
    return permissionsList(commandArgs);
  }
  if (command === "grants") {
    return permissionsGrants(commandArgs);
  }
  if (command === "watch") {
    return permissionsWatch(commandArgs);
  }
  if (command === "approve") {
    return permissionsDecide(commandArgs, true);
  }
  if (command === "reject") return permissionsDecide(commandArgs, false);
  // Directory trust: the one command that changes a decision already recorded (chat/directory-trust-command.ts).
  if (command === "trust-directory") return (await import("./chat/directory-trust-command.js")).trustDirectoryCommand(commandArgs);
  if (command === "revoke") {
    return permissionsRevoke(commandArgs);
  }

  const suggestion = closestPermissionsSubcommand(command);
  const hint = suggestion !== undefined
    ? ` Did you mean "${suggestion}"?`
    : ` Valid subcommands: ${PERMISSIONS_SUBCOMMANDS.filter((s) => s !== "help").join(", ")}.`;
  throw new Error(`Unknown permissions command: ${maskEchoedValue(command)}.${hint} Run 'omega permissions --help' for usage.`);
}

function permissionStorePathFromArgs(args: string[]): string {
  return valueAfter(args, "--permission-store") ?? ".omega/tool-permissions.json";
}

async function permissionsList(args: string[]): Promise<number> {
  const storePath = permissionStorePathFromArgs(args);
  const status = permissionStatusFromArgs(args);
  const ttlMs = requestTtlMsFromArgs(args) ?? DEFAULT_REQUEST_TTL_MS;
  const now = Date.now();
  // A pending request older than the window reads as expired here, as the next controller write will record it.
  const permissions = (await new FilePermissionStore(storePath).listRequests({}))
    .map((request) => (request.status === "pending" && now - Date.parse(request.requestedAt) > ttlMs ? { ...request, status: "expired" as const } : request))
    .filter((request) => status === undefined || request.status === status);
  printPermissionRequestQueue({
    path: storePath,
    permissions,
    json: hasFlag(args, "--json")
  });
  return 0;
}

async function permissionsGrants(args: string[]): Promise<number> {
  const storePath = permissionStorePathFromArgs(args);
  const grants = await new FilePermissionStore(storePath).listGrants({ status: "active" });
  printPermissionGrantList({
    path: storePath,
    grants,
    json: hasFlag(args, "--json")
  });
  return 0;
}

async function permissionsWatch(args: string[]): Promise<number> {
  const serverUrl = await permissionWatchServerUrl(args);
  const auth = serverAuthFromArgs(args);
  const interactive = hasFlag(args, "--interactive");
  const json = hasFlag(args, "--json");
  if (interactive && json) {
    throw new Error("omega permissions watch cannot combine --interactive with --json because terminal prompts are not JSON.");
  }
  const notifyPrompts = hasFlag(args, "--notify");
  const notifyResolved = hasFlag(args, "--notify-resolved");
  const once = hasFlag(args, "--once");
  const after = valueAfter(args, "--after");
  const pollMs = valueAfter(args, "--poll-ms");
  const url = new URL(`${serverUrl}/personal-process/events/stream`);
  if (after !== undefined) {
    url.searchParams.set("after", after);
  }
  if (pollMs !== undefined) {
    url.searchParams.set("pollMs", pollMs);
  }
  if (once) {
    url.searchParams.set("once", "true");
  }

  if (!json) {
    process.stdout.write(`Watching Omega permission prompts at ${url.toString()}\n`);
  }

  const response = await fetch(url, {
    headers: {
      accept: "text/event-stream",
      ...auth.headers
    }
  });
  if (!response.ok || !response.body) {
    throw new Error(`Omega permission stream failed with ${response.status}: ${await response.text()}`);
  }

  const decoder = new SseDecoder();
  const reader = response.body.getReader();
  const textDecoder = new TextDecoder();
  let prompted = 0;
  let notificationWarningShown = false;
  const readline = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  try {
    while (true) {
      const chunk = await reader.read();
      const decoded = chunk.done ? textDecoder.decode() : textDecoder.decode(chunk.value, { stream: true });
      const events = decoded ? decoder.push(decoded) : [];
      for (const event of events) {
        const permissionEvent = parsePersonalProcessPermissionEvent(event);
        if (!permissionEvent) {
          continue;
        }
        prompted += 1;
        if (json) {
          writeJson({ event: permissionEvent });
        } else {
          process.stdout.write(`${formatPermissionWatchEvent(permissionEvent)}\n`);
        }
        if ((notifyPrompts && permissionEvent.kind === "permission.prompt") || (notifyResolved && permissionEvent.kind === "permission.resolved")) {
          const delivery = await sendDesktopNotification(permissionEventDesktopNotification(permissionEvent));
          if (!delivery.ok && !notificationWarningShown) {
            process.stderr.write(`Omega desktop notification failed: ${delivery.error ?? delivery.command.reason ?? "unknown error"}\n`);
            notificationWarningShown = true;
          }
        }
        if (interactive && permissionEvent.kind === "permission.prompt") {
          await decideWatchedPermissionPrompt(serverUrl, auth, permissionEvent, readline!);
        }
        if (once) {
          return 0;
        }
      }
      if (chunk.done) {
        break;
      }
    }
  } finally {
    readline?.close();
    await reader.cancel().catch(() => undefined);
  }

  if (!json) {
    process.stdout.write(`Permission stream closed after ${prompted} event${prompted === 1 ? "" : "s"}.\n`);
  }
  return 0;
}

async function permissionsDecide(args: string[], approved: boolean): Promise<number> {
  const storePath = permissionStorePathFromArgs(args);
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--permission-store", "--id", "--reviewer", "--reason", "--expires-at", "--arguments", "--match-patterns", "--request-ttl-ms"]);
  if (!id) {
    throw new Error(`Usage: omega permissions ${approved ? "approve" : "reject"} <permissionId> [--permission-store .omega/tool-permissions.json]`);
  }
  const expiresAt = valueAfter(args, "--expires-at");
  if (expiresAt !== undefined && Number.isNaN(Date.parse(expiresAt))) {
    throw new Error(`--expires-at must be an ISO 8601 timestamp such as 2026-12-31T23:59:59Z; got ${JSON.stringify(expiresAt)}. Nothing was decided.`);
  }
  const argumentChoice = decisionArgumentsFromArgs(args, approved);
  const reason =
    valueAfter(args, "--reason") ?? (approved ? "Approved from omega permissions approve." : "Rejected from omega permissions reject.");
  const requestTtlMs = requestTtlMsFromArgs(args);
  const result = await new PermissionController(new FilePermissionStore(storePath), requestTtlMs !== undefined ? { requestTtlMs } : {})
    .decide(id, {
      approved,
      reason,
      ...(valueAfter(args, "--reviewer") !== undefined ? { reviewerId: valueAfter(args, "--reviewer")! } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...argumentChoice
    })
    .catch((error: unknown) => {
      // A pattern the request cannot satisfy is refused by the core; the message says so in the command's own words.
      if (argumentChoice.matchPatterns !== undefined && error instanceof Error && /; nothing was decided\.$/.test(error.message)) {
        throw new Error(`--match-patterns refused: ${error.message.replace(/; nothing was decided\.$/, ". Nothing was decided.")}`);
      }
      throw error;
    });
  printPermissionDecision({
    path: storePath,
    result,
    json: hasFlag(args, "--json")
  });
  return 0;
}

async function permissionsRevoke(args: string[]): Promise<number> {
  const storePath = permissionStorePathFromArgs(args);
  const id = valueAfter(args, "--id") ?? firstPositionalArg(args, ["--permission-store", "--id", "--reason"]);
  if (!id) {
    throw new Error("Usage: omega permissions revoke <grantId> [--permission-store .omega/tool-permissions.json] [--reason \"why\"]");
  }
  const controller = new PermissionController(new FilePermissionStore(storePath));
  const reason = valueAfter(args, "--reason");
  const grant = reason !== undefined ? await controller.revokeGrant(id, reason) : await controller.revokeGrant(id);
  if (hasFlag(args, "--json")) {
    writeJson({ path: storePath, grant: summarizePermissionGrant(grant) });
  } else {
    process.stdout.write(`Grant: ${grant.id}\nStatus: ${grant.status}\nTool: ${grant.toolName}\n`);
  }
  return 0;
}

function printPermissionRequestQueue(input: {
  readonly path: string;
  readonly permissions: readonly PermissionRequestRecord[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      path: input.path,
      permissions: input.permissions.map(summarizePermissionRequest)
    });
    return;
  }

  const lines = [
    `Tool permission queue: ${input.path}`,
    `Requests: ${input.permissions.length}`,
    ...input.permissions.map(
      (permission) =>
        `${printableName(`- ${permission.id} status=${permission.status} tool=${permission.toolName} run=${permission.runId} session=${permission.sessionId}`)}\n  ${consentText(storedTextLine(permission.reason), 1000)}\n  permissions=${printableName(permission.permissions.map((item) => item.id).join(",")) || "tool-approval"}` +
        // Later calls folded into this request: approving it grants each of them too.
        (permission.callers ?? []).map((caller) => `\n  also for ${printableName(describeCaller(caller))}`).join("")
    )
  ];
  process.stdout.write(`${wrapOutside(lines.join("\n"), terminalColumns())}\n`);
}

function printPermissionGrantList(input: {
  readonly path: string;
  readonly grants: readonly PermissionGrantRecord[];
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      path: input.path,
      grants: input.grants.map(summarizePermissionGrant)
    });
    return;
  }

  const lines = [
    `Tool permission grants: ${input.path}`,
    `Grants: ${input.grants.length}`,
    ...input.grants.map(
      (grant) =>
        printableName(`- ${grant.id} status=${grant.status} tool=${grant.toolName} duration=${grant.duration} session=${grant.sessionId} request=${grant.requestId}`)
    )
  ];
  process.stdout.write(`${wrapOutside(lines.join("\n"), terminalColumns())}\n`);
}

function printPermissionDecision(input: {
  readonly path: string;
  readonly result: { readonly request: PermissionRequestRecord; readonly grants: readonly PermissionGrantRecord[] };
  readonly json: boolean;
}): void {
  if (input.json) {
    writeJson({
      path: input.path,
      permission: summarizePermissionRequest(input.result.request),
      grants: input.result.grants.map(summarizePermissionGrant)
    });
    return;
  }

  const lines = [
    `Permission: ${input.result.request.id}`,
    `Status: ${input.result.request.status}`,
    `Tool: ${input.result.request.toolName}`,
    ...(input.result.request.callers ?? []).map((caller) => `Also for: ${describeCaller(caller)}`),
    `Reason: ${storedTextLine(input.result.request.decisionReason ?? input.result.request.reason)}`,
    // Printed only for an approval that changes what the grant does, so a plain approval reads as before.
    ...grantArgumentLines(input.result.grants),
    `Grants: ${input.result.grants.length}`,
    `Store: ${input.path}`
  ];
  process.stdout.write(`${outsideLines(lines)}\n`);
}

/**
 * `--arguments <json>` approves with edited arguments; `--any-arguments` makes the grant cover calls with
 * any arguments; `--match-keys a,b` makes it cover calls whose values for those argument names equal the
 * request's; `--match-patterns <json>` makes it cover calls whose values fit a glob or a numeric range per
 * argument name. All are read before anything is decided, so a bad value leaves the request pending.
 */
function decisionArgumentsFromArgs(
  args: string[],
  approved: boolean
): {
  readonly arguments?: JsonObject;
  readonly argumentScope?: "any" | "keys" | "pattern";
  readonly matchKeys?: string[];
  readonly matchPatterns?: PermissionMatchPatterns;
} {
  const raw = valueAfter(args, "--arguments");
  const anyArguments = hasFlag(args, "--any-arguments");
  const rawKeys = valueAfter(args, "--match-keys");
  const { given: hasPatternsFlag, raw: rawPatterns } = matchPatternsFlag(args); // either spelling, once (strict-flags.ts:14)
  if (hasPatternsFlag && !approved) {
    throw new Error("--match-patterns applies only to approve; a rejected request runs nothing. Nothing was decided.");
  }
  if (hasPatternsFlag && ["--arguments", "--any-arguments", "--match-keys"].some((flag) => args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)))) {
    throw new Error("--match-patterns cannot be combined with --arguments, --any-arguments or --match-keys. Nothing was decided.");
  }
  let matchPatterns: PermissionMatchPatterns | undefined;
  if (hasPatternsFlag) {
    let parsedPatterns: unknown;
    try {
      parsedPatterns = rawPatterns === undefined ? undefined : JSON.parse(rawPatterns);
    } catch {
      parsedPatterns = undefined;
    }
    if (typeof parsedPatterns !== "object" || parsedPatterns === null || Array.isArray(parsedPatterns) || Object.keys(parsedPatterns).length === 0) {
      throw new Error(`--match-patterns must be a non-empty JSON object such as '{"version":{"glob":"2.*"}}' or '{"amount":{"min":0,"max":150}}'; got ${JSON.stringify(rawPatterns ?? "")}. Nothing was decided.`);
    }
    matchPatterns = parsedPatterns as PermissionMatchPatterns;
  }
  if (!approved && (raw !== undefined || anyArguments || rawKeys !== undefined)) {
    throw new Error("--arguments and --any-arguments apply only to approve, and so does --match-keys; a rejected request runs nothing. Nothing was decided.");
  }
  if (rawKeys !== undefined && (raw !== undefined || anyArguments)) {
    throw new Error("--match-keys cannot be combined with --arguments or --any-arguments. Nothing was decided.");
  }
  if (rawKeys === undefined && hasFlag(args, "--match-keys")) {
    throw new Error("--match-keys needs argument names separated by commas, such as environment. Nothing was decided.");
  }
  let matchKeys: string[] | undefined;
  if (rawKeys !== undefined) {
    matchKeys = rawKeys.split(",").map((key) => key.trim());
    if (matchKeys.some((key) => key.length === 0)) {
      throw new Error("--match-keys needs argument names separated by commas, such as environment. Nothing was decided.");
    }
  }
  let parsed: unknown;
  if (raw !== undefined) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error(`--arguments must be a JSON object such as '{"version":"2.4.1"}'; got ${JSON.stringify(raw)}. Nothing was decided.`);
    }
  }
  return {
    ...(parsed !== undefined ? { arguments: parsed as JsonObject } : {}),
    ...(anyArguments ? { argumentScope: "any" as const } : {}),
    ...(matchKeys !== undefined ? { argumentScope: "keys" as const, matchKeys } : {}),
    ...(matchPatterns !== undefined ? { argumentScope: "pattern" as const, matchPatterns } : {})
  };
}

/** The window a pending request stays open when the command is not given one: seven days, as `PermissionController`'s default. */
const DEFAULT_REQUEST_TTL_MS = 7 * 86_400_000;

/** `--request-ttl-ms <ms|never>`: how long a pending request stays open. Read before anything is decided. */
function requestTtlMsFromArgs(args: string[]): number | undefined {
  const raw = valueAfter(args, "--request-ttl-ms");
  if (raw === undefined) return undefined;
  if (raw === "never") return Number.POSITIVE_INFINITY;
  const ms = Number(raw);
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(`--request-ttl-ms must be a positive number of milliseconds or "never"; got ${JSON.stringify(raw)}. Nothing was decided.`);
  }
  return ms;
}

function permissionStatusFromArgs(args: string[]): PermissionRequestStatus | undefined {
  const value = valueAfter(args, "--status");
  if (value === undefined) {
    return undefined;
  }
  if (value === "pending" || value === "approved" || value === "rejected" || value === "expired") {
    return value;
  }
  throw new Error(`Unknown permission request status: ${value}`);
}

async function permissionWatchServerUrl(args: string[]): Promise<string> {
  const explicit = valueAfter(args, "--server") ?? valueAfter(args, "--server-url");
  if (explicit !== undefined) {
    return normalizeServerUrl(explicit);
  }
  const record = latestPersonalAgentProcess(await new FilePersonalAgentProcessStore(personalProcessStatePath(args)).list());
  if (record?.serverUrl) {
    return normalizeServerUrl(record.serverUrl);
  }
  throw new Error("Set --server http://127.0.0.1:8787 or start omega personal first.");
}

async function decideWatchedPermissionPrompt(
  serverUrl: string,
  auth: ServerAuth,
  event: PersonalProcessPermissionEvent,
  readline: ReturnType<typeof createInterface>
): Promise<void> {
  const permissionId = permissionRequestIdFromEvent(event);
  if (!permissionId) {
    process.stdout.write("No permission request id found; skipping decision.\n");
    return;
  }
  const answer = (await readline.question(`Approve ${consentText(permissionId, CONSENT_NAME_MAX)}? [y/N/s] `)).trim().toLowerCase();
  if (answer !== "y" && answer !== "yes" && answer !== "n" && answer !== "no") {
    process.stdout.write(`Skipped ${printableName(permissionId)}.\n`);
    return;
  }
  const approved = answer === "y" || answer === "yes";
  const response = await postServerJson(serverUrl, `/tool-permissions/${pathSegment(permissionId)}/decision`, {
    approved,
    reviewerId: "omega-permissions-watch",
    reason: approved ? "Approved from omega permissions watch." : "Rejected from omega permissions watch.",
    metadata: { source: "omega-permissions-watch" }
  }, auth);
  const permission = readJsonObjectField(response, "permission");
  process.stdout.write(`Decision recorded: ${permission.id} status=${permission.status}\n`);
}

function personalProcessStatePath(args: string[]): string {
  return valueAfter(args, "--state") ?? ".omega/personal-process.json";
}

function serverAuthFromArgs(args: string[]): ServerAuth {
  const apiKey = serverApiKeyFromArgs(args);
  if (apiKey === undefined) {
    return { enabled: false, headers: {} };
  }
  return {
    enabled: true,
    headers: {
      authorization: `Bearer ${apiKey}`
    }
  };
}

function serverApiKeyFromArgs(args: string[]): string | undefined {
  const envName = valueAfter(args, "--server-api-key-env");
  if (envName === undefined) {
    return undefined;
  }
  const apiKey = process.env[envName]?.trim();
  if (!apiKey) {
    throw new Error(`Environment variable ${environmentVariableNameForMessage(envName)} is required by --server-api-key-env.`);
  }
  return apiKey;
}

function normalizeServerUrl(value: string): string {
  return value.replace(/\/+$/, "");
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[] = []): string | undefined {
  return positionalArgs(args, valueFlags)[0];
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

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

function printPermissionsHelp(): void {
  // Rendered from PERMISSIONS_COMMANDS, the same list `omega help --all` renders.
  process.stdout.write(`omega permissions

Commands:
${renderFamilyHelp(PERMISSIONS_COMMANDS)}

${PERMISSIONS_COMMANDS.footer ?? ""}
`);
}

/** `Arguments: edited (keys)` or `Arguments: any` for an approval made with the argument flags. */
function grantArgumentLines(grants: readonly PermissionGrantRecord[]): string[] {
  const grant = grants[0];
  if (grant?.approvedArguments !== undefined) {
    return [`Arguments: edited (${Object.keys(grant.approvedArguments).join(", ") || "none"})`];
  }
  const scope = grant?.argumentScope;
  if (scope === "keys") return [`Arguments: must match ${(grant?.matchKeys ?? []).join(", ")}`];
  if (scope === "pattern") {
    // Names and kinds only, as the core reads them (own fields, not Object.prototype's): a glob or a bound is a fragment of a value.
    const summary = summarizePermissionGrant(grant!);
    if (!Object.hasOwn(summary, "matchPatterns")) return []; // the core reads the grant as exact: no pattern to name
    const kinds = Object.entries(summary.matchPatterns as Record<string, unknown>).map(([name, kind]) => `${name} (${String(kind)})`);
    return [`Arguments: must match ${kinds.join(", ")}; other arguments equal the request's`];
  }
  return scope === "any" ? ["Arguments: any"] : [];
}

/** One call folded into a pending request, as the list and decision output name it. */
function describeCaller(caller: NonNullable<PermissionRequestRecord["callers"]>[number]): string {
  return `run=${caller.runId} session=${caller.sessionId} call=${caller.callId}`;
}

/**
 * The `--match-patterns` value, as `--match-patterns <json>` or `--match-patterns=<json>`: the shared strict parser reads
 * `--flag=value` as `--flag value` (strict-flags.ts:14). Given more than once, it is refused before anything is decided,
 * since which of two patterns the reviewer meant is not for the command to guess.
 */
function matchPatternsFlag(args: string[]): { readonly given: boolean; readonly raw: string | undefined } {
  const at = args.flatMap((arg, index) => (arg === "--match-patterns" || arg.startsWith("--match-patterns=") ? [index] : []));
  if (at.length > 1) throw new Error("--match-patterns was given more than once; give one JSON object. Nothing was decided.");
  if (at.length === 0) return { given: false, raw: undefined };
  const arg = args[at[0]!]!;
  return { given: true, raw: arg === "--match-patterns" ? args[at[0]! + 1] : arg.slice("--match-patterns=".length) };
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { environmentVariableNameForMessage } from "./environment-variable-name.js";
import type { PermissionMatchPatterns } from "@omega/core";
import { pathSegment } from "./path-segment.js";

/**
 * The `omega permissions` entry the CLI dispatches to: {@link permissionsCommand}, plus `trust-directory status`, the
 * read-only form of the trust command (chat/directory-trust-status.ts). Kept apart so the dispatch above, which the
 * docs cite, keeps its text.
 */
export async function permissionsCliCommand(args: string[]): Promise<number> {
  if (args[0] === "trust-directory" && args[1] === "status") {
    return (await import("./chat/directory-trust-status.js")).trustDirectoryStatusCommand(args.slice(2));
  }
  return permissionsCommand(args);
}

/**
 * A reason read back from the permission store, as one printable line: it can carry text a tool's server chose, and the
 * terminal must show it as text (no escape sequences, no extra lines that read like another request's fields).
 */
function storedTextLine(value: string): string {
  return replaceControlCharsWithSpaces(sanitizeExternalTerminalText(value)).replace(/\s+/gu, " ").trim();
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { CONSENT_NAME_MAX, consentText, outsideLines, printableName, terminalColumns, wrapOutside } from "./consent-text.js";
import { replaceControlCharsWithSpaces, sanitizeExternalTerminalText } from "./chat/terminal-text-sanitizer.js";
