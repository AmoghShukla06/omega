import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { redactSensitiveText } from "../local-diagnostics.js";
import { safeTuiErrorDetail } from "./error-safety.js";

const FAILURE_BUNDLE_PROTOCOL = "omega-failure-bundle/v1";
const FAILURE_BUNDLE_DIR = ".omega/failure-bundles";
const MAX_PROMPT_CHARS = 500;
const MAX_DETAIL_CHARS = 800;
const FAILURE_ID_RE = /^failure-[0-9a-f-]{20,80}$/u;

export interface TurnFailureBundle {
  readonly protocol: typeof FAILURE_BUNDLE_PROTOCOL;
  readonly id: string;
  readonly createdAt: string;
  readonly promptExcerpt: string;
  readonly route: {
    readonly provider?: string;
    readonly model?: string;
    readonly endpoint?: string;
    readonly baseUrlHost?: string;
  };
  readonly error: {
    readonly chain: readonly string[];
    readonly httpStatus?: number;
  };
  readonly timing: {
    readonly queueMs: number;
    readonly firstByteMs?: number;
    readonly totalMs: number;
  };
  readonly retries: number;
  readonly ids: {
    readonly runId?: string;
    readonly traceId?: string;
    readonly sessionId?: string;
  };
}

export interface TurnFailureBundleRef {
  readonly id: string;
  readonly relativePath: string;
  readonly bundle: TurnFailureBundle;
}

export interface WriteTurnFailureBundleInput {
  readonly workspaceRoot: string;
  readonly prompt: string;
  readonly provider?: string;
  readonly model?: string;
  readonly endpoint?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly error: unknown;
  readonly httpStatus?: number;
  readonly queueMs?: number;
  readonly firstByteMs?: number;
  readonly totalMs: number;
  readonly retries: number;
  readonly runId?: string;
  readonly traceId?: string;
  readonly sessionId?: string;
  readonly now?: () => Date;
}

function boundedRedactedText(value: string, limit: number): string {
  const redacted = redactSensitiveText(value)
    .replace(/[\u0000-\u001f\u007f]/gu, " ")
    .trim();
  return redacted.length <= limit ? redacted : `${redacted.slice(0, limit).trimEnd()}…`;
}

function errorChain(error: unknown): readonly string[] {
  const chain: string[] = [];
  const seen = new Set<object>();
  let current: unknown = error;
  while (current !== undefined && current !== null && chain.length < 8) {
    if (typeof current === "object") {
      if (seen.has(current)) break;
      seen.add(current);
    }
    const detail = boundedRedactedText(
      safeTuiErrorDetail(current, MAX_DETAIL_CHARS),
      MAX_DETAIL_CHARS,
    );
    if (detail.length > 0) chain.push(detail);
    current =
      typeof current === "object" && current !== null
        ? (current as { readonly cause?: unknown }).cause
        : undefined;
  }
  return chain.length > 0 ? chain : ["unknown failure"];
}

function endpointHost(env: NodeJS.ProcessEnv | undefined): string | undefined {
  const value = env?.OMEGA_BASE_URL ?? env?.AGENTCC_BASE_URL ?? env?.OMEGA_MODEL_BASE_URL;
  if (value === undefined || value.trim().length === 0) return undefined;
  try {
    return new URL(value).hostname || undefined;
  } catch {
    return undefined;
  }
}

function failureBundleDir(workspaceRoot: string): string {
  return path.join(workspaceRoot, FAILURE_BUNDLE_DIR);
}

function writeJsonAtomic(file: string, value: unknown): void {
  const temporary = `${file}.tmp-${process.pid.toString(36)}`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, file);
}

/** Write a local, redacted bundle. Recording is best-effort and never changes turn behavior. */
export function writeTurnFailureBundle(
  input: WriteTurnFailureBundleInput,
): TurnFailureBundleRef | undefined {
  try {
    const now = input.now ?? (() => new Date());
    const id = `failure-${now().getTime().toString(16)}-${randomUUID().replaceAll("-", "")}`;
    const baseUrlHost = endpointHost(input.env);
    const route = {
      ...(input.provider !== undefined
        ? { provider: boundedRedactedText(input.provider, 120) }
        : {}),
      ...(input.model !== undefined ? { model: boundedRedactedText(input.model, 160) } : {}),
      ...(input.endpoint !== undefined
        ? { endpoint: boundedRedactedText(input.endpoint, 160) }
        : {}),
      ...(baseUrlHost !== undefined ? { baseUrlHost } : {}),
    };
    const bundle: TurnFailureBundle = {
      protocol: FAILURE_BUNDLE_PROTOCOL,
      id,
      createdAt: now().toISOString(),
      promptExcerpt: boundedRedactedText(input.prompt, MAX_PROMPT_CHARS),
      route,
      error: {
        chain: errorChain(input.error),
        ...(input.httpStatus !== undefined ? { httpStatus: input.httpStatus } : {}),
      },
      timing: {
        queueMs: Math.max(0, Math.round(input.queueMs ?? 0)),
        ...(input.firstByteMs !== undefined
          ? { firstByteMs: Math.max(0, Math.round(input.firstByteMs)) }
          : {}),
        totalMs: Math.max(0, Math.round(input.totalMs)),
      },
      retries: Math.max(0, Math.round(input.retries)),
      ids: {
        ...(input.runId !== undefined ? { runId: boundedRedactedText(input.runId, 160) } : {}),
        ...(input.traceId !== undefined
          ? { traceId: boundedRedactedText(input.traceId, 160) }
          : {}),
        ...(input.sessionId !== undefined
          ? { sessionId: boundedRedactedText(input.sessionId, 160) }
          : {}),
      },
    };
    const dir = failureBundleDir(input.workspaceRoot);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${id}.json`);
    writeJsonAtomic(file, bundle);
    return { id, relativePath: path.relative(input.workspaceRoot, file), bundle };
  } catch {
    return undefined;
  }
}

function isBundle(value: unknown): value is TurnFailureBundle {
  const bundle = value as Partial<TurnFailureBundle> | null;
  return (
    bundle !== null &&
    typeof bundle === "object" &&
    bundle.protocol === FAILURE_BUNDLE_PROTOCOL &&
    typeof bundle.id === "string" &&
    FAILURE_ID_RE.test(bundle.id) &&
    typeof bundle.createdAt === "string" &&
    typeof bundle.promptExcerpt === "string" &&
    typeof bundle.route === "object" &&
    bundle.route !== null &&
    typeof bundle.error === "object" &&
    bundle.error !== null &&
    Array.isArray(bundle.error.chain) &&
    typeof bundle.timing === "object" &&
    bundle.timing !== null &&
    typeof bundle.ids === "object" &&
    bundle.ids !== null
  );
}

export function readTurnFailureBundle(
  workspaceRoot: string,
  id: string,
): TurnFailureBundleRef | undefined {
  if (!FAILURE_ID_RE.test(id)) return undefined;
  const file = path.join(failureBundleDir(workspaceRoot), `${id}.json`);
  try {
    const bundle: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isBundle(bundle)
      ? { id, relativePath: path.relative(workspaceRoot, file), bundle }
      : undefined;
  } catch {
    return undefined;
  }
}

export function readLatestTurnFailureBundle(
  workspaceRoot: string,
): TurnFailureBundleRef | undefined {
  try {
    const ids = readdirSync(failureBundleDir(workspaceRoot))
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -5))
      .filter((id) => FAILURE_ID_RE.test(id))
      .sort()
      .reverse();
    return ids.length > 0 ? readTurnFailureBundle(workspaceRoot, ids[0]!) : undefined;
  } catch {
    return undefined;
  }
}

export function formatTurnFailureBugReport(bundle: TurnFailureBundle): string {
  const route =
    [bundle.route.provider, bundle.route.model, bundle.route.endpoint]
      .filter(Boolean)
      .join(" / ") || "unknown";
  const host = bundle.route.baseUrlHost === undefined ? "unknown" : bundle.route.baseUrlHost;
  const ids =
    [
      bundle.ids.runId && `run=${bundle.ids.runId}`,
      bundle.ids.traceId && `trace=${bundle.ids.traceId}`,
      bundle.ids.sessionId && `session=${bundle.ids.sessionId}`,
    ]
      .filter((value): value is string => value !== undefined)
      .join(" ") || "none";
  return [
    `Omega failure bundle ${bundle.id}`,
    `Prompt: ${bundle.promptExcerpt || "(empty)"}`,
    `Route: ${route} · host=${host}`,
    `HTTP: ${bundle.error.httpStatus ?? "unknown"}`,
    `Error: ${bundle.error.chain.join(" | ")}`,
    `Timing: queue=${bundle.timing.queueMs}ms first-byte=${bundle.timing.firstByteMs === undefined ? "unknown" : `${bundle.timing.firstByteMs}ms`} total=${bundle.timing.totalMs}ms retries=${bundle.retries}`,
    `Ids: ${ids}`,
  ].join("\n");
}

export function formatTurnFailureDetails(ref: TurnFailureBundleRef): string {
  return [
    "",
    "  failure bundle:",
    `    id          : ${ref.id}`,
    `    file        : ${ref.relativePath}`,
    `    route       : ${[ref.bundle.route.provider, ref.bundle.route.model, ref.bundle.route.endpoint].filter(Boolean).join(" / ") || "unknown"}`,
    `    endpoint    : ${ref.bundle.route.baseUrlHost ?? "unknown host"}`,
    `    timing      : queue=${ref.bundle.timing.queueMs}ms · first byte=${ref.bundle.timing.firstByteMs === undefined ? "unknown" : `${ref.bundle.timing.firstByteMs}ms`} · total=${ref.bundle.timing.totalMs}ms`,
    `    retries     : ${ref.bundle.retries}`,
    `    ids         : ${[ref.bundle.ids.runId, ref.bundle.ids.traceId, ref.bundle.ids.sessionId].filter(Boolean).join(" · ") || "none"}`,
    `    error       : ${ref.bundle.error.chain.join(" | ")}`,
    "",
  ].join("\n");
}

export function formatTurnFailureBundleHint(ref: TurnFailureBundleRef): string {
  return `Failure details saved locally: ${ref.relativePath}\nOpen details: /failure ${ref.id}\nCopy for bug report: /failure ${ref.id} --copy`;
}
