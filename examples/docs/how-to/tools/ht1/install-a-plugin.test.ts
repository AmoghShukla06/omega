// How-to "Install a plugin": off a terminal nothing installs without --yes; installed disabled it is
// never available; verify passes on unchanged files; enable makes it wait for its configuration; with
// the variable set it is available. Also: inspect shows the exact command, an edited file fails
// verify and reads drifted, re-adding re-records it, and the registry is written 0600.
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MANIFEST, SERVER, layOutPlugin, main } from "./install-a-plugin.ts";
import { omega } from "./omega-cli.ts";

test("check that it works: refused without --yes, installed disabled, verified, enabled, available", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const steps = await main();
  assert.deepEqual(steps.map((s) => s.run.status), [1, 0, 0, 0, 0, 0]);
  const printed = log.mock.calls.map((c) => String(c.arguments[0])).join("\n");
  assert.equal(printed, [
    "$ omega plugins add ./notes-plugin --disabled   # off a terminal",
    "…",
    "Refusing to install without confirmation off a TTY. Re-run with --yes once you have read the summary above.",
    "Nothing was installed.",
    "(exit 1)",
    "$ omega plugins add ./notes-plugin --disabled --yes",
    "",
    "Notes (acme.notes@1.0.0)",
    "  Saves and lists short notes.",
    "  publisher: Acme",
    "  root: <dir>/notes-plugin",
    "  integrity: sha256:<fingerprint> over 2 file(s)",
    "  requires omega >=0.0.1 (running 1.8.2)",
    "",
    "  Will run OUT OF PROCESS, behind Omega's MCP supervisor and approval gates:",
    "    acme.notes.notes:  node ${pluginRoot}/notes-server.mjs",
    "      sets NOTES_FILE: ${config:NOTES_FILE}",
    "      sandbox: asks to run without limits (confine: false), with your full access - Omega asks you before it first starts",
    "      tools bridge as acme.notes.notes_<tool>",
    "",
    "  Reads configuration from the environment, or asks you and keeps the answers in the Omega home (secrets in a private file):",
    "    NOTES_FILE (required) — The JSON file the notes are kept in.",
    "",
    "Installed acme.notes@1.0.0 → <dir>/home/.omega/plugins.json",
    "Status: disabled (omega plugins enable <id>)",
    "(exit 0)",
    "$ omega plugins verify acme.notes",
    "  ok       acme.notes  sha256:<fingerprint>",
    "(exit 0)",
    "$ NOTES_FILE=$PWD/notes.json omega plugins enable acme.notes --unconfined",
    "acme.notes runs:",
    "    acme.notes.notes:  node ${pluginRoot}/notes-server.mjs",
    "      sets NOTES_FILE: ${config:NOTES_FILE}",
    "Enabled acme.notes.",
    "Its servers run without limits from the next start, with your full access. A changed or moved plugin is asked about again.",
    "(exit 0)",
    "$ omega plugins list",
    "Installed plugins (1) — <dir>/home/.omega/plugins.json",
    "",
    "  acme.notes@1.0.0  needs-config (set the environment variable NOTES_FILE in the shell that starts omega, e.g. NOTES_FILE=<value> omega chat, or run omega plugins enable <id> to save them)",
    "    Notes — <dir>/notes-plugin",
    "    servers: acme.notes.notes",
    "(exit 0)",
    "$ NOTES_FILE=$PWD/notes.json omega plugins list",
    "Installed plugins (1) — <dir>/home/.omega/plugins.json",
    "",
    "  acme.notes@1.0.0  available",
    "    Notes — <dir>/notes-plugin",
    "    servers: acme.notes.notes",
    "(exit 0)"
  ].join("\n"));
});

test("limits: the fingerprint covers dist/ and node_modules/; over 512 files installs nothing", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-ht1-plugins-test-")));
  const home = join(dir, "home");
  mkdirSync(home);
  const plugin = join(dir, "notes-plugin");
  try {
    layOutPlugin(plugin);
    mkdirSync(join(plugin, "dist"));
    writeFileSync(join(plugin, "dist", "helper.mjs"), "export const version = 1;\n");
    const dependency = join(plugin, "node_modules", "helper-dep");
    mkdirSync(dependency, { recursive: true });
    writeFileSync(join(dependency, "package.json"), JSON.stringify({ name: "helper-dep", version: "1.0.0" }));
    writeFileSync(join(dependency, "index.mjs"), "export const version = 1;\n");
    const added = omega(["plugins", "add", "./notes-plugin", "--yes"], dir, home);
    assert.match(added.stdout, /over 3 file\(s\)/, "the manifest, notes-server.mjs and dist/helper.mjs are counted");
    assert.equal(omega(["plugins", "verify", "acme.notes"], dir, home).status, 0, "nothing changed yet");
    writeFileSync(join(dependency, "index.mjs"), "export const version = 2;\n");
    assert.equal(omega(["plugins", "verify", "acme.notes"], dir, home).status, 1, "a dependency edit is drift");
    writeFileSync(join(dependency, "index.mjs"), "export const version = 1;\n");
    assert.equal(omega(["plugins", "verify", "acme.notes"], dir, home).status, 0, "putting the dependency back clears the drift");
    appendFileSync(join(plugin, "dist", "helper.mjs"), "export const changed = true;\n");
    assert.equal(omega(["plugins", "verify", "acme.notes"], dir, home).status, 1, "a dist/ edit is drift");

    const crowded = join(dir, "crowded-plugin");
    layOutPlugin(crowded);
    mkdirSync(join(crowded, "data"));
    for (let i = 0; i < 512; i += 1) writeFileSync(join(crowded, "data", `${i}.txt`), "x");
    const refused = omega(["plugins", "add", "./crowded-plugin", "--yes"], dir, home);
    assert.equal(refused.status, 1);
    assert.equal(
      refused.stdout,
      "Nothing was installed — omega.plugin.json is not valid:\n" +
        "  - plugin contains more than 512 files; refusing to install\n"
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspect, drift after an edit, re-approval, and the registry's file mode", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-ht1-plugins-test-")));
  const home = join(dir, "home");
  mkdirSync(home);
  const plugin = join(dir, "notes-plugin");
  const configured = { NOTES_FILE: join(dir, "notes.json") };
  try {
    layOutPlugin(plugin);
    assert.equal(omega(["plugins", "add", "./notes-plugin", "--yes"], dir, home).status, 0);
    const registry = join(home, ".omega", "plugins.json");
    assert.equal(statSync(registry).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(registry, "utf8")).plugins[0].id, "acme.notes");

    const inspected = JSON.parse(omega(["plugins", "inspect", "acme.notes", "--json"], dir, home, configured).stdout);
    assert.deepEqual(inspected.resolvedServers[0], {
      name: "acme.notes.notes",
      transport: "stdio",
      command: "node",
      args: [join(plugin, "notes-server.mjs")],
      envKeys: ["NOTES_FILE"],
      trusted: false,
      enabledTools: ["add_note", "list_notes"],
      sandbox: { requested: "opt-out", network: [], unconfined: "not-asked", runs: "not-started", reason: "manifest", managed: false }
    });

    appendFileSync(join(plugin, "notes-server.mjs"), "\n// changed after it was approved\n");
    const verify = omega(["plugins", "verify", "acme.notes"], dir, home);
    assert.equal(verify.status, 1);
    assert.match(verify.stdout, /^ {2}drifted {2}acme\.notes {2}recorded sha256:/);
    assert.match(omega(["plugins", "list"], dir, home, configured).stdout, /acme\.notes@1\.0\.0 {2}drifted — NOT started/);

    assert.equal(omega(["plugins", "add", "./notes-plugin", "--yes"], dir, home).status, 0, "re-adding re-records it");
    assert.equal(omega(["plugins", "verify", "acme.notes"], dir, home).status, 0);
    assert.equal(omega(["plugins", "disable", "acme.notes"], dir, home).status, 0);
    assert.match(omega(["plugins", "list"], dir, home, configured).stdout, /disabled \(omega plugins enable <id>\)/);
    assert.equal(omega(["plugins", "enable", "nobody.else"], dir, home).status, 1);
    assert.ok(MANIFEST.endsWith("omega.plugin.json") && SERVER.endsWith("notes-server.mjs"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
