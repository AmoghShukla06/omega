import assert from "node:assert/strict";
import test from "node:test";
import { normalizeBareCommands, parseFamily } from "./command-model.mjs";
import { defaultFrom, envFrom, parseFlagTable, parseUsageLine, withoutDefault } from "./parse-usage.mjs";
import { groupInner, splitFlagAlternatives, splitTop } from "./tokens.mjs";

const family = (name, aliases = []) => ({ name, dispatchName: name, aliases });

test("splitTop keeps brackets, angle groups and quotes whole", () => {
  assert.deepEqual(splitTop('--spec <file> [--policy a|b] --input "do the thing"'), ["--spec", "<file>", "[--policy a|b]", "--input", '"do the thing"']);
  assert.deepEqual(splitTop("[--http [--port <n>]] [--backend <vendor>]"), ["[--http [--port <n>]]", "[--backend <vendor>]"]);
  assert.deepEqual(groupInner("[--a x]…"), { inner: "--a x", optional: true, repeat: true });
});

test("splitFlagAlternatives splits only at a pipe before a flag", () => {
  assert.deepEqual(splitFlagAlternatives("--store a.json|b.sqlite|--server http://x"), ["--store a.json|b.sqlite", "--server http://x"]);
  assert.deepEqual(splitFlagAlternatives("--input \"a|--b\" --c"), ['--input "a|--b" --c']);
});

test("usage line: command words, arguments, flags with values, optional groups", () => {
  const line = parseUsageLine('  omega prompt render <versionId|latest> --prompt-id id --var ticket="..." [--store .omega/prompts.json] [--json]', ["omega prompt"]);
  assert.deepEqual(line.chain, [["render"]]);
  assert.deepEqual(line.args.map((a) => a.name), ["<versionId|latest>"]);
  assert.deepEqual(line.flags.map((f) => [f.name, f.value]), [["--prompt-id", "id"], ["--var", 'ticket="..."'], ["--store", ".omega/prompts.json"], ["--json", undefined]]);
});

test("a pipe between a value and a flag makes two flags; alternatives inside brackets", () => {
  const line = parseUsageLine("omega run --spec s.json [--model-route-policy-store a.json|--no-route-policy] [--require-passed|--check]", ["omega run"]);
  assert.deepEqual(line.flags.map((f) => f.name).sort(), ["--check", "--model-route-policy-store", "--no-route-policy", "--require-passed", "--spec"]);
  assert.equal(line.flags.find((f) => f.name === "--model-route-policy-store").value, "a.json");
});

test("three spaces before a word start a note; before a dash the usage goes on", () => {
  const note = parseUsageLine("  omega mcp test <name> [--scope …] [--json]   (live probe: transport/auth)", ["omega mcp"]);
  assert.equal(note.note, "(live probe: transport/auth)");
  assert.deepEqual(note.flags.map((f) => f.name).sort(), ["--json", "--scope"]);
  const long = parseUsageLine("omega living-agents deploy   --agent <id> --tenant <t>", ["omega living-agents"]);
  assert.deepEqual(long.flags.map((f) => f.name), ["--agent", "--tenant"]);
});

test("title lines and unrelated lines are not usage", () => {
  assert.equal(parseUsageLine("omega mcp — manage Model Context Protocol servers", ["omega mcp"]), undefined);
  assert.equal(parseUsageLine("Configure OAuth on a remote server", ["omega mcp"]), undefined);
});

test("flag tables: continuation lines join, descriptions give defaults and env", () => {
  const lines = [
    "  --host <h>           the bind address (default 127.0.0.1). A non-loopback address exits 1",
    "                       unless --allow-remote is also given.",
    "  --backend gateway    an endpoint: OMEGA_MODEL_BASE_URL (required)",
    "plain prose line"
  ];
  const { entries, consumed } = parseFlagTable(lines);
  assert.equal(entries.length, 2);
  assert.match(entries[0].text, /unless --allow-remote is also given\.$/);
  assert.deepEqual([...consumed], [0, 1, 2]);
  assert.equal(defaultFrom(entries[0].text), "127.0.0.1");
  assert.equal(defaultFrom("one of a, b (default: the vendor's, or its X)"), undefined);
  assert.equal(envFrom("falls back to OMEGA_PORT when unset"), "OMEGA_PORT");
  assert.equal(envFrom("an endpoint: OMEGA_MODEL_BASE_URL (required)"), undefined);
});

test("parseFamily builds a subcommand tree and attaches flag docs; every named flag is attached", () => {
  const text = [
    "omega demo — a demo",
    "",
    "Commands:",
    "  omega demo list [--json] [--limit 10]",
    "  omega demo get <id> [--json]",
    "  omega demo run --spec <file> [--dry-run|--apply]",
    "",
    "  --limit <n>   how many rows (default 10)",
    "  --json        print JSON"
  ].join("\n");
  const parsed = parseFamily(family("demo"), text);
  assert.deepEqual(parsed.subcommands.map((s) => s.path), ["omega demo get", "omega demo list", "omega demo run"]);
  const list = parsed.subcommands.find((s) => s.path === "omega demo list");
  assert.equal(list.flags.find((f) => f.name === "--limit").default, "10");
  assert.equal(list.flags.find((f) => f.name === "--json").doc.markdown, "Print JSON.");
  assert.deepEqual(parsed.subcommands.find((s) => s.path === "omega demo get").arguments, [{ name: "id" }]);
  assert.deepEqual(parsed.unparsed, []);
});

test("a family usage line continues over bracketed lines that end in a repeat mark", () => {
  const text = [
    "omega chat [--backend <backend>] [--model <model>]",
    "           [--image <path>]... [--attach <path>]…",
    "           [--json] [--tui | --no-tui | --classic]",
    "",
    "An agent chat in the terminal."
  ].join("\n");
  const parsed = parseFamily(family("chat"), text);
  const flags = [...parsed.flags.flatMap((f) => [f.name, ...(f.aliases ?? [])])].sort();
  assert.deepEqual(flags, ["--attach", "--backend", "--classic", "--image", "--json", "--model", "--no-tui", "--tui"]);
});

test("binary names are the command head", () => {
  const parsed = parseFamily({ name: "kit", dispatchName: "kit", aliases: [], binary: "omega-kit" }, "Usage:\n  omega-kit manifest --command <worker-cli> [--json]\n  omega-kit run <module> [--out kit.json]");
  assert.deepEqual(parsed.subcommands.map((s) => s.path), ["omega-kit manifest", "omega-kit run"]);
});

test("families that print bare subcommands under Commands: are rewritten to the prefixed form", () => {
  const text = [
    "omega blueprint",
    "",
    "Commands:",
    "  from-spec --spec a.json --out b.json",
    "      Generate a graph.",
    "  validate <b.json> [--json]",
    "      Parse it.",
    "",
    "Options:",
    "  --no-gates    Omit gates."
  ].join("\n");
  const lines = normalizeBareCommands(text.split("\n"), "omega blueprint");
  assert.equal(lines[3], "omega blueprint from-spec --spec a.json --out b.json   Generate a graph.");
  const parsed = parseFamily(family("blueprint"), text);
  assert.deepEqual(parsed.subcommands.map((s) => s.path), ["omega blueprint from-spec", "omega blueprint validate"]);
  assert.equal(parsed.flags.find((f) => f.name === "--no-gates").doc.markdown, "Omit gates.");
  assert.match(parsed.notes[0].note, /Generate a graph/);
});

test("listing prose after the syntax becomes the note, not arguments", () => {
  const heads = ["omega chat", "omega bench", "omega plugins", "omega society"];
  const chat = parseUsageLine("omega chat [--backend <vendor>] [--model <id>]  start the terminal chat experience", heads);
  assert.equal(chat.source, "omega chat [--backend <vendor>] [--model <id>]");
  assert.equal(chat.note, "start the terminal chat experience");
  assert.equal(parseUsageLine("omega bench score-loop-repair-chain Dry-run or execute the lane.", heads).source, "omega bench score-loop-repair-chain");
  assert.equal(parseUsageLine("omega plugins verify [<id>] [--json]  re-digest the plugin on disk", heads).source, "omega plugins verify [<id>] [--json]");
  assert.equal(parseUsageLine("omega society optimize  Optimize agent-task fitness assignments.", heads).source, "omega society optimize");
  // Syntax with literal values is left alone.
  assert.equal(parseUsageLine("omega gateway --platform telegram --allow <id>", ["omega gateway"]).source, "omega gateway --platform telegram --allow <id>");
});

test("wrapped syntax joins its usage line; the indented sentence under it is the subcommand's summary", () => {
  const text = [
    "omega learn — dataset pipeline",
    "",
    "  omega learn export --dataset <store.json> [--out train.jsonl]",
    "                     [--holdout-ratio 0.2] [--format openai-chat|prompt-completion]",
    "      Export a fine-tune-ready JSONL for the curated rows.",
    "  omega learn gate --baseline <a.json>",
    "      Compare two results files;",
    "      exit 0 = promote.",
    "",
    "  A --dataset path that does not exist exits 2."
  ].join("\n");
  const parsed = parseFamily(family("learn"), text);
  const exp = parsed.subcommands.find((s) => s.path === "omega learn export");
  assert.deepEqual(exp.flags.map((f) => f.name), ["--dataset", "--format", "--holdout-ratio", "--out"]);
  assert.equal(exp.doc.summary, "Export a fine-tune-ready JSONL for the curated rows.");
  assert.equal(parsed.subcommands.find((s) => s.path === "omega learn gate").doc.markdown, "Compare two results files; exit 0 = promote.");
  assert.deepEqual(parsed.prose.filter((l) => l.trim()).map((l) => l.trim()), ["omega learn — dataset pipeline", "A --dataset path that does not exist exits 2."]);
});

test("an overview line over one line per command stays with the command; notes name the full path", () => {
  const text = [
    "usage: agent-harness <models|run|bench> …",
    "  agent-harness models                list the vendors",
    "  agent-harness run <goal>            run the agent once",
    "  agent-harness bench list            list the benchmarks",
    "  agent-harness bench run <benchId>   run a benchmark"
  ].join("\n");
  const parsed = parseFamily({ name: "agent-harness", dispatchName: "agent-harness", aliases: [], binary: "agent-harness" }, text);
  assert.deepEqual(parsed.usage[0], "agent-harness <models|run|bench> …");
  const bench = parsed.subcommands.find((s) => s.path === "agent-harness bench");
  assert.deepEqual(bench.subcommands.map((s) => [s.path, s.doc.summary]), [["agent-harness bench list", "List the benchmarks."], ["agent-harness bench run", "Run a benchmark."]]);
  assert.ok(parsed.subcommands.every((s) => !s.usage.includes("agent-harness <models|run|bench> …")));
  assert.deepEqual(parsed.notes.map((n) => n.command), ["agent-harness models", "agent-harness run", "agent-harness bench list", "agent-harness bench run"]);
});

test("a default is stated once: the Default column takes it out of the description", () => {
  assert.equal(defaultFrom("Choose task sandbox. Default: local."), "local");
  assert.equal(withoutDefault("Choose task sandbox. Default: local."), "Choose task sandbox.");
  assert.equal(withoutDefault("how many rows (default 10)"), "how many rows");
  assert.equal(withoutDefault("defaults to 30 when unset"), "defaults to 30 when unset");
  assert.equal(withoutDefault("Current runner job name. Defaults to --run-id."), "Current runner job name.");
  assert.equal(defaultFrom("Round budget per turn. Default: no cap"), undefined, "prose after Default: is not a value");
  assert.equal(defaultFrom("Opt-in only; default is fail-closed (high-risk tools are declined)."), undefined);
  const parsed = parseFamily(family("demo"), "omega demo [--sandbox local|docker]\n\n  --sandbox local|docker  Choose the sandbox. Default: local.");
  const flag = parsed.flags.find((f) => f.name === "--sandbox");
  assert.deepEqual([flag.default, flag.doc.summary], ["local", "Choose the sandbox."]);
});

test("a spaced pipe between flags separates alternatives and is never a flag's value", () => {
  assert.deepEqual(splitFlagAlternatives("--api-key | --reuse | --oauth"), ["--api-key ", " --reuse ", " --oauth"]);
  const line = parseUsageLine("omega login [claude|anthropic|openai] [--api-key | --reuse | --oauth] [--key <value>]", ["omega login"]);
  assert.deepEqual(line.flags.map((f) => [f.name, f.value]), [["--api-key", undefined], ["--reuse", undefined], ["--oauth", undefined], ["--key", "<value>"]]);
});

test("bracketed lines under the family's own usage line are usage, not description", () => {
  const text = [
    "omega chat [--backend <backend>] [--model <model>]",
    "           [--workspace <dir>] [--json]",
    "",
    "Terminal-first agent chat."
  ].join("\n");
  const parsed = parseFamily(family("chat"), text);
  assert.deepEqual(parsed.usage, ["omega chat [--backend <backend>] [--model <model>] [--workspace <dir>] [--json]"]);
  assert.deepEqual(parsed.flags.map((f) => f.name), ["--backend", "--json", "--model", "--workspace"]);
  assert.deepEqual(parsed.prose.filter((l) => l.trim()), ["Terminal-first agent chat."]);
});

test("a `<a|b|c>` placeholder line stays with the family; each named command keeps the note, not the usage", () => {
  const parsed = parseFamily(family("completions"), "omega completions <bash|zsh|fish> [--json]   print a completion script for your shell");
  assert.deepEqual(parsed.flags.map((f) => f.name), ["--json"]);
  assert.deepEqual(parsed.subcommands.map((s) => [s.path, s.usage, s.flags.length, s.doc.summary]), [
    ["omega completions bash", [], 0, "Print a completion script for your shell."],
    ["omega completions fish", [], 0, "Print a completion script for your shell."],
    ["omega completions zsh", [], 0, "Print a completion script for your shell."]
  ]);
  assert.deepEqual(parsed.notes, []);
  // An unbracketed run (`enable|disable <id>`) is still one usage shared by both commands.
  const plugins = parseFamily(family("plugins"), "omega plugins enable|disable <id>   toggle without uninstalling");
  assert.deepEqual(plugins.subcommands.map((s) => s.usage), [["omega plugins enable|disable <id>"], ["omega plugins enable|disable <id>"]]);
});

test("a note on a bare line with one flag belongs to that flag, not to the command", () => {
  const parsed = parseFamily(family("login"), "omega login [--reuse]\n  omega login --reuse   reuse the saved login");
  assert.deepEqual(parsed.notes.map((n) => [n.bare, n.flags, n.args]), [[true, ["--reuse"], 0]]);
  const doctor = parseFamily(family("doctor"), "  omega doctor [--fix] [--json]   diagnose your setup");
  assert.deepEqual(doctor.notes.map((n) => [n.bare, n.flags]), [[true, ["--fix", "--json"]]]);
});
