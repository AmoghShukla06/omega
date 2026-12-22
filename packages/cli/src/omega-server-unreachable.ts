/**
 * WHEN THE OMEGA SERVER IS NOT THERE, SAY SO BY NAME (GATE-CT-006).
 *
 * `omega realtime start --server http://127.0.0.1:8787 --json` with nothing listening exited 1 and
 * printed two words: `fetch failed`. That is Node's own wording for any transport error, and it
 * names nothing an operator can act on — not the server, not the port, not whether the request was
 * sent, not what to do next. Every command in this CLI that talks to a server went through the same
 * unguarded `fetch`, so every one of them could produce it.
 *
 * This module turns that into the shape the rest of the CLI already uses for a missing prerequisite:
 * what failed, why, whether anything happened, and the next step. It is deliberately pure and
 * separate from `omega-server-client.ts`, which is already long and is about protocol, not diagnosis.
 *
 * It never guesses. The cause is read from the error's own `code` when Node supplies one, the port
 * comes from the URL (or from the scheme's default, said out loud), and the remedy is the truthful
 * one for this build: the Omega runtime server these commands call is NOT in the public CLI (its `omega
 * serve` serves a Studio project, another API), so an operator with no server cannot be told to start one.
 */
import { AsyncLocalStorage } from "node:async_hooks";
/** A transport failure never reached the application, so no request was processed. */
const NOT_SENT = "The request was never sent, so nothing on the server changed.";

/** What the CLI can honestly tell someone who has no server running. */
const REMEDY =
  "Start an Omega runtime server (the hosted one is part of the hosted Future AGI product, not included in the open-source packages; this CLI's `omega serve` serves a Studio project, not this API), " +
  "or pass --server <url> pointing at a running Omega server.";

/** Node attaches the OS-level reason to `error.cause.code`; these are the ones worth naming. */
const CAUSE_BY_CODE: Readonly<Record<string, string>> = {
  ECONNREFUSED: "nothing is listening there (connection refused)",
  ENOTFOUND: "the host name does not resolve",
  EAI_AGAIN: "the host name could not be resolved right now (DNS is failing)",
  ETIMEDOUT: "the connection timed out",
  ECONNRESET: "the connection was reset before a reply arrived",
  EHOSTUNREACH: "the host is unreachable from this machine",
  ENETUNREACH: "the network is unreachable from this machine",
  EPIPE: "the connection closed while the request was being written",
  CERT_HAS_EXPIRED: "the server's TLS certificate has expired",
  DEPTH_ZERO_SELF_SIGNED_CERT: "the server's TLS certificate is self-signed and not trusted",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "the server's TLS certificate could not be verified"
};

/** The `code` Node put on the error or its cause chain, if any. */
function transportCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && code.length > 0) {
      return code;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/** `http://127.0.0.1:8787` → `127.0.0.1:8787`, saying the scheme default out loud when implicit. */
function describeEndpoint(serverUrl: string): { readonly host: string; readonly port: string } {
  try {
    const url = new URL(serverUrl);
    const implicit = url.protocol === "https:" ? "443" : "80";
    return {
      host: url.hostname,
      port: url.port.length > 0 ? url.port : `${implicit} (the ${url.protocol.replace(":", "")} default)`
    };
  } catch {
    return { host: serverUrl, port: "unknown" };
  }
}

/**
 * Is this a transport failure — the server was never reached — rather than a reply we did not like?
 * An HTTP error carries a status and is already reported by the response path; only a throw from
 * `fetch` itself lands here.
 */
export function isOmegaServerTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return transportCode(error) !== undefined || /fetch failed|network|socket hang up/iu.test(error.message);
}

/**
 * The message an operator can act on: which server, which port, why, what did NOT happen, what next.
 */
export function omegaServerUnreachableMessage(input: {
  readonly serverUrl: string;
  readonly method: string;
  readonly pathname: string;
  readonly error: unknown;
}): string {
  const { host, port } = describeEndpoint(input.serverUrl);
  const code = transportCode(input.error);
  const why = (code !== undefined ? CAUSE_BY_CODE[code] : undefined)
    ?? (code !== undefined ? `the connection failed (${code})` : "the connection failed");
  return (
    `Omega server at ${input.serverUrl} is unreachable: ${why}. ` +
    `Host ${host}, port ${port}. ` +
    `${input.method} ${input.pathname} ${code !== undefined && LOST_AFTER_SENDING.has(code) ? MAY_HAVE_RUN : `did not run. ${NOT_SENT}`} ${REMEDY}`
  );
}

/**
 * Run one request against the Omega server, replacing a bare transport throw with the message above.
 *
 * A reply of ANY status is returned untouched: an HTTP error is the server talking, and the response
 * path already reports it with its status and body. Only the case where there was no server to talk
 * to is rewritten here.
 */
export async function fetchOmegaServerOrExplain(
  fetchImpl: typeof fetch,
  serverUrl: string,
  pathname: string,
  init: RequestInit & { readonly method: string }
): Promise<Response> {
  try {
    const signal = omegaServerSignal();
    return await fetchImpl(`${serverUrl}${pathname}`, signal === undefined ? init : { ...init, signal });
  } catch (error) {
    if (!isOmegaServerTransportError(error)) {
      throw error;
    }
    throw new Error(
      omegaServerUnreachableMessage({ serverUrl, method: init.method, pathname, error }),
      { cause: error }
    );
  }
}

/** Codes of a connection that was open and then ended without a reply. The request may have been sent, and acted on. */
const LOST_AFTER_SENDING: ReadonlySet<string> = new Set([
  "ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"
]);
const MAY_HAVE_RUN = "may or may not have run: the connection ended before a reply arrived. Look on the server before you send it again.";

const serverSignal = new AsyncLocalStorage<AbortSignal>();

/** Stops every Omega server request that `run` makes when `signal` aborts; a request made after that is not sent. */
export function withOmegaServerSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return serverSignal.run(signal, run);
}

/** The signal the calling code's server requests run under, if any. */
export function omegaServerSignal(): AbortSignal | undefined {
  return serverSignal.getStore();
}

/** Runs `run` and stops its Omega server requests after `limitMs`, so a server that takes a request and never answers cannot hold it. */
export async function withOmegaServerLimit<T>(limitMs: number, run: () => Promise<T>): Promise<T> {
  const limit = new AbortController();
  const timer = setTimeout(() => {
    limit.abort(new Error(`The Omega server did not answer within ${limitMs / 1000} s.`));
  }, Math.min(limitMs, 2_147_483_647));
  try {
    return await withOmegaServerSignal(limit.signal, run);
  } finally {
    clearTimeout(timer);
  }
}
