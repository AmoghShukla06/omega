import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { before } from "node:test";
import { fileURLToPath } from "node:url";
import { assertValid } from "./test-support.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const skip = existsSync(path.join(REPO, "packages/cli/dist/index.js")) ? false : "run pnpm build first";
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
let run;
let outDir;

before(async () => {
  if (skip) return;
  const { extract } = await import("./extract.mjs");
  outDir = mkdtempSync(path.join(os.tmpdir(), "ref-cli-test-"));
  run = await extract({ repoRoot: REPO, out: outDir, commit: COMMIT });
});

// The reference documents the families `omega help --all` lists; the ones it leaves out are internal and get
// one sentence on cli.md only (scripts/docs/cli-family-summaries.json).
const publicFamilies = (report) => report.families.map((f) => f.family).filter((name) => !report.internalFamilies.includes(name));

test("one command per public omega family, 7 in-scope binaries, every shard valid", { skip }, () => {
  const report = JSON.parse(readFileSync(path.join(REPO, "scripts/docs/cli-reference.report.json"), "utf8"));
  const omega = run.shards.find((s) => s.package.slug === "omega");
  assert.equal(report.counts.publicFamilies, publicFamilies(report).length);
  assert.ok(report.counts.publicFamilies >= 40, `${report.counts.publicFamilies} public families`);
  assert.equal(omega.symbols.filter((s) => s.module !== "cli:omega/index").length, report.counts.publicFamilies);
  assert.deepEqual(run.shards.map((s) => s.package.slug).sort(), [
    "agent-harness", "omega", "omega-agents", "omega-code-worker-adapter-kit", "omega-model-provider-kit", "omega-realtime-provider-kit", "omega-robotics-provider-kit", "omega-workflow-runtime-provider-kit"
  ]);
  for (const shard of run.shards) assertValid(shard);
  const excluded = omega.diagnostics.filter((d) => d.code === "excluded-binary").map((d) => d.message.split(" ")[0]).sort();
  // @omega/bench is maintainer tooling (binaries.mjs EXCLUDED); omega-orchestration-overhead is its newest bin.
  assert.deepEqual(excluded, ["omega-memory-eval", "omega-orchestration-overhead", "omega-terminal-bench-official-campaign", "omega-tui-corpus"]);
});

test("the family list equals the public families the cli.md generator reports; no internal family is published", { skip }, () => {
  const report = JSON.parse(readFileSync(path.join(REPO, "scripts/docs/cli-reference.report.json"), "utf8"));
  const omega = run.shards.find((s) => s.package.slug === "omega");
  const slugs = omega.symbols.filter((s) => s.module !== "cli:omega/index").map((s) => s.slug);
  assert.deepEqual(slugs.sort(), publicFamilies(report).sort());
  for (const name of report.internalFamilies) assert.ok(!slugs.includes(name), `${name} is internal`);
});

test("at least 95% of the flags the usage lines name are attached to a command", { skip }, () => {
  // The public families' own --help screens name about 740 distinct flags per family at 9517344c1.
  assert.ok(run.flagMentions > 600, `scanned ${run.flagMentions} flag mentions`);
  assert.ok(run.unparsed.length / run.flagMentions <= 0.05, `${run.unparsed.length} of ${run.flagMentions} unattached: ${run.unparsed.slice(0, 5)}`);
});

test("every usage line is printed by the CLI: the family's own --help or its cli.md lines; nothing is invented", { skip }, () => {
  const page = readFileSync(path.join(REPO, "docs/public-docs/reference/cli.md"), "utf8");
  const omega = run.shards.find((s) => s.package.slug === "omega");
  // cli.md shows each public family's `help --all` lines; the reference parses the family's own captured
  // --help screen (its helpText) when the capture was usable, so a line must be in one of the two.
  const usage = omega.symbols.filter((s) => s.slug !== "omega").flatMap((s) => [...(s.cli.usage ?? []), ...flatten(s.cli.subcommands ?? []).flatMap((c) => c.usage ?? [])].map((line) => ({ line, sources: [s.cli.helpText ?? "", page] })));
  assert.ok(usage.length > 400, `${usage.length} usage lines`);
  for (const { line, sources } of usage) {
    const text = line.replace(/\s+/g, " ").trim();
    // Families that print bare subcommands under "Commands:" are stored in their full `omega <family> ...` form.
    const bare = text.replace(/^omega \S+ /, "");
    const found = sources.some((source) => {
      const flat = source.replace(/\s+/g, " ");
      return flat.includes(text.slice(0, 60)) || flat.includes(bare.slice(0, 50));
    });
    assert.ok(found, `not printed by the CLI: ${line.slice(0, 80)}`);
  }
});

function flatten(list) {
  return list.flatMap((c) => [c, ...flatten(c.subcommands ?? [])]);
}

test("EE and experimental badges equal the data files; omega web carries its 14 routes", { skip }, () => {
  const ee = JSON.parse(readFileSync(path.join(REPO, "scripts/docs/cli-ee-families.json"), "utf8"));
  const exp = JSON.parse(readFileSync(path.join(REPO, "scripts/docs/cli-experimental-families.json"), "utf8"));
  const omega = run.shards.find((s) => s.package.slug === "omega");
  const sym = (name) => omega.symbols.find((s) => s.slug === name);
  // An internal family is not published at all, so only the public ones carry a badge.
  const published = (name) => sym(name) !== undefined;
  const eeFamilies = Object.keys(ee.families).filter(published);
  for (const name of eeFamilies) assert.equal(sym(name).edition, "ee", name);
  assert.equal(omega.symbols.filter((s) => s.edition === "ee").length, eeFamilies.length);
  for (const name of Object.keys(exp.families).filter(published)) assert.equal(sym(name).experimental, true, name);
  const eeSubs = Object.entries(ee.subcommands).filter(([name]) => published(name));
  assert.ok(eeSubs.length > 0, "a public family with hosted-only subcommands");
  for (const [name, subs] of eeSubs) for (const sub of Object.keys(subs)) assert.ok(sym(name).doc.markdown.includes(`omega ${name} ${sub}`), `${name} ${sub}`);
  assert.equal(sym("web").cli.localEndpoints.length, 14);
  assert.equal(sym("mcp").cli.subcommands.find((s) => s.path === "omega mcp serve").flags.some((f) => f.name === "--http"), true);
});

test("exit codes: one authored sentence per code, for every code a case proves", { skip }, () => {
  const omega = run.shards.find((s) => s.package.slug === "omega");
  const root = omega.symbols.find((s) => s.slug === "omega").cli.exitCodes;
  assert.ok(root.some((e) => e.code === 1 && /Unknown command/.test(e.meaning) === false && e.meaning.length > 10));
  assert.ok(omega.symbols.some((s) => (s.cli.exitCodes ?? []).length > 0 && s.slug !== "omega"));
  assert.ok(run.shards.find((s) => s.package.slug === "agent-harness").symbols[0].cli.exitCodes.some((e) => e.code === 2));
  for (const shard of run.shards) assert.deepEqual(shard.diagnostics.filter((d) => d.code === "exit-code-unauthored"), [], shard.package.slug);
  const run1 = omega.symbols.find((s) => s.slug === "run").cli.exitCodes.map((e) => e.code);
  assert.deepEqual(run1, [0, 1, 2], "omega run lists its failure code and its unread-flag code too");
  for (const shard of run.shards) {
    for (const sym of shard.symbols) {
      for (const row of sym.cli.exitCodes ?? []) assert.ok(!/packages\/|\b(F|TH)-\d|OMEGA-QA|omega-ee/.test(row.meaning), `${sym.name} ${row.code}: ${row.meaning}`);
    }
  }
});

test("exitCodeRows uses the authored sentence and reports a code that has none", async () => {
  const { exitCodeRows } = await import("./extract.mjs");
  const cases = [{ expect: 0, meaning: "case zero" }, { expect: 0, meaning: "another" }, { expect: 2, meaning: "two" }, { expect: 1, hidden: true }];
  const rows = exitCodeRows(cases, { 0: "Success.", 1: "Failure." });
  assert.deepEqual(rows.map((r) => [r.code, r.meaning]), [[0, "Success."], [1, "Failure."], [2, "two"]]);
  assert.deepEqual(rows.missing, [2]);
});

test("subcommands carry a summary: the line printed beside them, the completion spec, or an authored entry", { skip }, () => {
  const omega = run.shards.find((s) => s.package.slug === "omega");
  const root = omega.symbols.find((s) => s.slug === "omega").cli;
  assert.ok(root.subcommands.every((s) => s.doc?.summary), "every omega <command> row has the command's summary");
  assert.ok(root.flags.every((f) => f.doc?.summary) && root.arguments.every((a) => a.doc?.summary), "omega --help / --version / <command>");
  // `agent-harness <models|run|bench> …  (bench: list | ...)` is one placeholder line: its note is about the
  // line, so each command's authored description replaces it instead of all three repeating the note.
  const harness = run.shards.find((s) => s.package.slug === "agent-harness").symbols[0].cli;
  assert.deepEqual(harness.subcommands.map((s) => [s.path, s.doc.summary]), [
    ["agent-harness bench", "Run benchmarks against the agent and score them."],
    ["agent-harness models", "List the model vendors you can pass to `--model`."],
    ["agent-harness run", "Run the agent once on a goal and print its answer."]
  ]);
  assert.ok(!harness.subcommands.some((s) => s.usage.includes("agent-harness <models|run|bench> …")), "the overview line stays with the command");
});

test("every authored CLI description matches a command, flag or argument that exists", { skip }, () => {
  for (const shard of run.shards) {
    const stale = shard.diagnostics.filter((d) => d.code === "stale-reference-doc").map((d) => d.message);
    assert.deepEqual(stale, [], shard.package.slug);
  }
});

test("every subcommand, flag and argument in the CLI reference has a description", { skip }, () => {
  const missing = [];
  const walk = (command) => {
    for (const flag of command.flags ?? []) if (!flag.doc?.summary) missing.push(`${command.path} ${flag.name}`);
    for (const arg of command.arguments ?? []) if (!arg.doc?.summary) missing.push(`${command.path} <${arg.name}>`);
    for (const sub of command.subcommands ?? []) {
      if (!sub.doc?.summary) missing.push(sub.path);
      walk(sub);
    }
  };
  for (const shard of run.shards) for (const sym of shard.symbols) walk(sym.cli);
  assert.deepEqual(missing, [], "describe them in the help text or in scripts/docs/cli-reference-docs/<command>.json");
});

test("an included group file fills flags the command shares with others", async () => {
  const { applyReferenceDocs } = await import("./extract.mjs");
  const cli = { path: "omega demo", flags: [{ name: "--provider", value: "echo|anthropic" }, { name: "--suite", value: "file" }] };
  const stale = applyReferenceDocs(cli, { flags: { "--suite": "The suite." } }, {}, [{ flags: { "--provider": { summary: "The provider.", default: "echo" }, "--unused": "Not here." } }]);
  assert.deepEqual([cli.flags[0].doc.summary, cli.flags[0].default, cli.flags[1].doc.summary], ["The provider.", "echo", "The suite."]);
  assert.deepEqual(stale, [], "a group's keys are not stale for a command that does not use them");
});

test("option rows under a placeholder's commands attach to those commands, so their authored descriptions match", async () => {
  const { applyReferenceDocs } = await import("./extract.mjs");
  const { parseFamily } = await import("./command-model.mjs");
  const help = [
    "omega auth <login|status|logout|remove> [--<vendor>] [--api-key|--oauth] [--key <value>]",
    "",
    "  login   --<vendor> --api-key             store a vendor API key",
    "          --key <value>                    provide the key inline",
    "          --device | --headless            force the device-code flow",
    "                                           (auto-defaulted over SSH)",
    "          --reuse                          --openai: import the local CLI login",
    "                                           --anthropic: use the local Claude Code CLI",
    "          --accept-terms                   accept the vendor's terms",
    "                                           (--yes alone does not accept them)",
    "  status  [--json]                         show configured backends",
    "  logout  [--<vendor> | <vendor>] [--yes]  remove a stored credential",
    "  remove                                   drop a keyring profile (alias: rm)",
    "  list | providers                         manage keyring profiles",
    "",
    "Secrets are never printed."
  ].join("\n");
  const parsed = parseFamily({ name: "auth", dispatchName: "auth", aliases: [] }, help);
  const flagsOf = (name) => parsed.subcommands.find((s) => s.path === `omega auth ${name}`).flags.map((f) => [f.name, f.value]);
  assert.deepEqual(flagsOf("login"), [["--accept-terms", undefined], ["--api-key", undefined], ["--device", undefined], ["--headless", undefined], ["--key", "<value>"], ["--reuse", undefined]]);
  assert.deepEqual(flagsOf("status"), [["--json", undefined]]);
  assert.deepEqual(flagsOf("logout"), [["--yes", undefined]]);
  assert.deepEqual(parsed.unparsed, [], "a wrapped description is not read as flags (--openai, --anthropic, --yes)");
  const login = parsed.subcommands.find((s) => s.path === "omega auth login");
  assert.equal(login.doc.summary, "Store a vendor API key.", "a flag row's description is not the command's");
  assert.deepEqual(login.usage, ["omega auth login --<vendor> --api-key"], "a rewritten flag row is not a usage line the CLI prints");
  assert.ok(!parsed.usage.some((line) => line.includes("[--key <value>]") && line.startsWith("omega auth login")), "nor is it one of the family's");
  const remove = parsed.subcommands.find((s) => s.path === "omega auth remove");
  assert.deepEqual([remove.flags, remove.arguments, remove.usage], [[], undefined, []], "a row of prose after the command is not syntax");
  const cli = { path: "omega auth", flags: parsed.flags, arguments: parsed.arguments, subcommands: parsed.subcommands };
  const flags = Object.fromEntries(["--device", "--headless", "--accept-terms", "--json", "--yes"].map((name) => [name, `About ${name}.`]));
  assert.deepEqual(applyReferenceDocs(cli, { flags }), []);
});

test("applyReferenceDocs fills only what is empty, scopes flags to a subcommand, and reports stale keys", async () => {
  const { applyReferenceDocs } = await import("./extract.mjs");
  const cli = {
    path: "omega demo",
    flags: [{ name: "--json" }, { name: "--out", value: "file", doc: { summary: "From help.", markdown: "From help." } }],
    subcommands: [{ path: "omega demo get", flags: [{ name: "--limit", value: "n" }], arguments: [{ name: "id" }] }]
  };
  const stale = applyReferenceDocs(cli, {
    subcommands: { get: "get one row", gone: "No such subcommand." },
    flags: { "--out": "Authored.", "--limit": { summary: "How many rows.", default: 10 } },
    arguments: { id: "The row id." },
    subcommandFlags: { get: { "--nope": "x" } }
  }, { flags: { "--json": "Print JSON." } });
  assert.equal(cli.flags[0].doc.summary, "Print JSON.");
  assert.equal(cli.flags[1].doc.summary, "From help.");
  assert.equal(cli.subcommands[0].doc.summary, "Get one row.");
  assert.deepEqual([cli.subcommands[0].flags[0].doc.summary, cli.subcommands[0].flags[0].default], ["How many rows.", "10"]);
  assert.equal(cli.subcommands[0].arguments[0].doc.summary, "The row id.");
  assert.deepEqual(stale.sort(), ["subcommandFlags get --nope", "subcommands gone"]);
});

test("authored keys match existing commands and arguments even when help supplies their docs", async () => {
  const { applyReferenceDocs } = await import("./extract.mjs");
  const help = { summary: "From help.", markdown: "From help." };
  const cli = {
    path: "omega schema",
    flags: [],
    arguments: [{ name: "artifact", doc: help }],
    subcommands: [
      { path: "omega schema sdk-codegen", flags: [], doc: help },
      { path: "omega schema sdk-conformance-report", flags: [], doc: help, arguments: [{ name: "file", doc: help }] }
    ]
  };
  const stale = applyReferenceDocs(cli, {
    subcommands: { "sdk-codegen": "Authored codegen.", "sdk-conformance-report": "Authored report.", gone: "No such command." },
    arguments: { artifact: "Authored artifact.", missing: "No such argument." },
    subcommandArguments: { "sdk-conformance-report": { file: "Authored file.", missing: "No such argument." } },
    flags: { "--missing": "No such flag." }
  });
  assert.deepEqual(stale.sort(), [
    "arguments missing", "flags --missing", "subcommandArguments sdk-conformance-report missing", "subcommands gone"
  ]);
  assert.strictEqual(cli.arguments[0].doc, help);
  for (const sub of cli.subcommands) assert.strictEqual(sub.doc, help);
  assert.strictEqual(cli.subcommands[1].arguments[0].doc, help);
});

test("deterministic across runs and free of machine paths; --check catches drift", { skip }, async () => {
  const { extract } = await import("./extract.mjs");
  const second = mkdtempSync(path.join(os.tmpdir(), "ref-cli-test2-"));
  try {
    await extract({ repoRoot: REPO, out: second, commit: COMMIT });
    for (const file of ["cli/omega.json", "cli/agent-harness.json"]) {
      const a = readFileSync(path.join(outDir, file), "utf8");
      assert.equal(a, readFileSync(path.join(second, file), "utf8"), file);
      assert.ok(!a.includes(os.homedir()) && !a.includes(os.tmpdir()) && !/"\/(Users|home|private)\//.test(a), `${file} has an absolute path`);
    }
    assert.deepEqual((await extract({ repoRoot: REPO, out: outDir, commit: COMMIT, check: true })).stale, []);
    const file = path.join(second, "cli/omega.json");
    const shard = JSON.parse(readFileSync(file, "utf8"));
    shard.symbols.find((s) => s.slug === "run").cli.flags.pop();
    writeFileSync(file, JSON.stringify(shard));
    const result = await extract({ repoRoot: REPO, out: second, commit: COMMIT, check: true });
    assert.equal(result.stale.length, 1);
  } finally {
    rmSync(second, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("the front-door commands: no stray values, no parent usage on subcommands, authored chat description", { skip }, () => {
  const omega = run.shards.find((s) => s.package.slug === "omega");
  const cmd = (slug) => omega.symbols.find((s) => s.id === `cli:omega/${slug}/${slug}`);
  const login = cmd("login");
  const values = login.cli.flags.map((f) => f.value).filter(Boolean);
  assert.ok(values.every((v) => /[A-Za-z<]/.test(v)), `punctuation-only flag value on omega login: ${values.join(", ")}`);
  assert.match(login.cli.flags.find((f) => f.name === "--reuse").doc.summary, /Claude Code/);
  assert.ok(!/^Reuse the login/m.test(login.doc.markdown), "a flag's note is not the command's description");
  for (const vendor of ["claude", "openai"]) assert.ok(login.cli.subcommands.some((s) => s.path === `omega login ${vendor}`), vendor);
  for (const slug of ["auth", "completions", "provider", "gateway"]) {
    const family = cmd(slug);
    for (const sub of family.cli.subcommands ?? []) {
      assert.ok(!sub.usage?.some((u) => /<[a-z-]+(\|[a-z-]+)+>/.test(u)), `${sub.path} repeats the family's placeholder usage`);
    }
  }
  const status = cmd("auth").cli.subcommands.find((s) => s.path === "omega auth status");
  assert.deepEqual(status.flags, []);
  const chat = cmd("chat");
  assert.ok(chat.doc.markdown.startsWith("`omega chat` is an agent chat in the terminal."));
  assert.ok(!/Release v1|Operator reference|house model|OMEGA_CHAT_LIVE is set/.test(chat.doc.markdown));
  assert.equal(chat.cli.usage[0].includes("[--fullscreen]"), true);
});

test("the omega shard publishes no README that only reprints omega --help", { skip }, () => {
  const omega = run.shards.find((s) => s.package.slug === "omega");
  assert.equal(omega.package.readme, undefined);
});
