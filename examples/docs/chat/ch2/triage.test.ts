// "Triage release blockers through an MCP server": the scripted model plays the researcher and the
// main agent; the test checks what the real chat did with a real MCP server. The researcher is
// offered only the trusted server's read-only tools and reads the tracker through them; the main
// agent's comment needs approval, which a piped session cannot give, so the tracker is unchanged; the
// tool kept out by per-tool selection is offered to no one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { at } from "./chat-driver.ts";
import { describe, ISSUES, main, sessionLines } from "./triage.ts";

test("a read-only researcher reads the tracker; the main agent's write asks and is declined", async () => {
  const run = await main();
  assert.ok(run.configMatchesPage, "the ~/.omega/config.json entry is the JSON the page shows");
  assert.deepEqual(run.transcript.map((entry) => entry.line), sessionLines());

  const byRule = new Map(run.offered.map((entry) => [entry.rule, entry.tools]));
  assert.deepEqual(byRule.get("researcher reads RELEASE.md"), ["tracker_get_issue", "tracker_list_issues"]);
  assert.deepEqual(byRule.get("main agent comments on ISS-101"), [
    "tracker_comment_on_issue",
    "tracker_get_issue",
    "tracker_list_issues",
    "tracker_mcp_prompts",
    "tracker_mcp_resources"
  ]);
  assert.ok(run.offered.every((entry) => !entry.tools.includes("tracker_close_issue")), "close_issue is kept out");

  const delegate = run.transcript[1]!.records.at(-1)!;
  assert.equal(at(delegate, "delegate.target.scope"), "read-only");
  assert.equal(at(delegate, "delegate.mainModelTurn"), false);
  assert.match(String(at(delegate, "delegate.result")), /ISS-101 has no fix yet, and ISS-103 has a fix in PR #88/);

  const turn = run.transcript[2]!.records.at(-1)!;
  const [result] = turn["toolResults"] as { name: string; ok: boolean; error: string }[];
  assert.equal(result!.name, "tracker_comment_on_issue");
  assert.equal(result!.ok, false);
  assert.match(result!.error, /no interactive channel was available to approve this high-risk tool request \(destructive_tool\)/);
  assert.deepEqual(run.issues, ISSUES, "the tracker file is unchanged");

  assert.deepEqual(describe(run), [
    "/mcp: tracker, trusted true: tracker_comment_on_issue, tracker_get_issue, tracker_list_issues",
    "  kept out by per-tool selection: close_issue",
    "/delegate researcher: success, scope read-only",
    "  tracker tools offered to the researcher: tracker_get_issue, tracker_list_issues",
    "  said: Two blockers are open: ISS-101 has no fix yet, and ISS-103 has a fix in PR #88. RELEASE.md says 2.4 ships when both are closed.",
    "you: Comment on ISS-101 that it blocks release 2.4",
    "  tracker tools offered to the main agent: tracker_comment_on_issue, tracker_get_issue, tracker_list_issues, tracker_mcp_prompts, tracker_mcp_resources",
    "  tracker_comment_on_issue: refused, no_interactive_channel: no interactive channel was available to approve this high-risk tool request (destructive_tool).\nRerun `omega chat` in an interactive terminal (TTY) and ask again to see the approval card.",
    "  said: The comment needs your approval and was not approved, so ISS-101 is unchanged.",
    "tracker.json: ISS-101 has 0 comments"
  ]);
});
