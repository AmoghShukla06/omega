// --verify erases a record, removes the links that point at it and redacts its text from the
// operation log; --no-cascade leaves a link dangling and the receipt says the erasure is unverified.
// A plain delete leaves the text in the log. Deleting an id that is gone prints "not found", exit 0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCliSession } from "./cli-session.ts";
import { main } from "./delete.ts";

test("delete and verified erasure", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, afterErase, afterDelete, store } = await main();
  assert.ok(runs.every((run, index) => run.status === (index === 9 ? 3 : 0)), "delete exits 0 even for an id that is gone; an erase whose receipt reads VERIFY FAILED exits 3");

  const erase = runs[3]!;
  assert.match(erase.stdout, /erased · sha256=[0-9a-f]{12}… · links cascaded=1 · audit redacted=3 · verified ✓/);
  assert.deepEqual(afterErase.records.map((record) => record.content), ["Ada prefers email to phone calls."]);
  assert.equal(afterErase.links.length, 0, "the link that pointed at the erased record is gone");
  assert.equal(JSON.stringify(afterErase.operations).includes("555-0100"), false, "log text redacted");

  assert.match(runs[4]!.stdout, /^memory mem_[0-9a-f-]+ not found/);
  assert.equal(afterDelete.records.length, 0);
  assert.equal(
    JSON.stringify(afterDelete.operations).includes("Ada prefers email"),
    true,
    "a plain delete keeps the record's text in the record.put operation"
  );

  const noCascade = runs[9]!;
  assert.equal(noCascade.status, 3, "erased, with a receipt that reads verified=false: exit 3, as `omega memory erase` exits");
  assert.match(noCascade.stdout, /links cascaded=0 · DANGLING=1 · audit redacted=2 · AUDIT RESIDUAL ⚠ · VERIFY FAILED ✗/);
  assert.equal(store.links.length, 1, "--no-cascade keeps the link, which now points at nothing");
});

test("--reason and --requested-by are on the receipt --json prints", () => {
  const cli = new MemoryCliSession();
  try {
    cli.run(["put", "--content", "Temporary note.", "--importance", "0.2", "--workspace-id", "acme"]);
    const erased = cli.run(["delete", "{mem_1}", "--erase", "--reason", "retention", "--requested-by", "ops", "--json"]);
    const { receipt } = JSON.parse(erased.stdout) as { receipt: Record<string, unknown> };
    assert.equal(receipt.protocol, "omega-memory-deletion/v0");
    assert.equal(receipt.reason, "retention");
    assert.equal(receipt.requestedBy, "ops");
    assert.equal(receipt.verified, true);
    assert.match(String(receipt.contentSha256), /^[0-9a-f]{64}$/);
  } finally {
    cli.dispose();
  }
});
