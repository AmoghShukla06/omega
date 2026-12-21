/**
 * The lines `omega run` prints when its model call did not reach the vendor: Node's fetch rejects with
 * `TypeError("fetch failed")` and keeps the reason in its `cause`, so the terminal showed only "fetch failed". This
 * reads the cause's network code and names the host, the code, what to check and the troubleshooting page, the same
 * sentence the quickstart example prints; with `--debug`, the same technical view the example prints. It reads the
 * error only for printing: the error object is unchanged, and core's transport (whose retry rules match
 * "fetch failed") does not see this text.
 */

import { chatProviderCatalogEntryForBackend } from "./chat/provider-catalog.js";
import { omegaDocsUrl } from "./docs-urls.js";
import { regExpReplace } from "./own-fields.js";

/** The troubleshooting section for a model call that got no HTTP reply. */
export const MODEL_NETWORK_ERROR_DOCS = omegaDocsUrl("help/troubleshooting/model-provider-errors#typeerror-fetch-failed");

/**
 * The failures of fetch that mean the host was not reached or the connection broke, read from the `code` on fetch's
 * `cause`: name resolution, a refused, unreachable or timed-out connect, and a socket the other side reset or closed.
 */
const NETWORK_CODES = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"
]);

/** The proxy variables Node reads under NODE_USE_ENV_PROXY, by name; their values are not printed. */
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] as const;

/** The most causes read below an error; a cycle also stops the walk. */
const MAX_CAUSES = 8;

/** What each code in {@link NETWORK_CODES} means, as the first half of the sentence reads it. */
const EXPLANATIONS: Record<string, string> = {
  ENOTFOUND: "the name did not resolve (ENOTFOUND), so you look offline or DNS is blocked",
  EAI_AGAIN: "the name did not resolve (EAI_AGAIN), so you look offline or DNS is blocked",
  ECONNREFUSED: "the connection was refused (ECONNREFUSED), so nothing listens there or a firewall refuses it",
  ETIMEDOUT: "the connection timed out (ETIMEDOUT), so the network is down or slow, or a firewall drops it",
  UND_ERR_CONNECT_TIMEOUT: "the connection timed out (UND_ERR_CONNECT_TIMEOUT), so the network is down or slow, or a firewall drops it",
  ECONNRESET: "the connection was closed (ECONNRESET), so a proxy, firewall or VPN may be cutting it",
  EPIPE: "the connection was closed (EPIPE), so a proxy, firewall or VPN may be cutting it",
  UND_ERR_SOCKET: "the connection was closed (UND_ERR_SOCKET), so a proxy, firewall or VPN may be cutting it",
  EHOSTUNREACH: "there is no route to it (EHOSTUNREACH), so you look offline or the network blocks it",
  ENETUNREACH: "there is no route to it (ENETUNREACH), so you look offline or the network blocks it"
};

/** What each code in {@link NETWORK_CODES} reads as in the `Network:` line of `--debug`. */
const RESULTS: Record<string, string> = {
  ENOTFOUND: "DNS lookup failed (ENOTFOUND)",
  EAI_AGAIN: "DNS lookup failed (EAI_AGAIN)",
  ECONNREFUSED: "connect refused (ECONNREFUSED)",
  ETIMEDOUT: "connect timed out (ETIMEDOUT)",
  UND_ERR_CONNECT_TIMEOUT: "connect timed out (UND_ERR_CONNECT_TIMEOUT)",
  ECONNRESET: "connection closed (ECONNRESET)",
  EPIPE: "connection closed (EPIPE)",
  UND_ERR_SOCKET: "connection closed (UND_ERR_SOCKET)",
  EHOSTUNREACH: "no route to host (EHOSTUNREACH)",
  ENETUNREACH: "no route to host (ENETUNREACH)"
};

/** The host and code of a fetch failure whose cause carries one of {@link NETWORK_CODES}; `undefined` for any other error. */
function networkFailure(error: unknown): { host: string; code: string } | undefined {
  const chain = [error, ...causesOf(error)];
  const failed = chain.findIndex(isFetchFailed);
  if (failed === -1) return undefined;
  for (const entry of chain.slice(failed + 1)) {
    // Node's happy-eyeballs connect rejects with an AggregateError: its own code, or each attempt's.
    const errors = own(entry, "errors");
    for (const candidate of [entry, ...(Array.isArray(errors) ? errors : [])]) {
      const code = own(candidate, "code");
      if (typeof code === "string" && NETWORK_CODES.has(code)) return { host: hostOf(candidate), code };
    }
  }
  return undefined;
}

/**
 * "Could not reach <host>: <what the code means>. <check> See <docs>." when `error` is fetch's `TypeError("fetch
 * failed")`, or wraps one, and a cause below it carries one of {@link NETWORK_CODES}; otherwise `undefined`, and the
 * caller prints the error as it did. When a proxy variable is set and Node uses it, the check names it as a possible
 * cause; when one is set and Node does not use it, the sentence ends by naming it and the fix (names only, no value).
 *
 * @param error - The value a run threw.
 * @param env - The environment the proxy variables are read from.
 * @returns The sentence, or `undefined` when the error is not a network failure of fetch.
 */
export function modelNetworkErrorSentence(error: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const failure = networkFailure(error);
  if (failure === undefined) return undefined;
  const proxy = proxySubject(env);
  const check = proxy === undefined
    ? "Check your network or proxy, then run again."
    : `${proxy}, so the proxy may be the cause: check that it is running and reachable, then run again.`;
  return `Could not reach ${failure.host}: ${EXPLANATIONS[failure.code]}. ${check} See ${MODEL_NETWORK_ERROR_DOCS}.${unusedProxyTail(env)}`;
}

/** The proxy variables that are set, in the order Node reads them. */
function setProxyNames(env: NodeJS.ProcessEnv): string[] {
  return PROXY_VARIABLES.filter((name) => (env[name] ?? "") !== "");
}

/** "A", "A and B" or "A, B and C". */
function joinNames(names: readonly string[]): string {
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** Whether `NODE_USE_ENV_PROXY=1` makes Node read the proxy variables: Node 22.21 and later 22, and Node 24 and later. */
function nodeReadsProxyVariables(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major >= 24 || (major === 22 && minor >= 21);
}

/** Whether Node sends model calls through the proxy variables: it reads them and was asked to. */
function proxyInUse(env: NodeJS.ProcessEnv): boolean {
  const asked = env.NODE_USE_ENV_PROXY === "1" || process.execArgv.includes("--use-env-proxy") || /(?:^|\s)--use-env-proxy(?:\s|$)/u.test(env.NODE_OPTIONS ?? "");
  return asked && nodeReadsProxyVariables(process.versions.node);
}

/**
 * The names of the proxy variables that are set while Node does not use them, or `undefined`. Names only: the value of
 * a proxy variable can hold a credential.
 */
function unusedProxyNames(env: NodeJS.ProcessEnv): string[] | undefined {
  const names = setProxyNames(env);
  return names.length === 0 || proxyInUse(env) ? undefined : names;
}

/** " <NAMES> set but unused: run with NODE_USE_ENV_PROXY=1." (or the Node 22.21 note), or "" when no proxy variable is ignored. */
function unusedProxyTail(env: NodeJS.ProcessEnv): string {
  const names = unusedProxyNames(env);
  if (names === undefined) return "";
  const subject = `${joinNames(names)} ${names.length === 1 ? "is" : "are"} set but unused`;
  return nodeReadsProxyVariables(process.versions.node)
    ? ` ${subject}: run with NODE_USE_ENV_PROXY=1.`
    : ` ${subject}: NODE_USE_ENV_PROXY=1 needs Node 22.21 or later.`;
}

/**
 * The `Network:` line of `--debug`: the host, the proxy Node uses (its host and port only), and what failed.
 * `undefined` when `error` is not a network failure.
 */
function networkDebugLine(error: unknown, env: NodeJS.ProcessEnv): string | undefined {
  const failure = networkFailure(error);
  if (failure === undefined) return undefined;
  return `Network: host ${failure.host}, proxy ${proxyDescription(env)}, ${RESULTS[failure.code]}`;
}

function proxyDescription(env: NodeJS.ProcessEnv): string {
  const names = setProxyNames(env);
  if (names.length === 0) return "none";
  if (!proxyInUse(env)) return `none (${joinNames(names)} ${names.length === 1 ? "is" : "are"} set but unused)`;
  const name = names[0]!;
  try {
    const { hostname, port } = new URL(env[name]!);
    if (hostname !== "") return `${port === "" ? hostname : `${hostname}:${port}`} from ${name}`;
  } catch {
    // An address that does not parse is not shown.
  }
  return `set from ${name} (address not shown)`;
}

/**
 * "<NAME> is set, so the proxy may be why the model call failed." when `error` is fetch's `TypeError("fetch failed")`
 * with no code {@link modelNetworkErrorSentence} names and a proxy variable is set; otherwise `undefined`.
 */
export function modelProxyHint(error: unknown, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (![error, ...causesOf(error)].some(isFetchFailed) || modelNetworkErrorSentence(error, env) !== undefined) return undefined;
  const proxy = proxySubject(env);
  return proxy === undefined ? undefined : `${proxy}, so the proxy may be why the model call failed.`;
}

/** The troubleshooting section for a key the vendor refused. */
export const MODEL_KEY_REFUSED_DOCS = omegaDocsUrl("help/troubleshooting/models-and-keys#the-model-provider-refused-the-key-401-or-403");

/** What `omega run` adds under every error line it shortens: where the full error is. */
export const DEBUG_POINTER = "Run with --debug for the full error.";

/** The most characters of the vendor's own reason a refused-key line shows. */
const KEY_REASON_LIMIT = 120;

/**
 * "<Vendor> refused the key (<status>: <reason>). Set <VARIABLE> to a valid key and run again. See <docs>." for a model
 * provider's 401 or 403 on `--backend <vendor>`, the same sentence the library's own key errors give; `undefined` for
 * any other error, a backend that takes no key, or a message that is not the provider's `Model provider <id> failed:
 * <status> <body>`. The vendor's reply stays out of the line but its reason ({@link vendorReplyReason}); the caller
 * masks the text. The error is read, not changed.
 *
 * @param error - The value a run threw.
 * @param backend - The `--backend` value the run was started with.
 */
export function modelKeyRefusalSentence(error: unknown, backend: string | undefined): string | undefined {
  const status = own(error, "status");
  if (status !== 401 && status !== 403) return undefined;
  const match = PROVIDER_FAILURE.exec(messageOf(error));
  if (match === null || Number(match[1]) !== status) return undefined;
  const entry = chatProviderCatalogEntryForBackend(backend);
  if (entry === undefined || entry.credential !== "omega-connect" || entry.keyless === true || entry.apiKeyEnv === undefined) return undefined;
  return keyRefusedSentence(vendorLabel(backend)!, status, vendorReplyReason(match[2]!), `Set ${entry.apiKeyEnv} to a valid key and run again.`);
}

/** The provider's own message for an HTTP failure: `Model provider <id> failed: <status> <body>`. */
const PROVIDER_FAILURE = /^Model provider \S+ failed: (\d{3}) ([\s\S]*)$/u;

/** The vendor's name as the key lines print it ("Anthropic", "OpenAI"), from the chat provider catalog. */
export function vendorLabel(backend: string | undefined): string | undefined {
  return chatProviderCatalogEntryForBackend(backend)?.label.replace(/\s*\([^)]*\)\s*$/u, "").trim();
}

/**
 * "<Vendor> refused the key (<status>: <reason>). <fix> See <docs>.": the refused-key line of `omega run` and of
 * `omega provider check --live`. The reason is already shortened ({@link vendorReplyReason}); the caller masks the line.
 */
export function keyRefusedSentence(vendor: string, status: number, reason: string | undefined, fix: string): string {
  const detail = reason === undefined ? String(status) : `${status}: ${reason}`;
  return `${vendor} refused the key (${detail}). ${fix} See ${MODEL_KEY_REFUSED_DOCS}.`;
}

/**
 * The vendor's reason in its JSON reply, as the library's key errors show it: the body's `error.message`, `message`,
 * `error` or `detail` string, with anything shaped like a key (a known key prefix, or an unbroken run of 24 or more
 * key characters, as OpenAI's masked echo of the key is) replaced by `[redacted]`, on one line with no closing period,
 * cut to {@link KEY_REASON_LIMIT} characters at a word and not inside a link ({@link cutReason}). `undefined` when
 * the reply names no reason.
 */
export function vendorReplyReason(body: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const inner = own(parsed, "error");
  const found = [own(inner, "message"), own(parsed, "message"), inner, own(parsed, "detail")]
    .find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (found === undefined) return undefined;
  // Masked whole for registered values (maskForDisplay, environment-variable-name.ts:306) BEFORE the key-shape rules and
  // the whitespace normalization below, which could otherwise change a registered value's spelling so neither cutReason's
  // own mask nor the output boundary recognises it (S5).
  // A registered key the vendor echoes masked (`sk-…****…0000`) loses its start to maskForDisplay and its masked rest to
  // the 24-character rule: the two adjacent placeholders read as one, as the library prints it (run-model-network-error-r4).
  const line = regExpReplace(regExpReplace(redactKeyShapes(maskForDisplay(displayText(found, { keepTab: true, keepNewline: true }).replace(/\s+/gu, " "))), /[A-Za-z0-9_\-.*]{24,}/gu, "[redacted]"), /(?:\[redacted\]){2,}/gu, "[redacted]") // masked again over the whitespace-collapsed text (a space-holding value echoed with other whitespace is only the value once collapsed; the 24-character rule would eat its start): adversarial r2
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.\s]+$/u, "");
  return line === "" ? undefined : cutReason(line, KEY_REASON_LIMIT);
}

/**
 * `text` cut to at most `limit` characters, an ellipsis included: at the last space before the cut, and before a link
 * or a `[redacted]` placeholder the cut would fall inside, so either is shown whole or not at all. Text that fits is
 * returned as it is; text that does not is masked WHOLE for registered values (maskForDisplay) before it is cut, so the
 * cut cannot end inside one and leave its start behind (S5: no residual, not even the 1-3 bytes the output
 * boundary's marker rule lets through). Text with nothing before the cut is `undefined`.
 */
export function cutReason(text: string, limit: number): string | undefined {
  const masked = displayText(text, { keepTab: true, keepNewline: true }); // normalised, then masked whole (also across kept tabs and newlines) before the cut below (r5)
  if (masked.length <= limit) return masked;
  let end = limit - 1;
  for (const whole of masked.matchAll(/https?:\/\/\S+|\[redacted\]/gu)) {
    const start = whole.index;
    if (start < end && end < start + whole[0].length) end = start;
  }
  const space = masked.lastIndexOf(" ", end);
  if (space > 0 && masked[end] !== " ") end = space;
  // Safe cut: `masked` is the whole text with every registered value already [redacted] (displayText above, normalised first;
  // environment-variable-name.ts:306), and the cut never ends inside a placeholder, so no registered start is left.
  const kept = masked.slice(0, end).replace(/[\s,;:]+$/u, "");
  return kept === "" ? undefined : `${kept}…`;
}

/**
 * `text` with anything shaped like an API key (a known key prefix such as `sk-`, `gsk_` or `AIza`) replaced by
 * `[redacted]`, the same shapes the library's key errors take out of a vendor's reason.
 */
function redactKeyShapes(text: string): string {
  return regExpReplace(
    regExpReplace(text, /(^|[^A-Za-z0-9])(?:sk|pk|rk|gsk|xai|pplx|key)[-_][^\s"',;)]*/giu, "$1[redacted]"),
    /AIza[^\s"',;)]*/gu,
    "[redacted]"
  );
}

/** The error fields `--debug` prints: the model provider error's own, which hold no request data. */
const DEBUG_FIELDS = ["errorType", "retryAfterMs", "refused", "code"] as const;

/**
 * The full error for `omega run --debug`, as the quickstart example prints it: the plain line when it differs from
 * the message, the error's class and message (for a refused key, the plain line, with the provider's own message, the
 * vendor's reply, as its first `Cause:`), whether a request was sent (and its HTTP status if one came back), the
 * fields in {@link DEBUG_FIELDS} (`refused` only when true), each cause, then the stack frames, the first frame
 * outside Node and Omega's own packages first. Other fields are not printed, because a wrapper's `request` or
 * `config` can carry a key. The caller masks the text before printing it.
 */
export function modelErrorDebugView(error: unknown, plain: string, env: NodeJS.ProcessEnv = process.env, backend?: string): string {
  const lines: string[] = [];
  const message = messageOf(error);
  // A refused key: the plain line is the error, and the provider's own message (the vendor's reply) is its cause, as
  // the library prints it. Any other plain line comes first, over the error as it is.
  const refused = plain !== message && error instanceof Error && PROVIDER_FAILURE.test(message);
  if (plain !== message && !refused) lines.push(plain);
  const network = networkDebugLine(error, env);
  if (network !== undefined && plain !== message) lines.push(network);
  lines.push(error instanceof Error ? `${nameOf(error)}: ${refused ? plain : message}` : message);
  // `metadata.dispatched` stays on the error for code that reads it; "No request was sent." says it here.
  const notSent = own(own(error, "metadata"), "dispatched") === false;
  const status = own(error, "status");
  if (notSent) lines.push("No request was sent.");
  else if (typeof status === "number") lines.push(`HTTP status: ${status}`);
  for (const key of DEBUG_FIELDS) {
    const value = own(error, key);
    // `refused` is printed only when true: `refused: false` says nothing a reader can act on.
    if (value === undefined || (key === "refused" && value !== true)) continue;
    lines.push(`${key}: ${typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : "[object]"}`);
  }
  // The vendor's reply as the library's key errors keep it on `cause`: key shapes taken out (so a fragment the vendor
  // echoes reads `[redacted]`, as in the plain line), cut to 2 KiB. The reply is masked WHOLE for registered values
  // (maskForDisplay, environment-variable-name.ts:306) before key shapes and before the byte cap: a registered value
  // straddling byte 2048 is then already [redacted] when capUtf8 (below) cuts, so no start of it is left with nothing
  // after it for maskPrintedError to recognise (S3, fi-security display-cut ruling).
  if (refused) lines.push(`Cause: ${capUtf8(echoTailMerged(redactKeyShapes(displayText(withVendorPrefix(message, backend), { keepTab: true, keepNewline: true }))), VENDOR_REPLY_LIMIT_BYTES)}`);
  for (const cause of causesOf(error)) lines.push(`Cause: ${describe(cause)}`);
  const frames = stackFrames(error);
  if (frames.length > 0) lines.push("Stack:", ...frames);
  return lines.join("\n");
}

/** `Model provider <id> failed: ...` with `<id>` shown as `<vendor>:<id>` when it has no vendor and `backend` names one. Display only. */
function withVendorPrefix(message: string, backend: string | undefined): string {
  const id = /^Model provider (\S+) failed:/u.exec(message)?.[1];
  const vendor = chatProviderCatalogEntryForBackend(backend)?.vendor;
  if (id === undefined || id.includes(":") || vendor === undefined) return message;
  return `Model provider ${vendor}:${id} failed:${message.slice(`Model provider ${id} failed:`.length)}`;
}

/** The most UTF-8 bytes of the vendor's reply `--debug` shows, as the library's key errors keep. */
const VENDOR_REPLY_LIMIT_BYTES = 2048;

/**
 * `text` cut to at most `limit` UTF-8 bytes, not inside a character. Its one caller (modelErrorDebugView's Cause: line)
 * passes text already masked whole for registered values (maskForDisplay), so the cut cannot end inside one.
 */
function capUtf8(text: string, limit: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= limit) return text;
  let end = Math.min(text.length, limit);
  while (end > 0 && encoder.encode(text.slice(0, end)).byteLength > limit) end -= 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  // Safe cut: the caller masked the whole text for registered values first (model-network-error.ts modelErrorDebugView,
  // maskForDisplay before redactKeyShapes and this cap), so the cut can only end inside ordinary text or a placeholder.
  return text.slice(0, end);
}

/** A frame in Node's own code, in an installed package or in one of Omega's packages: not the user's call site. A heuristic: a
 * project of the user's own laid out as `packages/<name>/src` reads as internal too, and its stack keeps Node's order. */
const INTERNAL_FRAME = /(?:\(|at (?:async )?)(?:node:|.*[\\/]node_modules[\\/]|.*[\\/]packages[\\/][^\\/]+[\\/](?:dist|src)[\\/])/u;

/** The most frames a debug stack shows besides the throw site and the caller's own. */
const SHOWN_FRAMES = 4;

/**
 * The stack's frames as `--debug` prints them: the throw site (the top frame) first, then the first frame outside
 * {@link INTERNAL_FRAME} (the caller's own code), and a count of the frames left out. A stack with no frame of the
 * caller's own shows its first {@link SHOWN_FRAMES} frames.
 */
export function stackFrames(error: unknown): string[] {
  const stack = error instanceof Error ? own(error, "stack") : undefined;
  const frames = typeof stack === "string" ? stack.split("\n").filter((line) => /^\s+at /u.test(line)) : [];
  if (frames.length === 0) return [];
  const user = frames.findIndex((frame) => !INTERNAL_FRAME.test(frame));
  const shown = user > 0 ? [frames[0]!, frames[user]!] : frames.slice(0, user === 0 ? 2 : SHOWN_FRAMES);
  const hidden = frames.length - shown.length;
  return hidden > 0 ? [...shown, `    ${hidden} internal frame${hidden === 1 ? "" : "s"} hidden`] : shown;
}

/** One cause as a line: its message, then its class (when it is not plain Error) and its code. */
function describe(cause: unknown): string {
  if (!(cause instanceof Error)) return messageOf(cause);
  const name = nameOf(cause), code = own(cause, "code");
  const notes = [...(name === "Error" ? [] : [name]), ...(typeof code === "string" ? [`code ${code}`] : [])];
  return notes.length === 0 ? cause.message : `${cause.message} (${notes.join(", ")})`;
}

function nameOf(error: Error): string {
  const name = own(error, "name") ?? error.name;
  if (typeof name === "string" && name !== "Error") return name;
  const constructorName = (error.constructor as { name?: unknown } | undefined)?.name;
  return typeof constructorName === "string" && constructorName !== "" ? constructorName : "Error";
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "The run failed with a value that cannot be printed.";
}

function isFetchFailed(entry: unknown): boolean {
  return entry instanceof TypeError && entry.message.startsWith("fetch failed");
}

/**
 * "HTTPS_PROXY is set" or "HTTPS_PROXY and HTTP_PROXY are set" for the proxy variables that are set, when Node uses them
 * (NODE_USE_ENV_PROXY=1, or --use-env-proxy on the command line or in NODE_OPTIONS); undefined otherwise, because
 * without that Node sends model calls direct and the proxy cannot be the cause.
 */
function proxySubject(env: NodeJS.ProcessEnv): string | undefined {
  const names = setProxyNames(env);
  if (!proxyInUse(env) || names.length === 0) return undefined;
  return `${joinNames(names)} ${names.length === 1 ? "is" : "are"} set`;
}

/** The causes under `error`, nearest first; at most {@link MAX_CAUSES}, and a cycle stops the walk. */
function causesOf(error: unknown): unknown[] {
  const out: unknown[] = [];
  let current = own(error, "cause");
  while (current !== undefined && current !== null && out.length < MAX_CAUSES && !out.includes(current) && current !== error) {
    out.push(current);
    current = own(current, "cause");
  }
  return out;
}

/** A host name or address as shown: letters, digits and the punctuation of host names, IPv6 addresses and ports. */
const HOST_SHAPE = /^[A-Za-z0-9.:[\]_-]{1,255}$/u;

/** An address and port as shown: an IPv6 address in brackets. */
function addressWithPort(address: unknown, port: unknown): string | undefined {
  if (typeof address !== "string" || !HOST_SHAPE.test(address)) return undefined;
  const shown = address.includes(":") ? `[${address}]` : address;
  return typeof port === "number" && Number.isInteger(port) ? `${shown}:${port}` : shown;
}

/**
 * The host a network error names: its `hostname`, its `address` and `port`, the far end of undici's socket, the first
 * of an AggregateError's errors, or the message.
 */
function hostOf(entry: unknown): string {
  const hostname = own(entry, "hostname");
  if (typeof hostname === "string" && HOST_SHAPE.test(hostname)) return hostname;
  const direct = addressWithPort(own(entry, "address"), own(entry, "port"));
  if (direct !== undefined) return direct;
  const socket = own(entry, "socket");
  const remote = addressWithPort(own(socket, "remoteAddress"), own(socket, "remotePort"));
  if (remote !== undefined) return remote;
  const errors = own(entry, "errors");
  if (Array.isArray(errors) && errors.length > 0) {
    const first = hostOf(errors[0]);
    if (first !== "the model provider") return first;
  }
  const message = own(entry, "message");
  if (typeof message === "string") {
    const named = /\b(?:ENOTFOUND|EAI_AGAIN) (\S+)/u.exec(message)?.[1]
      ?? /\b(?:ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH) (\S+)/u.exec(message)?.[1]
      ?? /\(attempted address: ([^,\s)]+)/u.exec(message)?.[1];
    if (named !== undefined && HOST_SHAPE.test(named)) return named;
  }
  return "the model provider";
}

function own(value: unknown, key: string): unknown {
  if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    // A throwing getter reads as absent: the caller prints the error as it did.
    return undefined;
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { displayText, maskForDisplay } from "./display-cut.js";

/**
 * `text` with a `[redacted]` placeholder extended over the masked echo of a key right after it (`[redacted]****…0000`):
 * maskForDisplay replaces a registered key's start the vendor echoes before its `***` (the output boundary's marker rule),
 * which leaves the key-shape rule nothing to match, so the echo's masked rest goes with the placeholder, as the library
 * prints it (run-model-network-error-r4). Only a run holding `***` after a placeholder is taken; nothing else changes.
 */
function echoTailMerged(text: string): string {
  return regExpReplace(text, /\[redacted\][A-Za-z0-9_\-.]*\*{3,}[A-Za-z0-9_\-.*]*/gu, "[redacted]");
}
