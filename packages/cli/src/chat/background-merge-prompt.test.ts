/**
 * OMEGA-QA-039 — the merge turn must not end at the merge receipt.
 *
 * An auto-approved organism turn ran four lanes, `/merge-task bg-3` produced
 * `merge-bg-3-2/no_changes`, and the TUI returned to the input with only `[RSI] improved: none`.
 * The review the user asked for was never written. The merge prompt was the cause: it scoped the
 * turn to "review this artifact and decide whether to apply it" and said nothing about the request
 * that started the work, so a compliant model correctly stopped at the merge decision.
 */
import { describe, expect, it } from "vitest";
import { buildMergeBackgroundArtifactPrompt, buildMergeBackgroundBatchPrompt } from "./background-tasks.js";

const artifact = {
  id: "artifact-bg-3",
  taskId: "bg-3",
  agent: "researcher",
  scope: "read-only",
  task: "review the release posture across the repo",
  result: "found three open blockers",
} as never;

describe("buildMergeBackgroundArtifactPrompt", () => {
  it("requires a final answer to the original request in the same turn", () => {
    const prompt = buildMergeBackgroundArtifactPrompt(artifact);
    expect(prompt).toContain("ANSWERING the original request");
    expect(prompt).toContain("in this same turn");
    // A merge receipt must be named as insufficient, or "no_changes" reads as a complete outcome.
    expect(prompt).toContain("A merge receipt is not an answer");
  });

  it("names the request to answer, not just the lane's task label", () => {
    const prompt = buildMergeBackgroundArtifactPrompt(artifact);
    expect(prompt).toContain("Original request to answer before this turn ends: review the release posture across the repo");
  });

  it("offers the honest alternative rather than demanding an answer unconditionally", () => {
    // The brief's second branch: continue to an answer, or state precisely why not. A prompt that
    // only demands an answer invites a fabricated one.
    const prompt = buildMergeBackgroundArtifactPrompt(artifact);
    expect(prompt).toContain("If you cannot answer it, say exactly what is missing");
  });

  it("keeps the existing governance rules intact", () => {
    const prompt = buildMergeBackgroundArtifactPrompt(artifact);
    expect(prompt).toContain("Treat the artifact as advisory evidence, not as already-merged work.");
    expect(prompt).toContain("Existing sandbox, shell approval, and file diff gates still apply.");
  });
});

describe("/merge-task all prompt", () => {
  it("puts each rule on its own line and carries only the clean lanes' artifacts", () => {
    const lane = (id: string) => ({ id, artifact: { ...(artifact as object), id: `artifact-${id}`, taskId: id, task: `the request of ${id}` } }) as never;
    const prompt = buildMergeBackgroundBatchPrompt(
      [
        { taskId: "bg-1", artifactId: "artifact-bg-1", status: "clean", paths: ["a.md"] },
        { taskId: "bg-2", artifactId: "artifact-bg-2", status: "conflict", paths: ["b.md"], conflicts: ["b.md"] }
      ] as never,
      [lane("bg-1"), lane("bg-2")]
    );
    expect(prompt).not.toContain("\\n");
    expect(prompt.split("\n")).toContain("Clean lanes to apply: bg-1");
    expect(prompt).toContain("the request of bg-1");
    expect(prompt).not.toContain("the request of bg-2");
  });
});
