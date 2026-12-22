// omega memory erase --user selects the records a user owns (plus the records of --sessions), erases them as one set
// and writes one receipt per record under .omega/erase-receipts. Two byte-identical records of the same request both
// verify; a copy held by a record outside the request reads verified=false and the command exits 3. --dry-run erases
// nothing and writes no receipt. --user matches ownerId only, so a record with a workspace and no owner (the shape
// omega chat writes) is reached with --workspace-id. Refusals: no selector or an unknown flag exits 2, an empty
// selection exits 1, and --json prints the refusal's code on stdout.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";
import { main } from "./erase-user.ts";

test("erase one user's records as one set, one receipt per record", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, ids, afterDryRun, afterErase, afterOutside, afterRecheck, store } = await main();
  const [, , , , dryRun, erase, list, , , outside, eraseCopy, recheck, , , eraseGus, verifyStale, rewrite, verifyAll, putBack, verifyPutBack] = runs;
  assert.ok(runs.slice(0, 4).every((run) => run.status === 0), "the four puts are stored");

  assert.equal(dryRun?.status, 0);
  assert.match(dryRun!.stdout, /^erase: 3 records match \(owner dana or session dana-2\) in memory\.json\n/);
  assert.match(dryRun!.stdout, /nothing erased \(--dry-run\)\n$/);
  assert.equal(afterDryRun.store.records.length, 4, "--dry-run erases nothing");
  assert.equal(afterDryRun.receipts.length, 0, "--dry-run writes no receipt");

  assert.equal(erase?.status, 0, "every receipt verified");
  assert.match(erase!.stdout, /3 erased, 3 verified · 3 receipts in \.omega\/erase-receipts\//);
  assert.doesNotMatch(erase!.stdout, /locker|Tuesdays/, "no record text on the screen");
  assert.deepEqual(afterErase.store.records.map((record) => record.id), [ids.ezra], "the other user's record is left");
  assert.deepEqual(afterErase.receipts.map((file) => file.name), ids.dana.map((id) => `${id}.json`).sort());
  for (const { name, mode, receipt } of afterErase.receipts) {
    assert.equal(mode, 0o644, `${name} mode`);
    assert.equal(receipt.verified, true, `${name} verified, the identical copy in the other session included`);
    assert.equal(receipt.deleted, true);
    assert.equal(receipt.reason, "erasure request", "the default reason");
    assert.equal(receipt.requestedBy, "dpo@acme.example");
  }
  const [first, second] = ids.dana.map((id) => afterErase.receipts.find((file) => file.name === `${id}.json`)!.receipt);
  assert.equal(first!.contentSha256, second!.contentSha256, "the two records hold byte-identical text");
  assert.equal(list?.status, 0);

  assert.equal(outside?.status, 3, "erased with a receipt verified=false");
  assert.match(outside!.stdout, /1 erased, 0 verified/);
  assert.match(outside!.stdout, /VERIFY FAILED/);
  assert.match(outside!.stdout, /1 receipt\(s\) read verified=false: another record outside this request holds the same text/);
  assert.match(outside!.stdout, /\nre-checked 1 receipt\(s\) after the set: 0 verified\n/, "the re-check runs once in the same command");
  assert.ok(outside!.stdout.includes(`\n  memory ${ids.fay}: a copy is still held by record ${ids.copy}\n`), "the line names the record that holds the copy");
  const fay = afterOutside.receipts.find((file) => file.name === `${ids.fay}.json`);
  assert.equal(fay?.receipt.verified, false);
  assert.equal(fay?.receipt.recheck, undefined, "a re-check that does not verify keeps the first receipt");
  assert.equal(fay?.receipt.requestedBy, "fay", "requestedBy defaults to the user named");
  assert.deepEqual(afterOutside.store.records.map((record) => record.id).sort(), [ids.copy, ids.ezra].sort(), "the copy outside the request is left");

  assert.equal(eraseCopy?.status, 0);
  assert.match(eraseCopy!.stdout, /verified ✓/);
  assert.equal(recheck?.status, 0);
  assert.match(recheck!.stdout, /not found \(already absent\) — verified erased/);

  assert.equal(eraseGus?.status, 0, "the copy the request held in another form verifies on the re-check");
  assert.match(eraseGus!.stdout, /^erase: 2 records match \(workspace gus\) in memory\.json: 1 chat turn, 1 remembered fact\n/);
  assert.match(eraseGus!.stdout, /\nre-checked 1 receipt\(s\) after the set: 1 verified\n/);
  assert.match(eraseGus!.stdout, /\n2 erased, 2 verified · 2 receipts in \.omega\/erase-receipts\//);
  assert.doesNotMatch(eraseGus!.stdout, /read verified=false|bay 12/);
  const gusFact = afterRecheck.receipts.find((file) => file.name === `${ids.gus[0]}.json`)?.receipt;
  assert.deepEqual({ verified: gusFact?.verified, recheck: gusFact?.recheck }, { verified: true, recheck: true }, "the re-check receipt replaces the first");
  assert.equal(afterRecheck.receipts.length, afterRecheck.before + 2);
  assert.deepEqual(afterRecheck.store.records.map((record) => record.id), [ids.ezra]);
  // S8: a later process re-checks the receipt folder against the store as it reads at that call.
  assert.equal(verifyStale?.status, 3, "a receipt that reads verified=false on disk fails the re-check");
  assert.equal(verifyStale!.stdout.split("\n")[0], `  memory ${ids.fay}: its erase receipt reads verified=false · VERIFY FAILED ✗`);
  assert.match(verifyStale!.stdout, /\n6 receipts re-checked: 5 verified /);
  assert.equal(rewrite?.status, 0);
  assert.equal(verifyAll?.status, 0, "every receipt in the folder verifies after the restart");
  assert.equal(verifyAll!.stdout, "6 receipts re-checked: 6 verified (.omega/erase-receipts/ against memory.json)\n");
  assert.equal(putBack?.status, 0);
  assert.equal(verifyPutBack?.status, 3, "the receipt whose text is held again fails");
  assert.equal(verifyPutBack!.stdout.split("\n")[0], `  memory ${ids.dana[2]}: a copy is held by record ${ids.putBack}; 1 operation-log entry holds its text · VERIFY FAILED ✗`);
  assert.match(verifyPutBack!.stdout, /\n6 receipts re-checked: 5 verified \(\.omega\/erase-receipts\/ against memory\.json\)\nNext: /);
  assert.doesNotMatch(verifyPutBack!.stdout, /Tuesdays/, "no record text on the screen");
  assert.deepEqual(store.records.map((record) => record.id), [ids.ezra, ids.putBack]);
});

test("--user matches ownerId only; refusals carry a code and an exit status", () => {
  const cli = new MemoryCliSession();
  try {
    cli.run(["put", "--content", "The demo project uses port 4000.", "--importance", "0.4", "--workspace-id", "dana"]);
    const byUser = cli.run(["erase", "--user", "dana", "--json"]);
    assert.equal(byUser.status, 1, "a workspace record with no owner is not the user's");
    const noRecords = JSON.parse(byUser.stdout) as { refusal: { code: string; kind: string } };
    assert.equal(noRecords.refusal.code, "MEMORY_ERASE_NO_RECORDS");
    assert.equal(noRecords.refusal.kind, "input");

    const noSelector = cli.run(["erase"]);
    assert.equal(noSelector.status, 2);
    assert.match(noSelector.stderr, /needs a selector[^\n]*\nNext: /);
    const unknown = cli.run(["erase", "--user", "dana", "--tenancy", "multi-tenant", "--json"]);
    assert.equal(unknown.status, 2);
    // An unknown flag gets the refusal every omega memory command prints; with --json it is on stdout.
    const shared = JSON.parse(unknown.stdout) as { ok: boolean; error: { code: string; command: string } };
    assert.deepEqual({ ok: shared.ok, code: shared.error.code, command: shared.error.command }, { ok: false, code: "unknown-flag", command: "omega memory erase" });
    const twoValues = cli.run(["erase", "--user", "dana", "--user-id", "ezra", "--json"]);
    assert.equal(twoValues.status, 2);
    const flagRefused = JSON.parse(twoValues.stdout) as { refusal: { code: string; kind: string } };
    assert.equal(flagRefused.refusal.code, "MEMORY_ERASE_FLAG_REFUSED");
    assert.equal(flagRefused.refusal.kind, "input");
    assert.equal(cli.readJson<StoreFile>().records.length, 1, "a refusal erases nothing");

    const byWorkspace = cli.run(["erase", "--workspace-id", "dana", "--json"]);
    assert.equal(byWorkspace.status, 0);
    const body = JSON.parse(byWorkspace.stdout) as { matched: number; erased: number; verified: number; dryRun: boolean; receiptDir: string; receipts: unknown[]; selection: object };
    assert.deepEqual(
      { matched: body.matched, erased: body.erased, verified: body.verified, dryRun: body.dryRun, receiptDir: body.receiptDir, receipts: body.receipts.length },
      { matched: 1, erased: 1, verified: 1, dryRun: false, receiptDir: ".omega/erase-receipts", receipts: 1 }
    );
    assert.deepEqual(body.selection, { workspaceId: "dana" });
  } finally {
    cli.dispose();
  }
});
