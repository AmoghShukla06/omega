import { createHash } from "node:crypto";
import path from "node:path";
import { lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { connectHomeDir } from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import {
  assertPrivateDirectory, assertPrivateFileWriteSupported, PrivateFileUnsupportedPlatformError,
  PrivateFileWriteError, readPrivateFile, writePrivateFileAtomic
} from "./private-file-write.js";
import { prepareSecretsHome } from "./mcp-secrets.js";

/**
 * W3-01 — the durable side of MCP OAuth: the 0600 token store AND its hash-chained receipt ledger.
 * One concern: persist per-server OAuth tokens so a `omega mcp login <name>` survives a restart, and
 * record every grant/refresh/revoke into a tamper-evident append-only audit chain.
 *
 * Security model (mirrors OmegaConnectStore):
 *  - Both files live under the Omega home (`~/.omega`, or `$OMEGA_HOME`), NEVER inside a workspace,
 *    written atomically (tmp + rename) 0600 in a 0700 dir.
 *  - Loading a token file that is group/other-accessible is REFUSED (fail-closed) rather than trusting
 *    a world-readable token; unsafe files are never repaired.
 *  - Token VALUES are wrapped in {@link RedactedSecret} the moment they leave disk, so they cannot leak
 *    through logs/JSON/inspect. Receipts store only a one-way token FINGERPRINT (sha-256, 16 hex), never
 *    the secret — so the audit trail proves a token rotated without ever holding it.
 *
 * Receipt integrity: a sha-256 previousHash→hash chain, the same tamper-evident pattern the security
 * kernel's `FileOmegaAuditLogStore` uses (append-only; altering any entry breaks all downstream hashes;
 * `verifyMcpOAuthReceiptChain` reports the first break). Receipts are an audit trail, never consulted to
 * grant access, so the tamper-EVIDENT (unkeyed) chain that matches the audit store is the right fit.
 */

export const MCP_TOKEN_STORE_FILE = "mcp-tokens.json";
export const MCP_OAUTH_RECEIPTS_FILE = "mcp-oauth-receipts.json";
const TOKEN_STORE_PROTOCOL = "omega-mcp-tokens/v1";
const RECEIPTS_PROTOCOL = "omega-mcp-oauth-receipts/v1";

/**
 * Explicit-provider identity: without discovery, pin the complete authorization endpoint as
 * the issuer identity AND the token endpoint. An origin alone loses tenant/realm paths.
 */
export interface McpTokenBinding {
  readonly resource: string;
  readonly issuer: string;
  readonly tokenUrl: string;
  readonly clientId: string;
}

/** WHATWG normalization preserves path case and query; neither is collapsed to an origin. */
export function canonicalMcpResource(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.hash) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function createMcpTokenBinding(
  resource: unknown, issuer: unknown, tokenUrl: unknown, clientId: unknown
): McpTokenBinding | undefined {
  const canonicalResource = canonicalMcpResource(resource);
  const canonicalIssuer = canonicalMcpResource(issuer);
  const canonicalTokenUrl = canonicalMcpResource(tokenUrl);
  if (canonicalResource === undefined || canonicalIssuer === undefined || canonicalTokenUrl === undefined ||
      typeof clientId !== "string" || clientId.trim().length === 0) return undefined;
  return { resource: canonicalResource, issuer: canonicalIssuer, tokenUrl: canonicalTokenUrl, clientId };
}

function parseBinding(value: unknown): McpTokenBinding | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const raw = ownCopy(value) as Partial<McpTokenBinding>; // own fields only: Object.prototype never completes a binding
  const binding = createMcpTokenBinding(raw.resource, raw.issuer, raw.tokenUrl, raw.clientId);
  // Stored and caller-supplied bindings must already be canonical and complete.
  return binding !== undefined && binding.resource === raw.resource && binding.issuer === raw.issuer &&
    binding.tokenUrl === raw.tokenUrl && binding.clientId === raw.clientId ? binding : undefined;
}

function sameBinding(left: McpTokenBinding, right: McpTokenBinding): boolean {
  return left.resource === right.resource && left.issuer === right.issuer &&
    left.tokenUrl === right.tokenUrl && left.clientId === right.clientId;
}

function isGeneration(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** One server's persisted OAuth credential. `tokenUrl`+`clientId` are captured at login so a refresh needs no config. */
export interface McpTokenRecord {
  readonly server: string;
  /** Optional only for decoding legacy records: an unbound record can never supply a bearer. */
  readonly binding?: McpTokenBinding;
  /** Durable monotonic credential revision; login and successful rotation both advance it. */
  readonly generation?: number;
  readonly accessToken: RedactedSecret;
  readonly refreshToken?: RedactedSecret;
  /** Absolute expiry (ms epoch) of the access token, when the provider reported `expires_in`. */
  readonly expiresAt?: number;
  readonly scopes?: readonly string[];
  /** The token endpoint (captured at login) so a refresh runs without re-reading server config. */
  readonly tokenUrl: string;
  /** The OAuth client id (captured at login) for the refresh grant. */
  readonly clientId: string;
  readonly updatedAt: string;
  readonly source: "login" | "refresh";
}

export type McpOAuthEvent = "grant" | "refresh" | "revoke";

export interface McpOAuthReceipt {
  readonly entryId: string;
  readonly recordedAt: string;
  readonly protocol: string;
  readonly event: McpOAuthEvent;
  readonly server: string;
  readonly scopes?: readonly string[];
  /** One-way sha-256 (16 hex) of the access token — proves rotation without holding the secret. */
  readonly tokenFingerprint?: string;
  /** SHA-256 of the previous entry's `hash` (hex), or null for the first entry. */
  readonly previousHash: string | null;
  /** SHA-256 over the stable-JSON of this entry excluding `hash`. */
  readonly hash: string;
}

/** Absolute path of the 0600 token store under the Omega home (honors `OMEGA_HOME`). */
export function mcpTokenStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), MCP_TOKEN_STORE_FILE);
}

/** Absolute path of the append-only receipt ledger under the Omega home. */
export function mcpOAuthReceiptsPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), MCP_OAUTH_RECEIPTS_FILE);
}

function credentialWrite<T>(operation: () => T): T {
  try {
    assertPrivateFileWriteSupported();
    return operation();
  } catch (error) {
    if (error instanceof PrivateFileUnsupportedPlatformError) {
      error.message = "saving this credential isn't supported on Windows in this release";
    }
    throw error;
  }
}

/** Intentional credential store and its receipts: no content-screening policy applies here. */
function writeFileAtomic(file: string, content: string): void {
  writePrivateFileAtomic(file, content);
}

interface RawTokenRecord {
  readonly server?: unknown;
  readonly binding?: unknown;
  readonly generation?: unknown;
  readonly accessToken?: unknown;
  readonly refreshToken?: unknown;
  readonly expiresAt?: unknown;
  readonly scopes?: unknown;
  readonly tokenUrl?: unknown;
  readonly clientId?: unknown;
  readonly updatedAt?: unknown;
  readonly source?: unknown;
}

function parseTokenRecord(value: RawTokenRecord): McpTokenRecord | undefined {
  // Own fields only: a binding (or any other field) only Object.prototype holds is not this stored record's.
  value = ownCopy(value);
  const server = typeof value.server === "string" ? value.server : undefined;
  const access = typeof value.accessToken === "string" ? value.accessToken : undefined;
  const tokenUrl = typeof value.tokenUrl === "string" ? value.tokenUrl : undefined;
  const clientId = typeof value.clientId === "string" ? value.clientId : undefined;
  if (server === undefined || access === undefined || tokenUrl === undefined || clientId === undefined) {
    return undefined;
  }
  return {
    server,
    ...(parseBinding(value.binding) !== undefined ? { binding: parseBinding(value.binding)! } : {}),
    ...(isGeneration(value.generation) ? { generation: value.generation } : {}),
    accessToken: new RedactedSecret(access, `mcp-oauth:${server}`),
    ...(typeof value.refreshToken === "string"
      ? { refreshToken: new RedactedSecret(value.refreshToken, `mcp-oauth-refresh:${server}`) }
      : {}),
    ...(typeof value.expiresAt === "number" ? { expiresAt: value.expiresAt } : {}),
    ...(Array.isArray(value.scopes) ? { scopes: value.scopes.filter((s): s is string => typeof s === "string") } : {}),
    tokenUrl,
    clientId,
    updatedAt: typeof value.updatedAt === "string" ? value.updatedAt : new Date(0).toISOString(),
    source: value.source === "refresh" ? "refresh" : "login"
  };
}

function serializeTokenRecord(record: McpTokenRecord): Record<string, unknown> {
  const binding = ownField(record, "binding");
  return {
    server: record.server,
    ...(binding !== undefined ? { binding } : {}),
    ...(record.generation !== undefined ? { generation: record.generation } : {}),
    accessToken: record.accessToken.reveal(),
    ...(record.refreshToken !== undefined ? { refreshToken: record.refreshToken.reveal() } : {}),
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    ...(record.scopes !== undefined ? { scopes: record.scopes } : {}),
    tokenUrl: record.tokenUrl,
    clientId: record.clientId,
    updatedAt: record.updatedAt,
    source: record.source
  };
}

interface McpTokenState {
  readonly records: Map<string, McpTokenRecord>;
  /** Retained even after logout, so delete + login cannot reuse an in-flight generation. */
  readonly generation: number;
}

function loadTokenState(env: NodeJS.ProcessEnv): McpTokenState {
  const empty = (): McpTokenState => ({ records: new Map(), generation: 0 });
  const file = mcpTokenStorePath(env);
  prepareSecretsHome(file);
  if (process.platform !== "win32" && lstatSync(file, { throwIfNoEntry: false }) === undefined) {
    return empty();
  }
  const raw = readPrivateFile(file);
  if (raw === undefined) return empty();
  let parsed: { servers?: unknown; generation?: unknown } | null;
  try { parsed = JSON.parse(raw); } catch { return empty(); }
  const records = new Map<string, McpTokenRecord>();
  let generation = isGeneration(parsed?.generation) ? parsed.generation : 0;
  const duplicateNames = new Set<string>();
  if (Array.isArray(parsed?.servers)) {
    for (const entry of parsed.servers) {
      const record = parseTokenRecord((entry ?? {}) as RawTokenRecord);
      if (record === undefined) continue;
      generation = Math.max(generation, record.generation ?? 0);
      if (records.has(record.server) || duplicateNames.has(record.server)) {
        duplicateNames.add(record.server);
        records.delete(record.server);
      } else {
        records.set(record.server, record);
      }
    }
  }
  return { records, generation };
}

/** Missing/corrupt is empty; unsafe permissions still throw. Names are exact, including Unicode. */
export function loadMcpTokens(env: NodeJS.ProcessEnv = process.env): Map<string, McpTokenRecord> {
  return loadTokenState(env).records;
}

export function getMcpToken(server: string, env: NodeJS.ProcessEnv = process.env): McpTokenRecord | undefined {
  return loadMcpTokens(env).get(server);
}

/**
 * Only the current complete binding can authorize disclosure. The old two-argument call remains
 * source-compatible but always refuses; it is never an unbound credential escape hatch.
 */
export function getMcpBearerToken(
  server: string, env: NodeJS.ProcessEnv = process.env, currentBinding?: McpTokenBinding
): string | undefined {
  try {
    const binding = parseBinding(currentBinding);
    if (binding === undefined) return undefined;
    const record = getMcpToken(server, env);
    // A legacy record holds no binding of its own; one only Object.prototype holds never authorizes disclosure.
    const recordBinding = record === undefined ? undefined : ownField(record, "binding");
    if (record === undefined || record.server !== server || !isGeneration(record.generation) ||
        recordBinding === undefined || !sameBinding(recordBinding, binding) ||
        record.clientId !== binding.clientId || canonicalMcpResource(record.tokenUrl) !== binding.tokenUrl) return undefined;
    return record.accessToken.reveal();
  } catch {
    return undefined;
  }
}

/**
 * Cross-process exclusion surrounds read/check/write, not the asynchronous OAuth request.
 * Contention or a crash-left lock fails closed using the existing private-file diagnostic;
 * never steal a lock or race another process's commit. Credential bytes still use the audited helper.
 */
function tokenTransaction<T>(env: NodeJS.ProcessEnv, operation: () => T): T {
  return credentialWrite(() => {
    const file = mcpTokenStorePath(env);
    const directory = path.dirname(file);
    try { mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch { throw new PrivateFileWriteError(); }
    prepareSecretsHome(file);
    assertPrivateDirectory(directory); // Refuse an unsafe parent before any lock mutation; read the store only under the lock.
    const lock = `${file}.lock`;
    try { mkdirSync(lock, { mode: 0o700 }); } catch { throw new PrivateFileWriteError(); }
    let owned: ReturnType<typeof lstatSync>;
    try { owned = lstatSync(lock); } catch { throw new PrivateFileWriteError(); }
    try {
      return operation();
    } finally {
      try {
        const current = lstatSync(lock);
        if (!current.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino) throw new PrivateFileWriteError();
        rmdirSync(lock);
      } catch { throw new PrivateFileWriteError(); }
    }
  });
}

function nextRecord(record: McpTokenRecord, generation: number): McpTokenRecord {
  if (!Number.isSafeInteger(generation + 1)) throw new PrivateFileWriteError();
  const binding = parseBinding(ownField(record, "binding"));
  // Never upgrade a legacy/partial record by inferring its destination from a token URL.
  const { binding: _untrustedBinding, ...rest } = record;
  return { ...rest, ...(binding !== undefined ? { binding } : {}), generation: generation + 1 };
}

/** Login/upsert assigns the generation, never trusts a generation supplied by the caller. */
export function setMcpToken(record: McpTokenRecord, env: NodeJS.ProcessEnv = process.env): McpTokenRecord {
  return tokenTransaction(env, () => {
    const state = loadTokenState(env);
    const saved = nextRecord(record, state.generation);
    state.records.set(record.server, saved);
    writeMcpTokens(state.records, saved.generation!, env);
    return saved;
  });
}

export type McpTokenCompareAndSetResult =
  | { readonly ok: true; readonly record: McpTokenRecord }
  | { readonly ok: false; readonly reason: "superseded" };

/** An absent/replaced/revoked generation never commits, and never creates a refresh receipt. */
export function compareAndSetMcpToken(
  record: McpTokenRecord, expected: McpTokenRecord, env: NodeJS.ProcessEnv = process.env
): McpTokenCompareAndSetResult {
  return tokenTransaction(env, () => {
    const state = loadTokenState(env);
    const current = state.records.get(record.server);
    const currentBinding = current === undefined ? undefined : ownField(current, "binding");
    const expectedBinding = ownField(expected, "binding");
    if (!isGeneration(expected.generation) || current === undefined || current.generation !== expected.generation ||
        current.server !== expected.server || current.tokenUrl !== expected.tokenUrl || current.clientId !== expected.clientId ||
        current.accessToken.reveal() !== expected.accessToken.reveal() ||
        current.refreshToken?.reveal() !== expected.refreshToken?.reveal() ||
        (currentBinding === undefined ? expectedBinding !== undefined :
          expectedBinding === undefined || !sameBinding(currentBinding, expectedBinding))) {
      return { ok: false, reason: "superseded" };
    }
    const saved = nextRecord(record, state.generation);
    state.records.set(record.server, saved);
    writeMcpTokens(state.records, saved.generation!, env);
    return { ok: true, record: saved };
  });
}

/** Logout preserves the high-water mark even when the last credential is removed. */
export function removeMcpToken(server: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return tokenTransaction(env, () => {
    const state = loadTokenState(env);
    const removed = state.records.delete(server);
    if (removed) writeMcpTokens(state.records, state.generation, env);
    return removed;
  });
}

function writeMcpTokens(map: Map<string, McpTokenRecord>, generation: number, env: NodeJS.ProcessEnv): void {
  const servers = [...map.values()]
    .sort((a, b) => (a.server < b.server ? -1 : a.server > b.server ? 1 : 0))
    .map(serializeTokenRecord);
  writeFileAtomic(mcpTokenStorePath(env), `${JSON.stringify({ protocol: TOKEN_STORE_PROTOCOL, generation, servers }, null, 2)}\n`);
}

/** True when the access token is at/near expiry (default 60s clock skew). Records with no expiry never expire here. */
export function isMcpTokenExpired(record: McpTokenRecord, now: number, skewMs = 60_000): boolean {
  return record.expiresAt !== undefined && now >= record.expiresAt - skewMs;
}

/** One-way, non-secret fingerprint of a token value (16 hex of sha-256) for the audit receipt. */
export function tokenFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

// ---------------------------------------------------------------------------
// Receipt ledger (sha-256 previousHash→hash chain — matches FileOmegaAuditLogStore)
// ---------------------------------------------------------------------------

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashReceipt(entry: Omit<McpOAuthReceipt, "hash">): string {
  return sha256Hex(stableJson(entry));
}

function isReceiptShape(value: unknown): value is McpOAuthReceipt {
  const r = value as Partial<McpOAuthReceipt> | null;
  return (
    r !== null &&
    typeof r === "object" &&
    typeof r.entryId === "string" &&
    typeof r.recordedAt === "string" &&
    (r.event === "grant" || r.event === "refresh" || r.event === "revoke") &&
    typeof r.server === "string" &&
    typeof r.hash === "string" &&
    (r.previousHash === null || typeof r.previousHash === "string")
  );
}

/** Load the append-only receipt ledger (oldest first). Missing/corrupt ⇒ empty. */
export function loadMcpOAuthReceipts(env: NodeJS.ProcessEnv = process.env): McpOAuthReceipt[] {
  const file = mcpOAuthReceiptsPath(env);
  prepareSecretsHome(file);
  if (process.platform !== "win32" && lstatSync(file, { throwIfNoEntry: false }) === undefined) {
    return [];
  }
  const raw = readPrivateFile(file);
  if (raw === undefined) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = (parsed as { entries?: unknown })?.entries;
  return Array.isArray(list) ? list.filter(isReceiptShape) : [];
}

export interface AppendMcpOAuthReceiptInput {
  readonly event: McpOAuthEvent;
  readonly server: string;
  readonly scopes?: readonly string[];
  readonly tokenFingerprint?: string;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
}

/** Append one grant/refresh/revoke receipt to the tamper-evident chain and persist 0600. */
export function appendMcpOAuthReceipt(input: AppendMcpOAuthReceiptInput): McpOAuthReceipt {
  return credentialWrite(() => {
    const env = input.env ?? process.env;
    const now = input.now ?? (() => new Date());
    const entries = loadMcpOAuthReceipts(env);
    const previousHash = entries.length > 0 ? (entries[entries.length - 1] as McpOAuthReceipt).hash : null;
    const recordedAt = now().toISOString();
    const entryId = `mcp-oauth-${String(entries.length).padStart(12, "0")}-${input.server}`;
    const unhashed: Omit<McpOAuthReceipt, "hash"> = {
      entryId,
      recordedAt,
      protocol: RECEIPTS_PROTOCOL,
      event: input.event,
      server: input.server,
      ...(input.scopes !== undefined && input.scopes.length > 0 ? { scopes: input.scopes } : {}),
      ...(input.tokenFingerprint !== undefined ? { tokenFingerprint: input.tokenFingerprint } : {}),
      previousHash
    };
    const receipt: McpOAuthReceipt = { ...unhashed, hash: hashReceipt(unhashed) };
    writeFileAtomic(
      mcpOAuthReceiptsPath(env),
      `${JSON.stringify({ protocol: RECEIPTS_PROTOCOL, entries: [...entries, receipt] }, null, 2)}\n`
    );
    return receipt;
  });
}

export interface McpOAuthReceiptChainBreak {
  readonly index: number;
  readonly entryId: string;
  readonly reason: "previous_hash_mismatch" | "hash_mismatch";
}

/** Verify the tamper-evident chain (oldest first). Returns the first break, or ok. */
export function verifyMcpOAuthReceiptChain(
  entries: readonly McpOAuthReceipt[]
): { readonly ok: true; readonly length: number } | { readonly ok: false; readonly firstBreak: McpOAuthReceiptChainBreak; readonly length: number } {
  let previousHash: string | null = null;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.previousHash !== previousHash) {
      return { ok: false, firstBreak: { index, entryId: entry.entryId, reason: "previous_hash_mismatch" }, length: entries.length };
    }
    const { hash, ...rest } = entry;
    if (hash !== hashReceipt(rest)) {
      return { ok: false, firstBreak: { index, entryId: entry.entryId, reason: "hash_mismatch" }, length: entries.length };
    }
    previousHash = entry.hash;
  }
  return { ok: true, length: entries.length };
}

// Imports are hoisted; this one sits last so the lines above keep the numbers the docs cite.
import { ownCopy, ownField } from "../own-fields.js";
