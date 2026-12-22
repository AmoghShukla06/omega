// `put` writes a provenance-stamped record bound to its workspace, `list` shows every record, and
// `search` recalls by the query's words once the query names the workspace.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./records.ts";

test("put, list and search on a file store", async (t) => {
  t.mock.method(console, "log", () => {});
  const { transcript, runs, store } = await main();

  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 0]);
  assert.equal(store.records.length, 2);

  const [deploy, invoice] = store.records;
  assert.equal(deploy?.content, "Deploys need the staging smoke test first.");
  assert.equal(deploy?.scope, "workspace", "the default scope");
  assert.equal(deploy?.workspaceId, "acme");
  assert.equal(deploy?.kind, "procedural");
  assert.equal(deploy?.importance, 0.8);
  assert.deepEqual(deploy?.tags, []);
  assert.equal(invoice?.kind, undefined, "no --kind, no kind");

  // Every put carries a provenance header naming the CLI as the writer.
  const provenance = deploy?.metadata?.provenance as Record<string, unknown>;
  assert.equal(provenance.source, "user");
  assert.equal(provenance.note, "omega memory put");

  // Two record.put operations in the store's own log.
  assert.deepEqual(store.operations.map((operation) => operation.kind), ["record.put", "record.put"]);

  // Search recalls only the deploy rule, and prints the ranking in user terms (brief: "Replace the \"law
  // focused (auto)\" label ... with user terms"; paired RED: packages/cli/src/memory-search-ranking-words.test.ts).
  const search = runs[3]!;
  assert.match(search.stdout, /^Ranked as a single-answer question \(picked from the query's wording\)\n\d+\.\d\d mem_[0-9a-f-]+ Deploys need/);
  assert.doesNotMatch(search.stdout, /Invoices/);

  assert.match(transcript, /^\$ omega memory put --content "Deploys need the staging smoke test first\."/);
  assert.match(transcript, /memory mem_1 stored \(workspace\/procedural\) source=user gate=admitted at=<time>/);
});
