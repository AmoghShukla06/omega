import { describe, expect, it } from "vitest";
import { InMemoryOmegaDelegatedWorkArtifactStore } from "@omega/core";
import {
  buildIndependentReviewReceipt,
  computeDiffHash,
  deriveIndependentReviewVerdict,
  formatIndependentReviewReceipt,
  runIndependentReview,
  type IndependentReviewDelegate,
  type IndependentReviewDelegateOutput,
  type IndependentReviewDelegateRequest,
  type IndependentReviewRequest
} from "./independent-review.js";
import { parseIndependentReviewText } from "./independent-review-parse.js";
import { createDelegatedWorkArtifactSink } from "./independent-review-artifact-sink.js";
import {
  createPromptWorkflowSlashCommands,
  type PromptWorkflowSlashContext
} from "./prompt-workflow-surface.js";
import type { IndependentReviewRunner } from "./independent-review.js";

const SAMPLE_DIFF = [
  "diff --git a/src/app.ts b/src/app.ts",
  "index 111..222 100644",
  "--- a/src/app.ts",
  "+++ b/src/app.ts",
  "@@ -1,2 +1,3 @@",
  " const x = 1;",
  "+const y = 2;",
  "-const z = 3;"
].join("\n");

const SAMPLE_STAT = { files: 1, insertions: 1, deletions: 1 };

function delegateReturning(output: IndependentReviewDelegateOutput): {
  readonly delegate: IndependentReviewDelegate;
  readonly seen: IndependentReviewDelegateRequest[];
} {
  const seen: IndependentReviewDelegateRequest[] = [];
  return {
    seen,
    delegate: {
      async review(request: IndependentReviewDelegateRequest): Promise<IndependentReviewDelegateOutput> {
        seen.push(request);
        return output;
      }
    }
  };
}

function request(overrides: Partial<IndependentReviewRequest> = {}): IndependentReviewRequest {
  return { diff: SAMPLE_DIFF, scope: "uncommitted", stat: SAMPLE_STAT, ...overrides };
}

describe("computeDiffHash", () => {
  it("is a deterministic sha-256 hex bound to the exact bytes", () => {
    const hash = computeDiffHash(SAMPLE_DIFF);
    expect(hash).toMatch(/^[0-9a-f]{64}$/u);
    expect(computeDiffHash(SAMPLE_DIFF)).toBe(hash);
    expect(computeDiffHash(`${SAMPLE_DIFF}\n+extra`)).not.toBe(hash);
  });
});

describe("parseIndependentReviewText", () => {
  it("extracts verdict, findings, and summary from free text", () => {
    const parsed = parseIndependentReviewText(
      [
        "Summary: parser change looks risky",
        "VERDICT: fail",
        "- [blocking] off-by-one in loop bound src/app.ts:7",
        "* warning: missing null check",
        "1) nit: rename z",
        "not a finding line"
      ].join("\n")
    );
    expect(parsed.verdict).toBe("fail");
    expect(parsed.summary).toBe("parser change looks risky");
    expect(parsed.findings).toEqual([
      { severity: "blocking", summary: "off-by-one in loop bound src/app.ts:7", file: "src/app.ts", line: 7 },
      { severity: "warning", summary: "missing null check" },
      { severity: "info", summary: "rename z" }
    ]);
  });

  it("recognizes approval synonyms as pass", () => {
    expect(parseIndependentReviewText("verdict: approved").verdict).toBe("pass");
    expect(parseIndependentReviewText("Result - LGTM").verdict).toBe("pass");
    expect(parseIndependentReviewText("no verdict line").verdict).toBeUndefined();
  });
});

describe("deriveIndependentReviewVerdict", () => {
  it("prefers structured fields over parsed text", () => {
    const derived = deriveIndependentReviewVerdict({
      text: "VERDICT: pass",
      verdict: "fail",
      findings: [{ severity: "blocking", summary: "structured blocking" }],
      summary: "explicit summary"
    });
    expect(derived.verdict).toBe("fail");
    expect(derived.summary).toBe("explicit summary");
    expect(derived.findings).toHaveLength(1);
  });

  it("derives fail from a blocking finding when no explicit verdict is given", () => {
    const derived = deriveIndependentReviewVerdict({
      text: "- [blocking] boom src/x.ts:2\n- info: minor"
    });
    expect(derived.verdict).toBe("fail");
    // findings sort blocking-first
    expect(derived.findings.map((f) => f.severity)).toEqual(["blocking", "info"]);
    expect(derived.summary).toContain("requested changes");
  });

  it("derives pass when there are no blocking findings", () => {
    const derived = deriveIndependentReviewVerdict({ text: "- info: tiny nit" });
    expect(derived.verdict).toBe("pass");
    expect(derived.summary).toContain("no blocking issues");
  });
});

describe("buildIndependentReviewReceipt", () => {
  it("binds the receipt id to the diff hash and counts blocking findings", () => {
    const hash = computeDiffHash(SAMPLE_DIFF);
    const receipt = buildIndependentReviewReceipt({
      diffHash: hash,
      stat: SAMPLE_STAT,
      diffChars: SAMPLE_DIFF.length,
      reviewedChars: SAMPLE_DIFF.length,
      truncated: false,
      scope: "uncommitted",
      reviewer: { label: "society reviewer", freshContext: true },
      verdict: "fail",
      findings: [
        { severity: "info", summary: "note" },
        { severity: "blocking", summary: "bug" }
      ],
      summary: "changes requested",
      reviewedAt: "2026-07-05T00:00:00.000Z",
      artifact: { stored: false }
    });
    expect(receipt.protocol).toBe("omega-independent-review-receipt/v0");
    expect(receipt.receiptId).toBe(`independent-review-${hash.slice(0, 16)}`);
    expect(receipt.diff.hash).toBe(hash);
    expect(receipt.diff.algorithm).toBe("sha256");
    expect(receipt.passed).toBe(false);
    expect(receipt.blockingCount).toBe(1);
    expect(receipt.findingCount).toBe(2);
    // blocking sorts first
    expect(receipt.findings[0]?.severity).toBe("blocking");
    expect(receipt.reviewer.freshContext).toBe(true);
  });
});

describe("runIndependentReview", () => {
  it("hands the diff hash to the delegate, builds a bound receipt, and stores it as an artifact", async () => {
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();
    const sink = createDelegatedWorkArtifactSink(store);
    const { delegate, seen } = delegateReturning({
      text: "VERDICT: fail",
      findings: [{ severity: "blocking", summary: "leak in handler src/app.ts:7", file: "src/app.ts", line: 7 }],
      model: "gemini-3.5-flash"
    });

    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "independent society delegate", freshContext: true },
      artifactSink: sink,
      now: () => new Date("2026-07-05T12:00:00.000Z")
    });

    const hash = computeDiffHash(SAMPLE_DIFF);
    expect(seen[0]?.diffHash).toBe(hash);
    expect(result.receipt.verdict).toBe("fail");
    expect(result.receipt.passed).toBe(false);
    expect(result.receipt.reviewer.freshContext).toBe(true);
    expect(result.receipt.reviewer.model).toBe("gemini-3.5-flash");
    expect(result.receipt.diff.hash).toBe(hash);
    expect(result.receipt.diff.truncated).toBe(false);
    expect(result.receipt.artifact.stored).toBe(true);
    expect(result.receipt.artifact.kind).toBe("code_review_receipt");
    expect(result.receipt.artifact.ref).toContain("omega://delegated-work-artifact-records/");

    // the artifact really landed in the store, as a code_review_receipt carrying the diff hash
    const stored = await store.get(result.receipt.artifact.id!);
    expect(stored?.kind).toBe("code_review_receipt");
    expect(stored?.artifact.metadata).toMatchObject({ diffHash: hash, freshContext: true, verdict: "fail" });
    expect((stored?.artifact as { status?: string }).status).toBe("changes_requested");

    expect(result.json).toContain("\"independentReview\"");
    expect(JSON.parse(result.json).independentReview.receiptId).toBe(`independent-review-${hash.slice(0, 16)}`);
  });

  it("hashes the full diff but only shows the delegate a capped copy", async () => {
    const bigDiff = `${SAMPLE_DIFF}\n${"+x".repeat(20_000)}`;
    const { delegate, seen } = delegateReturning({ text: "VERDICT: pass" });
    const result = await runIndependentReview({
      request: request({ diff: bigDiff, promptCharCap: 100 }),
      delegate,
      reviewer: { label: "delegate", freshContext: true }
    });
    expect(seen[0]?.diff.length).toBe(100);
    expect(seen[0]?.truncated).toBe(true);
    expect(seen[0]?.diffHash).toBe(computeDiffHash(bigDiff));
    expect(result.receipt.diff.hash).toBe(computeDiffHash(bigDiff));
    expect(result.receipt.diff.truncated).toBe(true);
    expect(result.receipt.diff.chars).toBe(bigDiff.length);
    expect(result.receipt.diff.reviewedChars).toBe(100);
    // no sink → honest not-stored, no throw
    expect(result.receipt.artifact.stored).toBe(false);
  });

  it("records a passing verdict when the delegate approves and no blocking finding exists", async () => {
    const { delegate } = delegateReturning({ text: "VERDICT: approved\n- info: tiny nit" });
    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "delegate", freshContext: true }
    });
    expect(result.receipt.verdict).toBe("pass");
    expect(result.receipt.passed).toBe(true);
    expect(result.receipt.blockingCount).toBe(0);
  });

  it("times out a stalled delegate, aborts it, and offers a retry without inventing a verdict", async () => {
    let signal: AbortSignal | undefined;
    const delegate: IndependentReviewDelegate = {
      review(request) {
        signal = request.signal;
        return new Promise<IndependentReviewDelegateOutput>(() => {});
      }
    };

    const result = await runIndependentReview({
      request: request({ timeoutMs: 20 }),
      delegate,
      reviewer: { label: "delegate", freshContext: true }
    });

    expect(signal?.aborted).toBe(true);
    expect(result.receipt.status).toBe("timed_out");
    expect(result.receipt.verdict).toBeUndefined();
    expect(result.receipt.passed).toBe(false);
    expect(result.receipt.elapsedMs).toBeGreaterThanOrEqual(20);
    expect(result.receipt.timeoutMs).toBe(20);
    expect(result.receipt.retryCommand).toBe("/review --independent uncommitted");
    expect(result.receipt.summary).toBe("Review timed out after 20 ms.");
    expect(result.human).toContain("timed out after 20 ms");
    expect(result.human).toContain("retry: /review --independent uncommitted");
  });

  it("does not claim fresh context when the caller says the delegate was not fresh", async () => {
    const { delegate } = delegateReturning({ text: "VERDICT: pass" });
    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "same-model reviewer", freshContext: false }
    });
    expect(result.receipt.reviewer.freshContext).toBe(false);
    expect(formatIndependentReviewReceipt(result.receipt)).toContain("shared-context");
  });
});

describe("createDelegatedWorkArtifactSink", () => {
  it("maps pass verdict to an approved code_review_receipt with diff-hash metadata", async () => {
    const store = new InMemoryOmegaDelegatedWorkArtifactStore();
    const sink = createDelegatedWorkArtifactSink(store);
    const ref = await sink.store({
      diffHash: "abc123",
      scope: "base main",
      verdict: "pass",
      passed: true,
      findings: [],
      summary: "clean",
      reviewedAt: "2026-07-05T00:00:00.000Z",
      reviewer: { label: "delegate", freshContext: true, model: "gemini-3.5-flash" }
    });
    expect(ref.kind).toBe("code_review_receipt");
    const stored = await store.get(ref.id);
    expect((stored?.artifact as { status?: string }).status).toBe("approved");
    expect(stored?.tags).toContain("independent");
    expect(stored?.artifact.metadata).toMatchObject({ diffHash: "abc123", reviewerModel: "gemini-3.5-flash" });
  });
});

describe("formatIndependentReviewReceipt", () => {
  it("renders a pass verdict with fresh-context attribution", async () => {
    const { delegate } = delegateReturning({ text: "VERDICT: pass" });
    const result = await runIndependentReview({
      request: request(),
      delegate,
      reviewer: { label: "delegate", freshContext: true }
    });
    const human = formatIndependentReviewReceipt(result.receipt);
    expect(human).toContain("✓ independent review: pass · fresh-context society delegate");
    expect(human).toContain("findings: none");
  });

  it("renders a fail verdict with the findings list", () => {
    const receipt = buildIndependentReviewReceipt({
      diffHash: computeDiffHash(SAMPLE_DIFF),
      stat: SAMPLE_STAT,
      diffChars: SAMPLE_DIFF.length,
      reviewedChars: SAMPLE_DIFF.length,
      truncated: false,
      scope: "uncommitted",
      reviewer: { label: "delegate", freshContext: true },
      verdict: "fail",
      findings: [{ severity: "blocking", summary: "boom", file: "src/app.ts", line: 7 }],
      summary: "requested changes",
      reviewedAt: "2026-07-05T00:00:00.000Z",
      artifact: { stored: true, id: "rec-1", kind: "code_review_receipt" }
    });
    const human = formatIndependentReviewReceipt(receipt);
    expect(human).toContain("✗ independent review: changes requested");
    expect(human).toContain("• [blocking] boom (src/app.ts:7)");
    expect(human).toContain("artifact: stored code_review_receipt rec-1");
  });
});

// ---- surface routing (/review --independent) ----

function surfaceCapture(): { readonly stdout: { write(v: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return { stdout: { write(v: string): boolean { buffer.push(v); return true; } }, text: () => buffer.join("") };
}

function surfaceHarness(runner?: IndependentReviewRunner): {
  readonly out: ReturnType<typeof surfaceCapture>;
  readonly ctx: PromptWorkflowSlashContext;
  readonly run: (line: string) => Promise<void>;
} {
  const out = surfaceCapture();
  const ctx: PromptWorkflowSlashContext = { pendingTurnInput: undefined };
  const commands = createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
    io: { stdout: out.stdout },
    json: false,
    ...(runner !== undefined ? { independentReviewer: runner } : {})
  });
  return {
    out,
    ctx,
    async run(line: string): Promise<void> {
      const command = commands.find((candidate) => candidate.name === "/review");
      await command!.run(line, ctx);
    }
  };
}

describe("/review --independent surface routing", () => {
  it("routes to the injected runner with the flag stripped and prints the verdict without queuing a turn", async () => {
    const seen: Array<{ scope: string; json: boolean }> = [];
    const runner: IndependentReviewRunner = async (req) => {
      seen.push(req);
      return { ok: true, human: "\n  ✓ independent review: pass · fresh-context society delegate\n" };
    };
    const h = surfaceHarness(runner);

    await h.run("/review --independent --uncommitted");

    expect(seen).toEqual([{ scope: "--uncommitted", json: false }]);
    expect(h.ctx.pendingTurnInput).toBeUndefined();
    expect(h.out.text()).toContain("✓ independent review: pass · fresh-context society delegate");
  });

  it("prints the JSON receipt in json mode", async () => {
    const runner: IndependentReviewRunner = async () => ({
      ok: true,
      json: "{\"independentReview\":{\"verdict\":\"fail\"}}\n"
    });
    const h = surfaceHarness(runner);

    await h.run("/review --independent --json");

    expect(h.out.text()).toContain("\"independentReview\"");
    expect(h.ctx.pendingTurnInput).toBeUndefined();
  });

  it("reports honestly when the runner finds no diff", async () => {
    const runner: IndependentReviewRunner = async () => ({ ok: false, reason: "the diff is empty" });
    const h = surfaceHarness(runner);

    await h.run("/review --independent");

    expect(h.out.text()).toContain("--independent: the diff is empty; nothing sent to the reviewer.");
    expect(h.ctx.pendingTurnInput).toBeUndefined();
  });

  it("degrades honestly to a normal queued review when no independent reviewer is wired", async () => {
    const h = surfaceHarness();

    await h.run("/review --independent src/chat");

    const text = h.out.text();
    // f0001 flow-mz-review-cycle: the note used to tell an interactive-chat user to "run /review
    // --independent in interactive chat" — the surface they were already on. No live surface wires the
    // fresh-context reviewer, so the note says that, and the card stops offering the flag as a next step.
    expect(text).not.toContain("in interactive chat");
    expect(text).not.toContain("isn't available on this surface");
    expect(text).toContain("the fresh-context reviewer isn't part of this build");
    expect(text).toContain("not an independent verdict");
    expect(text).not.toMatch(/after: [^\n]*--independent/);
    // still does something useful: queues the normal review prompt
    expect(text).toContain("workflow queued: /review -> model turn");
    expect(h.ctx.pendingTurnInput).toContain("Review src/chat");
  });

  it("advertises --independent only where a reviewer is wired", async () => {
    const plain = surfaceHarness();
    await plain.run("/review src/chat");
    expect(plain.out.text()).toContain("workflow queued: /review -> model turn");
    expect(plain.out.text()).not.toContain("--independent");

    const wired = surfaceHarness(async () => ({ ok: true, human: "\n  ✓ independent review: pass\n" }));
    await wired.run("/review src/chat");
    expect(wired.out.text()).toMatch(/after: [^\n]*\/review --independent/);
  });

  it("names the flag in the /review summary only where a reviewer is wired", () => {
    const summaryOf = (runner?: IndependentReviewRunner): string =>
      createPromptWorkflowSlashCommands<PromptWorkflowSlashContext>({
        io: { stdout: { write: () => true } },
        json: false,
        ...(runner !== undefined ? { independentReviewer: runner } : {})
      }).find((command) => command.name === "/review")!.summary;
    expect(summaryOf()).not.toContain("--independent");
    expect(summaryOf(async () => ({ ok: false }))).toContain("[--independent]");
  });
});
