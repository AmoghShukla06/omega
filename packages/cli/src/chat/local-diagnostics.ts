import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ensurePrivateOmegaDir } from "./config.js";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";

/**
 * W3-16 local-first diagnostics — the OPT-IN, machine-local crash/latency ledger + the redaction the
 * export reuses. Omega never phones home: this ledger is written ONLY to the operator's disk
 * (`<workspace>/.omega/local-diagnostics.json`, 0600, atomic), HMAC-chained with a machine-local key
 * (`<omega home>/local-diagnostics.key`, 0600) so a copied-in file can never self-validate — the SAME
 * integrity discipline the approval-rules store uses. Recording is opt-in (`/privacy diagnostics on`);
 * nothing is appended until then and nothing is ever uploaded. `local-feedback-pack.ts` builds the
 * redacted export from this ledger. One concern here: the ledger store + consent flag + redaction.
 */

/** Workspace-relative path of the diagnostics ledger (for receipts/UI copy). */
export const LOCAL_DIAGNOSTICS_RELATIVE_PATH = ".omega/local-diagnostics.json";

/** Versioned protocol id stamped into the ledger and mixed into every entry hash. */
const LOCAL_DIAGNOSTICS_PROTOCOL = "omega-local-diagnostics/v1";

/** The chain anchor: the first entry's `prevHash`. */
const GENESIS_HASH = "genesis";

/** What a diagnostic entry records. `crash`/`error` are failures; `latency` is a slow-turn sample. */
export type DiagnosticEventKind = "crash" | "error" | "latency";

/** One hash-chained diagnostic entry. `summary`/`detail` are stored ALREADY redacted. */
export interface DiagnosticEntry {
  readonly id: number;
  readonly kind: DiagnosticEventKind;
  readonly summary: string;
  readonly detail?: string;
  readonly latencyMs?: number;
  readonly createdAt: string;
  readonly sessionId?: string;
  readonly prevHash: string;
  readonly hash: string;
}

/** A ledger that failed verification and was moved aside by a save (never silently discarded). */
export interface LocalDiagnosticsQuarantine {
  readonly file: string;
  readonly at: string;
}

export interface LocalDiagnosticsSnapshot {
  /** Opt-in consent: recording is off until the operator turns it on. Default false. */
  readonly enabled: boolean;
  /** When consent was last changed (ISO), if ever. */
  readonly consentAt?: string;
  readonly entries: readonly DiagnosticEntry[];
  /**
   * True when every entry's keyed HMAC links to its predecessor under THIS machine's key. A tampered /
   * copied-in ledger fails verification — treated as "untrusted history" (listable, quarantined on the
   * next append), never honored.
   */
  readonly chainOk: boolean;
  readonly quarantined?: readonly LocalDiagnosticsQuarantine[];
}

// ── Redaction ────────────────────────────────────────────────────────────────────
export { REDACTION_RULE_NAMES, redactSensitiveText, redactApprovalVisibleText, redactApprovalTextWithCount } from "./sensitive-text-redaction.js";
import { redactSensitiveText } from "./sensitive-text-redaction.js";

// ── Paths + machine-local key ──────────────────────────────────────────────────────

/** Absolute path of the diagnostics ledger for `workspaceRoot`. */
export function localDiagnosticsPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "local-diagnostics.json");
}

/**
 * Absolute path of the machine-local HMAC key (0600, under the Omega home — honors `OMEGA_HOME`).
 * Deliberately OUTSIDE the workspace, like the approval-rules key: a cloned repo can ship a ledger file
 * but never the key that makes one verify.
 */
export function localDiagnosticsKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "local-diagnostics.key");
}

const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function readKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  let raw: string;
  try {
    raw = readFileSync(localDiagnosticsKeyPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
}

function loadOrCreateKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readKey(env);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32);
  const file = localDiagnosticsKeyPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key.toString("hex")}\n`);
  return key;
}

function entryHash(key: Buffer, entry: Omit<DiagnosticEntry, "hash">): string {
  return createHmac("sha256", key)
    .update(
      [
        LOCAL_DIAGNOSTICS_PROTOCOL,
        String(entry.id),
        entry.kind,
        entry.summary,
        entry.detail ?? "",
        entry.latencyMs !== undefined ? String(entry.latencyMs) : "",
        entry.createdAt,
        entry.sessionId ?? "",
        entry.prevHash
      ].join("\n")
    )
    .digest("hex");
}

/** True when `entries` form an intact keyed-HMAC chain from genesis under this machine's key. */
export function verifyDiagnosticsChain(entries: readonly DiagnosticEntry[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (entries.length === 0) {
    return true;
  }
  const key = readKey(env);
  if (key === undefined) {
    return false;
  }
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    if (entry.prevHash !== prev || entryHash(key, entry) !== entry.hash) {
      return false;
    }
    prev = entry.hash;
  }
  return true;
}

// ── Load / consent / record ────────────────────────────────────────────────────────

/** Load + verify the ledger. Missing file ⇒ empty, disabled, trustworthy. */
export function loadLocalDiagnostics(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): LocalDiagnosticsSnapshot {
  let raw: string;
  try {
    raw = readFileSync(localDiagnosticsPath(workspaceRoot), "utf8");
  } catch {
    return { enabled: false, entries: [], chainOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { enabled: false, entries: [], chainOk: false };
  }
  const container = parsed as { readonly enabled?: unknown; readonly consentAt?: unknown; readonly entries?: unknown; readonly quarantined?: unknown };
  const enabled = container?.enabled === true;
  const consentAt = typeof container?.consentAt === "string" ? container.consentAt : undefined;
  const quarantined = readQuarantineNotices(container?.quarantined, workspaceRoot);
  const list = Array.isArray(container?.entries) ? container.entries : undefined;
  if (list === undefined) {
    return { enabled, entries: [], chainOk: enabled ? false : true, ...withConsent(consentAt), ...withQuarantine(quarantined) };
  }
  const entries = list.filter(isDiagnosticEntryShape);
  const chainOk = entries.length === list.length && verifyDiagnosticsChain(entries, env);
  return { enabled, entries, chainOk, ...withConsent(consentAt), ...withQuarantine(quarantined) };
}

function withConsent(consentAt: string | undefined): { readonly consentAt?: string } {
  return consentAt !== undefined ? { consentAt } : {};
}

function withQuarantine(q: readonly LocalDiagnosticsQuarantine[]): { readonly quarantined?: readonly LocalDiagnosticsQuarantine[] } {
  return q.length > 0 ? { quarantined: q } : {};
}

function readQuarantineNotices(value: unknown, workspaceRoot: string): LocalDiagnosticsQuarantine[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is LocalDiagnosticsQuarantine => {
      const notice = entry as Partial<LocalDiagnosticsQuarantine> | null;
      return notice !== null && typeof notice === "object" && typeof notice.file === "string" && typeof notice.at === "string";
    })
    .filter((notice) => existsSync(path.join(workspaceRoot, notice.file)));
}

function isDiagnosticEntryShape(value: unknown): value is DiagnosticEntry {
  const entry = value as Partial<DiagnosticEntry> | null;
  return (
    entry !== null &&
    typeof entry === "object" &&
    typeof entry.id === "number" &&
    Number.isInteger(entry.id) &&
    (entry.kind === "crash" || entry.kind === "error" || entry.kind === "latency") &&
    typeof entry.summary === "string" &&
    (entry.detail === undefined || typeof entry.detail === "string") &&
    (entry.latencyMs === undefined || typeof entry.latencyMs === "number") &&
    typeof entry.createdAt === "string" &&
    (entry.sessionId === undefined || typeof entry.sessionId === "string") &&
    typeof entry.prevHash === "string" &&
    typeof entry.hash === "string"
  );
}

export interface SetDiagnosticsConsentInput {
  readonly workspaceRoot: string;
  readonly enabled: boolean;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Turn recording on or off. Persists the consent flag while PRESERVING existing (already redacted)
 * entries verbatim — toggling consent never appends, rechains, or uploads anything.
 */
export function setLocalDiagnosticsConsent(input: SetDiagnosticsConsentInput): LocalDiagnosticsSnapshot {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const snapshot = loadLocalDiagnostics(input.workspaceRoot, env);
  const consentAt = now().toISOString();
  writeLedger(input.workspaceRoot, {
    enabled: input.enabled,
    consentAt,
    entries: snapshot.entries,
    quarantined: snapshot.quarantined ?? []
  });
  return { ...snapshot, enabled: input.enabled, consentAt };
}

export interface RecordDiagnosticInput {
  readonly workspaceRoot: string;
  readonly kind: DiagnosticEventKind;
  readonly summary: string;
  readonly detail?: string;
  readonly latencyMs?: number;
  readonly sessionId?: string;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RecordDiagnosticResult {
  /** False when recording is off (opt-in) — the event is dropped, never buffered or sent. */
  readonly recorded: boolean;
  readonly reason?: "disabled";
  readonly entry?: DiagnosticEntry;
  /** Workspace-relative path a tampered ledger was moved to before a clean append started. */
  readonly quarantinedTo?: string;
}

/**
 * Append one diagnostic event — but ONLY when the operator has opted in. `summary`/`detail` are
 * REDACTED at the source by the redaction rules, so a credential those rules match does not reach disk. FAIL-CLOSED on tamper: an unverifiable
 * ledger is quarantined to `local-diagnostics.json.corrupt-<ts>` and a clean chain is started.
 */
export function recordDiagnosticEvent(input: RecordDiagnosticInput): RecordDiagnosticResult {
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const snapshot = loadLocalDiagnostics(input.workspaceRoot, env);
  if (!snapshot.enabled) {
    return { recorded: false, reason: "disabled" };
  }
  const base = snapshot.chainOk ? [...snapshot.entries] : [];
  const notices = [...(snapshot.quarantined ?? [])];
  let quarantinedTo: string | undefined;
  if (!snapshot.chainOk && existsSync(localDiagnosticsPath(input.workspaceRoot))) {
    quarantinedTo = quarantineLedger(input.workspaceRoot, now());
    notices.push({ file: quarantinedTo, at: now().toISOString() });
  }
  const key = loadOrCreateKey(env);
  const id = base.reduce((max, entry) => Math.max(max, entry.id), 0) + 1;
  const detail = input.detail !== undefined ? redactSensitiveText(input.detail) : undefined;
  const unhashed = {
    id,
    kind: input.kind,
    summary: redactSensitiveText(input.summary),
    ...(detail !== undefined ? { detail } : {}),
    ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
    createdAt: now().toISOString(),
    ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
    prevHash: base.length > 0 ? (base[base.length - 1] as DiagnosticEntry).hash : GENESIS_HASH
  };
  const entry: DiagnosticEntry = { ...unhashed, hash: entryHash(key, unhashed) };
  writeLedger(input.workspaceRoot, {
    enabled: true,
    ...(snapshot.consentAt !== undefined ? { consentAt: snapshot.consentAt } : {}),
    entries: [...base, entry],
    quarantined: notices
  });
  return { recorded: true, entry, ...(quarantinedTo !== undefined ? { quarantinedTo } : {}) };
}

/** Count entries by kind — used by `/privacy` and the export receipt. */
export function summarizeDiagnostics(entries: readonly DiagnosticEntry[]): Record<DiagnosticEventKind, number> {
  const counts: Record<DiagnosticEventKind, number> = { crash: 0, error: 0, latency: 0 };
  for (const entry of entries) {
    counts[entry.kind] += 1;
  }
  return counts;
}

// ── Shared low-level: quarantine + atomic write ──────────────────────────────────────

function quarantineLedger(workspaceRoot: string, at: Date): string {
  const file = localDiagnosticsPath(workspaceRoot);
  const stamp = at.toISOString().replace(/[:.]/g, "-");
  let target = `${file}.corrupt-${stamp}`;
  let attempt = 1;
  while (existsSync(target)) {
    target = `${file}.corrupt-${stamp}-${attempt}`;
    attempt += 1;
  }
  renameSync(file, target);
  return path.relative(workspaceRoot, target);
}

function writeLedger(
  workspaceRoot: string,
  ledger: {
    readonly enabled: boolean;
    readonly consentAt?: string;
    readonly entries: readonly DiagnosticEntry[];
    readonly quarantined: readonly LocalDiagnosticsQuarantine[];
  }
): void {
  const file = localDiagnosticsPath(workspaceRoot);
  ensurePrivateOmegaDir(path.dirname(file));
  writeFileAtomic(
    file,
    `${JSON.stringify(
      {
        protocol: LOCAL_DIAGNOSTICS_PROTOCOL,
        enabled: ledger.enabled,
        ...(ledger.consentAt !== undefined ? { consentAt: ledger.consentAt } : {}),
        ...(ledger.quarantined.length > 0 ? { quarantined: ledger.quarantined } : {}),
        entries: ledger.entries
      },
      null,
      2
    )}\n`
  );
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated ledger/key behind. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // best-effort: the write itself succeeded; permissions stay whatever the platform allows
  }
  renameSync(tmp, file);
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { regExpTest } from "../own-fields.js";
