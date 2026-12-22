// With no --strategy, search prints the question shape the query's wording selected; --strategy pins one ranking and
// names the flag; --strategy off runs the pre-strategy ranking and prints no ranking line; an unknown value is refused.
// brief: "Replace the \"law focused (auto)\" label (and any sibling raw strategy labels in human output) with
// user terms, or drop it." Paired RED: packages/cli/src/memory-search-ranking-words.test.ts.
// A quarantined record is left out of recall unless --include-quarantined is set.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./strategy-and-quarantine.ts";

test("strategy and quarantine", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs } = await main();
  const [auto, pinned, off, unknown, hidden, included] = runs.slice(3);
  assert.match(auto!.stdout, /^Ranked as a single-answer question \(picked from the query's wording\)\n/);
  assert.match(pinned!.stdout, /^Ranked as a question over several items \(set by --strategy aggregate\)\n/);
  assert.match(off!.stdout, /^\d+\.\d\d mem_/, "no ranking line");
  assert.equal(unknown!.status, 1);
  assert.match(unknown!.stderr, /^Unknown --strategy "fast"\. Expected one of: focused, entity, relational, temporal, aggregate, auto, off\./);
  // brief, spec 2: "`omega memory search` ... prints one line on an empty result, e.g. \"0 results (owner dana, workspace acme) in chat-memory.json\"".
  assert.equal(hidden!.stdout.trim(), "0 results (workspace acme) in memory.json", "the quarantined record is not recalled");
  assert.equal(hidden!.status, 0);
  assert.match(included!.stdout, /Vendor bank details changed/);
});
