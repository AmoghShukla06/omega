/**
 * Launch-scoped sensitive environment validation, dispatch, and projection redaction.
 * Values exist only for the duration of one provider call and are never placed in
 * ordinary exec input, command evidence, or provider-owned state.
 */
import type { GroundTruthCommandEvidence } from "../../harness-os-contracts.js";
import { SandboxError } from "./errors.js"; import { PODMAN_STEERING_ENVIRONMENT } from "../../container-runtime-trust.js"; import { regExpTest } from "../../own-fields.js";
import {
  supportsSensitiveEnvironment,
  type SandboxExecInput,
  type SandboxExecResult,
  type SandboxOciExecLifecycleEvidence,
  type SandboxOutputObserver,
  type SandboxProvider,
  type SandboxSensitiveEnvironmentVariable,
  type SandboxWorkspace
} from "./types.js";

export const SANDBOX_SENSITIVE_VALUE_REDACTION = "[REDACTED:SENSITIVE_ENV]" as const;

const VALID_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/u;
const MAX_VARIABLES = 128;
const MAX_VALUE_BYTES = 64 * 1024;
const MAX_TOTAL_VALUE_BYTES = 256 * 1024;
const RESERVED_NAMES = new Set([
  "BASH_ENV",
  "CDPATH",
  // The container CLI's own engine selection and client credentials: a value here would re-point the CLI that starts
  // the sandbox at another engine (a deploy host's privileged one).
  "DOCKER_API_VERSION",
  "DOCKER_CERT_PATH",
  "DOCKER_CONFIG",
  "DOCKER_CONTEXT",
  "DOCKER_HOST",
  "DOCKER_TLS_VERIFY",
  "ENV",
  "HOME",
  "IFS",
  "LANG",
  "NODE_OPTIONS",
  "NODE_PATH",
  "OLDPWD",
  "PATH",
  "PERL5OPT",
  "PWD",
  "PYTHONHOME",
  "PYTHONPATH",
  "RUBYOPT",
  "SHELL",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "WINDIR"
]);
const RESERVED_PREFIXES = ["DYLD_", "LD_", "OMEGA_"] as const;

/** Validated, copied launch material shared only between a provider and its immediate child launch. */
export interface ValidatedSensitiveEnvironment {
  readonly entries: readonly SandboxSensitiveEnvironmentVariable[];
  readonly names: readonly string[];
  readonly valuesForRedaction: readonly string[];
  readonly maxValueBytes: number;
}

/**
 * Validate all variables before launch. This is deliberately all-or-nothing and
 * never includes values in an error message.
 */
export function validateSensitiveEnvironment(
  input: SandboxExecInput,
  sensitiveEnv: readonly SandboxSensitiveEnvironmentVariable[]
): ValidatedSensitiveEnvironment {
  if (!Array.isArray(sensitiveEnv) || sensitiveEnv.length === 0 || sensitiveEnv.length > MAX_VARIABLES) {
    throw new SandboxError(
      "invalid_sensitive_environment",
      `Sensitive environment must contain between 1 and ${MAX_VARIABLES} variables.`
    );
  }
  if (
    typeof input.command !== "string" ||
    input.command.length === 0 ||
    (input.args !== undefined &&
      (!Array.isArray(input.args) || input.args.some((argument) => typeof argument !== "string"))) ||
    (input.cwd !== undefined && typeof input.cwd !== "string") ||
    (input.stdin !== undefined && typeof input.stdin !== "string") ||
    (input.envPassthrough !== undefined &&
      (!Array.isArray(input.envPassthrough) ||
        input.envPassthrough.some((name) => typeof name !== "string")))
  ) {
    throw new SandboxError(
      "invalid_sensitive_environment",
      "SandboxExecInput contains an invalid ordinary command field."
    );
  }

  const occupied = new Set([
    ...Object.keys(input.env ?? {}),
    ...(input.envPassthrough ?? [])
  ].map((name) => name.toUpperCase()));
  const seen = new Set<string>();
  const copied: SandboxSensitiveEnvironmentVariable[] = [];
  let totalValueBytes = 0;
  let maxValueBytes = 0;

  for (const entry of sensitiveEnv) {
    if (entry === null || typeof entry !== "object" || typeof entry.name !== "string") {
      throw new SandboxError("invalid_sensitive_environment", "Sensitive environment contains an invalid variable.");
    }
    const name = entry.name;
    if (!VALID_NAME.test(name) || isReservedSensitiveEnvironmentName(name)) {
      throw new SandboxError(
        "invalid_sensitive_environment",
        "Sensitive environment contains an invalid or reserved variable name."
      );
    }
    if (seen.has(name)) {
      throw new SandboxError(
        "invalid_sensitive_environment",
        "Sensitive environment contains duplicate variable names."
      );
    }
    if (occupied.has(name)) {
      throw new SandboxError(
        "invalid_sensitive_environment",
        "Sensitive environment collides with ordinary command environment configuration."
      );
    }
    if (typeof entry.value !== "string" || entry.value.length === 0 || entry.value.includes("\0")) {
      throw new SandboxError(
        "invalid_sensitive_environment",
        "Sensitive environment contains an invalid value."
      );
    }
    const valueBytes = Buffer.byteLength(entry.value);
    totalValueBytes += valueBytes;
    maxValueBytes = Math.max(maxValueBytes, valueBytes);
    if (valueBytes > MAX_VALUE_BYTES || totalValueBytes > MAX_TOTAL_VALUE_BYTES) {
      throw new SandboxError(
        "invalid_sensitive_environment",
        "Sensitive environment exceeds the launch-scoped size limit."
      );
    }
    seen.add(name);
    copied.push({ name, value: entry.value });
  }

  const ordinaryValues = Object.values(input.env ?? {});
  if (ordinaryValues.some((value) => typeof value !== "string")) {
    throw new SandboxError(
      "invalid_sensitive_environment",
      "SandboxExecInput.env must contain only nonsecret string values."
    );
  }
  const ordinaryInputText = [
    input.command,
    ...(input.args ?? []),
    ...(input.cwd === undefined ? [] : [input.cwd]),
    ...(input.stdin === undefined ? [] : [input.stdin]),
    ...Object.keys(input.env ?? {}),
    ...ordinaryValues,
    ...(input.envPassthrough ?? [])
  ];
  if (copied.some(({ value }) => ordinaryInputText.some((ordinary) => ordinary.includes(value)))) {
    throw new SandboxError(
      "invalid_sensitive_environment",
      "Sensitive values must not also appear in ordinary SandboxExecInput fields."
    );
  }

  return {
    entries: copied,
    names: copied.map(({ name }) => name),
    valuesForRedaction: [...new Set(copied.map(({ value }) => value))].sort((left, right) => right.length - left.length),
    maxValueBytes
  };
}

/** True when a name could alter the host/runtime bootstrap instead of configuring the child workload. */
export function isReservedSensitiveEnvironmentName(name: string): boolean {
  const upper = name.toUpperCase();
  return RESERVED_NAMES.has(upper) || regExpTest(PODMAN_STEERING_ENVIRONMENT, upper) || RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** Fail-closed public dispatcher for callers that only hold the base provider interface. */
export function execWithSensitiveEnv(
  provider: SandboxProvider,
  workspace: SandboxWorkspace,
  input: SandboxExecInput,
  sensitiveEnv: readonly SandboxSensitiveEnvironmentVariable[],
  onOutput?: SandboxOutputObserver
): Promise<SandboxExecResult> {
  if (!supportsSensitiveEnvironment(provider)) {
    throw new SandboxError(
      "sensitive_environment_unsupported",
      "Sandbox provider does not support sensitive environment injection."
    );
  }
  return provider.execWithSensitiveEnv(workspace, input, sensitiveEnv, onOutput);
}

/** Build a fresh environment overlay. Call once per launch; never retain the returned object. */
export function sensitiveEnvironmentRecord(
  sensitive: ValidatedSensitiveEnvironment
): Readonly<Record<string, string>> {
  return Object.fromEntries(sensitive.entries.map(({ name, value }) => [name, value]));
}

/** Increase raw capture just enough to avoid truncating through a secret that begins before the public cap. */
export function sensitiveCaptureLimit(publicLimit: number, sensitive: ValidatedSensitiveEnvironment): number {
  return Math.min(Number.MAX_SAFE_INTEGER, publicLimit + Math.max(0, sensitive.maxValueBytes - 1));
}

/** Remove every exact launch value from a string projection. */
export function redactSensitiveText(text: string, sensitive: ValidatedSensitiveEnvironment): string {
  let redacted = text;
  for (const value of sensitive.valuesForRedaction) {
    redacted = redacted.split(value).join(SANDBOX_SENSITIVE_VALUE_REDACTION);
  }
  return redacted;
}

/** Redact and re-cap every externally observable result projection. */
export function redactSensitiveExecResult(
  result: SandboxExecResult,
  sensitive: ValidatedSensitiveEnvironment,
  publicOutputLimit: number
): SandboxExecResult {
  if (result.truncated) {
    const evidence = redactSensitiveProjection(result.evidence, sensitive) as GroundTruthCommandEvidence;
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.length === 0 ? "" : SANDBOX_SENSITIVE_VALUE_REDACTION,
      stderr: result.stderr.length === 0 ? "" : SANDBOX_SENSITIVE_VALUE_REDACTION,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      truncated: true,
      ...(result.signal !== undefined
        ? { signal: redactSensitiveText(result.signal, sensitive) }
        : {}),
      ...(result.cancelled !== undefined ? { cancelled: result.cancelled } : {}),
      evidence: {
        ...evidence,
        ...(evidence.metadata !== undefined
          ? { metadata: { ...evidence.metadata, truncated: true } }
          : {})
      },
      ...(result.ociLifecycle !== undefined
        ? { ociLifecycle: redactSensitiveProjection(result.ociLifecycle, sensitive) }
        : {})
    };
  }
  const streams = redactSensitiveStreamPair(result.stdout, result.stderr, sensitive);
  const stdout = capUtf8(streams.stdout, publicOutputLimit);
  const stderr = capUtf8(streams.stderr, publicOutputLimit);
  const truncated = result.truncated || stdout.truncated || stderr.truncated;
  const projectedEvidence = redactSensitiveProjection(result.evidence, sensitive) as GroundTruthCommandEvidence;
  const evidence: GroundTruthCommandEvidence = {
    ...projectedEvidence,
    ...(projectedEvidence.metadata !== undefined
      ? { metadata: { ...projectedEvidence.metadata, truncated } }
      : {})
  };
  const ociLifecycle = result.ociLifecycle === undefined
    ? undefined
    : redactSensitiveProjection(result.ociLifecycle, sensitive) as SandboxOciExecLifecycleEvidence;

  return {
    exitCode: result.exitCode,
    stdout: stdout.text,
    stderr: stderr.text,
    durationMs: result.durationMs,
    timedOut: result.timedOut,
    truncated,
    ...(result.signal !== undefined
      ? { signal: redactSensitiveText(result.signal, sensitive) }
      : {}),
    ...(result.cancelled !== undefined ? { cancelled: result.cancelled } : {}),
    evidence,
    ...(ociLifecycle !== undefined ? { ociLifecycle } : {})
  };
}

/** Sensitive executions emit only their already-redacted, bounded final projection. */
export function emitRedactedOutput(result: SandboxExecResult, onOutput: SandboxOutputObserver | undefined): void {
  if (onOutput === undefined) return;
  for (const [stream, data] of [["stdout", result.stdout], ["stderr", result.stderr]] as const) {
    if (data.length === 0) continue;
    try {
      onOutput({ stream, data });
    } catch {
      // Observation remains best-effort and cannot alter execution.
    }
  }
}

/** Recursively remove launch values from a serializable provider projection. */
export function redactSensitiveProjection<T>(value: T, sensitive: ValidatedSensitiveEnvironment): T {
  if (typeof value === "string") return redactSensitiveText(value, sensitive) as T;
  if (Array.isArray(value)) {
    return value.map((entry) => redactSensitiveProjection(entry, sensitive)) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        redactSensitiveText(key, sensitive),
        redactSensitiveProjection(entry, sensitive)
      ])
    ) as T;
  }
  return value;
}

function redactSensitiveStreamPair(
  stdout: string,
  stderr: string,
  sensitive: ValidatedSensitiveEnvironment
): { readonly stdout: string; readonly stderr: string } {
  const crossesStreamBoundary = sensitive.valuesForRedaction.some((value) =>
    spansBoundary(stdout, stderr, value) || spansBoundary(stderr, stdout, value)
  );
  if (crossesStreamBoundary) {
    return {
      stdout: stdout.length === 0 ? "" : SANDBOX_SENSITIVE_VALUE_REDACTION,
      stderr: stderr.length === 0 ? "" : SANDBOX_SENSITIVE_VALUE_REDACTION
    };
  }
  return {
    stdout: redactSensitiveText(stdout, sensitive),
    stderr: redactSensitiveText(stderr, sensitive)
  };
}

function spansBoundary(left: string, right: string, value: string): boolean {
  for (let split = 1; split < value.length; split += 1) {
    if (left.endsWith(value.slice(0, split)) && right.startsWith(value.slice(split))) {
      return true;
    }
  }
  return false;
}

function capUtf8(text: string, maxBytes: number): { readonly text: string; readonly truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  return { text: bytes.subarray(0, maxBytes).toString("utf8"), truncated: true };
}

/**
 * Chunk-boundary-safe streaming secret redactor. Holds back only the shortest
 * trailing suffix that matches a proper prefix of any secret value, so normal
 * output streams with zero buffering while secrets split across arbitrary chunk
 * boundaries (even 1 character per chunk) are redacted before emission.
 */
export interface StreamingSecretRedactor {
  /** Feed one stream chunk and return the safe, redacted text ready for immediate emission. */
  push(chunk: string): string;
  /** Flush any remaining buffered tail at end-of-stream, redacting any remaining complete secrets. */
  flush(): string;
  /** Total number of secret occurrences replaced so far. */
  redactedCount(): number;
}

/**
 * Create a {@link StreamingSecretRedactor} from a {@link ValidatedSensitiveEnvironment}
 * or an explicit list of secret strings.
 */
export function createStreamingSecretRedactor(
  source: ValidatedSensitiveEnvironment | readonly string[],
  replacement: string = SANDBOX_SENSITIVE_VALUE_REDACTION
): StreamingSecretRedactor {
  const raw = Array.isArray(source)
    ? source
    : (source as ValidatedSensitiveEnvironment).valuesForRedaction;
  const secrets = [...new Set(raw.filter((value) => typeof value === "string" && value.length > 0))]
    .sort((left, right) => right.length - left.length);
  const maxLen = secrets.reduce((max, value) => Math.max(max, value.length), 0);

  let pending = "";
  let replaced = 0;

  /**
   * Length of the longest non-empty suffix of `text` that is a proper prefix of
   * at least one secret value. Bounded by `maxLen - 1`.
   */
  const properPrefixTailLength = (text: string): number => {
    if (maxLen <= 1 || text.length === 0) return 0;
    const limit = Math.min(text.length, maxLen - 1);
    for (let len = limit; len >= 1; len -= 1) {
      const suffix = text.slice(text.length - len);
      for (const secret of secrets) {
        if (secret.length > len && secret.startsWith(suffix)) {
          return len;
        }
      }
    }
    return 0;
  };

  /**
   * Scan `text` left-to-right. When `finalFlush` is false, stop scanning once we
   * reach a suffix that could still be extended into a longer secret by future chunks.
   */
  const drain = (finalFlush: boolean): string => {
    if (secrets.length === 0) {
      const out = pending;
      pending = "";
      return out;
    }
    if (pending.length === 0) return "";
    let out = "";
    let index = 0;
    while (index < pending.length) {
      const remaining = pending.length - index;
      // Check longest-first secret match starting at `index`.
      let matchedSecret: string | undefined;
      let couldExtendLonger = false;
      for (const secret of secrets) {
        if (remaining >= secret.length) {
          if (pending.startsWith(secret, index)) {
            matchedSecret = secret;
            break;
          }
        } else if (!finalFlush && secret.startsWith(pending.slice(index))) {
          couldExtendLonger = true;
        }
      }
      if (couldExtendLonger) {
        // A longer secret could still complete at `index` once the next chunk arrives.
        break;
      }
      if (matchedSecret !== undefined) {
        out += replacement;
        replaced += 1;
        index += matchedSecret.length;
        continue;
      }
      out += pending[index]!;
      index += 1;
    }
    pending = pending.slice(index);
    if (!finalFlush && pending.length === 0) {
      // Nothing held: check invariant automatically satisfied.
      return out;
    }
    if (!finalFlush && properPrefixTailLength(pending) === 0 && pending.length > 0) {
      // Defensive: should never leave non-prefix bytes unemitted.
      out += pending;
      pending = "";
    }
    return out;
  };

  return {
    push(chunk: string): string {
      if (typeof chunk !== "string" || chunk.length === 0) return "";
      pending += chunk;
      return drain(false);
    },
    flush(): string {
      return drain(true);
    },
    redactedCount(): number {
      return replaced;
    }
  };
}

/** Handle wrapping a {@link SandboxOutputObserver} with per-stream chunk-boundary secret redaction. */
export interface RedactingOutputObserverHandle {
  /** Pass to `exec(..., observer)` to redact stdout and stderr chunks in real time. */
  readonly observer: SandboxOutputObserver;
  /** Flush any held non-secret tails when the command finishes. */
  flush(): void;
  /** Total number of secret occurrences redacted across stdout and stderr. */
  redactedCount(): number;
}

/**
 * Wrap a {@link SandboxOutputObserver} so stdout and stderr are independently redacted
 * across arbitrary chunk boundaries before reaching the caller's callback.
 */
export function createRedactingOutputObserver(
  source: ValidatedSensitiveEnvironment | readonly string[],
  onOutput: SandboxOutputObserver | undefined,
  replacement: string = SANDBOX_SENSITIVE_VALUE_REDACTION
): RedactingOutputObserverHandle {
  const stdoutRedactor = createStreamingSecretRedactor(source, replacement);
  const stderrRedactor = createStreamingSecretRedactor(source, replacement);

  const emit = (stream: "stdout" | "stderr", data: string): void => {
    if (onOutput === undefined || data.length === 0) return;
    try {
      onOutput({ stream, data });
    } catch {
      // Observation remains best-effort and cannot alter execution.
    }
  };

  return {
    observer(chunk): void {
      const redactor = chunk.stream === "stderr" ? stderrRedactor : stdoutRedactor;
      emit(chunk.stream, redactor.push(chunk.data));
    },
    flush(): void {
      emit("stdout", stdoutRedactor.flush());
      emit("stderr", stderrRedactor.flush());
    },
    redactedCount(): number {
      return stdoutRedactor.redactedCount() + stderrRedactor.redactedCount();
    }
  };
}
