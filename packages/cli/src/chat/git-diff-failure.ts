/**
 * OMEGA-QA-008 — why `/diff` could not produce a diff, in words the operator can act on.
 *
 * One concern: turning a failed {@link ReviewDiffResult} into a cause and its copy.
 *
 * `/diff` outside a git repository rendered `The diff couldn't complete. [TUI-FILE-002] Check the
 * connection and configuration, then retry.` — a connection/configuration tail for a situation that
 * involves neither, and which never mentions git. The underlying reason string lumped three
 * different causes together ("not a repo, bad ref, or git unavailable"), so the caller had nothing
 * precise to say. Each cause now names itself and the one action that resolves it.
 *
 * The runner discards git's stderr, so the cause is established by probing rather than by parsing an
 * error message — which also keeps this independent of git's localized output.
 */

import type { GitRunner, ReviewDiffResult } from "./git-diff.js";

export type ReviewDiffFailureCause =
  | "not-a-repository"
  | "git-unavailable"
  | "unresolved-base"
  | "missing-ref"
  | "no-scope"
  | "git-failed";

/**
 * Which of the three run-time causes applies. Probes in order of specificity: git present at all,
 * then whether the workspace is inside a work tree.
 */
export async function classifyGitRunFailure(workspaceRoot: string, run: GitRunner): Promise<ReviewDiffFailureCause> {
  try {
    await run(["--version"], workspaceRoot);
  } catch {
    return "git-unavailable";
  }
  try {
    const inside = (await run(["rev-parse", "--is-inside-work-tree"], workspaceRoot)).trim();
    if (inside !== "true") {
      return "not-a-repository";
    }
  } catch {
    return "not-a-repository";
  }
  return "git-failed";
}

/**
 * The transcript message for a failed `/diff`. `workspaceRoot` is named only for the not-a-repository
 * case, where seeing which directory was checked is the whole point.
 */
export function formatReviewDiffFailure(result: ReviewDiffResult, workspaceRoot: string): string {
  switch (result.cause) {
    case "not-a-repository":
      return [
        "/diff needs a git repository — this folder is not one.",
        `  Checked: ${workspaceRoot}`,
        "  Start one here with `git init`, or run chat inside a repo (`omega chat --workspace <path>`).",
        "  /undo reverts edits Omega made with its file tools this session; files written by shell commands need /rewind --files."
      ].join("\n");
    case "git-unavailable":
      return [
        "/diff needs git, which is not available on this machine.",
        "  Install git. /undo reverts edits Omega made with its file tools this session; files written by shell commands need /rewind --files."
      ].join("\n");
    case "unresolved-base":
      return [
        "/diff could not work out which branch to compare against.",
        "  This repo has no origin/HEAD, main, or master.",
        "  Name one: /diff --base <branch>"
      ].join("\n");
    case "missing-ref":
      return [
        "/diff needs a ref for this scope.",
        "  Try: /diff --base <branch> · /diff --commit <ref>"
      ].join("\n");
    case "no-scope":
      return [
        "/diff needs a scope.",
        "  Try: /diff · /diff --staged · /diff --base [ref] · /diff --commit <ref>"
      ].join("\n");
    default:
      return [
        `/diff could not run${result.command !== undefined ? ` \`${result.command}\`` : ""}.`,
        ...(result.reason !== undefined ? [`  git said: ${result.reason}`] : []),
        "  Check the ref exists, then retry."
      ].join("\n");
  }
}
