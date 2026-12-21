import { createHash } from "node:crypto";
import { ownField } from "../own-fields.js";
import { parseIndependentReviewText } from "./independent-review-parse.js";

/**
 * Independent reviewer (W3-13). `/review --independent` routes the current diff through a
 * FRESH-CONTEXT society delegate — a reviewer that shares no conversation history with the author
 * turn, so its verdict is an independent second opinion rather than the same model grading its own
 * work. The verdict is a typed receipt bound to the sha-256 hash of the exact diff reviewed, stored
 * in the artifact store (see `createDelegatedWorkArtifactSink` in `independent-review-artifact-sink`).
 * Everything here is pure and injectable: the delegate and the artifact sink are supplied by the
 * caller (a fake delegate + an in-memory store in tests, a real society spawn + the on-disk store
 * when wired live), so no network is required to exercise the engine.
 */

export const INDEPENDENT_REVIEW_RECEIPT_PROTOCOL = "omega-independent-review-receipt/v0" as const;

/** Default cap on the diff embedded in the delegate prompt so a huge diff cannot blow its context. */
export const INDEPENDENT_REVIEW_DIFF_CHAR_CAP = 24_000;
/** Default deadline for a fresh-context reviewer. */
export const INDEPENDENT_REVIEW_DEFAULT_TIMEOUT_MS = 120_000;

export type IndependentReviewVerdict = "pass" | "fail";
export type IndependentReviewStatus = "completed" | "timed_out";
export type IndependentReviewFindingSeverity = "blocking" | "warning" | "info";

export interface IndependentReviewFinding {
  readonly severity: IndependentReviewFindingSeverity;
  readonly summary: string;
  readonly file?: string;
  readonly line?: number;
}

export interface IndependentReviewStat {
  readonly files: number;
  readonly insertions: number;
  readonly deletions: number;
}

/** Caller-attested description of the reviewer. `freshContext` is true only when the delegate was
 *  genuinely spawned with no shared history — the receipt reflects the caller's honest claim. */
export interface IndependentReviewReviewer {
  readonly label: string;
  readonly freshContext: boolean;
  readonly model?: string;
}

export interface IndependentReviewArtifactInfo {
  readonly stored: boolean;
  readonly id?: string;
  readonly artifactId?: string;
  readonly kind?: string;
  readonly ref?: string;
  readonly error?: string;
}

export interface IndependentReviewReceipt {
  readonly protocol: typeof INDEPENDENT_REVIEW_RECEIPT_PROTOCOL;
  readonly receiptId: string;
  readonly reviewedAt: string;
  readonly reviewer: {
    readonly kind: "society-delegate";
    readonly freshContext: boolean;
    readonly label: string;
    readonly model?: string;
  };
  readonly scope: string;
  readonly focus?: string;
  readonly diff: {
    readonly hash: string;
    readonly algorithm: "sha256";
    readonly files: number;
    readonly insertions: number;
    readonly deletions: number;
    readonly chars: number;
    readonly reviewedChars: number;
    readonly truncated: boolean;
  };
  readonly status: IndependentReviewStatus;
  readonly elapsedMs: number;
  readonly timeoutMs: number;
  readonly retryCommand: string;
  readonly verdict?: IndependentReviewVerdict;
  readonly passed: boolean;
  readonly findings: readonly IndependentReviewFinding[];
  readonly findingCount: number;
  readonly blockingCount: number;
  readonly summary: string;
  readonly artifact: IndependentReviewArtifactInfo;
}

export interface IndependentReviewRequest {
  /** The full diff under review — hashed whole to bind the verdict to this exact change set. */
  readonly diff: string;
  /** A short scope label for the receipt (e.g. "uncommitted", "base main"). */
  readonly scope: string;
  readonly focus?: string;
  readonly stat: IndependentReviewStat;
  /** Cap on the diff shown to the delegate; the hash still covers the full diff. */
  readonly promptCharCap?: number;
  /** Maximum time to wait for the delegate. Falls back to the default when omitted. */
  readonly timeoutMs?: number;
}

export interface IndependentReviewDelegateRequest {
  /** The (possibly capped) diff the delegate reviews. */
  readonly diff: string;
  /** sha-256 of the FULL diff under review — the binding identity. */
  readonly diffHash: string;
  readonly scope: string;
  readonly focus?: string;
  readonly stat: IndependentReviewStat;
  readonly truncated: boolean;
  /** Aborted when the review deadline expires; delegates should pass it to their model call. */
  readonly signal?: AbortSignal;
}

export interface IndependentReviewDelegateOutput {
  /** The delegate's raw review text (parsed when structured fields are absent). */
  readonly text: string;
  readonly verdict?: IndependentReviewVerdict;
  readonly findings?: readonly IndependentReviewFinding[];
  readonly summary?: string;
  readonly model?: string;
}

export interface IndependentReviewDelegate {
  review(request: IndependentReviewDelegateRequest): Promise<IndependentReviewDelegateOutput>;
}

/** The verdict content persisted as an artifact (the receipt embeds the returned ref). */
export interface IndependentReviewVerdictArtifact {
  readonly diffHash: string;
  readonly scope: string;
  readonly verdict: IndependentReviewVerdict;
  readonly passed: boolean;
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary: string;
  readonly reviewedAt: string;
  readonly reviewer: IndependentReviewReviewer;
}

export interface IndependentReviewArtifactRef {
  readonly id: string;
  readonly artifactId?: string;
  readonly kind?: string;
  readonly ref?: string;
}

export interface IndependentReviewArtifactSink {
  store(verdict: IndependentReviewVerdictArtifact): Promise<IndependentReviewArtifactRef>;
}

export interface RunIndependentReviewInput {
  readonly request: IndependentReviewRequest;
  readonly delegate: IndependentReviewDelegate;
  readonly reviewer: IndependentReviewReviewer;
  readonly artifactSink?: IndependentReviewArtifactSink;
  /** Optional execution-level override for the request deadline. */
  readonly timeoutMs?: number;
  readonly now?: () => Date;
}

export interface IndependentReviewRunResult {
  readonly receipt: IndependentReviewReceipt;
  readonly json: string;
  readonly human: string;
}

/** Surface-facing request: the raw scope body (control flags stripped) + the output mode. */
export interface IndependentReviewRunnerRequest {
  readonly scope: string;
  readonly json: boolean;
}

/** Surface-facing result. `ok:false` (with `reason`) means no diff was available to review. */
export interface IndependentReviewRunnerResult {
  readonly ok: boolean;
  readonly human?: string;
  readonly json?: string;
  readonly receipt?: IndependentReviewReceipt;
  readonly reason?: string;
}

/**
 * The `/review --independent` entry point wired at the live seam: it resolves the diff for the scope,
 * spawns a fresh-context society delegate, runs the review, and stores the verdict artifact. Injected
 * so the slash surface stays pure and no network is needed in tests.
 */
export type IndependentReviewRunner = (
  request: IndependentReviewRunnerRequest
) => Promise<IndependentReviewRunnerResult>;

/** sha-256 hex of the diff bytes — the identity the verdict is bound to. */
export function computeDiffHash(diff: string): string {
  return createHash("sha256").update(diff, "utf8").digest("hex");
}

const SEVERITY_ORDER: Record<IndependentReviewFindingSeverity, number> = {
  blocking: 0,
  warning: 1,
  info: 2
};

/** Resolve verdict + findings + summary from structured delegate output, falling back to its text. */
export function deriveIndependentReviewVerdict(output: IndependentReviewDelegateOutput): {
  readonly verdict: IndependentReviewVerdict;
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary: string;
} {
  const parsed = parseIndependentReviewText(output.text ?? "");
  const findings = normalizeFindings(output.findings ?? parsed.findings);
  const blocking = findings.some((finding) => finding.severity === "blocking");
  const verdict = output.verdict ?? parsed.verdict ?? (blocking ? "fail" : "pass");
  const summary = firstNonEmpty([
    output.summary,
    parsed.summary,
    verdict === "pass"
      ? `Independent review found no blocking issues (${findings.length} note${findings.length === 1 ? "" : "s"}).`
      : `Independent review requested changes (${findings.filter((f) => f.severity === "blocking").length} blocking).`
  ]);
  return { verdict, findings, summary };
}

function normalizeFindings(findings: readonly IndependentReviewFinding[]): readonly IndependentReviewFinding[] {
  return [...findings]
    .filter((finding) => finding.summary.trim().length > 0)
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]);
}

function firstNonEmpty(values: readonly (string | undefined)[]): string {
  for (const value of values) {
    if (value !== undefined && value.trim().length > 0) {
      return value.trim();
    }
  }
  return "";
}

export interface BuildIndependentReviewReceiptInput {
  readonly diffHash: string;
  readonly stat: IndependentReviewStat;
  readonly diffChars: number;
  readonly reviewedChars: number;
  readonly truncated: boolean;
  readonly scope: string;
  readonly focus?: string;
  readonly reviewer: IndependentReviewReviewer;
  readonly status?: IndependentReviewStatus;
  readonly elapsedMs?: number;
  readonly timeoutMs?: number;
  readonly retryCommand?: string;
  readonly verdict?: IndependentReviewVerdict;
  readonly findings: readonly IndependentReviewFinding[];
  readonly summary: string;
  readonly reviewedAt: string;
  readonly artifact: IndependentReviewArtifactInfo;
}

/** Assemble the typed verdict receipt bound to the diff hash. Pure. */
export function buildIndependentReviewReceipt(input: BuildIndependentReviewReceiptInput): IndependentReviewReceipt {
  const findings = normalizeFindings(input.findings);
  const blockingCount = findings.filter((finding) => finding.severity === "blocking").length;
  const status = ownField(input, "status") ?? "completed";
  const timeoutMs = input.timeoutMs ?? INDEPENDENT_REVIEW_DEFAULT_TIMEOUT_MS;
  return {
    protocol: INDEPENDENT_REVIEW_RECEIPT_PROTOCOL,
    receiptId: `independent-review-${input.diffHash.slice(0, 16)}`,
    reviewedAt: input.reviewedAt,
    reviewer: {
      kind: "society-delegate",
      freshContext: input.reviewer.freshContext,
      label: input.reviewer.label,
      ...(input.reviewer.model !== undefined ? { model: input.reviewer.model } : {})
    },
    scope: input.scope,
    ...(input.focus !== undefined && input.focus.length > 0 ? { focus: input.focus } : {}),
    diff: {
      hash: input.diffHash,
      algorithm: "sha256",
      files: input.stat.files,
      insertions: input.stat.insertions,
      deletions: input.stat.deletions,
      chars: input.diffChars,
      reviewedChars: input.reviewedChars,
      truncated: input.truncated
    },
    status,
    elapsedMs: input.elapsedMs ?? 0,
    timeoutMs,
    retryCommand: input.retryCommand ?? buildRetryCommand(input.scope),
    ...(input.verdict !== undefined ? { verdict: input.verdict } : {}),
    passed: input.verdict === "pass",
    findings,
    findingCount: findings.length,
    blockingCount,
    summary: input.summary,
    artifact: input.artifact
  };
}

/**
 * Orchestrate an independent review: hash the full diff, hand a capped copy to the fresh-context
 * delegate, derive a typed verdict, persist it as an artifact (best-effort, honestly recorded), and
 * return the receipt in both machine and human forms. The delegate gets an abort signal and a local
 * deadline so a stalled model cannot leave the review awaiting forever.
 */
export async function runIndependentReview(input: RunIndependentReviewInput): Promise<IndependentReviewRunResult> {
  const now = input.now ?? (() => new Date());
  const reviewedAt = now().toISOString();
  const startedAtMs = Date.now();
  const fullDiff = input.request.diff;
  const diffHash = computeDiffHash(fullDiff);
  const cap = input.request.promptCharCap ?? INDEPENDENT_REVIEW_DIFF_CHAR_CAP;
  const reviewedDiff = fullDiff.length > cap ? fullDiff.slice(0, cap) : fullDiff;
  const truncated = reviewedDiff.length < fullDiff.length;
  const timeoutMs = resolveReviewTimeout(input.timeoutMs ?? input.request.timeoutMs);
  const controller = new AbortController();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let outcome: { readonly kind: "completed"; readonly output: IndependentReviewDelegateOutput }
    | { readonly kind: "timed_out" };

  try {
    const delegateReview = input.delegate.review({
      diff: reviewedDiff,
      diffHash,
      scope: input.request.scope,
      ...(input.request.focus !== undefined ? { focus: input.request.focus } : {}),
      stat: input.request.stat,
      truncated,
      signal: controller.signal
    });
    const timeout = new Promise<{ readonly kind: "timed_out" }>((resolve) => {
      timeoutHandle = setTimeout(() => {
        controller.abort();
        resolve({ kind: "timed_out" });
      }, timeoutMs);
    });
    outcome = await Promise.race([
      delegateReview.then((output) => ({ kind: "completed" as const, output })),
      timeout
    ]);
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }

  const elapsedMs = Math.max(0, Date.now() - startedAtMs);
  const resolvedModel = outcome.kind === "completed" ? outcome.output.model ?? input.reviewer.model : input.reviewer.model;
  const reviewer: IndependentReviewReviewer = {
    label: input.reviewer.label,
    freshContext: input.reviewer.freshContext,
    ...(resolvedModel !== undefined ? { model: resolvedModel } : {})
  };

  if (outcome.kind === "timed_out") {
    const summary = `Review timed out after ${formatReviewDuration(timeoutMs)}.`;
    const receipt = buildIndependentReviewReceipt({
      diffHash,
      stat: input.request.stat,
      diffChars: fullDiff.length,
      reviewedChars: reviewedDiff.length,
      truncated,
      scope: input.request.scope,
      ...(input.request.focus !== undefined ? { focus: input.request.focus } : {}),
      reviewer,
      status: "timed_out",
      elapsedMs,
      timeoutMs,
      findings: [],
      summary,
      reviewedAt,
      artifact: { stored: false, error: "review timed out before a verdict was produced" }
    });
    return {
      receipt,
      json: `${JSON.stringify({ independentReview: receipt })}\n`,
      human: formatIndependentReviewReceipt(receipt)
    };
  }

  const { verdict, findings, summary } = deriveIndependentReviewVerdict(outcome.output);
  const artifact = await storeVerdict(input.artifactSink, {
    diffHash,
    scope: input.request.scope,
    verdict,
    passed: verdict === "pass",
    findings,
    summary,
    reviewedAt,
    reviewer
  });

  const receipt = buildIndependentReviewReceipt({
    diffHash,
    stat: input.request.stat,
    diffChars: fullDiff.length,
    reviewedChars: reviewedDiff.length,
    truncated,
    scope: input.request.scope,
    ...(input.request.focus !== undefined ? { focus: input.request.focus } : {}),
    reviewer,
    status: "completed",
    elapsedMs,
    timeoutMs,
    verdict,
    findings,
    summary,
    reviewedAt,
    artifact
  });

  return {
    receipt,
    json: `${JSON.stringify({ independentReview: receipt })}\n`,
    human: formatIndependentReviewReceipt(receipt)
  };
}

function resolveReviewTimeout(timeoutMs: number | undefined): number {
  const resolved = timeoutMs ?? INDEPENDENT_REVIEW_DEFAULT_TIMEOUT_MS;
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new RangeError("Independent review timeoutMs must be a finite number greater than zero");
  }
  return resolved;
}

function buildRetryCommand(scope: string): string {
  return scope.length > 0 ? `/review --independent ${scope}` : "/review --independent";
}

function formatReviewDuration(milliseconds: number): string {
  return milliseconds % 1_000 === 0 ? `${milliseconds / 1_000} s` : `${milliseconds} ms`;
}

async function storeVerdict(
  sink: IndependentReviewArtifactSink | undefined,
  verdict: IndependentReviewVerdictArtifact
): Promise<IndependentReviewArtifactInfo> {
  if (sink === undefined) {
    return { stored: false };
  }
  try {
    const ref = await sink.store(verdict);
    return {
      stored: true,
      id: ref.id,
      ...(ref.artifactId !== undefined ? { artifactId: ref.artifactId } : {}),
      ...(ref.kind !== undefined ? { kind: ref.kind } : {}),
      ...(ref.ref !== undefined ? { ref: ref.ref } : {})
    };
  } catch (error) {
    return { stored: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** Human render for the non-JSON surface. */
export function formatIndependentReviewReceipt(receipt: IndependentReviewReceipt): string {
  const context = receipt.reviewer.freshContext ? "fresh-context" : "shared-context";
  const statusLine = receipt.status === "timed_out"
    ? `  ! independent review: timed out after ${formatReviewDuration(receipt.timeoutMs)} · ${context} society delegate`
    : `  ${receipt.passed ? "✓" : "✗"} independent review: ${receipt.passed ? "pass" : "changes requested"} · ${context} society delegate`;
  const lines: string[] = [
    "",
    statusLine,
    `  diff: sha256 ${receipt.diff.hash.slice(0, 12)} · ${receipt.diff.files} file${receipt.diff.files === 1 ? "" : "s"}, +${receipt.diff.insertions}/-${receipt.diff.deletions} (${receipt.scope})`,
    `  elapsed: ${formatReviewDuration(receipt.elapsedMs)}`,
    `  summary: ${receipt.summary}`
  ];
  if (receipt.findings.length > 0) {
    lines.push(`  findings (${receipt.findingCount}, ${receipt.blockingCount} blocking):`);
    for (const finding of receipt.findings.slice(0, 12)) {
      const where = finding.file !== undefined
        ? ` (${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""})`
        : "";
      lines.push(`    • [${finding.severity}] ${finding.summary}${where}`);
    }
    if (receipt.findings.length > 12) {
      lines.push(`    … ${receipt.findings.length - 12} more`);
    }
  } else {
    lines.push("  findings: none");
  }
  if (receipt.status === "timed_out") {
    lines.push(`  retry: ${receipt.retryCommand}`);
  }
  lines.push(
    receipt.artifact.stored
      ? `  artifact: stored ${receipt.artifact.kind ?? "code_review_receipt"} ${receipt.artifact.id ?? ""}`.trimEnd()
      : receipt.artifact.error !== undefined
        ? `  artifact: not stored (${receipt.artifact.error})`
        : "  artifact: not stored (no artifact store on this surface)"
  );
  lines.push("");
  return lines.join("\n");
}
