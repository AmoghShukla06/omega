import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPublicIpAddress, normalizeUrlHostname } from "./ip-address-policy.js";

/** Cloud metadata and loopback hostnames refused before DNS resolution. */
const BLOCKED_HOSTNAMES: ReadonlySet<string> = new Set([
  "localhost",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal"
]);
/** The most redirects a public URL fetch follows, each hop checked again. */
export const PUBLIC_URL_MAX_REDIRECTS = 5;

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

export class PublicUrlRefusedError extends Error {
  override readonly name = "PublicUrlRefusedError";
  readonly reason: "scheme" | "host" | "address" | "dns" | "redirect";
  constructor(reason: "scheme" | "host" | "address" | "dns" | "redirect", message: string) {
    super(message);
    this.reason = reason;
  }
}

/** True when a parsed URL's hostname is a loopback, cloud-metadata, or non-public literal IP. */
export function isNonPublicHostname(hostname: string): boolean {
  const host = normalizeUrlHostname(hostname);
  if (host.length === 0) return true;
  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost")) return true;
  const family = isIP(host);
  if (family === 4 || family === 6) return !isPublicIpAddress(host);
  return false;
}

/** Validate scheme and literal host synchronously; throws PublicUrlRefusedError on refusal. */
export function assertPublicHttpUrlSync(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PublicUrlRefusedError("scheme", "URL is malformed.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new PublicUrlRefusedError("scheme", `Unsupported URL scheme: ${parsed.protocol}`);
  }
  const host = normalizeUrlHostname(parsed.hostname);
  if (host.length === 0 || BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost")) {
    throw new PublicUrlRefusedError("host", `Refused non-public or metadata host: ${host || "(empty)"}`);
  }
  const family = isIP(host);
  if (family === 4 || family === 6) {
    if (!isPublicIpAddress(host)) {
      throw new PublicUrlRefusedError("address", `Refused non-public IP address: ${host}`);
    }
  }
  return parsed;
}

/**
 * Validate scheme, literal IP/metadata host, and (when `resolveDns` is true and host is a domain name)
 * verify every resolved DNS A/AAAA address is public (prevents DNS rebinding / mixed-record SSRF).
 */
export async function assertPublicHttpUrl(
  rawUrl: string,
  options: { readonly resolveDns: boolean; readonly resolver?: (hostname: string) => Promise<readonly { readonly address: string }[]> }
): Promise<URL> {
  const parsed = assertPublicHttpUrlSync(rawUrl);
  const host = normalizeUrlHostname(parsed.hostname);
  if (!options.resolveDns || isIP(host) !== 0) return parsed;
  const resolve = options.resolver ?? ((name: string) => dnsLookup(name, { all: true, verbatim: true }));
  let records: readonly { readonly address: string }[];
  try {
    records = await resolve(host);
  } catch {
    throw new PublicUrlRefusedError("dns", `DNS resolution failed for host: ${host}`);
  }
  if (records.length === 0) {
    throw new PublicUrlRefusedError("dns", `DNS returned no addresses for host: ${host}`);
  }
  for (const record of records) {
    if (!isPublicIpAddress(record.address)) {
      throw new PublicUrlRefusedError("address", `Host ${host} resolved to non-public IP address: ${record.address}`);
    }
  }
  return parsed;
}

/** Return the next redirect target URL string when status is a 3xx redirect with Location, else undefined. */
export function redirectTargetOf(
  status: number,
  headers: { get(name: string): string | null },
  current: URL
): string | undefined {
  if (!REDIRECT_STATUSES.has(status)) return undefined;
  const location = headers.get("location");
  if (location === null || location.trim().length === 0) return undefined;
  try {
    return new URL(location, current).href;
  } catch {
    throw new PublicUrlRefusedError("redirect", "Redirect Location header is not a valid URL.");
  }
}

/**
 * Whether a request to `first` may go on to `to`: one that started at a public address does not end at a private one.
 * Addresses and known local names count.
 */
export function staysPublic(to: URL, first: URL): boolean {
  return isNonPublicHostname(first.hostname) || !isNonPublicHostname(to.hostname);
}
