// The transcript helper runs the built CLI in a fresh home and project directory and hides what
// differs between machines: the directories, the Node.js version, ports and account ids.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { CliSession, main, shellQuote, withoutHostSandboxRow, wrapCommand } from "./omega-cli.ts";

test("a session runs the built CLI and records a transcript", async () => {
  const { transcript, runs } = await main();
  assert.equal(runs[0]?.status, 0);
  assert.match(transcript, /^\$ omega --version\n\S+/);
});

test("placeholders replace the directories, the Node.js version, loopback ports and account ids", () => {
  const cli = new CliSession();
  try {
    assert.equal(cli.normalize(`${cli.home}/.omega/config.json`), "~/.omega/config.json");
    assert.equal(cli.normalize(`${cli.project}/.omega/chat.config.json`), "./.omega/chat.config.json");
    assert.equal(cli.normalize("Node v22.13.1 is fine"), "Node v<version> is fine");
    assert.equal(cli.normalize("http://127.0.0.1:51234/v1"), "http://127.0.0.1:<port>/v1");
    assert.equal(cli.normalize('Account "acct_ollama_86982ae2" is'), 'Account "acct_ollama_<id>" is');
  } finally {
    cli.dispose();
  }
});

test("a failing command shows its exit status, and arguments are quoted as a shell needs", () => {
  const cli = new CliSession();
  try {
    cli.run(["no-such-family"]);
    assert.notEqual(cli.runs[0]?.status, 0);
    assert.match(cli.transcript, /\(exit status \d+\)$/);
    assert.equal(shellQuote("hello world"), '"hello world"');
    assert.equal(shellQuote("plain"), "plain");
  } finally {
    cli.dispose();
  }
});

test("a long command breaks before a flag, never between a flag and its value", () => {
  const words = ["omega", "run", "--spec", "agent.json", "--input", '"What is the capital of Portugal, and why?"', "--backend", "gateway"];
  assert.deepEqual(wrapCommand(words), [
    '$ omega run --spec agent.json --input "What is the capital of Portugal, and why?" \\',
    "    --backend gateway"
  ]);
  assert.deepEqual(wrapCommand(["omega", "doctor"]), ["$ omega doctor"]);
});

test("the no-network preload fails every fetch before it is sent, and says so on stderr", () => {
  const cli = new CliSession();
  try {
    const probe = "fetch('https://example.invalid/v1').then(() => console.log('sent'), (error) => console.log(error.message))";
    const run = spawnSync(process.execPath, ["-e", probe], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...cli.noNetwork() }
    });
    assert.equal(run.stdout.trim(), "fetch blocked by the transcript's no-network preload");
    assert.equal(run.stderr, "[no-network] blocked fetch https://example.invalid/v1\n");
  } finally {
    cli.dispose();
  }
});

test("omega doctor's browser tools row, which depends on the machine, reads <readiness>", () => {
  const cli = new CliSession();
  try {
    const ready = "    ✓ browser tools · ready: playwright 1.65.1 · /home/u/.cache/ms-playwright/chromium-1259/chrome-linux/chrome";
    const missing = "    ✓ browser tools · not ready: playwright 1.65.1 has no Chromium and there is no system Chrome/Chromium/Edge. Run npx -y playwright@1.65.1 install chromium";
    for (const row of [ready, missing]) assert.equal(cli.normalize(`  core\n${row}\n  model\n`), "  core\n    ✓ browser tools · <readiness>\n  model\n");
  } finally {
    cli.dispose();
  }
});

test("omega doctor's host sandbox row, which depends on the machine, is left out with its count", () => {
  const row = "    ▲ shell sandbox · chat's shell runs without filesystem isolation (no user namespaces) · fix: omega doctor sandbox lists every fix";
  const two = ["  core", "    ✓ Node.js · Node v22", row, "  model", "", "  ▲ 2 warnings: AI connection, shell sandbox. Next: omega login", ""].join("\n");
  assert.equal(withoutHostSandboxRow(["doctor"], two), ["  core", "    ✓ Node.js · Node v22", "  model", "", "  ▲ 1 warning: AI connection. Next: omega login", ""].join("\n"));
  assert.equal(withoutHostSandboxRow(["doctor", "--fix"], [row, "", "  ▲ 1 warning: shell sandbox.", ""].join("\n")), ["", "  ✓ all good", ""].join("\n"));
  // A found key not checked with its vendor: the footer is the CLI's unverified-key line, not "all good".
  const key = "    ✓ AI connection · key found: anthropic, not checked with anthropic. Check it: omega provider check anthropic/claude-sonnet-4-6 --live";
  assert.equal(
    withoutHostSandboxRow(["doctor", "--fix"], [key, row, "", "  ▲ 1 warning: shell sandbox.", ""].join("\n")),
    [key, "", "  ✓ local checks passed (API key unverified — run `omega doctor --online` to verify)", ""].join("\n")
  );
  const json = { protocol: "omega-doctor-report/v1", ok: true, summary: { ok: 9, warn: 2, fail: 0 }, checks: [{ id: "node", status: "ok" }, { id: "host-sandbox", status: "warn" }] };
  assert.deepEqual(JSON.parse(withoutHostSandboxRow(["doctor", "--json"], JSON.stringify(json))), { ...json, summary: { ok: 9, warn: 1, fail: 0 }, checks: [{ id: "node", status: "ok" }] });
  // A host that confines prints no row: the output is unchanged, as is every other command's.
  const clean = "  ▲ 1 warning: AI connection. Next: omega login\n";
  assert.equal(withoutHostSandboxRow(["doctor"], clean), clean);
  assert.equal(withoutHostSandboxRow(["doctor", "sandbox"], two), two);
  assert.equal(withoutHostSandboxRow(["status"], two), two);
});
