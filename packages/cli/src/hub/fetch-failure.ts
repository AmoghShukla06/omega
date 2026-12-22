/**
 * Why a request never got an answer, in words a user can act on, and the Hub source that works with
 * nothing but this CLI. Node's fetch says only "fetch failed"; the reason (DNS, a refused or reset
 * connection, a timeout, TLS) sits in `error.cause`, sometimes inside an AggregateError when several
 * addresses were tried.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TLS_CODE = /^(?:CERT_|ERR_TLS_|ERR_SSL_|UNABLE_TO_|SELF_SIGNED_|DEPTH_ZERO_)/;

interface Coded {
  readonly code?: unknown;
  readonly name?: unknown;
  readonly cause?: unknown;
  readonly errors?: unknown;
}

/** The innermost error code (ENOTFOUND, ECONNREFUSED, CERT_HAS_EXPIRED, ...), or undefined. */
export function failureCode(error: unknown, depth = 0): string | undefined {
  if (depth > 5 || typeof error !== "object" || error === null) return undefined;
  const coded = error as Coded;
  const inner = failureCode(coded.cause, depth + 1);
  if (inner !== undefined) return inner;
  if (Array.isArray(coded.errors)) {
    for (const item of coded.errors) {
      const code = failureCode(item, depth + 1);
      if (code !== undefined) return code;
    }
  }
  if (typeof coded.code === "string" && coded.code.length > 0) return coded.code;
  if (coded.name === "TimeoutError" || coded.name === "AbortError") return coded.name;
  return undefined;
}

/** The name a failed DNS lookup was for, which Node puts on the innermost error. A redirect or a proxy can make it another one than the URL's. */
function lookedUpName(error: unknown, depth = 0): string | undefined {
  if (depth > 5 || typeof error !== "object" || error === null) return undefined;
  const { hostname, cause } = error as { readonly hostname?: unknown; readonly cause?: unknown };
  return typeof hostname === "string" && hostname.length > 0 ? hostname : lookedUpName(cause, depth + 1);
}

/** "the DNS lookup for <host> failed (ENOTFOUND)", "<host> refused the connection (ECONNREFUSED)", ... */
export function describeFetchFailure(error: unknown, url: string): string {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // keep the text as given
  }
  const code = failureCode(error);
  if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_NONAME") return `the DNS lookup for ${lookedUpName(error) ?? host} failed (${code})`;
  if (code === "ECONNREFUSED") return `${host} refused the connection (${code})`;
  if (code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET") return `the connection to ${host} was reset (${code})`;
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT" || code === "UND_ERR_BODY_TIMEOUT" || code === "TimeoutError" || code === "AbortError") return `the connection to ${host} timed out (${code})`;
  if (code === "ENETUNREACH" || code === "EHOSTUNREACH") return `${host} is not reachable from this network (${code})`;
  if (code !== undefined && TLS_CODE.test(code)) return `the TLS handshake with ${host} failed (${code}); a proxy or firewall may be intercepting HTTPS`;
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error && error.cause instanceof Error && error.cause.message !== message ? `: ${error.cause.message}` : "";
  return `${message}${cause}${code !== undefined ? ` (${code})` : ""}`;
}

/** Whether a failed request ended in the TLS handshake: an untrusted or wrong certificate, or no TLS at the other end. */
export function isTlsFailure(error: unknown): boolean {
  const code = failureCode(error);
  return code !== undefined && TLS_CODE.test(code);
}

/** The public repository, written as a URL; the github: source is built from its path. */
const PUBLIC_REPOSITORY = "https://github.com/future-agi/omega";

const CLI_NAMES = new Set(["@omega/cli", "@future-agi/omega"]);

/** This CLI's release version from its own package.json (workspace build or bundle), or undefined. */
export function ownReleaseVersion(from: string = import.meta.url): string | undefined {
  let dir = path.dirname(fileURLToPath(from));
  for (let level = 0; level < 4; level += 1) {
    try {
      const parsed = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (typeof parsed.name === "string" && CLI_NAMES.has(parsed.name)) {
        return typeof parsed.version === "string" && /^\d+\.\d+\.\d+$/.test(parsed.version) && parsed.version !== "0.0.0" ? parsed.version : undefined;
      }
    } catch {
      // no package.json here; look one folder up
    }
    dir = path.dirname(dir);
  }
  return undefined;
}

/** The public Hub source matching this release (its tag), or main for a development build. */
export function githubHubSource(version: string | null = ownReleaseVersion() ?? null): string {
  return `github:${new URL(PUBLIC_REPOSITORY).pathname.slice(1)}@${version === null ? "main" : `v${version}`}`;
}
