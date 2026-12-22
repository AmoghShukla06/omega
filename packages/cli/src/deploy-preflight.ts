/**
 * Pre-deploy secret scan, capability preflight, SHA-256 content-addressed revision digest,
 * and ergonomic frontier rollout UX (`--dry-run`, `--canary`, `--promote`, `--rollback`, `--status`)
 * for `omega deploy`.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import path from "node:path";
import {
  checkDeployProject,
  controlPlaneBase,
  DEPLOYMENT_NAME_PATTERN,
  deployEnvNameProblem,
  directoryExclusion
} from "@omega/agent-server";
import { regionalControlPlane } from "./deploy-region.js";
import { regExpTest } from "./own-fields.js";

export const OMEGA_DEPLOY_PREFLIGHT_SCHEMA = "omega-deploy-preflight/v1" as const;

export interface DeploySecretScanFinding {
  readonly ruleId: string;
  readonly location: string;
  readonly detail: string;
}

export interface DeployCapabilityCheck {
  readonly id: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface DeployPreflightReport {
  readonly schemaVersion: typeof OMEGA_DEPLOY_PREFLIGHT_SCHEMA;
  readonly ok: boolean;
  readonly mode: "dry-run" | "canary" | "promote";
  readonly projectDir: string;
  readonly deploymentName: string;
  readonly revisionDigest: string;
  readonly scannedFiles: number;
  readonly canaryStagesBps: readonly number[];
  readonly secretScan: {
    readonly passed: boolean;
    readonly findings: readonly DeploySecretScanFinding[];
  };
  readonly capabilities: readonly DeployCapabilityCheck[];
  readonly envKeys: readonly string[];
  readonly secretRefs: readonly string[];
  readonly budgetCeilingUsd?: number | undefined;
}

const MAX_SCAN_FILES = 500;
const MAX_INLINE_READ_BYTES = 512 * 1024;
const MAX_STREAM_SCAN_BYTES = 16 * 1024 * 1024; // 16 MiB per file via bounded chunked scan
const MAX_TOTAL_SCAN_BYTES = 64 * 1024 * 1024;  // 64 MiB total across project
const STREAM_CHUNK_BYTES = 256 * 1024;
const STREAM_OVERLAP_BYTES = 4 * 1024;
const CANONICAL_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

const SECRET_KEY_NAME_RE =
  /(?:secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|signing[_-]?key|client[_-]?secret|jwt[_-]?secret|password|passwd|db[_-]?pass(?:word)?|webhook[_-]?secret|bearer[_-]?token|session[_-]?secret|encryption[_-]?key|master[_-]?key)/i;

const PLACEHOLDER_VALUE_RE =
  /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^>]+>|\{\{[^}]+\}\}|\[?REDACTED\]?|changeme|placeholder|example(?:[_-].*)?|your[_-].*|xxx+|none|null|undefined|true|false)$/i;

const SECRET_RULES: readonly { readonly id: string; readonly pattern: RegExp; readonly detail: string }[] = [
  {
    id: "private_key_pem",
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
    detail: "Embedded PEM private key detected"
  },
  {
    id: "provider_api_key",
    pattern:
      /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{16,})\b/,
    detail: "Raw cloud/model/provider credential token detected"
  },
  {
    id: "bearer_or_jwt_token",
    pattern:
      /\b(?:Bearer\s+(?!\$\{)(?!<)[A-Za-z0-9._~+/-]{20,}=*|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/,
    detail: "Hardcoded Bearer or JWT token detected"
  },
  {
    id: "basic_auth_connection_uri",
    pattern: /\b(?:https?|postgres(?:ql)?|rediss?|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/i,
    detail: "Connection URI with embedded plaintext password detected"
  },
  {
    id: "hardcoded_secret_assignment",
    pattern:
      /(?<![A-Za-z0-9_.-])["']?[A-Za-z0-9_.-]{0,48}(?:secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|signing[_-]?key|client[_-]?secret|jwt[_-]?secret|password|passwd|db[_-]?pass(?:word)?)[A-Za-z0-9_.-]{0,48}["']?[ \t]*[:=][ \t]*(['"])(?!\$\{)(?!\$[A-Za-z_])(?!<)(?!\{\{)(?!\[?REDACTED\]?)(?!changeme)(?!placeholder)(?!your[_-])[^\r\n'"]{8,}\1/i,
    detail: "Hardcoded secret literal assignment detected"
  },
  {
    id: "unquoted_secret_assignment",
    pattern:
      /^[ \t]*(?:export[ \t]+)?[A-Z][A-Z0-9_]{0,48}(?:SECRET|API_KEY|ACCESS_KEY|TOKEN|PRIVATE_KEY|PASSWORD|PASSWD)[A-Z0-9_]{0,48}[ \t]*[:=][ \t]*(?!\$\{)(?!\$[A-Za-z_])(?!<)(?!\{\{)(?!\[?REDACTED\]?)(?!changeme\b)(?!placeholder\b)(?!true\b|false\b|null\b|undefined\b|none\b)[^\s'"#;]{8,}/m,
    detail: "Unquoted secret assignment detected"
  }
];

type PreflightTextEncoding = "utf8" | "utf16le" | "utf16be";

/**
 * How a file is read as text: UTF-8 when its first 8 KiB has no NUL byte, UTF-16 (either byte order) when it starts with
 * a UTF-16 byte-order mark or has the NUL bytes of UTF-16 text there, and undefined for other binary data.
 */
function preflightTextEncoding(content: Buffer): PreflightTextEncoding | undefined {
  const head = content.subarray(0, 8192);
  if (!head.includes(0)) return "utf8";
  if (head[0] === 0xff && head[1] === 0xfe) return "utf16le";
  if (head[0] === 0xfe && head[1] === 0xff) return "utf16be";
  // ASCII in UTF-16 puts a NUL in every other byte: the high byte of each unit, after it (LE) or before it (BE).
  let low = 0, high = 0;
  for (let at = 0; at + 1 < head.length; at += 2) {
    if (head[at] === 0) high += 1;
    if (head[at + 1] === 0) low += 1;
  }
  const units = Math.floor(head.length / 2);
  if (low * 2 > units && high * 8 < units) return "utf16le";
  if (high * 2 > units && low * 8 < units) return "utf16be";
  return undefined;
}

function decodePreflightText(content: Buffer, encoding: PreflightTextEncoding): string {
  if (encoding === "utf8") return content.toString("utf8");
  const even = content.subarray(0, content.length - (content.length % 2));
  return (encoding === "utf16le" ? even : Buffer.from(even).swap16()).toString("utf16le");
}

function isPlaceholderSecretValue(val: string): boolean {
  const trimmed = val.trim();
  if (trimmed.length < 6) return true;
  if (PLACEHOLDER_VALUE_RE.test(trimmed)) return true;
  if (/^\*+$/.test(trimmed)) return true;
  return false;
}

function scanJsonObjectForSecrets(
  value: unknown,
  location: string,
  findings: DeploySecretScanFinding[],
  seenKeys: Set<string>,
  depth = 0
): void {
  if (depth > 16 || value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const item of value) {
      scanJsonObjectForSecrets(item, location, findings, seenKeys, depth + 1);
    }
    return;
  }
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (typeof val === "string") {
      if (SECRET_KEY_NAME_RE.test(key) && !isPlaceholderSecretValue(val)) {
        const dedup = `json_secret_field:${location}:${key}`;
        if (!seenKeys.has(dedup)) {
          seenKeys.add(dedup);
          findings.push({
            ruleId: "hardcoded_secret_assignment",
            location,
            detail: `Hardcoded secret literal detected in JSON field "${key}"`
          });
        }
      }
    } else if (val !== null && typeof val === "object") {
      scanJsonObjectForSecrets(val, location, findings, seenKeys, depth + 1);
    }
  }
}

interface CollectedFilesResult {
  readonly files: readonly { readonly path: string; readonly size: number }[];
  readonly truncatedCount: number;
}

function collectProjectFiles(rootDir: string): CollectedFilesResult {
  const files: { readonly path: string; readonly size: number }[] = [];
  let truncatedCount = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 8) {
      truncatedCount += 1;
      return;
    }
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const entry of entries) {
      // Single canonical directory exclusion shared with `bundleProject()` (zero secret-scan bypass).
      if (directoryExclusion(entry) !== undefined) continue;
      const full = path.join(dir, entry);
      let stat;
      try {
        stat = lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        walk(full, depth + 1);
      } else if (stat.isFile()) {
        if (files.length >= MAX_SCAN_FILES) {
          truncatedCount += 1;
          continue;
        }
        files.push({ path: full, size: stat.size });
      }
    }
  };
  walk(rootDir, 0);
  return { files, truncatedCount };
}

function scanLargeFileChunked(
  filePath: string,
  rel: string,
  fileSize: number,
  findings: DeploySecretScanFinding[]
): { readonly sha256: string; readonly bytesRead: number; readonly skippedOversized: boolean } {
  const fileHash = createHash("sha256");
  if (fileSize > MAX_STREAM_SCAN_BYTES) {
    // Hash metadata marker and fail closed with an explicit finding rather than silently passing.
    fileHash.update(`oversized:${fileSize}`, "utf8");
    findings.push({
      ruleId: "unscanned_oversized_file",
      location: rel,
      detail: `File size (${fileSize} bytes) exceeds maximum secret scan limit (${MAX_STREAM_SCAN_BYTES} bytes); cannot verify secret safety`
    });
    return { sha256: fileHash.digest("hex"), bytesRead: 0, skippedOversized: true };
  }

  const matchedRuleIds = new Set<string>();
  const fd = openSync(filePath, "r");
  let bytesReadTotal = 0;
  let encoding: PreflightTextEncoding | undefined;
  let carry = "";
  try {
    const buf = Buffer.allocUnsafe(STREAM_CHUNK_BYTES);
    let firstChunk = true;
    while (true) {
      const n = readSync(fd, buf, 0, STREAM_CHUNK_BYTES, null);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      fileHash.update(slice);
      bytesReadTotal += n;
      if (firstChunk) {
        firstChunk = false;
        encoding = preflightTextEncoding(slice);
      }
      if (encoding !== undefined) {
        // Chunks are an even number of bytes, so each one starts on a UTF-16 unit.
        const chunkText = decodePreflightText(slice, encoding);
        const windowText = carry + chunkText;
        for (const rule of SECRET_RULES) {
          if (matchedRuleIds.has(rule.id)) continue;
          if (rule.pattern.test(windowText)) {
            matchedRuleIds.add(rule.id);
            findings.push({
              ruleId: rule.id,
              location: rel,
              detail: rule.detail
            });
          }
        }
        carry =
          windowText.length > STREAM_OVERLAP_BYTES
            ? windowText.slice(windowText.length - STREAM_OVERLAP_BYTES)
            : windowText;
      }
    }
  } finally {
    closeSync(fd);
  }
  return { sha256: fileHash.digest("hex"), bytesRead: bytesReadTotal, skippedOversized: false };
}

/** Parse `--canary` stage specifier (`auto` -> `[0, 1000, 5000, 10000]`, or integer percentage `1..100`). */
export function parseCanaryStagesBps(spec: string | undefined): readonly number[] {
  if (spec === undefined || spec === "" || spec === "auto") {
    return Object.freeze([0, 1_000, 5_000, 10_000]);
  }
  const trimmedSpec = spec.trim();
  if (trimmedSpec.length === 0) {
    throw new Error(`Invalid --canary schedule ${JSON.stringify(spec)}. Use "auto" or comma-separated percentages 0..100.`);
  }
  if (trimmedSpec.includes(",")) {
    const rawParts = trimmedSpec.split(",").map((s) => s.trim());
    if (rawParts.some((s) => s.length === 0)) {
      throw new Error(`Invalid --canary schedule ${JSON.stringify(spec)}. Empty stage segment is not allowed.`);
    }
    const parts = rawParts.map((s) => Number(s));
    if (parts.some((n) => !Number.isFinite(n) || n < 0 || n > 100)) {
      throw new Error(`Invalid --canary schedule ${JSON.stringify(spec)}. Use "auto" or comma-separated percentages 0..100.`);
    }
    const bps = parts.map((pct) => Math.round(pct * 100));
    const normalized = [
      ...(bps[0] === 0 ? [] : [0]),
      ...bps,
      ...(bps[bps.length - 1] === 10_000 ? [] : [10_000])
    ];
    for (let i = 1; i < normalized.length; i += 1) {
      if (normalized[i]! <= normalized[i - 1]!) {
        throw new Error(`--canary percentages must be strictly increasing: ${JSON.stringify(spec)}`);
      }
    }
    return Object.freeze(normalized);
  }
  const pct = Number(trimmedSpec);
  if (!Number.isFinite(pct) || pct < 1 || pct > 100) {
    throw new Error(`Invalid --canary weight ${JSON.stringify(spec)}. Use "auto" or a percentage from 1 to 100.`);
  }
  const bps = Math.round(pct * 100);
  return Object.freeze(bps === 10_000 ? [0, 10_000] : [0, bps, 10_000]);
}

/** Scrub any raw credential patterns from deploy preflight / build / error output. */
export function scrubDeployCliText(input: string, extraSecrets: readonly string[] = []): string {
  let out = input;
  const sorted = [...new Set(extraSecrets.filter((s) => s.length >= 4))].sort((a, b) => b.length - a.length);
  for (const s of sorted) {
    if (out.includes(s)) out = out.split(s).join("[REDACTED]");
  }
  out = out
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/g, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "[REDACTED]")
    .replace(
      /\b(?:sk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|xox[baprs]-[0-9A-Za-z-]{16,})\b/g,
      "[REDACTED]"
    )
    .replace(/\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)[A-Z0-9_]*)\s*[:=]\s*(['"]?)([^\s'",;}{]{8,})\2/gi, "$1=[REDACTED]");
  return out;
}

/**
 * Execute pre-deploy secret leak scan, capability & manifest preflight, and compute the
 * deterministic SHA-256 content-addressed revision digest without mutating any runtime state.
 */
export function runDeployPreflight(input: {
  readonly projectDir: string;
  readonly deploymentName?: string | undefined;
  readonly mode?: "dry-run" | "canary" | "promote" | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly secretRefs?: readonly string[] | undefined;
  readonly canarySpec?: string | undefined;
  readonly budgetCeilingUsd?: number | undefined;
}): DeployPreflightReport {
  const projectDir = path.resolve(input.projectDir);
  const deploymentName = input.deploymentName ?? path.basename(projectDir);
  const mode = input.mode ?? "dry-run";
  const canaryStagesBps = parseCanaryStagesBps(input.canarySpec);
  const env = input.env ?? {};
  const secretRefs = [...new Set(input.secretRefs ?? [])].sort();
  const envKeys = Object.keys(env).sort();

  const findings: DeploySecretScanFinding[] = [];
  const capabilities: DeployCapabilityCheck[] = [];
  const digestHash = createHash("sha256");
  digestHash.update(`omega-deploy-revision/v1\0${deploymentName}\0`, "utf8");

  const dirExists = existsSync(projectDir) && statSync(projectDir).isDirectory();
  capabilities.push({
    id: "project_directory",
    passed: dirExists,
    detail: dirExists ? `Project directory readable: ${projectDir}` : `Project directory missing: ${projectDir}`
  });

  let manifestOk = false;
  let manifestDetail = "No deployable Omega/Studio/Agent manifest found (expected omega.studio.json, omega.agent.json, or langgraph.json).";
  if (dirExists) {
    try {
      const checked = checkDeployProject(projectDir, undefined, { bundleOnly: true });
      manifestOk = true;
      manifestDetail = `Project validated (${checked.source}, ${checked.entries.length} entry/entries)`;
    } catch (error) {
      manifestOk = false;
      manifestDetail = error instanceof Error ? error.message : String(error);
    }
  }
  capabilities.push({
    id: "project_manifest",
    passed: manifestOk,
    detail: manifestDetail
  });

  const envNamesValid = envKeys.every((k) => CANONICAL_KEY_RE.test(k));
  const secretNamesValid = secretRefs.every((k) => CANONICAL_KEY_RE.test(k));
  capabilities.push({
    id: "env_and_secret_hygiene",
    passed: envNamesValid && secretNamesValid,
    detail: envNamesValid && secretNamesValid
      ? `${envKeys.length} plain env key(s) and ${secretRefs.length} secret ref(s) validated`
      : "Invalid non-canonical env or secret variable name detected"
  });

  if (input.budgetCeilingUsd !== undefined) {
    const budgetOk = Number.isFinite(input.budgetCeilingUsd) && input.budgetCeilingUsd > 0;
    capabilities.push({
      id: "budget_ceiling",
      passed: budgetOk,
      detail: budgetOk
        ? `Deployment hard budget ceiling: $${input.budgetCeilingUsd.toFixed(2)}`
        : `Invalid budget ceiling: ${input.budgetCeilingUsd}`
    });
  }

  // Scan plain --env values for accidental raw secret injection (secrets MUST use --secret NAME).
  for (const key of envKeys) {
    const val = env[key] ?? "";
    const envFindingsBefore = findings.length;
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(`${key}=${val}`) || rule.pattern.test(val)) {
        findings.push({
          ruleId: rule.id,
          location: `--env ${key}`,
          detail: `${rule.detail} in plain --env (use --secret ${key} instead)`
        });
      }
    }
    if (findings.length === envFindingsBefore && SECRET_KEY_NAME_RE.test(key) && !isPlaceholderSecretValue(val)) {
      findings.push({
        ruleId: "plain_env_secret",
        location: `--env ${key}`,
        detail: `Secret-named variable passed via plain --env (use --secret ${key} instead)`
      });
    }
  }

  // Scan project source/config files and fold deterministic content hashes into revisionDigest.
  const collected = dirExists ? collectProjectFiles(projectDir) : { files: [], truncatedCount: 0 };
  if (collected.truncatedCount > 0) {
    findings.push({
      ruleId: "scan_limit_exceeded",
      location: projectDir,
      detail: `${collected.truncatedCount} file(s) or nested directories exceeded secret scan limits; cannot guarantee zero leaks`
    });
  }
  const seenJsonSecrets = new Set<string>();
  let totalScannedBytes = 0;

  for (const { path: filePath, size: fileSize } of collected.files) {
    const rel = path.relative(projectDir, filePath).split(path.sep).join("/");
    if (totalScannedBytes + Math.min(fileSize, MAX_STREAM_SCAN_BYTES) > MAX_TOTAL_SCAN_BYTES) {
      findings.push({
        ruleId: "scan_limit_exceeded",
        location: rel,
        detail: `Total project scan byte budget (${MAX_TOTAL_SCAN_BYTES} bytes) exceeded before scanning ${rel}`
      });
      continue;
    }

    if (fileSize > MAX_INLINE_READ_BYTES) {
      let chunked: { readonly sha256: string; readonly bytesRead: number; readonly skippedOversized: boolean };
      try {
        chunked = scanLargeFileChunked(filePath, rel, fileSize, findings);
      } catch {
        continue;
      }
      totalScannedBytes += chunked.bytesRead;
      digestHash.update(rel, "utf8");
      digestHash.update("\0", "utf8");
      digestHash.update(chunked.sha256, "utf8");
      digestHash.update("\n", "utf8");
      continue;
    }

    let raw: Buffer;
    try {
      raw = readFileSync(filePath);
    } catch {
      continue;
    }
    totalScannedBytes += raw.length;
    digestHash.update(rel, "utf8");
    digestHash.update("\0", "utf8");
    digestHash.update(createHash("sha256").update(raw).digest("hex"), "utf8");
    digestHash.update("\n", "utf8");

    // Text is read as UTF-8 or UTF-16; other binary files are not scanned.
    const encoding = preflightTextEncoding(raw);
    if (encoding === undefined) continue;
    const text = decodePreflightText(raw, encoding);
    const matchedRules = new Set<string>();
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(text)) {
        matchedRules.add(rule.id);
        findings.push({
          ruleId: rule.id,
          location: rel,
          detail: rule.detail
        });
      }
    }

    // Structured JSON secret scan catches camelCase ("apiKey", "dbPassword") & nested JSON keys reliably.
    if (rel.toLowerCase().endsWith(".json")) {
      try {
        const parsed: unknown = JSON.parse(text);
        scanJsonObjectForSecrets(parsed, rel, findings, seenJsonSecrets);
      } catch {
        // non-JSON or JSONC already scanned by regex rules above
      }
    }

    // Dotenv files (.env, .env.local, .env.production, etc. excluding .example/.sample/.template)
    const baseName = path.basename(filePath).toLowerCase();
    if (
      (baseName === ".env" || baseName.startsWith(".env.")) &&
      !baseName.endsWith(".example") &&
      !baseName.endsWith(".sample") &&
      !baseName.endsWith(".template") &&
      !matchedRules.has("unquoted_secret_assignment") &&
      !matchedRules.has("hardcoded_secret_assignment")
    ) {
      for (const line of text.split(/\r?\n/u)) {
        const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+?)\s*$/u.exec(line);
        if (!m) continue;
        const envKey = m[1]!;
        let envVal = m[2]!.trim();
        if (
          (envVal.startsWith("\"") && envVal.endsWith("\"")) ||
          (envVal.startsWith("'") && envVal.endsWith("'"))
        ) {
          envVal = envVal.slice(1, -1);
        }
        if (SECRET_KEY_NAME_RE.test(envKey) && !isPlaceholderSecretValue(envVal)) {
          findings.push({
            ruleId: "dotenv_secret_assignment",
            location: rel,
            detail: `Unmasked secret "${envKey}" detected in ${baseName}`
          });
          break;
        }
      }
    }
  }

  // Fold env KEYS and secret REF NAMES (never values!) into content-addressed revision digest.
  digestHash.update(JSON.stringify({ envKeys, secretRefs, canaryStagesBps }), "utf8");
  const revisionDigest = `sha256:${digestHash.digest("hex")}`;

  const secretScanPassed = findings.length === 0;
  const capabilitiesPassed = capabilities.every((c) => c.passed);

  return Object.freeze({
    schemaVersion: OMEGA_DEPLOY_PREFLIGHT_SCHEMA,
    ok: secretScanPassed && capabilitiesPassed,
    mode,
    projectDir,
    deploymentName,
    revisionDigest,
    scannedFiles: collected.files.length,
    canaryStagesBps,
    secretScan: Object.freeze({
      passed: secretScanPassed,
      findings: Object.freeze(findings)
    }),
    capabilities: Object.freeze(capabilities),
    envKeys: Object.freeze(envKeys),
    secretRefs: Object.freeze(secretRefs),
    ...(input.budgetCeilingUsd !== undefined ? { budgetCeilingUsd: input.budgetCeilingUsd } : {})
  });
}

/** Render human-readable preflight lines (zero secret values). */
export function formatDeployPreflightLines(report: DeployPreflightReport): readonly string[] {
  const stages = report.canaryStagesBps.map((bps) => `${bps / 100}%`).join(" -> ");
  const lines = [
    `Deploy preflight (${report.mode}): ${report.ok ? "PASS" : "BLOCKED"}`,
    `  Deployment       ${report.deploymentName}`,
    `  Revision digest  ${report.revisionDigest}`,
    `  Canary schedule  ${stages}`,
    `  Secret scan      ${report.secretScan.passed ? `PASS (${report.scannedFiles} files, 0 leaks)` : `BLOCKED (${report.secretScan.findings.length} finding(s))`}`
  ];
  for (const finding of report.secretScan.findings) {
    lines.push(`    - [${finding.ruleId}] ${finding.location}: ${finding.detail}`);
  }
  for (const cap of report.capabilities) {
    lines.push(`  Check [${cap.passed ? "OK" : "FAIL"}]     ${cap.id}: ${cap.detail}`);
  }
  return lines;
}

/**
 * Intercept ergonomic frontier flags (`--dry-run`, `--canary`, `--promote`, `--rollback`, `--status`)
 * at the top of `deployCommand`:
 *   - `--status` -> normalizes to `status ...`
 *   - `--rollback` -> normalizes to `rollback ...`
 *   - `--dry-run` / `--canary` / `--promote` (when dry-run or local preflight) -> runs preflight report.
 */
export interface FrontierDeployIntercept {
  readonly kind: "rewrite" | "handled";
  readonly rewrittenArgs?: readonly string[] | undefined;
  readonly exitCode?: number | undefined;
}

const DRY_RUN_BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--dry-run",
  "--promote",
  "--json",
  "--local-docker",
  "--no-studio",
  "--no-project-env",
  "--rebuild-runtime",
  "--keep-data",
  "--yes",
  "--managed",
  "--unmanaged",
  "--reset-settings",
  "--platform"
]);

const DRY_RUN_VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--project",
  "-p",
  "--name",
  "--budget-ceiling",
  "--env",
  "--secret",
  "--port",
  "--region",
  "--control-plane",
  "--token-file",
  "--target",
  "--env-file",
  "--env-name",
  "--prefix",
  "--runtime-image",
  "--base-image",
  "--image-uri",
  "--image-credential",
  "--timeout",
  "--drain-timeout",
  "--run-store",
  "--memory",
  "--cpus",
  "--keep-images",
  "--org",
  "--workspace",
  "--out"
]);

export function interceptFrontierDeployArgs(
  args: readonly string[],
  io: { readonly print: (line: string) => void; readonly printError: (line: string) => void },
  cwd = process.cwd(),
  processEnv: NodeJS.ProcessEnv = process.env
): FrontierDeployIntercept | undefined {
  if (args.length === 0) return undefined;
  // Never intercept --help / -h.
  if (args.includes("--help") || args.includes("-h")) return undefined;

  const first = args[0]!;
  // Ergonomic flag aliases: `omega deploy --status ...` and `omega deploy --rollback <rev> ...`
  if (first === "--status") {
    return { kind: "rewrite", rewrittenArgs: ["status", ...args.slice(1)] };
  }
  if (first.startsWith("--rollback=")) {
    const rev = first.slice("--rollback=".length);
    if (rev.length > 0) {
      return { kind: "rewrite", rewrittenArgs: ["rollback", rev, ...args.slice(1)] };
    }
  }
  if (first === "--rollback") {
    const next = args[1];
    const hasRevisionFlag = args.some((a) => a === "--revision" || a.startsWith("--revision="));
    if ((next !== undefined && /^[1-9][0-9]{0,14}$/.test(next)) || hasRevisionFlag || args.includes("--local-docker")) {
      return { kind: "rewrite", rewrittenArgs: ["rollback", ...args.slice(1)] };
    }
    // A canary rollback (no revision) is refused in `deploy-command.ts`: canary rollouts cannot shift live traffic yet.
    return undefined;
  }

  // DJ-001: Restrict early local preflight return STRICTLY to `--dry-run`.
  // `--canary` and `--promote` without `--dry-run` are refused in `deploy-command.ts`, never reported as done.
  const hasDryRun = args.includes("--dry-run");
  if (!hasDryRun) {
    return undefined;
  }

  const hasPromote = args.includes("--promote");
  const hasCanary = args.some((a) => a === "--canary" || a.startsWith("--canary="));

  let projectDir = cwd;
  let explicitProjectDir = false;
  let positionalProjectDir: string | undefined;
  let deploymentName: string | undefined;
  let canarySpec: string | undefined;
  let budgetCeilingUsd: number | undefined;
  let region: string | undefined;
  let controlPlane: string | undefined;
  let json = false;
  const env: Record<string, string> = {};
  const secretRefs: string[] = [];

  const failUsage = (message: string): FrontierDeployIntercept => {
    io.printError(scrubDeployCliText(message, Object.values(env)));
    return { kind: "handled", exitCode: 2 };
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith("-")) {
      if (positionalProjectDir !== undefined || explicitProjectDir) {
        return failUsage(`Unexpected positional argument ${JSON.stringify(arg)}. Pass a single project directory or --project <dir>.`);
      }
      positionalProjectDir = path.resolve(cwd, arg);
      projectDir = positionalProjectDir;
      continue;
    }

    const eqIdx = arg.indexOf("=");
    const flagName = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
    const inlineValue = eqIdx > 0 ? arg.slice(eqIdx + 1) : undefined;

    if (flagName === "--canary") {
      if (inlineValue !== undefined) {
        canarySpec = inlineValue;
      } else {
        const peek = args[i + 1];
        if (peek !== undefined && !peek.startsWith("-")) {
          canarySpec = peek;
          i += 1;
        } else {
          canarySpec = "auto";
        }
      }
      continue;
    }

    if (DRY_RUN_BOOLEAN_FLAGS.has(flagName)) {
      if (inlineValue !== undefined) {
        return failUsage(`${flagName} takes no value.`);
      }
      if (flagName === "--json") json = true;
      continue;
    }

    if (!DRY_RUN_VALUE_FLAGS.has(flagName)) {
      return failUsage(`Unknown omega deploy option ${JSON.stringify(arg)}.`);
    }

    const value = inlineValue !== undefined ? inlineValue : args[++i];
    if (value === undefined || (inlineValue === undefined && value.startsWith("--"))) {
      return failUsage(`${flagName} requires a value.`);
    }

    if (flagName === "--project" || flagName === "-p") {
      if (positionalProjectDir !== undefined) {
        return failUsage("Specify either a positional project path or --project, not both.");
      }
      explicitProjectDir = true;
      projectDir = path.resolve(cwd, value);
    } else if (flagName === "--name") {
      if (!regExpTest(DEPLOYMENT_NAME_PATTERN, value)) {
        return failUsage(`Invalid --name ${JSON.stringify(value)}: use lowercase letters, digits and dashes, starting with a letter, at most 40 characters.`);
      }
      deploymentName = value;
    } else if (flagName === "--budget-ceiling") {
      const parsedBudget = Number(value);
      if (!Number.isFinite(parsedBudget) || parsedBudget <= 0) {
        return failUsage(`--budget-ceiling must be a positive finite number, got ${JSON.stringify(value)}.`);
      }
      budgetCeilingUsd = parsedBudget;
    } else if (flagName === "--env") {
      const eq = value.indexOf("=");
      if (eq <= 0) return failUsage("--env takes NAME=value.");
      const key = value.slice(0, eq);
      const problem = deployEnvNameProblem(key);
      if (problem !== undefined) return failUsage(problem);
      env[key] = value.slice(eq + 1);
    } else if (flagName === "--secret") {
      const problem = deployEnvNameProblem(value);
      if (problem !== undefined) return failUsage(problem);
      secretRefs.push(value);
    } else if (flagName === "--port") {
      const portNum = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return failUsage(`--port must be an integer from 1 to 65535, got ${JSON.stringify(value)}.`);
      }
    } else if (flagName === "--region") {
      region = value;
    } else if (flagName === "--control-plane") {
      try {
        controlPlaneBase(value);
      } catch (error) {
        return failUsage(error instanceof Error ? error.message : String(error));
      }
      controlPlane = value;
    } else if (flagName === "--timeout") {
      const sec = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!Number.isInteger(sec) || sec < 1) {
        return failUsage(`--timeout must be a positive integer, got ${JSON.stringify(value)}.`);
      }
    } else if (flagName === "--drain-timeout") {
      const sec = /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
      if (!Number.isInteger(sec) || sec < 1 || sec > 3600) {
        return failUsage(`--drain-timeout must be a whole number of seconds from 1 to 3600, got ${JSON.stringify(value)}.`);
      }
    } else if (flagName === "--keep-images") {
      const count = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!Number.isInteger(count) || count < 2 || count > 100) {
        return failUsage(`--keep-images must be a whole number from 2 to 100, got ${JSON.stringify(value)}.`);
      }
    } else if (flagName === "--run-store") {
      if (value !== "sqlite" && value !== "postgres") {
        return failUsage(`--run-store must be sqlite or postgres, got ${JSON.stringify(value)}.`);
      }
    } else if (flagName === "--memory") {
      if (!/^[1-9][0-9]*[bkmg]$/i.test(value)) {
        return failUsage(`--memory must be a whole number with b, k, m or g, got ${JSON.stringify(value)}.`);
      }
    } else if (flagName === "--cpus") {
      const num = Number(value);
      if (!Number.isFinite(num) || num <= 0) {
        return failUsage(`--cpus must be a positive number, got ${JSON.stringify(value)}.`);
      }
    }
  }

  if (region !== undefined) {
    try {
      regionalControlPlane(region, controlPlane, processEnv);
    } catch (error) {
      return failUsage(error instanceof Error ? error.message : String(error));
    }
  }

  let report: DeployPreflightReport;
  try {
    report = runDeployPreflight({
      projectDir,
      deploymentName,
      mode: hasPromote ? "promote" : hasCanary ? "canary" : "dry-run",
      env,
      secretRefs,
      canarySpec,
      budgetCeilingUsd
    });
  } catch (error) {
    return failUsage(error instanceof Error ? error.message : String(error));
  }

  if (json) {
    io.print(JSON.stringify(report, null, 2));
  } else {
    for (const line of formatDeployPreflightLines(report)) {
      if (report.ok) io.print(line);
      else io.printError(line);
    }
  }
  return { kind: "handled", exitCode: report.ok ? 0 : 1 };
}
