// `omega serve --channels-config <file>`: channel configuration for the agent server, read from JSON. The file holds
// `{ "gmail": [...], "slack": [...], "teams": [...], "telegram": [...], "whatsapp": [...] }` (any non-empty subset), each
// array element one startAgentServer channel config of that kind. Secrets are never in the file: each credential is the
// name of an environment variable (`clientIdRef: { "env": "GMAIL_CLIENT_ID" }`).

import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { AgentServerOptions } from "@omega/agent-server";
import { isGmailWatchTopicName } from "@omega/gateway";
import { OmegaCliUsageError } from "./cli-strict-flags.js";
import { regExpTest } from "./own-fields.js";

type ChannelEntry<K extends ServeChannelKind> = Extract<NonNullable<AgentServerOptions[K]>, { readonly entryId: string }>;

/** The channel kinds `--channels-config` takes, in the order the file's keys are listed and checked. */
export const SERVE_CHANNEL_KINDS = ["gmail", "slack", "teams", "telegram", "whatsapp"] as const;
/** One of {@link SERVE_CHANNEL_KINDS}: a top-level key of the file and the `startAgentServer` option it fills. */
export type ServeChannelKind = (typeof SERVE_CHANNEL_KINDS)[number];
/** One mailbox, as `startAgentServer`'s `gmail` option takes it. */
export type GmailChannelConfig = ChannelEntry<"gmail">;
/** One Slack app, as `startAgentServer`'s `slack` option takes it (without the fixture-only `apiBaseUrl`). */
export type SlackChannelConfig = ChannelEntry<"slack">;
/** One Teams bot, as `startAgentServer`'s `teams` option takes it (without `allowedServiceHosts`: the default hosts apply). */
export type TeamsChannelConfig = ChannelEntry<"teams">;
/** One Telegram bot, as `startAgentServer`'s `telegram` option takes it. */
export type TelegramChannelConfig = ChannelEntry<"telegram">;
/** One WhatsApp business number, as `startAgentServer`'s `whatsapp` option takes it. */
export type WhatsAppChannelConfig = ChannelEntry<"whatsapp">;

/** What `--channels-config` gives `startAgentServer`: one array per channel kind the file lists, and no other key. */
export interface ServeChannelsConfig {
  readonly gmail?: readonly GmailChannelConfig[];
  readonly slack?: readonly SlackChannelConfig[];
  readonly teams?: readonly TeamsChannelConfig[];
  readonly telegram?: readonly TelegramChannelConfig[];
  readonly whatsapp?: readonly WhatsAppChannelConfig[];
}

/** How one channel kind's entries are checked: every field is one of these classes, and no other field is taken. */
interface ChannelSpec {
  /** What one entry is, for messages: "mailbox", "Slack app". */
  readonly entry: string;
  /** Its name in "is not a <name> channel field". */
  readonly name: string;
  /** Required non-empty strings. */
  readonly strings: readonly string[];
  /** Optional non-empty strings. */
  readonly optionalStrings?: readonly string[];
  /** Required arrays of strings (an empty array is allowed: the channel then admits nobody). */
  readonly lists: readonly string[];
  /** Optional arrays of strings. */
  readonly optionalLists?: readonly string[];
  /** Optional booleans. */
  readonly optionalBooleans?: readonly string[];
  /** Required credential references, `{ "env": "<VARIABLE>" }`. */
  readonly refs: readonly string[];
  /** The ref and variable the inline-secret message suggests instead. */
  readonly example: readonly [ref: string, env: string];
  /** A field check beyond its class (run after the class check), throwing through `fail`. */
  readonly check?: (field: string, value: unknown, at: string) => void;
}

/** `format`: how the agent's Markdown reply is sent, `"markdown"` (the default) or `"plain"`. */
const formatCheck = (field: string, value: unknown, at: string): void => {
  if (field === "format" && value !== "markdown" && value !== "plain") fail(`${at}.format must be "markdown" or "plain"`);
};

const CHANNELS: Readonly<Record<ServeChannelKind, ChannelSpec>> = {
  gmail: {
    entry: "mailbox", name: "Gmail",
    strings: ["deploymentId", "entryId", "address", "pushAudience", "pushServiceAccount"], optionalStrings: ["watchTopic", "format"],
    lists: ["allowedSenders"], refs: ["clientIdRef", "clientSecretRef", "refreshTokenRef"],
    example: ["clientSecretRef", "GMAIL_CLIENT_SECRET"],
    check: (field, value, at) => {
      formatCheck(field, value, at);
      if (field !== "watchTopic") return;
      // The watch's own syntax check (the mount enforces it too): a pure validator, so no watch, fetch or timer is created.
      if (!isGmailWatchTopicName(value)) fail(`${at}.watchTopic must be a full Pub/Sub topic name, projects/<project-id>/topics/<topic-id>`);
    }
  },
  slack: {
    // apiBaseUrl is the mount's transport override for local fixtures: a file never redirects where the bot token goes.
    entry: "Slack app", name: "Slack",
    strings: ["deploymentId", "entryId", "teamId", "appId", "botUserId"],
    lists: ["allowedChannels", "allowedUsers"], optionalLists: ["approvers", "allowedBots"], optionalBooleans: ["allowDirectMessages", "requireMention", "threadMentionOnly", "indicators", "assistantThreads", "streaming"],
    optionalStrings: ["indicatorReaction", "format"], refs: ["signingSecretRef", "botTokenRef"], example: ["signingSecretRef", "SLACK_SIGNING_SECRET"],
    check: (field, value, at) => {
      formatCheck(field, value, at);
      // allowedBots names exact bot ids; an empty one matches no Slack bot, so it is a mistake in the file.
      if (field === "allowedBots" && (value as readonly string[]).includes("")) fail(`${at}.allowedBots must hold non-empty bot ids`);
    }
  },
  teams: {
    // allowedServiceHosts decides where the bot's access token is sent: a file never widens it (the default hosts apply).
    entry: "Teams bot", name: "Teams",
    strings: ["deploymentId", "entryId", "appId"], optionalStrings: ["tenantId"],
    lists: ["allowedTenants", "allowedUsers"], optionalLists: ["approvers"], optionalBooleans: ["indicators"],
    refs: ["appPasswordRef"], example: ["appPasswordRef", "TEAMS_APP_PASSWORD"]
  },
  telegram: {
    entry: "Telegram bot", name: "Telegram",
    strings: ["deploymentId", "entryId"], optionalStrings: ["format"], lists: ["allowedChats"], optionalLists: ["allowedUsers", "approvers"], optionalBooleans: ["indicators"],
    refs: ["botTokenRef", "secretTokenRef"], example: ["botTokenRef", "TELEGRAM_BOT_TOKEN"], check: formatCheck
  },
  whatsapp: {
    entry: "WhatsApp number", name: "WhatsApp",
    strings: ["deploymentId", "entryId", "phoneNumberId"], optionalStrings: ["format"], lists: ["allowedNumbers"], optionalLists: ["approvers"],
    optionalBooleans: ["indicators"], refs: ["verifyTokenRef", "appSecretRef", "accessTokenRef"], example: ["accessTokenRef", "WHATSAPP_ACCESS_TOKEN"],
    check: formatCheck
  }
};

const fieldsOf = (spec: ChannelSpec): readonly string[] => [
  ...spec.strings, ...(spec.optionalStrings ?? []), ...spec.lists, ...(spec.optionalLists ?? []), ...(spec.optionalBooleans ?? []), ...spec.refs
];
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Refused for every credential (compared case-insensitively): Node passes NODE_V8_COVERAGE to every child process, so the
// project worker would see the credential (every channel mount refuses it too).
const COVERAGE_ENV = "NODE_V8_COVERAGE";
// Also refused: the worker env scrub deletes a named variable from the project environment, so a ref to one of these would
// send the server's own value (a deployment bearer in OMEGA_SERVE_TOKEN, a PATH) to the platform. Name a variable that holds
// only this credential.
const isServerEnv = (name: string): boolean => /^(?:path|home|node_.*|omega_.*)$/i.test(name);
// A field name that holds a credential: refused with its own message, so a value is never taken from the file. `auth` counts
// only as a whole word part (`auth`, `x-auth`, `auth_key`) or as `authorization`, never inside `author` or `authority`.
const SECRET_LOOKING = /secret|token|password|passwd|credential|api[-_]?key|private[-_]?key|client[-_]?id|bearer|(?:^|[-_])auth(?:$|[-_])|authorization/i;
/** The most a channels file may hold: a regular file this size is read whole, anything else is refused unread. */
const MAX_FILE_BYTES = 1024 * 1024;

const fail = (message: string): never => { throw new OmegaCliUsageError(`--channels-config: ${message}`); };
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
/** An own data property only: a JSON object never inherits a field, and nothing is read through a prototype. */
const own = (value: Record<string, unknown>, key: string): unknown => Object.getOwnPropertyDescriptor(value, key)?.value;
const has = (value: Record<string, unknown>, key: string): boolean => Object.hasOwn(value, key);
const isKind = (key: string): key is ServeChannelKind => (SERVE_CHANNEL_KINDS as readonly string[]).includes(key);

/**
 * Reads and checks `--channels-config`. Every refusal is a usage error (exit 2) that names the field; it never echoes a
 * credential (the file holds only environment variable names) or the value of an inline secret-looking field. `env` is
 * the environment the server resolves the credential variables from. An entryId is used once across all channels.
 */
export function readServeChannelsConfig(file: string, env: NodeJS.ProcessEnv = process.env): ServeChannelsConfig {
  let text: string;
  try {
    // A FIFO or device would block or fill memory, and a huge file is no channel list. Open once without blocking, check the
    // kind on that descriptor, and read through it at most 1 MiB + 1 bytes, so a path swapped between check and read, or a
    // file that grows, cannot hang startup or fill memory (lens #6696 P2-1).
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new RangeError("not a regular file");
      const buffer = Buffer.alloc(MAX_FILE_BYTES + 1);
      let length = 0, read = 0;
      do { read = readSync(fd, buffer, length, buffer.length - length, null); length += read; } while (read > 0 && length < buffer.length);
      if (length > MAX_FILE_BYTES) throw new RangeError("larger than 1 MiB");
      text = buffer.subarray(0, length).toString("utf8");
    } finally { closeSync(fd); }
  } catch { return fail(`cannot read ${file}`); }
  let data: unknown;
  try { data = JSON.parse(text); } catch { return fail(`${file} is not JSON`); }
  if (!isRecord(data)) return fail(`${file} must hold a JSON object such as { "gmail": [ ... ], "slack": [ ... ] }`);
  const keys = Object.keys(data);
  for (const key of keys) {
    if (!isKind(key)) fail(`unknown key ${JSON.stringify(key)}; the file takes ${SERVE_CHANNEL_KINDS.map(k => `"${k}"`).join(", ")}`);
  }
  if (keys.length === 0) return fail(`${file} configures no channel; add one of ${SERVE_CHANNEL_KINDS.map(k => `"${k}": [ ... ]`).join(", ")}`);
  const config: Partial<Record<ServeChannelKind, readonly Record<string, unknown>[]>> = Object.create(null);
  const seen = new Map<string, string>();
  for (const kind of SERVE_CHANNEL_KINDS) {
    if (!has(data, kind)) continue;
    const spec = CHANNELS[kind], list = own(data, kind);
    if (!Array.isArray(list) || list.length === 0) return fail(`${kind} must be a non-empty array of ${spec.entry} configs`);
    const entries = Array.from({ length: list.length }, (_, index) =>
      channelEntry(spec, own(list as unknown as Record<string, unknown>, String(index)), `${kind}[${index}]`, env));
    entries.forEach((entry, index) => {
      const id = entry.entryId as string, at = `${kind}[${index}]`, first = seen.get(id);
      if (first !== undefined) fail(`${at}.entryId ${JSON.stringify(id)} is already used by ${first}; each channel entry needs its own entryId`);
      seen.set(id, at);
    });
    config[kind] = entries;
  }
  return { ...config } as unknown as ServeChannelsConfig;
}

function channelEntry(spec: ChannelSpec, value: unknown, at: string, env: NodeJS.ProcessEnv): Record<string, unknown> {
  if (!isRecord(value)) return fail(`${at} must be an object`);
  const fields = fieldsOf(spec);
  for (const key of Object.keys(value)) {
    if (fields.includes(key)) continue;
    if (regExpTest(SECRET_LOOKING, key)) fail(`${at}.${key} looks like an inline secret; the file holds no credential values. ` +
      `Name an environment variable instead, such as ${spec.example[0]}: { "env": "${spec.example[1]}" }`);
    fail(`${at}.${key} is not a ${spec.name} channel field; the fields are ${fields.join(", ")}`);
  }
  // Built in the channel config's field order: required strings, optional strings, lists, booleans, then refs.
  const entry: Record<string, unknown> = {};
  const text = (field: string) => {
    const field_ = own(value, field);
    if (typeof field_ !== "string" || field_ === "") fail(`${at}.${field} is required: a non-empty string`);
    spec.check?.(field, field_, at);
    entry[field] = field_;
  };
  const list = (field: string) => {
    const field_ = own(value, field);
    if (!Array.isArray(field_)) return fail(`${at}.${field} must be an array of strings`);
    const items = Array.from({ length: field_.length }, (_, index) => own(field_ as unknown as Record<string, unknown>, String(index)));
    if (items.some((item) => typeof item !== "string")) fail(`${at}.${field} must be an array of strings`);
    spec.check?.(field, items, at);
    entry[field] = items;
  };
  for (const field of spec.strings) text(field);
  for (const field of spec.optionalStrings ?? []) if (has(value, field)) {
    const field_ = own(value, field);
    if (typeof field_ !== "string" || field_ === "") fail(`${at}.${field}, when given, must be a non-empty string`);
    spec.check?.(field, field_, at);
    entry[field] = field_;
  }
  for (const field of spec.lists) {
    if (!has(value, field)) fail(`${at}.${field} is required: an array of strings`);
    list(field);
  }
  for (const field of spec.optionalLists ?? []) if (has(value, field)) list(field);
  for (const field of spec.optionalBooleans ?? []) if (has(value, field)) {
    const field_ = own(value, field);
    if (typeof field_ !== "boolean") fail(`${at}.${field}, when given, must be true or false`);
    entry[field] = field_;
  }
  for (const field of spec.refs) entry[field] = envRef(own(value, field), `${at}.${field}`, env);
  return entry;
}

function envRef(value: unknown, at: string, env: NodeJS.ProcessEnv): { readonly env: string } {
  if (!isRecord(value)) return fail(`${at} is required: { "env": "<VARIABLE>" }, the name of the environment variable that holds the value`);
  for (const key of Object.keys(value)) if (key !== "env") fail(`${at}.${key} is not allowed; ${at} holds only { "env": "<VARIABLE>" }`);
  const name = own(value, "env");
  if (typeof name !== "string" || !regExpTest(ENV_NAME, name)) return fail(`${at}.env must be an environment variable name (letters, digits and _)`);
  if (name.toUpperCase() === COVERAGE_ENV) fail(`${at}.env names ${name}, which Node.js passes to every child process; name another variable`);
  if (isServerEnv(name)) fail(`${at}.env names ${name}, which the server and the project worker use; name a variable that holds only this credential`);
  const set = Object.hasOwn(env, name) ? env[name] : undefined;
  if (set === undefined || set === "") fail(`${at}.env names ${name}, which is not set`);
  return { env: name };
}

const ENTRY_ID_RULE = "entryId is letters, digits, _ . - (up to 64)";
/** What each channel's own startup validator throws, and the fields it checks beyond what the file reader checks. */
const STARTUP_REFUSALS: Readonly<Record<ServeChannelKind, { readonly error: string; readonly message: string }>> = {
  gmail: { error: "Gmail channel operation failed", message: `the Gmail channel refused a mailbox: check that ${ENTRY_ID_RULE}, ` +
    "address and pushServiceAccount are email addresses, pushAudience is set, and allowedSenders are addresses or @domain" },
  slack: { error: "Slack channel operation failed", message: `the Slack channel refused an entry: check that ${ENTRY_ID_RULE}, ` +
    "and that the variables signingSecretRef and botTokenRef name each hold at least 16 characters" },
  teams: { error: "Teams channel operation failed", message: `the Teams channel refused an entry: check that ${ENTRY_ID_RULE}, ` +
    "tenantId (when given) is letters, digits, . and -, and the variable appPasswordRef names holds at least 16 characters" },
  telegram: { error: "Telegram channel operation failed", message: `the Telegram channel refused an entry: check that ${ENTRY_ID_RULE}, ` +
    "allowedChats are decimal chat IDs (negative for groups), allowedUsers and approvers (when given) are decimal user IDs, botTokenRef names a variable holding a bot token <bot-id>:<secret>, " +
    "and secretTokenRef one holding 16 to 256 of A-Z a-z 0-9 _ -" },
  whatsapp: { error: "WhatsApp channel operation failed", message: `the WhatsApp channel refused an entry: check that ${ENTRY_ID_RULE}, ` +
    "phoneNumberId and allowedNumbers are digits only (no +), and the variables the three refs name each hold at least 16 characters on one line" }
};

/**
 * The usage message (exit 2) for a channel's own refusal at startup: each channel's validator runs inside
 * `startAgentServer`, before the server listens, and its error names no field, so this lists the fields to check.
 * `undefined` when `error` is not that refusal from a channel kind `config` holds.
 */
export function serveChannelStartupRefusal(config: ServeChannelsConfig, error: unknown): string | undefined {
  // Matching the message is exact today: a channel's fault() reaches startAgentServer only from its resolve*Channel validator
  // (mount construction is synchronous and the per-request faults are raised after the server listens), so no other startup
  // path can throw it.
  if (!(error instanceof Error)) return undefined;
  // A managed revision wraps the startup failure in its activation error, keeping it as the one-level `cause`.
  const cause = Object.getOwnPropertyDescriptor(error, "cause")?.value;
  const message = cause instanceof Error && error.constructor.name === "RevisionActivationError" ? cause.message : error.message;
  const kind = SERVE_CHANNEL_KINDS.find((candidate) => Object.hasOwn(config, candidate) && STARTUP_REFUSALS[candidate].error === message);
  return kind === undefined ? undefined : `--channels-config: ${STARTUP_REFUSALS[kind].message}`;
}
