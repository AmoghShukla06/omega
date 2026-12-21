// Pairing across two processes: this test runs the bot's gate in-process and the real
// `omega gateway approve` / `status` in a child process, both on one temporary OMEGA_HOME.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "./pairing.ts";

const OMEGA = join(import.meta.dirname, "../../../../packages/cli/dist/index.js");

function omegaGateway(args: readonly string[], home: string) {
  const env = { PATH: process.env.PATH ?? "", HOME: join(home, "owner-home"), OMEGA_HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const run = spawnSync(process.execPath, [OMEGA, "gateway", ...args], { env, encoding: "utf8", timeout: 60_000 });
  return { exit: run.status, stdout: run.stdout };
}

test("a stranger gets a code; `omega gateway approve` links them; the next message runs", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-pairing-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const approvals: ReturnType<typeof omegaGateway>[] = [];
  const { first, code, second } = await main(home, async (issued) => {
    approvals.push(omegaGateway(["approve", issued, "--account", "acct-ana"], home));
  });

  assert.equal(first.status, "challenge");
  assert.match(code, /^[A-HJ-KMNP-Z2-9]{6}$/);
  assert.equal(approvals[0]!.exit, 0);
  assert.equal(approvals[0]!.stdout.trim(), "✓ linked telegram user ana (42) → account acct-ana. They can message the bot now.");
  assert.deepEqual(second, { status: "ok", sessionKey: "telegram:dm:5501", reply: "Hello again. Your turns count against acct-ana." });

  const pairing = readFileSync(join(home, "gateway-pairing.json"), "utf8");
  assert.equal(pairing.includes(code), false, "the file holds a salted hash, never the code");
  const links = JSON.parse(readFileSync(join(home, "gateway-identity.json"), "utf8")) as { rows: { accountId: string }[] };
  assert.deepEqual(links.rows.map((row) => row.accountId), ["acct-ana"]);

  const again = omegaGateway(["approve", code], home);
  assert.equal(again.exit, 1);
  assert.equal(again.stdout.trim(), "✗ unknown code — check it and try again.");

  const status = omegaGateway(["status"], home);
  assert.equal(status.exit, 0);
  assert.match(status.stdout, /pending pairings: 0/);
  assert.match(status.stdout, /linked users: 1\n {4}· telegram ana \(42\) → acct-ana/);
});

test("approve takes the code wherever it sits among the flags, and defaults the account to owner", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-pairing-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const out: string[] = [];
  await main(home, async (issued) => {
    out.push(omegaGateway(["approve", issued], home).stdout.trim());
  });
  assert.equal(out[0], "✓ linked telegram user ana (42) → account owner. They can message the bot now.");
  const reordered = mkdtempSync(join(tmpdir(), "omega-pairing-"));
  t.after(() => rmSync(reordered, { recursive: true, force: true }));
  await main(reordered, async (issued) => {
    out.push(omegaGateway(["approve", "--account", "acct-ana", issued], reordered).stdout.trim());
  });
  assert.match(out[1]!, /→ account acct-ana\./);
});
