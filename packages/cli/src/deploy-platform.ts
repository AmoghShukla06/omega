// `omega deploy --platform`: create, list, status, logs, revisions, rollback and teardown on the Future AGI platform through
// one port. The platform speaks the existing omega-deploy/1 client contract; this file only decides WHERE (base, path) and HOW
// the caller authenticates. Where. The calls go to Future AGI's omega-gateway at `<FA origin>/omega/api`, which admits only its
// route manifest's pairs: GET and POST /workspace/deployments, GET and DELETE /workspace/deployments/{deployment}, and GET .../health,
// GET .../logs and POST .../revisions/{revision}/rollback under it. OMEGA_PLATFORM_FA_URL overrides the default FA origin;
// OMEGA_PLATFORM_URL may change the deploy base's path on that same origin. A deploy base on any other origin (an
// OMEGA_PLATFORM_URL, or an adopted futureagi.com --control-plane) is refused before any request, so neither the key pair
// nor an assertion ever goes anywhere but the FA origin.
//
// Credential flow. `credential.fetch` wraps the transport the omega-deploy/1 client already takes. For each request:
//   (ii) when the request goes to the FA origin under /omega/api/workspace/deployments, it carries the key pair
//        (X-Api-Key, X-Secret-Key, and the org and workspace headers when given) and no Authorization header;
//   (i)  otherwise, or when that request gets HTTP 401, the request is sent once more with a one-use assertion: the key
//        pair is POSTed to the FA session exchange, the answer is checked (no redirect, at most 16 KiB,
//        {accessToken, tokenType "Bearer", expiresIn} holding an `omega_delegate_` token), and the gateway request carries
//        `Authorization: Bearer <accessToken>` and no key headers. An assertion the gateway rejects as expired is
//        replaced by a fresh exchange once.
// Key headers and an Authorization header never travel together, and the key pair is attached only where
// platformKeyPairAllowed says. An assertion is never cached, written to disk, logged or printed. No call follows a redirect.
//
// Origins. OMEGA_PLATFORM_FA_URL names where the key pair goes; OMEGA_PLATFORM_URL names where each request goes, so
// both follow one origin rule (overrideOrigin; OMEGA_PLATFORM_URL may also carry a path) and a refusal is a usage error
// before any request.
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { createDeployOutputRedactor, type DeployOutputRedactor } from "./deploy-connection-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";
import { ACTIONS, futureAgiPlatformHost } from "./deploy-routing.js";
import { applyDeployTarget } from "./deploy-targets.js";
import { ownField, regExpReplace, regExpTest, setOwn } from "./own-fields.js";
import { controlPlaneBase } from "@omega/agent-server";

declare module "./deploy-command.js" {
  interface DeployArgs {
    /** --platform: the Future AGI platform (also implied by a futureagi.com --control-plane). */
    readonly platform?: boolean | undefined;
    /** --org / --workspace: sent with the key pair only (the deploy routes and the FA session exchange). */
    readonly org?: string | undefined;
    readonly workspace?: string | undefined;
    /** Where the key pair file came from when not --token-file: "saved target <name>" or "the active profile". */
    readonly platformKeySource?: string | undefined;
  }
}

/** A deploy base other than `<FA origin><PLATFORM_DEPLOY_PATH>`. OPEN: set by the deploy owner; none, so the FA origin decides. */
export const PLATFORM_DEPLOY_BASE_DEFAULT: string | undefined = undefined;
/** The omega-gateway's public mount on the FA origin. FA's gateway admits manifest routes only (console-route-manifest.v1.json). */
export const PLATFORM_DEPLOY_PATH = "/omega/api";
/** The route under the mount that every platform verb uses; the key pair goes only under it (platformKeyPairAllowed). */
export const PLATFORM_DEPLOYMENTS_ROUTE = "/workspace/deployments";
/**
 * Future AGI's origin: the session exchange and, plus PLATFORM_DEPLOY_PATH, the deploy base. Defaults to
 * https://app.futureagi.com; set OMEGA_PLATFORM_FA_URL to override it (for example, for a self-hosted install).
 */
export const PLATFORM_FA_BASE_DEFAULT: string | undefined = "https://app.futureagi.com";
/** The one line a --platform command prints (exit 1, before any request) while the FA origin is unknown. */
export const PLATFORM_NOT_CONFIGURED = "Hosted deployments are not configured in this CLI yet: set OMEGA_PLATFORM_FA_URL to your Future AGI origin (deploys then use <origin>/omega/api).";
/** The one line for a gateway 401 after the exchange fallback (and its one expired-assertion retry). */
export const PLATFORM_REJECTED = "Future AGI refused the deploy request's credentials (HTTP 401).";
/** The gateway's 403 lines: a create (POST on the collection) by a key that is not a workspace admin's, and org/workspace headers the sign-in does not match. */
export const PLATFORM_NOT_ADMIN = "Creating a hosted deployment needs a workspace admin's key.";
export const PLATFORM_SCOPE_MISMATCH = "The organization or workspace you named does not match this key's sign-in.";
/** `POST <FA base><path>` returns one host assertion. To be confirmed by fidep / gwc2197 (FA views/omega_session.py). */
export const PLATFORM_EXCHANGE_PATH = "/accounts/omega/session-exchange/";
/** Request headers carrying the personal key pair, and the org and workspace. To be confirmed by fidep / gwc2197. */
export const PLATFORM_API_KEY_HEADER = "X-Api-Key";
export const PLATFORM_SECRET_KEY_HEADER = "X-Secret-Key";
export const PLATFORM_ORG_HEADER = "X-Organization-Id";
export const PLATFORM_WORKSPACE_HEADER = "X-Workspace-Id";
/** The audience the exchange is asked for. To be confirmed by fidep / gwc2197. */
export const PLATFORM_EXCHANGE_AUDIENCE = "omega-squad";
/** The exchange answer: {"accessToken": "omega_delegate_...", "tokenType": "Bearer", "expiresIn": <seconds>}; the token's field and prefix. */
export const PLATFORM_EXCHANGE_FIELD = "accessToken";
export const PLATFORM_ASSERTION_PREFIX = "omega_delegate_";
export const PLATFORM_ASSERTION_MAX_LENGTH = 8192;
/** The FA error codes a 403 from the exchange carries, and the one line each prints. */
const EXCHANGE_REFUSALS: ReadonlyMap<string, string> = new Map([
  ["omega_viewer_not_admitted", "Your Future AGI role cannot deploy (viewer). Ask a workspace admin."],
  ["omega_key_not_admitted", "This Future AGI key is not admitted for Omega deploys."]
]);
export const PLATFORM_EXCHANGE_MAX_BYTES = 16 * 1024;
export const PLATFORM_EXCHANGE_TIMEOUT_MS = 15_000;
/** An optional override of the deploy base, and the FA origin (required while the default above is open). */
export const PLATFORM_URL_ENV = "OMEGA_PLATFORM_URL";
export const PLATFORM_FA_URL_ENV = "OMEGA_PLATFORM_FA_URL";
/** A deploy base whose origin is not the FA origin (exit 1, before any request). */
export const platformOriginMismatch = (origin: string) => `The deploy origin must be the Future AGI sign-in origin (OMEGA_PLATFORM_FA_URL); ${origin} is not.`;
/** The gateway's other refusals, one fixed line each and never its body: a GET 403, 429 and 503. */
export const PLATFORM_GATEWAY_FORBIDDEN = "Future AGI refused the deploy request (HTTP 403). Check OMEGA_PLATFORM_FA_URL and the key pair in --token-file.";
export const PLATFORM_GATEWAY_UNAVAILABLE = "The Future AGI deploy gateway is unavailable right now; try again later.";
/** A create answer whose deployment access token holds a credential this invocation registered (nothing is saved). */
export const PLATFORM_UNSAFE_TOKEN = "The Future AGI platform returned an unsafe deployment access token; nothing was saved.";
/** What the shared deploy callers hold as "the token": a constant, never a credential; the fetch wrapper replaces it. */
export const PLATFORM_PLACEHOLDER_TOKEN = "omega-platform-assertion-per-request";

type PlatformFetch = (input: string, init: RequestInit) => Promise<Response>;

/** A refusal of how --platform was used (exit 2). */
export class PlatformUsageError extends Error {
  constructor(message: string) { super(message); this.name = "PlatformUsageError"; }
}

/** Where a platform session reports: the one-time key exchange origin line, and the failure line of its latest request. */
export interface PlatformSessionHooks {
  readonly notice?: (line: string) => void;
  readonly failed?: (line: string | undefined) => void;
}
export interface PlatformCredential {
  /** Reads and validates the key pair and registers it with the redactor; call before any request. */
  prepare(remember: (secret: string) => void, hooks?: PlatformSessionHooks): void;
  /** The transport to hand the omega-deploy/1 client: one exchange, one assertion, one request. */
  fetch(inner?: PlatformFetch): PlatformFetch;
}
export interface PlatformDeploy {
  readonly controlPlane: URL;
  readonly credential: PlatformCredential;
  readonly contract: "omega-deploy/1";
}
export interface PlatformFlags {
  readonly controlPlane?: string | undefined;
  readonly tokenFile?: string | undefined;
  readonly org?: string | undefined;
  readonly workspace?: string | undefined;
}

// The one plain line a failed platform step leaves for the command's catch to print instead of the client's own wording
// (the shared clients fold a transport exception into a generic message). It belongs to one command: it is keyed by that
// command's output redactor, which all of its platform sessions share, cleared when the next platform request starts and
// when taken, so a failure a caller swallowed never reaches another command's message.
const failures = new WeakMap<object, string>();
/** The line naming the platform step that failed in the command that owns `owner` (its output redactor), once. */
export function takePlatformFailure(owner: object): string | undefined {
  const line = failures.get(owner);
  failures.delete(owner);
  return line;
}

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/**
 * An encoded slash, backslash or dot in a path, or an encoded percent (which hides one encoded again): refused where a
 * path decides who gets a credential, as deploy-control-plane-fetch.ts's decodedPath refuses them for a redirect.
 */
const ENCODED_SEPARATOR = /%2f|%5c|%2e|%25/iu;
export const PLATFORM_KEY_FILE_MAX_BYTES = 64 * 1024;

/**
 * An operator-set override that names where a credential goes, as one origin: OMEGA_PLATFORM_FA_URL receives the key
 * pair and OMEGA_PLATFORM_URL receives each assertion as a bearer, so both follow the same rule. https only; http only
 * when the host is exactly localhost, 127.0.0.0/8 or ::1. Parsed once by the WHATWG URL that fetch uses, after the raw
 * value is checked for what that parser would erase (a backslash, an empty user, a bare ? or #, whitespace). No
 * userinfo, no path other than "/" (unless `withPath`: OMEGA_PLATFORM_URL may name a path on the FA origin), no query or
 * fragment. The refusal names the variable and never echoes the value.
 */
function overrideOrigin(env: NodeJS.ProcessEnv, name: string, withPath = false): URL | undefined {
  const raw: unknown = ownField(env, name);
  if (raw === undefined) return undefined;
  const refuse = (): never => {
    throw new PlatformUsageError(withPath
      ? `${name} must be https://<host>[:<port>][/<path>] (http only for localhost, 127.0.0.0/8 or ::1) in printable ASCII, with no user, query or fragment, and a canonical path: no empty, "." or ".." segment and no encoded dot, slash, backslash or percent.`
      : `${name} must be one origin, https://<host>[:<port>] (http only for localhost, 127.0.0.0/8 or ::1), with no user, path, query or fragment.`);
  };
  // Printable ASCII only (no whitespace, control or non-ASCII character), and nothing the parser would erase or move.
  if (typeof raw !== "string" || raw === "" || regExpTest(/[^\x21-\x7e]|[\\@?#]/u, raw)) return refuse();
  // The path exactly as written must already be canonical, so the path the key-pair guard reads is the one that is sent:
  // no "." or ".." segment, no empty segment ("//"), no encoded dot, slash, backslash or percent.
  const written = regExpReplace(raw, /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]*/u, "");
  if (regExpTest(/\/\/|(?:^|\/)\.{1,2}(?:\/|$)/u, written) || regExpTest(ENCODED_SEPARATOR, written)) return refuse();
  let url: URL;
  try { url = new URL(raw); } catch { return refuse(); }
  if (url.pathname !== (written === "" ? "/" : written)) return refuse();
  const loopback = url.hostname === "localhost" || url.hostname === "[::1]" || regExpTest(/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/u, url.hostname);
  if (!(url.protocol === "https:" || (url.protocol === "http:" && loopback))) return refuse();
  if (url.username !== "" || url.password !== "" || (!withPath && url.pathname !== "/") || url.search !== "" || url.hash !== "") return refuse();
  if (withPath && regExpTest(ENCODED_SEPARATOR, url.pathname)) return refuse();
  return url;
}

function withDeployPath(base: URL): URL {
  const url = new URL(base.href);
  if (url.pathname === "" || url.pathname === "/") url.pathname = PLATFORM_DEPLOY_PATH;
  url.pathname = regExpReplace(url.pathname, /\/+$/, "");
  return url;
}

/** The platform base and its credential provider. Reads nothing and sends nothing; the key file is read by `prepare`. */
export function resolvePlatformDeploy(env: NodeJS.ProcessEnv, flags: PlatformFlags): PlatformDeploy {
  // No host is implied. The FA origin is OMEGA_PLATFORM_FA_URL (or its OPEN default); missing: exit 1 before any request.
  // The deploy base is a --control-plane the user typed (or the base platformPreflight derived), else OMEGA_PLATFORM_URL,
  // else the FA origin; a base with no path takes PLATFORM_DEPLOY_PATH. Only the environment overrides are origins.
  const platformOverride = flags.controlPlane === undefined ? overrideOrigin(env, PLATFORM_URL_ENV, true) : undefined;
  const namedOrigin = overrideOrigin(env, PLATFORM_FA_URL_ENV)?.origin ?? (PLATFORM_FA_BASE_DEFAULT === undefined ? undefined : new URL(PLATFORM_FA_BASE_DEFAULT).origin);
  if (namedOrigin === undefined) throw new Error(PLATFORM_NOT_CONFIGURED);
  const faOrigin: string = namedOrigin;
  const base = withDeployPath(controlPlaneBase(flags.controlPlane ?? platformOverride?.href ?? PLATFORM_DEPLOY_BASE_DEFAULT ?? `${faOrigin}/`));
  // Neither the key pair nor an assertion goes anywhere but the FA origin: another deploy origin is refused here, before
  // any request (an OMEGA_PLATFORM_URL on another origin, or an adopted futureagi.com --control-plane that is not it).
  if (base.origin !== faOrigin) throw new Error(platformOriginMismatch(base.origin));
  const exchangeUrl = `${faOrigin}${PLATFORM_EXCHANGE_PATH}`;
  for (const [flag, value] of [["--org", flags.org], ["--workspace", flags.workspace]] as const) {
    if (value !== undefined && !regExpTest(SAFE_ID, value)) throw new PlatformUsageError(`${flag} takes an identifier of letters, digits and . _ : - (at most 128).`);
  }
  let keys: { readonly api: string; readonly secret: string } | undefined;
  let remember: (secret: string) => void = () => undefined;
  let notice: (line: string) => void = () => undefined;
  let report: (line: string | undefined) => void = () => undefined;
  // Printed once, before the key pair is first sent: where it goes (there is no default origin to leave it implied).
  let announce: string | undefined = `Future AGI key exchange: ${faOrigin}`;
  const host = base.host;
  const unserved = () => `the Future AGI platform at ${host} does not serve Deployments yet (${PLATFORM_URL_ENV} selects another). Self-hosted: set ${PLATFORM_FA_URL_ENV} to the origin you open the Future AGI app on (it serves /omega/api), such as http://localhost:3080, not the API origin`;
  const fail = (line: string): never => {
    report(line);
    throw new Error(line);
  };

  /** Headers without any credential: no Authorization (the client's placeholder bearer) and no key headers. */
  function bare(source: RequestInit["headers"]): Headers {
    const headers = new Headers(source);
    for (const name of ["authorization", ...KEY_HEADERS]) headers.delete(name);
    return headers;
  }
  /** The one place the key pair is attached: only where platformKeyPairAllowed admits the request, never beside a bearer. */
  function withKeyPair(url: string, method: string, headers: Headers): Headers {
    if (keys === undefined) throw new PlatformUsageError("--platform needs its key pair first.");
    if (!platformKeyPairAllowed(url, method, faOrigin) || headers.has("authorization")) {
      return fail("Future AGI platform request refused: the key pair may not go there");
    }
    if (announce !== undefined) { notice(announce); announce = undefined; }
    headers.set(PLATFORM_API_KEY_HEADER, keys.api);
    headers.set(PLATFORM_SECRET_KEY_HEADER, keys.secret);
    if (flags.org !== undefined) headers.set(PLATFORM_ORG_HEADER, flags.org);
    if (flags.workspace !== undefined) headers.set(PLATFORM_WORKSPACE_HEADER, flags.workspace);
    return headers;
  }

  async function exchange(): Promise<string> {
    const headers = withKeyPair(exchangeUrl, "POST", new Headers({ "content-type": "application/json", accept: "application/json" }));
    let response: Response;
    try {
      response = await fetch(exchangeUrl, {
        method: "POST", headers, body: JSON.stringify({ audience: PLATFORM_EXCHANGE_AUDIENCE }), redirect: "error",
        signal: AbortSignal.timeout(PLATFORM_EXCHANGE_TIMEOUT_MS)
      });
    } catch { return fail("Future AGI session exchange failed (network error, redirect or timeout)"); }
    if (!response.ok) return fail(await exchangeRefusal(response));
    const text = await boundedText(response);
    if (text === undefined) return fail("Future AGI session exchange answer was too large");
    const assertion = assertionFrom(text);
    if (assertion === undefined) return fail("Future AGI session exchange returned an unexpected answer");
    remember(assertion);
    return assertion;
  }

  return {
    controlPlane: base, contract: "omega-deploy/1",
    credential: {
      prepare: (register, hooks = {}) => {
        keys = readKeyPair(flags.tokenFile);
        remember = register;
        if (hooks.notice !== undefined) notice = hooks.notice;
        if (hooks.failed !== undefined) report = hooks.failed;
        register(keys.api); register(keys.secret);
      },
      fetch: (inner = (url, init) => fetch(url, init)) => async (input, init) => {
        report(undefined);
        const target = new URL(input);
        if (target.origin !== base.origin || target.origin !== faOrigin) fail("Future AGI platform request refused: it does not go to the selected platform");
        const method = (init.method ?? "GET").toUpperCase();
        const send = async (headers: Headers): Promise<Response> => {
          try { return await inner(input, { ...init, headers, redirect: "error" }); }
          catch (error) {
            const cause = error !== null && typeof error === "object" ? ownField(error, "cause") : undefined;
            const detail = cause !== null && typeof cause === "object" ? ownField(cause, "message") : undefined;
            return fail(typeof detail === "string" && regExpTest(/redirect/i, detail)
              ? "Future AGI platform redirected the request; redirects are refused" : unserved());
          }
        };
        const withAssertion = async (): Promise<Response> => {
          const headers = bare(init.headers);
          headers.set("authorization", `Bearer ${await exchange()}`);
          return send(headers);
        };
        let response: Response | undefined;
        if (platformKeyPairAllowed(input, method, faOrigin)) {
          // (ii) The key pair straight to the deploy route, with no Authorization header.
          response = await send(withKeyPair(input, method, bare(init.headers)));
          // (i) On a 401 the request is sent once more through the exchange. A create (POST with the bundle) may repeat
          // too: the gateway answers 401 before it forwards anything, so nothing was created. The body is a string.
          if (response.status === 401) { void response.body?.cancel().catch(() => undefined); response = undefined; }
        }
        if (response === undefined) {
          response = await withAssertion();
          if (response.status === 401) {
            // One fresh exchange when the gateway says the assertion expired (a big upload can outlast it); else one line.
            const codes = await refusalCodes(response);
            if (!codes.has("omega_assertion_rejected") && !codes.has("expired_assertion")) return fail(PLATFORM_REJECTED);
            response = await withAssertion();
            if (response.status === 401) { void response.body?.cancel().catch(() => undefined); return fail(PLATFORM_REJECTED); }
          }
        }
        const collection = regExpReplace(target.pathname, /\/+$/, "").endsWith(PLATFORM_DEPLOYMENTS_ROUTE);
        if (collection && (response.status === 404 || response.status === 405)) {
          void response.body?.cancel().catch(() => undefined);
          return fail(unserved());
        }
        if (response.status === 403) {
          // Read once, bounded, for its code only; every 403 is one fixed line with the platform advice, never its body.
          const codes = await refusalCodes(response);
          if (codes.has("omega_scope_mismatch")) return fail(PLATFORM_SCOPE_MISMATCH);
          return fail(method === "POST" && collection ? PLATFORM_NOT_ADMIN : PLATFORM_GATEWAY_FORBIDDEN);
        }
        if (response.status === 429 || response.status === 503) {
          // One fixed line, no body and no automatic retry.
          const after = response.headers.get("retry-after");
          void response.body?.cancel().catch(() => undefined);
          if (response.status === 503) return fail(PLATFORM_GATEWAY_UNAVAILABLE);
          return fail(after !== null && regExpTest(/^\d{1,6}$/u, after)
            ? `Future AGI is rate-limiting deploy requests; retry after ${Number(after)} s.`
            : "Future AGI is rate-limiting deploy requests; retry later.");
        }
        return response;
      }
    }
  };
}

/** The two-line key file: the personal API key, then the secret key. Nothing from it appears in a message. */
function readKeyPair(file: string | undefined): { readonly api: string; readonly secret: string } {
  if (file === undefined) throw new PlatformUsageError("--platform needs --token-file <path>: two lines, the Future AGI API key and then its secret key.");
  const content = readKeyFile(file);
  const lines = regExpReplace(content, /(?:\r?\n)+$/, "").split(/\r?\n/u).map((line) => regExpReplace(line, /^[ \t]+|[ \t]+$/g, ""));
  if (lines.length !== 2 || lines.some((line) => line === "" || line.length > 512 || regExpTest(/[^\x21-\x7e]/, line))) {
    throw new PlatformUsageError(`--token-file ${file} must hold two lines: the Future AGI API key, then its secret key.`);
  }
  return { api: lines[0]!, secret: lines[1]! };
}

/**
 * The key file's text: opened without following a symlink (and without blocking on a FIFO), then the descriptor must be
 * a regular file of at most 64 KiB, and the read stops one byte past that even if the file grows. Each refusal says
 * which; none shows the file's contents.
 */
function readKeyFile(file: string): string {
  // A usage error (exit 2) like a malformed file: the key file is what the user names, and nothing has been sent yet.
  const refusal = (why: string) => new PlatformUsageError(`Could not read --token-file ${file}: ${why}. Pass the file that holds the Future AGI API key and secret key.`);
  const tooLarge = `larger than ${PLATFORM_KEY_FILE_MAX_BYTES / 1024} KiB`;
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    const code = error !== null && typeof error === "object" ? ownField(error as NodeJS.ErrnoException, "code") : undefined;
    throw refusal(code === "ENOENT" ? "file not found" : code === "ELOOP" || code === "EMLINK" ? "not a regular file (a symlink is refused)" : "not readable");
  }
  let why: string | undefined;
  const buffer = Buffer.alloc(PLATFORM_KEY_FILE_MAX_BYTES + 1);
  let length = 0;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) why = "not a regular file";
    else if (opened.size > PLATFORM_KEY_FILE_MAX_BYTES) why = tooLarge;
    else {
      while (length < buffer.length) {
        const count = readSync(fd, buffer, length, buffer.length - length, null);
        if (count === 0) break;
        length += count;
      }
      if (length > PLATFORM_KEY_FILE_MAX_BYTES) why = tooLarge;
    }
  } catch { why = "not readable"; }
  finally { closeSync(fd); }
  if (why !== undefined) throw refusal(why);
  return buffer.toString("utf8", 0, length);
}

/** The answer's text, read up to the bound; undefined when it is longer. */
async function boundedText(response: Response): Promise<string | undefined> {
  if (response.body === null) return "";
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > PLATFORM_EXCHANGE_MAX_BYTES) { void reader.cancel().catch(() => undefined); return undefined; }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch { return ""; }
  return text + decoder.decode();
}

/**
 * The assertion in the exchange's exact answer shape, else undefined: {"accessToken", "tokenType", "expiresIn"} and no
 * other field; accessToken a prefixed, bounded string without whitespace; tokenType "Bearer" and expiresIn a positive
 * number when present. Nothing from an answer that fails is printed.
 */
function assertionFrom(text: string): string | undefined {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((key) => key !== PLATFORM_EXCHANGE_FIELD && key !== "tokenType" && key !== "expiresIn")) return undefined;
  const tokenType = Object.hasOwn(value, "tokenType") ? ownField(value, "tokenType") : undefined;
  if (Object.hasOwn(value, "tokenType") && tokenType !== "Bearer") return undefined;
  const expiresIn = Object.hasOwn(value, "expiresIn") ? ownField(value, "expiresIn") : undefined;
  if (Object.hasOwn(value, "expiresIn") && !(typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0)) return undefined;
  const assertion = Object.hasOwn(value, PLATFORM_EXCHANGE_FIELD) ? ownField(value, PLATFORM_EXCHANGE_FIELD) : undefined;
  if (typeof assertion !== "string" || assertion.length > PLATFORM_ASSERTION_MAX_LENGTH || !assertion.startsWith(PLATFORM_ASSERTION_PREFIX)) return undefined;
  return regExpTest(/^[A-Za-z0-9._~+/=-]+$/, assertion.slice(PLATFORM_ASSERTION_PREFIX.length)) && assertion.length > PLATFORM_ASSERTION_PREFIX.length ? assertion : undefined;
}

/**
 * The one fixed line for a refused exchange; the body is never printed and no request is retried. A 403 names its FA
 * error code. This repository has no reader of FA error bodies, so their shape is not pinned here: a known code counts
 * when it is the exact value of a string anywhere in the bounded JSON body, and anything else maps on the status alone.
 */
async function exchangeRefusal(response: Response): Promise<string> {
  const status = response.status;
  if (status === 403) {
    const codes = await refusalCodes(response);
    for (const [code, line] of EXCHANGE_REFUSALS) if (codes.has(code)) return line;
    return "Future AGI session exchange refused (HTTP 403)";
  }
  void response.body?.cancel().catch(() => undefined);
  if (status === 503) return "Future AGI deploy delegation is unavailable right now; try again later.";
  if (status === 429) {
    const after = response.headers.get("retry-after");
    return after !== null && regExpTest(/^\d{1,6}$/u, after)
      ? `Future AGI is rate-limiting key exchanges; retry after ${Number(after)} s.`
      : "Future AGI is rate-limiting key exchanges; retry later.";
  }
  return `Future AGI session exchange refused (HTTP ${status})`;
}

/** Every string in a parsed JSON value, a few levels deep (the body is already bounded to 16 KiB). */
function collectStrings(value: unknown, into: Set<string>, depth: number): void {
  if (typeof value === "string") { into.add(value); return; }
  if (value === null || typeof value !== "object" || depth > 4) return;
  for (const key of Object.keys(value)) collectStrings(ownField(value, key), into, depth + 1);
}

/** The strings of a refusal body read up to 16 KiB (FA codes such as omega_scope_mismatch are matched exactly, never printed). */
function codesIn(text: string | undefined): Set<string> {
  const codes = new Set<string>();
  let parsed: unknown;
  try { parsed = text === undefined ? undefined : JSON.parse(text); } catch { parsed = undefined; }
  collectStrings(parsed, codes, 0);
  return codes;
}
async function refusalCodes(response: Response): Promise<Set<string>> {
  return codesIn(await boundedText(response));
}

const KEY_HEADERS = [PLATFORM_API_KEY_HEADER, PLATFORM_SECRET_KEY_HEADER, PLATFORM_ORG_HEADER, PLATFORM_WORKSPACE_HEADER];
const DEPLOY_ROUTE_PREFIX = `${PLATFORM_DEPLOY_PATH}${PLATFORM_DEPLOYMENTS_ROUTE}`;

/**
 * Whether a request may carry the key pair: the one check every platform request passes. Only to the normalised FA
 * origin, and only the exchange POST or a path under /omega/api/workspace/deployments (that exact segment, so
 * /omega/api/workspace/deploymentsX does not count). It reads the final request URL as fetch parses it (origin: scheme,
 * lowercased host, effective port) and compares parsed path segments, never a string prefix. The path as written must
 * already be that parsed path, so a URL the parser would collapse onto a guarded route ("/x/../omega/...") does not count,
 * and no segment may be empty, "." or "..", or hold an encoded dot, slash, backslash or percent.
 */
export function platformKeyPairAllowed(url: string, method: string, faOrigin: string): boolean {
  let target: URL;
  try { target = new URL(url); } catch { return false; }
  if (target.origin !== faOrigin || target.username !== "" || target.password !== "") return false;
  const written = regExpReplace(regExpReplace(url, /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*/u, ""), /[?#][\s\S]*$/u, "");
  if (written !== target.pathname || regExpTest(ENCODED_SEPARATOR, target.pathname)) return false;
  if (target.pathname === PLATFORM_EXCHANGE_PATH) return method.toUpperCase() === "POST";
  const segments = target.pathname.split("/"), guarded = DEPLOY_ROUTE_PREFIX.split("/");
  if (segments.some((segment, index) => index > 0 && (segment === "" || segment === "." || segment === ".."))) return false;
  return segments.length >= guarded.length && guarded.every((segment, index) => segments[index] === segment);
}

/** What a platform command's callers use: the placeholder token and the per-request transport, keys registered first. */
export function platformSession(parsed: DeployArgs, io: Pick<DeployCommandIo, "env"> & Partial<Pick<DeployCommandIo, "printError">>, output: DeployOutputRedactor = createDeployOutputRedactor()): { readonly token: string; readonly fetch: PlatformFetch; readonly statusCommand: (name: string) => string } | undefined {
  if (ownField(parsed, "platform") !== true) return undefined;
  const resolved = resolvePlatformDeploy(io.env, {
    controlPlane: ownField(parsed, "controlPlane"), tokenFile: ownField(parsed, "tokenFile"), org: ownField(parsed, "org"), workspace: ownField(parsed, "workspace")
  });
  failures.delete(output);
  const printError = ownField(io, "printError");
  // Name where the key pair file came from when it was not --token-file: the --platform fallback, or a saved target or
  // profile that selected a futureagi.com control plane itself.
  const connection: unknown = ownField(parsed as object, "connectionSource");
  const targetName = ownField(parsed, "targetName");
  const source = ownField(parsed, "platformKeySource") ??
    (connection === "profile" ? "the active profile" : connection === "target" ? (targetName === undefined ? "the default saved target" : `saved target ${targetName}`) : undefined);
  if (source !== undefined) printError?.call(io, `Using the Future AGI key pair from ${source}.`);
  resolved.credential.prepare((secret) => output.remember(secret), {
    notice: (line) => { printError?.call(io, line); },
    failed: (line) => { if (line === undefined) failures.delete(output); else failures.set(output, line); }
  });
  return { token: PLATFORM_PLACEHOLDER_TOKEN, fetch: resolved.credential.fetch(), statusCommand: (name) => `omega deploy status --platform --token-file <your key file> --name '${name}'` };
}

const PLATFORM_ACTIONS = new Set(["deploy", "list", "status", "logs", "revisions", "rollback", "teardown"]); // not rotate-token: a platform deploy saves no access token
const PLATFORM_CONFLICTS = ["--control-plane", "--local-docker", "--region"];

/**
 * Before any other check: `--platform` with another target, or on a verb the platform port does not carry, is a usage error. A
 * futureagi.com --control-plane is the platform too, so it passes the same checks (--local-docker and --region refused).
 */
export function platformPrescan(args: readonly string[]): void {
  const first = args[0];
  const action = first !== undefined && ACTIONS.has(first) ? first : "deploy";
  if (args.includes("--platform")) {
    for (const arg of args) {
      const name = arg.split("=", 1)[0] ?? arg;
      if (PLATFORM_CONFLICTS.includes(name)) throw new PlatformUsageError(`--platform is the Future AGI platform; it cannot be combined with ${name}. Drop one of them.`);
    }
    if (!PLATFORM_ACTIONS.has(action)) throw new PlatformUsageError(`--platform supports omega deploy and deploy list, status, logs, revisions, rollback and teardown; omega deploy ${action} does not use the Future AGI platform yet.`);
    return;
  }
  const host = adoptedPlatformHost(args);
  if (host === undefined) return;
  for (const arg of args) {
    const name = arg.split("=", 1)[0] ?? arg;
    if (name !== "--control-plane" && PLATFORM_CONFLICTS.includes(name)) throw new PlatformUsageError(`${host} is the Future AGI platform; it cannot be combined with ${name}. Drop one of them.`);
  }
  if (!PLATFORM_ACTIONS.has(action)) throw new PlatformUsageError(`${host} is the Future AGI platform; omega deploy ${action} does not use it yet (create, list, status, logs, revisions, rollback and teardown do: --platform).`);
}

/** The futureagi.com host a `--control-plane <url>` (or `--control-plane=<url>`) argument names, if any. */
function adoptedPlatformHost(args: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const value = arg === "--control-plane" ? args[index + 1] : arg.startsWith("--control-plane=") ? regExpReplace(arg, /^--control-plane=/u, "") : undefined;
    const host = value === undefined ? undefined : futureAgiPlatformHost(value);
    if (host !== undefined) return host;
  }
  return undefined;
}

type Draft = { -readonly [K in keyof DeployArgs]: DeployArgs[K] };
/** After the flags are read: --platform becomes a control-plane target at the platform base, with a saved --target's key file. */
export function platformPreflight(draft: Draft, env: NodeJS.ProcessEnv, cwd: string): void {
  if (ownField(draft, "platform") !== true) return;
  const targetName = ownField(draft, "targetName");
  if (ownField(draft, "tokenFile") === undefined && targetName !== undefined) {
    const scratch = { ...draft, controlPlane: undefined, tokenFile: undefined } as Draft;
    applyDeployTarget(scratch as never, new Set(), cwd, env);
    if (scratch.tokenFile !== undefined) { setOwn(draft, "tokenFile", scratch.tokenFile); setOwn(draft, "platformKeySource", `saved target ${targetName}`); }
  }
  setOwn(draft, "targetName", undefined);
  setOwn(draft, "target", "control-plane");
  setOwn(draft, "controlPlane", regExpReplace(resolvePlatformDeploy(env, { org: ownField(draft, "org"), workspace: ownField(draft, "workspace") }).controlPlane.href, /\/+$/, ""));
}

/**
 * At the old refusal site: a futureagi.com control plane is the platform too; --org and --workspace need it. It is
 * accepted only on the FA origin: no OMEGA_PLATFORM_FA_URL gives the not-configured line, another origin the origin
 * line (both exit 1, before the key file is checked and before any request).
 */
export function platformAdopt(draft: Draft, action: string, env: NodeJS.ProcessEnv): void {
  const control = ownField(draft, "controlPlane");
  if (ownField(draft, "platform") !== true && control !== undefined && futureAgiPlatformHost(control) !== undefined) {
    if (!PLATFORM_ACTIONS.has(action)) throw new PlatformUsageError(`${futureAgiPlatformHost(control)} is the Future AGI platform; omega deploy ${action} does not use it yet (create, list, status, logs, revisions, rollback and teardown do: --platform).`);
    const base = regExpReplace(withDeployPath(controlPlaneBase(control)).href, /\/+$/, "");
    resolvePlatformDeploy(env, { controlPlane: base, org: ownField(draft, "org"), workspace: ownField(draft, "workspace") });
    setOwn(draft, "platform", true);
    setOwn(draft, "controlPlane", base);
  }
  if (ownField(draft, "platform") !== true && (ownField(draft, "org") !== undefined || ownField(draft, "workspace") !== undefined)) {
    throw new PlatformUsageError("--org and --workspace are for --platform.");
  }
}

/** The key pair file is required; its contents are read (and refused when malformed) before the first request. */
export function requirePlatformKeys(draft: Draft): void {
  if (ownField(draft, "tokenFile") === undefined) readKeyPair(undefined);
}
