// The `omega provider` commands on the Models and providers page, run the way a reader runs them:
// the checkout's built CLI, in an empty home directory, with no vendor key in the environment.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
const DROPPED = /^(?:OMEGA_(?!STORE_KEY$)|GOOGLE_|.*_API_KEY$)/;

function omega(home: string, args: readonly string[], extraEnv: Record<string, string> = {}, input?: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !DROPPED.test(key)) env[key] = value;
  Object.assign(env, { HOME: home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" }, extraEnv);
  const run = spawnSync(process.execPath, [CLI, ...args], { cwd: home, env, encoding: "utf8", timeout: 60_000, ...(input !== undefined ? { input } : {}) });
  return { status: run.status, out: run.stdout.trim(), err: run.stderr.trim() };
}

test("add, list, check, capabilities, catalog, default and remove a provider account", (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-docs-provider-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const add = omega(home, ["provider", "add", "google", "--key-stdin", "--label", "Gemini key"], {}, "placeholder-docs-example-key");
  assert.equal(add.status, 0, add.err);
  const id = /^Added (acct_google_[0-9a-f]+) {2}google {2}api-key …-key {2}"Gemini key" {2}local\/providers-v2 {2}active$/.exec(add.out)?.[1];
  assert.ok(id, add.out);

  const list = omega(home, ["provider", "list"]);
  assert.deepEqual(list.out.split("\n"), [
    "1 account(s):",
    `  * ${id}  google  api-key …-key  "Gemini key"  local/providers-v2  active`,
    "",
    "* = this provider's default. Keys are never printed."
  ]);

  const check = omega(home, ["provider", "check", "google/gemini-3.5-flash"]);
  assert.equal(check.out, `key found  google/api/gemini-3.5-flash  transport=chat-completions  credential=account  account=${id}  (not checked with google)`);

  const caps = omega(home, ["provider", "capabilities", "google/gemini-3.5-flash"]);
  assert.equal(caps.out.split("\n")[0], "google/api/gemini-3.5-flash   transport=chat-completions   catalogued=yes");
  assert.match(caps.out, /^ {2}temperature {12}yes {6}builtin/m);

  const catalog = omega(home, ["provider", "catalog", "google"]);
  assert.match(catalog.out, /^google {2}/);

  assert.equal(omega(home, ["provider", "default", "google", id]).out, `google now defaults to ${id}.`);

  // The key is stored in the account file, readable only by you (mode 0600).
  const file = join(home, ".omega", "providers.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(readFileSync(file, "utf8"), /"secret": "placeholder-docs-example-key"/);

  assert.equal(omega(home, ["provider", "remove", id]).out, `Removed ${id}.`);
  assert.equal(omega(home, ["provider", "list"]).out, "No provider accounts configured. Add one: omega provider add <provider> --key-stdin");
});

test("check finds the key in the vendor's variable when no account is stored, and fails without one", (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-docs-provider-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const withEnv = omega(home, ["provider", "check", "google/gemini-3.5-flash"], { GEMINI_API_KEY: "placeholder-key" });
  assert.equal(withEnv.out, "key found  google/api/gemini-3.5-flash  transport=chat-completions  credential=env  (not checked with google)");
  const without = omega(home, ["provider", "check", "google/gemini-3.5-flash"]);
  assert.equal(without.status, 1);
  assert.match(without.err, /^no_credential: No google credential is configured here\./);
});

test("omega provider with no subcommand lists the subcommands", (t) => {
  const home = mkdtempSync(join(tmpdir(), "omega-docs-provider-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const help = omega(home, ["provider", "--help"]);
  assert.equal(help.status, 0);
  assert.match(help.out, /^omega provider <list\|catalog\|add\|edit\|rotate\|remove\|default\|capabilities\|check>/);
  const page = readFileSync(fileURLToPath(new URL("../../../../docs/public-docs/reference/cli/provider.md", import.meta.url)), "utf8");
  const synopsis = /## Synopsis\n[\s\S]*?```text\n(.+)\n```/.exec(page)?.[1];
  assert.equal(synopsis, help.out.split("\n")[0]!.trim(), "the provider reference page shows the usage line the CLI prints");
});
