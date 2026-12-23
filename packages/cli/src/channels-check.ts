// `omega channels check --channels-config <file>`: one read-only identity call per entry of the file `omega serve` reads,
// so a token for another workspace, bot, number or app is found before the first live message instead of on it.
// Nothing is written to a platform. A result carries a fixed reason code, never a credential, a URL or a platform's text.

import { TELEGRAM_APPROVALS_ALLOWED_UPDATES } from "@omega/agent-server";
import { WHATSAPP_GRAPH_API_VERSION } from "@omega/gateway";
import { ownField, regExpExec, regExpReplace, regExpTest } from "./own-fields.js";
import { SERVE_CHANNEL_KINDS, type ServeChannelKind, type ServeChannelsConfig } from "./serve-channels-config.js";
import { isPathSegment } from "./path-segment.js";

/** Why an entry failed: the platform named another identity, refused the credential, did not answer, or (Telegram) sends updates elsewhere. */
export type ChannelCheckReason = "identity_mismatch" | "unauthorized" | "unreachable" | "webhook_mismatch";

/** One entry's result. Gmail entries are `skipped`: this command makes no Gmail call. */
export interface ChannelCheckResult {
  readonly kind: ServeChannelKind;
  readonly entryId: string;
  readonly status: "ok" | "failed" | "skipped";
  readonly reason: ChannelCheckReason | null;
  /** What to check and change for a failed entry; text output only, ids and setting names, not a credential. */
  readonly next?: string;
}

const TIMEOUT_MS = 10_000;
const SLACK_AUTH_TEST = "https://slack.com/api/auth.test";
const TELEGRAM_API = "https://api.telegram.org";
const TEAMS_SCOPE = "https://api.botframework.com/.default";
// Slack auth.test answers HTTP 200 with ok:false; these errors say "try again", every other one refuses the token.
const SLACK_TRANSIENT = ["ratelimited", "fatal_error", "internal_error", "request_timeout", "service_unavailable"];
// Graph API throttling codes (application, user, page and WhatsApp business-account limits); 190 is an invalid or expired token.
const GRAPH_THROTTLED = [4, 17, 32, 613, 80007];
const GRAPH_INVALID_TOKEN = 190;
const TELEGRAM_BOT_ID = /^(\d+):/;
const PLAIN_ENTRY_ID = /^[A-Za-z0-9_.-]{1,64}$/;
const PLAIN_PATH = /^[A-Za-z0-9_./@:+-]+$/;

type Reply = { readonly status: number; readonly body: unknown };
type Fetch = typeof fetch;
type Env = Readonly<Record<string, string | undefined>>;

/**
 * One request with `redirect: "error"` and a 10 s timeout. `undefined` when no JSON answer arrived: a transport error, a
 * timeout, a redirect or a body that is not JSON. Neither the error nor the body text is kept for output: either can carry
 * the credential (Telegram's is in the URL) or user content.
 */
async function ask(doFetch: Fetch, url: string, init: RequestInit): Promise<Reply | undefined> {
  try {
    const response = await doFetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body: unknown = await response.json();
    return { status: response.status, body };
  } catch { return undefined; }
}

/** An own field of a parsed reply or a config entry; `undefined` for a missing reply part (null, a primitive, absent). */
const field = (value: unknown, key: string): unknown => value !== null && typeof value === "object" ? ownField(value, key) : undefined;
const transient = (status: number): boolean => status === 429 || status >= 500;
const success = (status: number): boolean => status >= 200 && status < 300;

/** The value of the variable `{ "env": NAME }` names; the reader has refused a missing or empty one already. */
function credential(entry: unknown, ref: string, env: Env): string {
  const name = field(field(entry, ref), "env");
  const value = typeof name === "string" && Object.hasOwn(env, name) ? env[name] : undefined;
  return typeof value === "string" ? value : "";
}

type Outcome = ChannelCheckReason | null | { readonly reason: ChannelCheckReason; readonly next: string };

/** A config or reply value for the next-action line: a plain id or name as is, anything else is not echoed. */
const shown = (value: unknown): string => typeof value === "string" && regExpTest(PLAIN_ENTRY_ID, value) ? value : "(not a plain id)";

async function slack(entry: unknown, env: Env, doFetch: Fetch): Promise<Outcome> {
  const reply = await ask(doFetch, SLACK_AUTH_TEST, {
    method: "POST", headers: { authorization: `Bearer ${credential(entry, "botTokenRef", env)}`, "content-type": "application/x-www-form-urlencoded" }, body: ""
  });
  if (reply === undefined || transient(reply.status)) return "unreachable";
  if (reply.status === 401 || reply.status === 403) return "unauthorized";
  if (!success(reply.status)) return "unreachable";
  if (field(reply.body, "ok") !== true) {
    const error = field(reply.body, "error");
    return typeof error === "string" && SLACK_TRANSIENT.includes(error) ? "unreachable" : "unauthorized";
  }
  const teamId = field(reply.body, "team_id"), userId = field(reply.body, "user_id");
  const differing = [teamId === field(entry, "teamId") ? "" : "teamId", userId === field(entry, "botUserId") ? "" : "botUserId"].filter((name) => name !== "");
  if (typeof teamId === "string" && typeof userId === "string" && differing.length === 0) return null;
  const tokenEnv = shown(field(field(entry, "botTokenRef"), "env"));
  return { reason: "identity_mismatch", next: `auth.test for ${tokenEnv} reported team_id ${shown(teamId)} and user_id ${shown(userId)}; the config has teamId ${shown(field(entry, "teamId"))} and botUserId ${shown(field(entry, "botUserId"))}. Set ${differing.join(" and ") || "teamId and botUserId"} to the reported ${differing.length > 1 ? "ids" : "id"}, or put the token of the right bot in ${tokenEnv}` };
}

async function telegram(entry: unknown, env: Env, doFetch: Fetch): Promise<ChannelCheckReason | null> {
  const token = credential(entry, "botTokenRef", env);
  const call = async (method: string): Promise<{ readonly reason: ChannelCheckReason | null; readonly result: unknown }> => {
    const reply = await ask(doFetch, `${TELEGRAM_API}/bot${token}/${method}`, { method: "GET" });
    if (reply === undefined || transient(reply.status)) return { reason: "unreachable", result: undefined };
    if (field(reply.body, "ok") === true && success(reply.status)) return { reason: null, result: field(reply.body, "result") };
    // Telegram answers 401 for a revoked or wrong token and 404 for one that is not a token at all.
    return { reason: reply.status === 401 || reply.status === 403 || reply.status === 404 ? "unauthorized" : "unreachable", result: undefined };
  };
  const me = await call("getMe");
  if (me.reason !== null) return me.reason;
  // A bot token is <bot id>:<secret>; getMe names the bot the token belongs to.
  const botId = regExpExec(TELEGRAM_BOT_ID, token)?.[1];
  const id = field(me.result, "id");
  if (botId === undefined || typeof id !== "number" || String(id) !== botId || field(me.result, "is_bot") !== true) return "identity_mismatch";
  const info = await call("getWebhookInfo");
  if (info.reason !== null) return info.reason;
  const reported = field(info.result, "url");
  let path: string | undefined;
  if (typeof reported === "string" && reported !== "") {
    try { const url = new URL(reported); if (url.protocol === "https:") path = url.pathname; } catch { path = undefined; }
  }
  // The serve mount's route is POST /channels/telegram/<entryId>; a prefix before it belongs to a proxy in front.
  if (path === undefined || !path.endsWith(`/channels/telegram/${String(field(entry, "entryId"))}`)) return "webhook_mismatch";
  // Absent allowed_updates means Telegram's default set, which holds message and callback_query.
  const allowed = field(info.result, "allowed_updates");
  if (allowed !== undefined && (!Array.isArray(allowed) || !TELEGRAM_APPROVALS_ALLOWED_UPDATES.every((kind) => allowed.includes(kind)))) return "webhook_mismatch";
  return null;
}

async function whatsapp(entry: unknown, env: Env, doFetch: Fetch): Promise<ChannelCheckReason | null> {
  const phoneNumberId = field(entry, "phoneNumberId");
  if (typeof phoneNumberId !== "string" || !isPathSegment(phoneNumberId)) return "identity_mismatch";
  const reply = await ask(doFetch, `https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/${encodeURIComponent(phoneNumberId)}?fields=id`, {
    method: "GET", headers: { authorization: `Bearer ${credential(entry, "accessTokenRef", env)}` }
  });
  if (reply === undefined || transient(reply.status)) return "unreachable";
  if (success(reply.status)) return field(reply.body, "id") === phoneNumberId ? null : "identity_mismatch";
  const code = field(field(reply.body, "error"), "code");
  if (typeof code === "number" && GRAPH_THROTTLED.includes(code)) return "unreachable";
  if (reply.status === 401 || code === GRAPH_INVALID_TOKEN) return "unauthorized";
  // The token is valid but cannot read that number: another business account's number, or a missing permission.
  return reply.status >= 400 && reply.status < 500 ? "identity_mismatch" : "unreachable";
}

async function teams(entry: unknown, env: Env, doFetch: Fetch): Promise<ChannelCheckReason | null> {
  const tenantId = field(entry, "tenantId");
  const tenant = typeof tenantId === "string" ? tenantId : "botframework.com";
  if (!isPathSegment(tenant)) return "identity_mismatch";
  const appId = field(entry, "appId");
  const reply = await ask(doFetch, `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials", client_id: typeof appId === "string" ? appId : "", client_secret: credential(entry, "appPasswordRef", env), scope: TEAMS_SCOPE
    }).toString()
  });
  if (reply === undefined || transient(reply.status)) return "unreachable";
  // Microsoft identity answers 400 or 401 for a wrong secret, an unknown app or an app the tenant does not hold.
  if (reply.status >= 400 && reply.status < 500) return "unauthorized";
  if (!success(reply.status)) return "unreachable";
  // The token itself is dropped here: the check needs only that one was issued to this app.
  const issued = field(reply.body, "access_token"), type = field(reply.body, "token_type");
  return typeof issued === "string" && issued !== "" && (type === undefined || (typeof type === "string" && type.toLowerCase() === "bearer"))
    ? null : "identity_mismatch";
}

const CHECKS: Readonly<Record<Exclude<ServeChannelKind, "gmail">, (entry: unknown, env: Env, doFetch: Fetch) => Promise<Outcome>>> = {
  slack, teams, telegram, whatsapp
};

/** Checks every entry of a config `readServeChannelsConfig` returned, in the file's kind order, one entry at a time. */
export async function checkServeChannels(config: ServeChannelsConfig, env: Env, doFetch: Fetch): Promise<ChannelCheckResult[]> {
  const results: ChannelCheckResult[] = [];
  for (const kind of SERVE_CHANNEL_KINDS) {
    const list = field(config, kind);
    if (!Array.isArray(list)) continue;
    for (const entry of list as readonly unknown[]) {
      const entryId = String(field(entry, "entryId"));
      if (kind === "gmail") { results.push({ kind, entryId, status: "skipped", reason: null }); continue; }
      const outcome = await CHECKS[kind](entry, env, doFetch);
      const reason = outcome === null || typeof outcome === "string" ? outcome : outcome.reason;
      const next = reason === null ? undefined : typeof outcome === "object" && outcome !== null ? outcome.next : nextAction(kind, reason, entry);
      results.push({ kind, entryId, status: reason === null ? "ok" : "failed", reason, ...(next === undefined ? {} : { next }) });
    }
  }
  return results;
}

/** The setting to change for a failed entry that has no ids of its own to report (everything but a Slack identity mismatch). */
function nextAction(kind: Exclude<ServeChannelKind, "gmail">, reason: ChannelCheckReason, entry: unknown): string {
  const ref = shown(field(field(entry, kind === "teams" ? "appPasswordRef" : kind === "whatsapp" ? "accessTokenRef" : "botTokenRef"), "env"));
  if (reason === "unreachable") return "no usable answer from the platform; check the network, proxy and any stand-in origin, then re-run";
  if (reason === "webhook_mismatch") return `point the bot's webhook at https://<your-host>/channels/telegram/${shown(field(entry, "entryId"))} with allowed_updates message and callback_query (setWebhook)`;
  if (reason === "unauthorized") return `the platform refused the credential in ${ref}; set it to a current one for this entry`;
  if (kind === "telegram") return `${ref} holds a token for another bot; set it to the BotFather token of this entry's bot (the number before ":" is the bot id getMe reports)`;
  if (kind === "whatsapp") return `${ref} cannot read phoneNumberId ${shown(field(entry, "phoneNumberId"))}; set phoneNumberId to a number of the same business account as the token, or use that account's token`;
  if (kind === "teams") return `Microsoft issued no usable token for appId ${shown(field(entry, "appId"))}; check appId, tenantId and ${ref}`;
  return `check the identity settings of this entry against ${ref}`;
}

/**
 * One line per entry (`kind entryId status [reason]`), a failed one followed by an indented `next:` line naming the setting
 * to change and the command to re-run; or one JSON document with `ok` and `entries`. `file` is the --channels-config path.
 */
export function formatChannelChecks(results: readonly ChannelCheckResult[], json: boolean, file?: string): string {
  if (json) {
    const entries = results.map(({ kind, entryId, status, reason }) => ({ kind, entryId, status, reason }));
    return `${escapeC1(JSON.stringify({ ok: results.every((result) => result.status !== "failed"), entries }, null, 2))}\n`;
  }
  const where = file === undefined ? "<file>" : regExpTest(PLAIN_PATH, file) ? file : escapeC1(JSON.stringify(file));
  // An entryId is file content: one outside the startup validator's alphabet is quoted, so each entry stays on one line.
  return results.map((result) => [
    result.kind, regExpTest(PLAIN_ENTRY_ID, result.entryId) ? result.entryId : escapeC1(JSON.stringify(result.entryId)), result.status,
    ...(result.reason === null ? [] : [result.reason])
  ].join(" ") + (result.next === undefined ? "" : `\n  next: ${result.next} (config ${where}); then run: omega channels check --channels-config ${where}`)).map((line) => `${line}\n`).join("");
}

/**
 * JSON.stringify escapes C0 controls but leaves DEL and the C1 controls (U+007F-U+009F) raw, and a terminal can read U+009B
 * as CSI; they are written as \u escapes instead, so the output is still the same JSON.
 */
function escapeC1(text: string): string {
  return regExpReplace(text, /[\u007f-\u009f]/gu, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
