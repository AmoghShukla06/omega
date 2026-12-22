/**
 * @module egress-guard
 *
 * Fail-closed egress allowlist validation shared across all hosted sandbox backends
 * (`omega`, `docker`, `e2b`, `daytona`, `modal`). Unconditionally refuses cloud instance
 * metadata endpoints (IPv4 IMDS, IPv6 `fd00:ec2::254`, `fe80::a9fe:a9fe`, hex/dotted
 * IPv4-mapped/translated/compatible/NAT64/6to4 encodings, CIDRs covering metadata, and
 * cloud metadata hostnames) so no backend configuration can accidentally expose host/cloud
 * credentials.
 */
import { isIP } from "node:net";
import { HostedSandboxError } from "./errors.js";

export const HOSTED_CLOUD_METADATA_HOSTNAMES: ReadonlySet<string> = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
  "metadata.azure.internal",
  "metadata.tencentyun.com",
  "metadata.packet.net"
]);

function stripPortAndBrackets(raw: string): { readonly host: string; readonly hadInvalidPort: boolean } {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const close = trimmed.indexOf("]");
    if (close < 0) return { host: trimmed, hadInvalidPort: true };
    const inner = trimmed.slice(1, close);
    const rest = trimmed.slice(close + 1);
    if (rest.length === 0) return { host: inner, hadInvalidPort: false };
    if (/^:\d{1,5}$/u.test(rest)) return { host: inner, hadInvalidPort: false };
    return { host: inner, hadInvalidPort: true };
  }
  // Single colon with trailing digits is host:port (IPv6 literals always have >= 2 colons).
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon >= 0 && firstColon === lastColon) {
    const portPart = trimmed.slice(firstColon + 1);
    if (/^\d{1,5}$/u.test(portPart)) {
      return { host: trimmed.slice(0, firstColon), hadInvalidPort: false };
    }
    return { host: trimmed, hadInvalidPort: true };
  }
  return { host: trimmed, hadInvalidPort: false };
}

function normalizeHost(raw: string): string {
  const { host } = stripPortAndBrackets(raw);
  return host.replace(/\.+$/u, "").toLowerCase();
}

function stripZoneId(text: string): string {
  const pct = text.indexOf("%");
  return pct >= 0 ? text.slice(0, pct) : text;
}

function parseIPv4(text: string): readonly [number, number, number, number] | undefined {
  const parts = text.split(".");
  if (parts.length !== 4) return undefined;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/u.test(part)) return undefined;
    const n = Number(part);
    if (n > 255) return undefined;
    out.push(n);
  }
  return [out[0]!, out[1]!, out[2]!, out[3]!];
}

/**
 * Parse canonical AND non-canonical IPv4 literals (octal `0251.0376.0251.0376`,
 * single 32-bit decimal `2852039166`, hex `0xa9fea9fe`, 2-/3-part shorthand `169.254.43518`).
 */
function parseIPv4Lenient(text: string): readonly [number, number, number, number] | undefined {
  const strict = parseIPv4(text);
  if (strict !== undefined) return strict;
  if (text.length === 0 || text.includes(":") || text.includes("/")) return undefined;
  // Explicit inet_aton parser for 1..4 numeric parts (decimal, 0x hex, 0 octal)
  const parts = text.split(".");
  if (parts.length >= 1 && parts.length <= 4 && parts.every((p) => /^(?:0[xX][0-9a-fA-F]+|0[0-7]*|[1-9][0-9]*)$/u.test(p))) {
    const nums: number[] = [];
    for (const part of parts) {
      let val: number;
      if (/^0[xX]/u.test(part)) val = Number.parseInt(part.slice(2), 16);
      else if (part.length > 1 && part.startsWith("0")) val = Number.parseInt(part, 8);
      else val = Number.parseInt(part, 10);
      if (!Number.isSafeInteger(val) || val < 0) return undefined;
      nums.push(val);
    }
    let ip32 = 0;
    if (nums.length === 1) {
      if (nums[0]! > 0xffffffff) return undefined;
      ip32 = nums[0]!;
    } else if (nums.length === 2) {
      if (nums[0]! > 0xff || nums[1]! > 0xffffff) return undefined;
      ip32 = ((nums[0]! << 24) >>> 0) | nums[1]!;
    } else if (nums.length === 3) {
      if (nums[0]! > 0xff || nums[1]! > 0xff || nums[2]! > 0xffff) return undefined;
      ip32 = ((nums[0]! << 24) >>> 0) | (nums[1]! << 16) | nums[2]!;
    } else {
      if (nums.some((n) => n > 0xff)) return undefined;
      ip32 = ((nums[0]! << 24) >>> 0) | (nums[1]! << 16) | (nums[2]! << 8) | nums[3]!;
    }
    return [(ip32 >>> 24) & 0xff, (ip32 >>> 16) & 0xff, (ip32 >>> 8) & 0xff, ip32 & 0xff];
  }
  // Belt-and-suspenders fallback via WHATWG URL host canonicalization
  try {
    const url = new URL(`http://${text}/`);
    return parseIPv4(url.hostname);
  } catch {
    return undefined;
  }
}

function parseIPv6(text: string): readonly number[] | undefined {
  const lower = stripZoneId(text.toLowerCase());
  if (isIP(lower) !== 6) return undefined;
  let head = lower;
  let tail: readonly [number, number, number, number] | undefined;
  const dot = lower.lastIndexOf(".");
  if (dot >= 0) {
    const colon = lower.lastIndexOf(":");
    tail = parseIPv4(lower.slice(colon + 1));
    if (tail === undefined) return undefined;
    head = `${lower.slice(0, colon + 1)}0:0`;
  }
  const halves = head.split("::");
  if (halves.length > 2) return undefined;
  const side = (s: string): number[] => (s === "" ? [] : s.split(":").map((g) => Number.parseInt(g, 16)));
  const left = side(halves[0]!);
  const right = halves.length === 2 ? side(halves[1]!) : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const words = [...left, ...new Array<number>(halves.length === 2 ? missing : 0).fill(0), ...right];
  if (words.length !== 8 || words.some((w) => Number.isNaN(w) || w < 0 || w > 0xffff)) return undefined;
  const bytes = words.flatMap((w) => [w >> 8, w & 0xff]);
  if (tail !== undefined) bytes.splice(12, 4, tail[0], tail[1], tail[2], tail[3]);
  return bytes;
}

function extractEmbeddedIPv4(v6: readonly number[]): readonly [number, number, number, number] | undefined {
  if (v6.slice(0, 10).every((b) => b === 0) && v6[10] === 0xff && v6[11] === 0xff) {
    return [v6[12]!, v6[13]!, v6[14]!, v6[15]!];
  }
  if (v6.slice(0, 8).every((b) => b === 0) && v6[8] === 0xff && v6[9] === 0xff && v6[10] === 0 && v6[11] === 0) {
    return [v6[12]!, v6[13]!, v6[14]!, v6[15]!];
  }
  if (v6[0] === 0x00 && v6[1] === 0x64 && v6[2] === 0xff && v6[3] === 0x9b) {
    return [v6[12]!, v6[13]!, v6[14]!, v6[15]!];
  }
  if (v6[0] === 0x20 && v6[1] === 0x02) {
    return [v6[2]!, v6[3]!, v6[4]!, v6[5]!];
  }
  if (v6.slice(0, 12).every((b) => b === 0) && !(v6[12] === 0 && v6[13] === 0 && v6[14] === 0 && (v6[15] === 0 || v6[15] === 1))) {
    return [v6[12]!, v6[13]!, v6[14]!, v6[15]!];
  }
  return undefined;
}

const RESERVED_INTERNAL_HOSTNAMES: ReadonlySet<string> = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "local",
  "internal",
  "localdomain"
]);

const RESERVED_INTERNAL_SUFFIXES: readonly string[] = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa"
];

function isRestrictedHostName(host: string): boolean {
  if (HOSTED_CLOUD_METADATA_HOSTNAMES.has(host) || RESERVED_INTERNAL_HOSTNAMES.has(host)) return true;
  if (RESERVED_INTERNAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  if (host.startsWith("*.")) {
    const suffix = host.slice(1);
    if (suffix === "." || suffix.includes("*")) return true;
    for (const meta of HOSTED_CLOUD_METADATA_HOSTNAMES) {
      if (meta.endsWith(suffix) && meta.length > suffix.length) return true;
    }
    for (const reserved of RESERVED_INTERNAL_HOSTNAMES) {
      if (reserved.endsWith(suffix) && reserved.length > suffix.length) return true;
    }
    if (RESERVED_INTERNAL_SUFFIXES.some((s) => s === suffix || suffix.endsWith(s))) return true;
  }
  return false;
}

function isRestrictedV4(b: readonly [number, number, number, number]): boolean {
  const [a, b1, c, d] = b;
  return (
    a === 0 || // 0.0.0.0/8 unspecified
    a === 10 || // 10.0.0.0/8 RFC1918
    (a === 100 && b1 >= 64 && b1 <= 127) || // 100.64.0.0/10 CGNAT (incl. Alibaba IMDS)
    a === 127 || // 127.0.0.0/8 loopback
    (a === 168 && b1 === 63 && c === 129 && d === 16) || // Azure WireServer
    (a === 169 && b1 === 254) || // 169.254.0.0/16 link-local & cloud IMDS
    (a === 172 && b1 >= 16 && b1 <= 31) || // 172.16.0.0/12 RFC1918
    (a === 192 && b1 === 0 && c === 0) || // 192.0.0.0/24 IETF protocol assignments
    (a === 192 && b1 === 168) || // 192.168.0.0/16 RFC1918
    (a === 198 && (b1 === 18 || b1 === 19)) || // 198.18.0.0/15 benchmarking
    a >= 224 // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  );
}

function isRestrictedV6(v6: readonly number[]): boolean {
  const b0 = v6[0]!;
  const b1 = v6[1]!;
  // ::/128 unspecified or ::1/128 loopback
  if (v6.slice(0, 15).every((b) => b === 0) && (v6[15] === 0 || v6[15] === 1)) return true;
  // fc00::/7 Unique Local Address (incl. fd00:ec2::254)
  if ((b0 & 0xfe) === 0xfc) return true;
  // fe80::/10 link-local (incl. fe80::a9fe:a9fe)
  if (b0 === 0xfe && (b1 & 0xc0) === 0x80) return true;
  // fec0::/10 deprecated site-local
  if (b0 === 0xfe && (b1 & 0xc0) === 0xc0) return true;
  // ff00::/8 multicast
  if (b0 === 0xff) return true;
  const embedded = extractEmbeddedIPv4(v6);
  if (embedded !== undefined && isRestrictedV4(embedded)) return true;
  return false;
}

function cidrCovers(netBytes: readonly number[], prefix: number, targetBytes: readonly number[]): boolean {
  if (netBytes.length !== targetBytes.length) return false;
  let bits = prefix;
  for (let i = 0; bits > 0; i += 1, bits -= 8) {
    const mask = bits >= 8 ? 0xff : (0xff << (8 - bits)) & 0xff;
    if (((netBytes[i] ?? 0) & mask) !== ((targetBytes[i] ?? 0) & mask)) return false;
  }
  return true;
}

function cidrOverlaps(
  netA: readonly number[],
  prefixA: number,
  netB: readonly number[],
  prefixB: number
): boolean {
  return cidrCovers(netA, Math.min(prefixA, prefixB), netB);
}

const V4_FORBIDDEN_CIDRS: readonly (readonly [readonly [number, number, number, number], number])[] = [
  [[0, 0, 0, 0], 8], // unspecified
  [[10, 0, 0, 0], 8], // RFC1918
  [[100, 64, 0, 0], 10], // CGNAT (incl. Alibaba IMDS)
  [[127, 0, 0, 0], 8], // loopback
  [[168, 63, 129, 16], 32], // Azure WireServer
  [[169, 254, 0, 0], 16], // link-local & IMDS
  [[172, 16, 0, 0], 12], // RFC1918
  [[192, 0, 0, 0], 24], // IETF protocol assignments
  [[192, 168, 0, 0], 16], // RFC1918
  [[198, 18, 0, 0], 15], // benchmarking
  [[224, 0, 0, 0], 4], // multicast
  [[240, 0, 0, 0], 4] // reserved & broadcast
];

const V6_FORBIDDEN_CIDRS: readonly (readonly [readonly number[], number])[] = [
  [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 128], // ::/128
  [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 128], // ::1/128
  [[0xfc, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 7], // fc00::/7 ULA (incl. fd00:ec2::254)
  [[0xfe, 0x80, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 10], // fe80::/10 link-local
  [[0xfe, 0xc0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 10], // fec0::/10 site-local
  [[0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 8], // ff00::/8 multicast
  // IPv4-embedded prefixes mapped onto every forbidden V4 CIDR
  ...V4_FORBIDDEN_CIDRS.flatMap(([v4, p4]): (readonly [readonly number[], number])[] => {
    const [a, b, c, d] = v4;
    return [
      [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, a, b, c, d], 96 + p4], // ::ffff:<v4>
      [[0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 0, 0, a, b, c, d], 96 + p4], // ::ffff:0:<v4>
      [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, a, b, c, d], 96 + p4], // ::<v4>
      [[0x00, 0x64, 0xff, 0x9b, 0, 0, 0, 0, 0, 0, 0, 0, a, b, c, d], 96 + p4], // 64:ff9b::<v4>
      [[0x00, 0x64, 0xff, 0x9b, 0x00, 0x01, 0, 0, 0, 0, 0, 0, a, b, c, d], 96 + p4], // 64:ff9b:1::<v4>
      [[0x20, 0x02, a, b, c, d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 16 + p4] // 2002:<v4>::/48
    ];
  })
];

/** Returns true if an allowlist entry (host, wildcard, IP, or CIDR) targets or overlaps a cloud metadata, loopback, or private/reserved endpoint. */
export function isForbiddenMetadataAllowlistEntry(rawEntry: string): boolean {
  const entry = rawEntry.trim().toLowerCase();
  if (entry.length === 0) return false;
  if (entry === "*" || entry === "*.*" || entry === ".") return true;
  const slash = entry.indexOf("/");
  if (slash >= 0) {
    const net = normalizeHost(entry.slice(0, slash));
    const bitsStr = entry.slice(slash + 1);
    if (!/^\d{1,3}$/u.test(bitsStr)) return true; // malformed CIDR fails closed
    const prefix = Number(bitsStr);
    const v4 = parseIPv4Lenient(net);
    if (v4 !== undefined) {
      if (prefix < 0 || prefix > 32) return true;
      return V4_FORBIDDEN_CIDRS.some(([target, targetPrefix]) => cidrOverlaps(v4, prefix, target, targetPrefix));
    }
    const v6 = parseIPv6(net);
    if (v6 !== undefined) {
      if (prefix < 0 || prefix > 128) return true;
      return V6_FORBIDDEN_CIDRS.some(([target, targetPrefix]) => cidrOverlaps(v6, prefix, target, targetPrefix));
    }
    return true;
  }
  const { host: rawHost, hadInvalidPort } = stripPortAndBrackets(entry);
  if (hadInvalidPort) return true;
  const host = rawHost.replace(/\.+$/u, "").toLowerCase();
  if (host === "*" || host === "" || host.startsWith("*.*.")) return true;
  if (isRestrictedHostName(host)) return true;
  const v4 = parseIPv4Lenient(host);
  if (v4 !== undefined) return isRestrictedV4(v4);
  const v6 = parseIPv6(host);
  if (v6 !== undefined) return isRestrictedV6(v6);
  // Any entry containing a zone-ID `%` that did not resolve cleanly fails closed.
  if (host.includes("%")) return true;
  return false;
}

/**
 * Validate a backend's egress allowlist entries, failing closed on any entry that targets
 * or overlaps a cloud instance metadata, loopback, private/reserved network endpoint, or malformed CIDR.
 */
export function assertSafeHostedEgressAllowlist(service: string, entries: readonly string[] | undefined): void {
  if (entries === undefined || entries.length === 0) return;
  for (const raw of entries) {
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    if (isForbiddenMetadataAllowlistEntry(raw)) {
      throw new HostedSandboxError(
        "invalid_command",
        "bad_request",
        service,
        `${service} egress allowlist entry ${JSON.stringify(raw)} targets or overlaps a restricted metadata, loopback, or private network endpoint and is refused.`
      );
    }
  }
}

/**
 * The default egress allowlist for a swarm worker in a hosted sandbox: the hub's host plus any
 * package or model mirrors the operator configured (hosts or URLs), and nothing else. The metadata guard still
 * applies, so a hub or mirror on a metadata, loopback or private address is refused.
 */
export function swarmWorkerEgressAllowlist(hubUrl: string, mirrors: readonly string[] = []): readonly string[] {
  const hostOf = (value: string): string => {
    try {
      return new URL(value.includes("://") ? value : `https://${value.trim()}`).hostname;
    } catch {
      return value.trim();
    }
  };
  const entries = [...new Set([hostOf(hubUrl), ...mirrors.map(hostOf)].filter((entry) => entry.length > 0))];
  assertSafeHostedEgressAllowlist("swarm worker", entries);
  return entries;
}
