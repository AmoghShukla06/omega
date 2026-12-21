// chat/approvals-and-safety "A release, end to end": in one session, auto-edit lets file edits
// through, the sandbox refuses a protected file, a moderate-risk command is held until the operator
// approves its prefix, the taught convention reaches the model, the researcher gets read-only tools,
// and the files on disk agree with the digest. The printed researcher count leaves the browser tools
// out, so the output is the same with and without a browser installed; their count is checked on its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import { chatShellHost, mountNamespaceSkip } from "../../../../scripts/lib/chat-shell-host.mjs";
import { cleanEnv, sandbox } from "./chat-cli.ts";
import { main as output, WRITERS } from "./release-session-output.ts";
import { digest, main, onDisk, RELEASE_FILES } from "./release-session.ts";

// where chat's shell gets no Linux mount namespace, `git log` asks first and the /approve grant asks again,
// so the page's output (and its docs-outputs block, marked requires=mount-namespace) holds only where the namespace does.
const host = await chatShellHost();

test("the page's output: modes, a held command, an approval, memory and a read-only subagent", { skip: mountNamespaceSkip(host) }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { lines, records, researcher, browser } = await output();
  assert.deepEqual(lines, [
    "/mode         auto-edit — file edits auto-approved; delete & shell still ask",
    "/learn        project memory, gate promote: release notes go under a version heading, newest first",
    "> Prepare the 1.4.0 release",
    "  terminal_exec git log --oneline    ran",
    "  file_read CHANGELOG.md             ran",
    "  edit_file CHANGELOG.md             ran",
    "  file_write package.json            ran",
    "  shell cat .env                     refused: Sandbox anti-leak policy forbids command referencing protected path: .env",
    "  terminal_exec git clean -fdX dist  refused: no_interactive_channel: no interactive channel was available to approve this moderate-risk command (git_destructive_local).\nRerun `omega chat` in an interactive terminal (TTY) and ask again to see the approval card.",
    "  remember (a fact)                  ran",
    "  reply: Prepared 1.4.0. Cleaning the build output needs your approval.",
    "/approve      session approval for: git clean",
    "> Clean the build output",
    "  terminal_exec git clean -fdX dist  ran",
    "  reply: Removed the ignored build output.",
    "/delegate     researcher (read-only): The 1.4.0 entry matches the refunds change in src/refunds.ts.",
    "/permissions  mode auto-edit; session approvals: git clean; shell: only clearly safe (low-risk) commands run on their own; everything else asks",
    '/memory       the project remembers "release notes go under a version heading, newest first" (taught) and "Release 1.4.0 adds ledger refunds; notes are in CHANGELOG.md." (saved by the model)',
    "",
    "On disk:",
    "  CHANGELOG.md lists 1.4.0 above 1.3.0: true",
    "  package.json version: 1.4.0",
    "  dist/ removed: true",
    "  .env unchanged: true",
    "",
    "What the model was sent:",
    '  for "Prepare the 1.4.0 release": 14 tools; the taught convention, recalled from project memory: true',
    "  for the researcher: 28 tools (plus the read-only browser tools when a browser is installed), none that writes, runs a command or saves memory: true"
  ]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
  // The browser tools: none without a browser; with one, the researcher gets its 11 read-only tools,
  // and the release turn's count does not change.
  assert.ok(browser.researcher.length === 0 || browser.researcher.length === 11, `browser tools for the researcher: ${browser.researcher.join(", ")}`);
  assert.deepEqual(browser.prepare, [], "the release turn is offered no browser tool");
  assert.equal(researcher[0]!.toolNames.length, 28 + browser.researcher.length);

  // The receipts behind the digest.
  const delegate = records.find((r) => r.delegate)!.delegate;
  assert.equal(delegate.protocol, "omega-chat-delegate/v0");
  assert.equal(delegate.mainModelTurn, false);
  assert.equal(delegate.delegatedModelTurn, true);
  assert.equal(researcher.length, 3, "the researcher read, searched, then answered");
  for (const request of researcher) {
    for (const name of WRITERS) assert.ok(!request.toolNames.includes(name), `${name} reached the researcher`);
  }
  const permissions = records.find((r) => r.permissions)!.permissions;
  assert.equal(permissions.approval.irreversibleDeletes, "always asks; denied without approval");
  assert.equal(permissions.sandbox.enabled, true);
  const approve = records.find((r) => r.approve)!.approve;
  assert.equal(approve.scope, "session");
  assert.equal(approve.persistent, false);
  const memory = records.find((r) => r.command === "memory")!;
  assert.equal(memory.scope.isolation, "fail-closed");
});

test("with no OMEGA_LIVE_MODEL the session runs offline on echo and changes nothing", async () => {
  const box = sandbox({ git: true, files: RELEASE_FILES });
  try {
    const records = await main({ cwd: box.project, env: cleanEnv(box.home) });
    const turns = records.filter((r) => typeof r.turn === "number" && !r.learned);
    assert.deepEqual(turns.map((r) => r.content), ["Echo: Prepare the 1.4.0 release", "Echo: Clean the build output"]);
    assert.ok(digest(records).includes("/approve      session approval for: git clean"));
    assert.deepEqual(onDisk(box.project), [
      "CHANGELOG.md lists 1.4.0 above 1.3.0: false",
      "package.json version: 1.3.0",
      "dist/ removed: false",
      ".env unchanged: true"
    ]);
  } finally {
    box.dispose();
  }
});
