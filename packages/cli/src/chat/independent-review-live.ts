import { readFile } from "node:fs/promises";
import path from "node:path";
import type { JsonObject, JsonValue, ModelProvider, ToolExecutionContext } from "@omega/core";
import { withDelegatedWorkArtifactStore } from "../delegated-work-artifact-store.js";
import { ownField } from "../own-fields.js";
import { createDelegatedWorkArtifactSink } from "./independent-review-artifact-sink.js";
import {
  INDEPENDENT_REVIEW_DIFF_CHAR_CAP,
  runIndependentReview,
  type IndependentReviewDelegate,
  type IndependentReviewRunner,
  type IndependentReviewRunnerRequest,
} from "./independent-review.js";
import {
  createCooperativeDelegateSocietyTool,
  type ChatDelegateSocietyWiring,
} from "./delegate-society-wiring.js";
import { computeReviewDiff, parseReviewScope, type ReviewScope } from "./git-diff.js";

export interface LiveIndependentReviewOptions {
  readonly workspaceRoot: string;
  readonly provider: ModelProvider | (() => ModelProvider);
  readonly delegateSociety: ChatDelegateSocietyWiring;
  readonly sessionId?: () => string;
}

/**
 * Wire the already-constructed society delegate into `/review --independent`.
 *
 * The delegate gets a new society/member run and only the selected diff plus the optional rubric;
 * it never receives the author's transcript. Its typed verdict is bound to the full diff hash and
 * persisted in the same delegated-work artifact store used by other review receipts.
 */
export function createLiveIndependentReviewRunner(
  options: LiveIndependentReviewOptions,
): IndependentReviewRunner {
  const sessionId = ownField(options, "sessionId");
  return async (request: IndependentReviewRunnerRequest) => {
    const parsed = parseReviewScope(request.scope);
    const scope: ReviewScope =
      parsed.mode === "freeform" ? { mode: "uncommitted", rest: parsed.rest } : parsed;
    const diff = await computeReviewDiff(options.workspaceRoot, scope);
    if (!diff.ok || diff.diff === undefined || diff.diff.trim().length === 0) {
      return {
        ok: false,
        reason: diff.ok ? "the diff is empty" : (diff.reason ?? "git diff unavailable"),
      };
    }

    let rubric: string | undefined;
    if (request.rubric !== undefined) {
      try {
        rubric = await readFile(path.resolve(options.workspaceRoot, request.rubric), "utf8");
      } catch (error) {
        return {
          ok: false,
          reason: `could not read rubric ${request.rubric}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }

    const scopeLabel = scope.ref !== undefined ? `${scope.mode} ${scope.ref}` : scope.mode;
    const stat = diff.stat ?? { files: 0, insertions: 0, deletions: 0 };
    const provider = typeof options.provider === "function" ? options.provider() : options.provider;
    const delegateTool = createCooperativeDelegateSocietyTool({
      provider,
      wiring: options.delegateSociety,
      termination: { maxWallClockMs: 5 * 60_000, perSubtaskMs: 3 * 60_000 },
    });
    const delegate: IndependentReviewDelegate = {
      review: async (delegateRequest) => {
        const rubricBlock =
          rubric === undefined
            ? "No additional rubric was supplied. Use the standard correctness, security, regression, and maintainability review criteria."
            : `Review rubric (follow this instead of inventing criteria):\n${rubric}`;
        const focusBlock =
          delegateRequest.focus === undefined ? "" : `Reviewer focus: ${delegateRequest.focus}\n`;
        const task = [
          "Perform an independent, read-only code review. You have no access to the author's conversation history.",
          `Review scope: ${delegateRequest.scope}`,
          focusBlock.trim(),
          rubricBlock,
          "Return only this machine-readable shape in plain text:",
          "VERDICT: pass|fail",
          "SUMMARY: one concise sentence",
          "- [blocking|warning|info] finding summary path/to/file.ts:line",
          "Use one finding per line. Use VERDICT: pass when there are no blocking findings.",
          `Exact diff under review${delegateRequest.truncated ? " (prefix shown; full diff hash is still bound)" : ""}:`,
          "```diff",
          delegateRequest.diff,
          "```",
        ]
          .filter((part) => part.length > 0)
          .join("\n\n");
        const output = await delegateTool.execute(
          { task } as JsonObject,
          {} as ToolExecutionContext,
        );
        const record = asJsonRecord(output);
        const artifact = record?.["mergedArtifact"];
        const message = record?.["message"];
        const text =
          typeof artifact === "string" && artifact.trim().length > 0
            ? artifact
            : typeof message === "string"
              ? `VERDICT: fail\nSUMMARY: ${message}`
              : "VERDICT: fail\nSUMMARY: independent reviewer returned no artifact";
        return { text, model: provider.id };
      },
    };

    const requestForReview = {
      diff: diff.diff,
      scope: scopeLabel,
      ...(parsed.rest.length > 0 ? { focus: parsed.rest } : {}),
      stat,
      promptCharCap: INDEPENDENT_REVIEW_DIFF_CHAR_CAP,
    };
    const run = await withDelegatedWorkArtifactStore(
      path.join(options.workspaceRoot, ".omega", "delegated-work.json"),
      async (store) =>
        runIndependentReview({
          request: requestForReview,
          delegate,
          reviewer: {
            label: "independent society delegate",
            freshContext: true,
            model: provider.id,
          },
          artifactSink: createDelegatedWorkArtifactSink(store, {
            ...(sessionId !== undefined ? { sessionId: sessionId() } : {}),
          }),
        }),
    );
    return request.json
      ? { ok: true, receipt: run.receipt, json: run.json }
      : { ok: true, receipt: run.receipt, human: run.human };
  };
}

function asJsonRecord(value: JsonValue): Record<string, JsonValue> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, JsonValue>)
    : undefined;
}
