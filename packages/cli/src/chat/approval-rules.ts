import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { ensurePrivateOmegaDir } from "./config.js";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import { commandMatchesApprovedPrefix, normalizeWhitespace } from "./operator-state.js";

/**
 * W1-05 durable approval rules — the disk store that makes the approval overlay's "always" choice
 * real across sessions. Persist / verify / match exact-command and command-prefix rules at
 * `<workspace>/.omega/approval-rules.json` (written atomically, 0600, HMAC-chained with a
 * machine-local key so a file shipped inside a cloned repo can never self-validate).
 *
 * Scope contract (stated everywhere a rule is consulted): a rule ONLY skips the confirmation
 * prompt. Exact rules match one command; prefix rules match commands beginning with the saved
 * argv words (an optional trailing `*` makes that intent explicit). It never lifts the safety
 * floors — the sandbox denylist/anti-leak still governs at execution time, the destructive-shape/
 * opaque-payload escalation refuses the skip, and plan mode blocks mutation tools before rules are
 * even consulted.
 *
 * Integrity model: every entry's hash is HMAC-SHA256 over its fields + the previous hash, keyed by
 * a 0600 secret at `<omega home>/approval-rules.key` (generated on first save; NEVER inside the
 * workspace). A store that fails keyed verification — hand-edits, forged repo-shipped files, and
 * pre-key legacy stores alike — is fail-closed: listable, never honored, refused by revoke, and
 * moved aside to `approval-rules.json.corrupt-<ts>` (not silently discarded) by the next save.
 */

/** The store path relative to the workspace root (for receipts/UI copy). */
export const APPROVAL_RULES_STORE_RELATIVE_PATH = ".omega/approval-rules.json";

/** Versioned protocol id stamped into the store file and mixed into every entry hash. */
const APPROVAL_RULES_PROTOCOL = "omega-approval-rules/v2";

/** The chain anchor: the first entry's `prevHash`. */
const GENESIS_HASH = "genesis";

/**
 * `exact-command` is what "always" saves today (whitespace-normalized full-command equality).
 * `command-prefix` is the explicit persistent equivalent of `/approve <prefix>`: it matches a
 * complete argv prefix, not a substring. A trailing `*` is accepted as readable prefix syntax.
 */
export type ApprovalRuleKind = "exact-command" | "command-prefix";

export interface ApprovalRule {
  readonly id: number;
  readonly kind: ApprovalRuleKind;
  readonly pattern: string;
  readonly createdAt: string;
  readonly sessionId: string;
  readonly prevHash: string;
  readonly hash: string;
}

/** A store that failed verification and was moved aside by a save (never silently discarded). */
export interface ApprovalRulesQuarantine {
  /** Workspace-relative path of the moved-aside file (delete it to clear the warning). */
  readonly file: string;
  /** ISO timestamp of when it was moved aside. */
  readonly at: string;
}

export interface ApprovalRulesSnapshot {
  readonly rules: readonly ApprovalRule[];
  /**
   * True when every entry's keyed HMAC links to its predecessor and re-computes to its stored
   * hash under THIS machine's key. A hand-edited, forged, copied-from-elsewhere, or corrupt store
   * fails verification — callers MUST treat `chainOk: false` as "no rules" for auto-approval
   * (fail-closed) while still being able to LIST what the file claims.
   */
  readonly chainOk: boolean;
  /** Prior stores that failed verification and were quarantined (only ones still on disk). */
  readonly quarantined?: readonly ApprovalRulesQuarantine[];
}

/** Absolute path of the rules store for `workspaceRoot`. */
export function approvalRulesPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, ".omega", "approval-rules.json");
}

/**
 * Absolute path of the machine-local HMAC key (0600, under the Omega home — honors `OMEGA_HOME`).
 * Deliberately OUTSIDE the workspace: a cloned repo can ship a rules file but never the key that
 * makes one verify, so repo-shipped stores are inert until the operator re-approves here.
 */
export function approvalRulesKeyPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(connectHomeDir(env), "approval-rules.key");
}

const KEY_HEX_PATTERN = /^[0-9a-f]{64}$/i;

/** The key when present and well-formed; undefined otherwise (⇒ non-empty stores cannot verify). */
function readApprovalRulesKey(env: NodeJS.ProcessEnv): Buffer | undefined {
  let raw: string;
  try {
    raw = readFileSync(approvalRulesKeyPath(env), "utf8").trim();
  } catch {
    return undefined;
  }
  return regExpTest(KEY_HEX_PATTERN, raw) ? Buffer.from(raw, "hex") : undefined;
}

/** Read the key, generating a fresh 32-byte secret (0700 dir, 0600 file, atomic) on first use. */
function loadOrCreateApprovalRulesKey(env: NodeJS.ProcessEnv): Buffer {
  const existing = readApprovalRulesKey(env);
  if (existing !== undefined) {
    return existing;
  }
  const key = randomBytes(32);
  const file = approvalRulesKeyPath(env);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${key.toString("hex")}\n`);
  return key;
}

function ruleHash(key: Buffer, entry: Omit<ApprovalRule, "hash">): string {
  return createHmac("sha256", key)
    .update([
      APPROVAL_RULES_PROTOCOL,
      String(entry.id),
      entry.kind,
      entry.pattern,
      entry.createdAt,
      entry.sessionId,
      entry.prevHash
    ].join("\n"))
    .digest("hex");
}

/**
 * True when `rules` forms an intact keyed-HMAC chain from the genesis anchor under this machine's
 * key. An empty list is trivially intact; a non-empty list with no key on disk can never verify.
 */
export function verifyApprovalRuleChain(rules: readonly ApprovalRule[], env: NodeJS.ProcessEnv = process.env): boolean {
  if (rules.length === 0) {
    return true;
  }
  const key = readApprovalRulesKey(env);
  if (key === undefined) {
    return false;
  }
  let prev = GENESIS_HASH;
  for (const rule of rules) {
    if (rule.prevHash !== prev || ruleHash(key, rule) !== rule.hash) {
      return false;
    }
    prev = rule.hash;
  }
  return true;
}

/**
 * Re-link `entries` into a fresh valid chain (ids and payload fields preserved). Used after a
 * revoke removes an entry from the middle of a VERIFIED chain: the chain attests the CURRENT
 * file's integrity, so the survivors are re-anchored rather than left dangling from a removed
 * hash. Never reached for an unverified store — revoke fails closed before re-chaining.
 */
function chainApprovalRules(key: Buffer, entries: readonly Omit<ApprovalRule, "prevHash" | "hash">[]): ApprovalRule[] {
  const chained: ApprovalRule[] = [];
  let prev = GENESIS_HASH;
  for (const entry of entries) {
    const unhashed = { ...entry, prevHash: prev };
    const rule: ApprovalRule = { ...unhashed, hash: ruleHash(key, unhashed) };
    chained.push(rule);
    prev = rule.hash;
  }
  return chained;
}

/** Remove the optional readable wildcard from a command-prefix rule before argv matching. */
function commandPrefixPattern(pattern: string): string {
  return normalizeWhitespace(pattern).replace(/\s+\*$/u, "");
}

function isBroadCommandPrefixPattern(pattern: string): boolean {
  return commandPrefixPattern(pattern).split(/\s+/u).filter(Boolean).length < 2;
}

/**
 * The rule matching `command`, if any. Exact rules use full-command equality after whitespace
 * normalization. Prefix rules use the same lossless argv-prefix matcher as the session `/approve`
 * grant, so `npm test *` covers `npm test --watch` but not `npm tester` or `npm publish`.
 * Exact rules are checked first so a narrower saved rule wins when both kinds exist.
 */
export function matchApprovalRule(rules: readonly ApprovalRule[], command: string): ApprovalRule | undefined {
  const normalized = normalizeWhitespace(command);
  const exact = rules.find((rule) => rule.kind === "exact-command" && normalizeWhitespace(rule.pattern) === normalized);
  if (exact !== undefined) {
    return exact;
  }
  return rules.find((rule) => (
    rule.kind === "command-prefix" && commandMatchesApprovedPrefix(command, commandPrefixPattern(rule.pattern))
  ));
}

/**
 * Load + verify the store. Missing file ⇒ empty and trustworthy. Unparseable JSON or
 * structurally-invalid entries ⇒ whatever survives parsing is returned for LISTING, with
 * `chainOk: false` so nothing is honored for auto-approval.
 */
export function loadApprovalRules(workspaceRoot: string, env: NodeJS.ProcessEnv = process.env): ApprovalRulesSnapshot {
  const file = approvalRulesPath(workspaceRoot);
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return { rules: [], chainOk: true };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { rules: [], chainOk: false };
  }
  const container = parsed as { readonly rules?: unknown; readonly quarantined?: unknown };
  const quarantined = readQuarantineNotices(container?.quarantined, workspaceRoot);
  const list = Array.isArray(container?.rules) ? container.rules : undefined;
  if (list === undefined) {
    return { rules: [], chainOk: false, ...(quarantined.length > 0 ? { quarantined } : {}) };
  }
  const rules = list.filter(isApprovalRuleShape);
  const allValid = rules.length === list.length;
  return {
    rules,
    chainOk: allValid && verifyApprovalRuleChain(rules, env),
    ...(quarantined.length > 0 ? { quarantined } : {})
  };
}

/** Notices whose quarantined file still exists (deleting the file clears the warning). */
function readQuarantineNotices(value: unknown, workspaceRoot: string): ApprovalRulesQuarantine[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((entry): entry is ApprovalRulesQuarantine => {
      const notice = entry as Partial<ApprovalRulesQuarantine> | null;
      return notice !== null && typeof notice === "object" && typeof notice.file === "string" && typeof notice.at === "string";
    })
    .filter((notice) => existsSync(path.join(workspaceRoot, notice.file)));
}

function isApprovalRuleShape(value: unknown): value is ApprovalRule {
  const rule = value as Partial<ApprovalRule> | null;
  return (
    rule !== null &&
    typeof rule === "object" &&
    typeof rule.id === "number" &&
    Number.isInteger(rule.id) &&
    (rule.kind === "exact-command" || rule.kind === "command-prefix") &&
    typeof rule.pattern === "string" &&
    typeof rule.createdAt === "string" &&
    typeof rule.sessionId === "string" &&
    typeof rule.prevHash === "string" &&
    typeof rule.hash === "string"
  );
}

export interface SaveApprovalRuleInput {
  readonly workspaceRoot: string;
  readonly pattern: string;
  readonly sessionId: string;
  /** Defaults to the exact-command rule created by the approval overlay's "always" choice. */
  readonly kind?: ApprovalRuleKind;
  readonly now?: () => Date;
  readonly env?: NodeJS.ProcessEnv;
}

export interface SaveApprovalRuleResult {
  readonly rule: ApprovalRule;
  /** False when an identical pattern already existed (the existing rule is returned unchanged). */
  readonly created: boolean;
  /**
   * Workspace-relative path the prior store was moved to when it failed verification (tamper,
   * crash-truncation, or a pre-key legacy store). Preserved on disk for review — never silently
   * discarded; `/permissions rules` warns until the file is deleted.
   */
  readonly quarantinedTo?: string;
}

/**
 * Append a rule for the normalized `pattern` and write the store atomically (tmp + rename, 0600).
 * FAIL-CLOSED on tamper: a store whose chain does not verify is never appended to — the file is
 * QUARANTINED to `approval-rules.json.corrupt-<ts>` (its untrusted entries were already ignored
 * for auto-approval) rather than laundered into a fresh valid chain, and the new rule starts a
 * clean store carrying a visible quarantine notice.
 */
export function saveApprovalRule(input: SaveApprovalRuleInput): SaveApprovalRuleResult {
  const pattern = normalizeWhitespace(input.pattern);
  if (pattern.length === 0) {
    throw new Error("approval rule pattern is empty");
  }
  const kind = input.kind ?? "exact-command";
  if (kind === "command-prefix" && isBroadCommandPrefixPattern(pattern)) {
    throw new Error("saved command prefixes must contain at least two command words");
  }
  const env = input.env ?? process.env;
  const now = input.now ?? (() => new Date());
  const snapshot = loadApprovalRules(input.workspaceRoot, env);
  const base = snapshot.chainOk ? [...snapshot.rules] : [];
  const existing = base.find((rule) => rule.kind === kind && rule.pattern === pattern);
  if (existing !== undefined) {
    return { rule: existing, created: false };
  }
  const notices = [...(snapshot.quarantined ?? [])];
  let quarantinedTo: string | undefined;
  if (!snapshot.chainOk && existsSync(approvalRulesPath(input.workspaceRoot))) {
    quarantinedTo = quarantineApprovalRulesStore(input.workspaceRoot, now());
    notices.push({ file: quarantinedTo, at: now().toISOString() });
  }
  const key = loadOrCreateApprovalRulesKey(env);
  const id = base.reduce((max, rule) => Math.max(max, rule.id), 0) + 1;
  const unhashed = {
    id,
    kind,
    pattern,
    createdAt: now().toISOString(),
    sessionId: input.sessionId,
    prevHash: base.length > 0 ? (base[base.length - 1] as ApprovalRule).hash : GENESIS_HASH
  };
  const rule: ApprovalRule = { ...unhashed, hash: ruleHash(key, unhashed) };
  writeApprovalRules(input.workspaceRoot, [...base, rule], notices);
  return { rule, created: true, ...(quarantinedTo !== undefined ? { quarantinedTo } : {}) };
}

/** Move the unverified store aside (never overwrite an earlier quarantine); workspace-relative result. */
function quarantineApprovalRulesStore(workspaceRoot: string, at: Date): string {
  const file = approvalRulesPath(workspaceRoot);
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

export interface RevokeApprovalRuleResult {
  readonly removed: ApprovalRule | undefined;
  readonly remaining: number;
  /**
   * False when the store failed verification: revoke REFUSES to rewrite (fail-closed) so a
   * tampered store's unverified survivors are never re-sealed into a chain the gate would honor.
   * Nothing auto-runs from a broken chain; the next "always" quarantines it and starts fresh.
   */
  readonly chainOk: boolean;
}

/**
 * Remove the rule with `id` and rewrite the store with the survivors re-chained (ids preserved,
 * so a revoked id is never reused within the surviving set; new saves continue from max+1).
 * FAIL-CLOSED on tamper: a store whose chain does not verify is returned untouched with
 * `chainOk: false` — removing one id must never bless the unverified survivors as valid.
 */
export function revokeApprovalRule(workspaceRoot: string, id: number, env: NodeJS.ProcessEnv = process.env): RevokeApprovalRuleResult {
  const snapshot = loadApprovalRules(workspaceRoot, env);
  if (!snapshot.chainOk) {
    return { removed: undefined, remaining: snapshot.rules.length, chainOk: false };
  }
  const removed = snapshot.rules.find((rule) => rule.id === id);
  if (removed === undefined) {
    return { removed: undefined, remaining: snapshot.rules.length, chainOk: true };
  }
  const survivors = snapshot.rules.filter((rule) => rule.id !== id);
  const key = loadOrCreateApprovalRulesKey(env);
  const rechained = chainApprovalRules(key, survivors.map(({ prevHash: _prev, hash: _hash, ...entry }) => entry));
  writeApprovalRules(workspaceRoot, rechained, snapshot.quarantined ?? []);
  return { removed, remaining: rechained.length, chainOk: true };
}

function writeApprovalRules(
  workspaceRoot: string,
  rules: readonly ApprovalRule[],
  quarantined: readonly ApprovalRulesQuarantine[]
): void {
  const file = approvalRulesPath(workspaceRoot);
  ensurePrivateOmegaDir(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify({
    protocol: APPROVAL_RULES_PROTOCOL,
    ...(quarantined.length > 0 ? { quarantined } : {}),
    rules
  }, null, 2)}\n`);
}

/** 0600 tmp-file + rename so a crash mid-write can never leave a truncated store/key behind. */
function writeFileAtomic(file: string, content: string): void {
  const tmp = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(tmp, content, { mode: 0o600 });
  try {
    chmodSync(tmp, 0o600); // `mode` only applies on create; enforce on rewrite of a leftover tmp too
  } catch {
    // best-effort: the write itself succeeded; permissions stay whatever the platform allows
  }
  renameSync(tmp, file);
}
// P-POLL B2 close-out (R57-1): the key check above calls the RegExp method own-fields.ts captured at load.
import { regExpTest } from "../own-fields.js";
