// "Use the Omega Hub" and step 7 of "Share your agent, team or skill": every `omega hub` command the
// pages show, on the built CLI, with no key and no network beyond the loopback test registry.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { FakeRegistry } from "../../../../../packages/cli/src/hub/registry/registry-test-server.ts";
import { cleanEnv, OMEGA_CLI } from "../ht1/omega-cli.ts";
import { ENTRY, MANIFEST, hub, main } from "./use-the-omega-hub.ts";

const REPO = join(import.meta.dirname, "..", "..", "..", "..", "..");

function project(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "omega-hub-docs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the page's manifest is the entry's", () => {
  const manifest = JSON.parse(readFileSync(join(REPO, MANIFEST), "utf8"));
  assert.equal(manifest.id, ENTRY);
  assert.equal(manifest.kind, "app");
  assert.equal(manifest.models.maxCalls, 4);
});

test("local checkout list, search and show find the entry with --local", (t) => {
  const dir = project(t);
  const extra = { OPENAI_API_KEY: "sk-docs-test-never-printed" };
  const list = hub(["list", "--kind", "app", "--local"], dir, extra);
  assert.equal(list.status, 0, list.stderr);
  assert.ok(list.stdout.includes(ENTRY), list.stdout);
  assert.doesNotMatch(list.stdout, /sk-docs-test-never-printed/);
  const search = hub(["search", "café", "--local"], dir, extra);
  assert.equal(search.status, 0, search.stderr);
  assert.ok(search.stdout.includes(ENTRY), search.stdout);
  assert.doesNotMatch(search.stdout, /sk-docs-test-never-printed/);
  const show = hub(["show", ENTRY, "--local"], dir, extra);
  assert.equal(show.status, 0, show.stderr);
  assert.ok(show.stdout.includes("Keys (names only; values stay in your shell):"), show.stdout);
  assert.ok(show.stdout.includes("OPENAI_API_KEY"), show.stdout);
  assert.ok(show.stdout.includes("ANTHROPIC_API_KEY"), show.stdout);
  assert.ok(show.stdout.includes("OMEGA_VERTEX_CREDS"), show.stdout);
  assert.doesNotMatch(show.stdout, /sk-docs-test-never-printed/);
});

test("list, search and show find the entry, with key names and no values", async (t) => {
  const dir = project(t);
  const registry = await new FakeRegistry().start();
  t.after(() => registry.close());
  registry.approve(join(REPO, "hub", ENTRY), { version: "1.0.0" });
  const env = cleanEnv({
    HOME: dir,
    OMEGA_HOME: join(dir, ".omega"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_CACHE_HOME: join(dir, "cache"),
    OMEGA_HUB_REGISTRY: registry.url,
    OPENAI_API_KEY: "sk-docs-test-never-printed"
  });
  // Unlike hub()'s spawnSync, async execFile lets the in-process registry answer the built CLI.
  const run = (args: string[]) => promisify(execFile)(process.execPath, [OMEGA_CLI, "hub", ...args], {
    cwd: dir, env, encoding: "utf8", timeout: 60_000
  });
  const list = await run(["list", "--kind", "app"]);
  const search = await run(["search", "café"]);
  for (const result of [list, search]) {
    assert.ok(result.stdout.split("\n").includes(`Registry: --registry ${registry.url}`));
    assert.ok(result.stdout.includes("hub:future-agi/cafe-chat-page      app"), result.stdout);
    assert.doesNotMatch(result.stdout, /sk-docs-test-never-printed/);
  }
  const show = await run(["show", "hub:future-agi/cafe-chat-page"]);
  assert.match(show.stdout, /hub:future-agi\/cafe-chat-page@1\.0\.0/);
  assert.ok(show.stdout.includes("Keys needed (names only): OPENAI_API_KEY, ANTHROPIC_API_KEY, OMEGA_VERTEX_CREDS"));
  assert.doesNotMatch(show.stdout, /sk-docs-test-never-printed/);

  const requests = registry.requests.map((request) => new URL(request.path, registry.url));
  const listings = requests.filter((url) => url.pathname === "/omega-hub/v1/entries");
  assert.equal(listings.length, 2);
  assert.equal(listings[0]?.searchParams.get("kind"), "app");
  assert.equal(listings[1]?.searchParams.get("q"), "café");
  assert.ok(requests.some((url) => url.pathname === "/omega-hub/v1/entries/future-agi/cafe-chat-page"));
  assert.ok(registry.requests.every((request) => request.headers["x-omega-hub-token"] === undefined));
});

test("add copies the files and records them; run runs them with no key", async (t) => {
  t.mock.method(console, "log", () => {});
  const { added, run } = await main();
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /^Copied 9 files of cafe-chat-page to cafe-chat-page/);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /café: On saturday we are open 9:00-15:00\./);
  const dir = project(t);
  hub(["add", ENTRY, "--dir", "my-cafe"], dir);
  const lock = JSON.parse(readFileSync(join(dir, ".omega", "hub.lock.json"), "utf8"));
  assert.equal(lock.entries[ENTRY].dir, "my-cafe");
});

test("a live run without its key stops before anything runs, and names the key only", (t) => {
  const dir = project(t);
  const live = hub(["run", ENTRY, "--live", "openai:gpt-4o-mini"], dir);
  assert.equal(live.status, 2);
  assert.match(live.stdout, /OPENAI_API_KEY {2}missing/);
});
