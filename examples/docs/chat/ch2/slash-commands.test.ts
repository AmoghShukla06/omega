// The slash commands page lists every command the chat has, and nothing it does not have. This test
// reads the page's tables and compares them with the product: the line-mode registry that
// `/commands --all --json` prints, and the full-screen terminal's own table (`TUI_NATIVE_COMMANDS`)
// and competitor-name aliases (`COMPETITOR_ALIASES`) from the built CLI. It also runs the page's
// "Script the chat" example, both piped (the command the page shows) and one line at a time, and it
// runs every command that only prints guidance (the retired names) to check that the page names each one
// and that each prints one line.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { CLI, REPO, at, keylessEnv, makeWorkspace, pipeChat, type ChatRecord } from "./chat-driver.ts";
import { describe, main, sessionLines, SESSION } from "./inspect.ts";

const PAGE = join(REPO, "docs/public-docs/chat/slash-commands.md");

interface RegistryRow {
  readonly name: string;
  readonly aliases?: readonly string[];
  readonly summary: string;
  readonly category: string;
  readonly categoryLabel: string;
  readonly turnEffect: "command-only" | "model-turn" | "model-workflow";
}

interface TuiCommand {
  readonly name: string;
  readonly summary: string;
  readonly aliases?: readonly string[];
}

const EFFECT_WORDS = { "command-only": "instant", "model-turn": "asks the AI", "model-workflow": "runs an AI workflow" };

/** A table cell as plain text: code spans unwrapped and `\|` read as a pipe. */
const plain = (cell: string) => cell.replace(/`/g, "").replace(/\\\|/g, "|").trim();
const list = (cell: string) => (plain(cell) === "" ? [] : plain(cell).split(/,\s*/));

/** The rows of every table on the page whose header starts with `header`, with the `###` above it. */
function tables(page: string, header: string) {
  const lines = page.split("\n");
  const out: { heading: string; cells: string[] }[] = [];
  let heading = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.startsWith("### ")) heading = line.slice(4).trim();
    if (!line.startsWith(header)) continue;
    for (i += 2; i < lines.length && lines[i]!.startsWith("|"); i += 1) {
      const cells = lines[i]!.trim().replace(/^\||\|$/g, "").split(/(?<!\\)\|/).map((cell) => cell.trim());
      out.push({ heading, cells });
    }
  }
  return out;
}

let cached: Promise<RegistryRow[]> | undefined;
/** The line-mode registry, read once per test file. */
function registry(): Promise<RegistryRow[]> {
  cached ??= readRegistry();
  return cached;
}

async function readRegistry(): Promise<RegistryRow[]> {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(ws, ["--backend", "echo"], "/commands --all --json\n");
    assert.equal(run.status, 0, run.stderr);
    const commands = run.records[0]!["commands"] as { rows: RegistryRow[]; count: number; total: number };
    assert.equal(commands.count, commands.total, "--all lists every command");
    return commands.rows;
  } finally {
    ws.cleanup();
  }
}

async function tuiTables(): Promise<{ native: readonly TuiCommand[]; competitor: Readonly<Record<string, string>> }> {
  const module = (await import(pathToFileURL(join(REPO, "packages/cli/dist/chat/tui/slash.js")).href)) as {
    TUI_NATIVE_COMMANDS: readonly TuiCommand[];
    COMPETITOR_ALIASES: Readonly<Record<string, string>>;
  };
  return { native: module.TUI_NATIVE_COMMANDS, competitor: module.COMPETITOR_ALIASES };
}

/** What the chat answers but lists nowhere (built CLI): the retired names, and the maintainer commands. */
async function unlisted(): Promise<{ retired: Readonly<Record<string, string>>; maintainer: readonly string[] }> {
  const module = (await import(pathToFileURL(join(REPO, "packages/cli/dist/chat/command-retirement.js")).href)) as {
    CHAT_RETIRED_COMMANDS: Readonly<Record<string, string>>;
    CHAT_MAINTAINER_COMMANDS: readonly string[];
  };
  return { retired: module.CHAT_RETIRED_COMMANDS, maintainer: module.CHAT_MAINTAINER_COMMANDS };
}

test("the page lists every line-mode command in the registry, and only those, as the registry states them", async () => {
  const rows = await registry();
  const page = readFileSync(PAGE, "utf8");
  const listed = tables(page, "| Command | Aliases | What it does | Effect |");
  const byName = new Map(rows.map((row) => [row.name, row]));

  const listedNames = listed.map((row) => plain(row.cells[0]!));
  assert.equal(new Set(listedNames).size, listedNames.length, "no command is listed twice");
  assert.deepEqual([...listedNames].sort(), rows.map((row) => row.name).sort(), "the page and the registry list the same commands");

  for (const { heading, cells } of listed) {
    const row = byName.get(plain(cells[0]!))!;
    assert.equal(heading, row.categoryLabel, `${row.name} sits under its category`);
    assert.deepEqual(list(cells[1]!), [...(row.aliases ?? [])], `${row.name} aliases`);
    assert.equal(plain(cells[2]!), row.summary, `${row.name} summary`);
    assert.equal(cells[3], EFFECT_WORDS[row.turnEffect], `${row.name} effect`);
  }
  assert.match(page, new RegExp(`\\b${rows.length} commands\\b`), "the count in the prose is the registry's");
});

test("the full-screen table matches TUI_NATIVE_COMMANDS, and the other-CLI names match COMPETITOR_ALIASES", async () => {
  const rows = await registry();
  const { native, competitor } = await tuiTables();
  const page = readFileSync(PAGE, "utf8");
  const lineNames = new Set(rows.map((row) => row.name));
  const lineAliases = new Set(rows.flatMap((row) => row.aliases ?? []));

  const tui = tables(page, "| Command | Aliases | What it does in the full-screen terminal | Line mode |");
  assert.deepEqual(tui.map((row) => plain(row.cells[0]!)), native.map((command) => command.name));
  tui.forEach(({ cells }, index) => {
    const command = native[index]!;
    assert.deepEqual(list(cells[1]!), [...(command.aliases ?? [])], `${command.name} aliases`);
    assert.equal(plain(cells[2]!), command.summary, `${command.name} summary`);
    const lineMode = lineNames.has(command.name) ? "same name" : lineAliases.has(command.name) ? "alias" : "TUI only";
    assert.equal(cells[3], lineMode, `${command.name} line mode`);
  });

  const aliases = tables(page, "| You type | Omega runs |");
  assert.deepEqual(
    Object.fromEntries(aliases.map(({ cells }) => [plain(cells[0]!), plain(cells[1]!)])),
    { ...competitor }
  );
});

interface PlatformCommand {
  readonly command: string;
  readonly inventoryOnly: boolean;
  readonly argumentMode: string;
}

/** The `/command` names in the nested list under the page's note on the names other terminal agents use. */
function guidanceNote(page: string): string[] {
  const lines = page.split("\n");
  const start = lines.findIndex((line) => line.startsWith("- The names below come from other terminal agents and do nothing in Omega"));
  assert.ok(start >= 0, "the page has the note on retired names");
  const names: string[] = [];
  for (let i = start + 1; i < lines.length && lines[i]!.startsWith("  - "); i += 1) {
    names.push(...[...lines[i]!.matchAll(/`(\/[a-z][a-z0-9-]*)`/g)].map((match) => match[1]!));
  }
  return names;
}

test("every command that only prints guidance is unlisted, named in the page's note, and prints one line", async () => {
  const rows = await registry();
  const { retired, maintainer } = await unlisted();
  const page = readFileSync(PAGE, "utf8");
  const ws = makeWorkspace();
  try {
    // The product's own list: the other-agent names the registry answers with a guidance receipt.
    const inventory = pipeChat(ws, ["--backend", "echo"], "/platforms --include-compat --json\n");
    assert.equal(inventory.status, 0, inventory.stderr);
    const all = at(inventory.records[0], "externalPlatformInventory.commands") as PlatformCommand[];
    const guidance = all.filter((command) => !command.inventoryOnly);
    assert.ok(guidance.length > 0);

    // Run every one of them (a placeholder argument where one is required): each prints a guidance
    // receipt that neither writes nor starts a model turn.
    const lines = guidance.map((command) => `${command.command}${command.argumentMode === "required-freeform" ? " x" : ""}`);
    const run = pipeChat(ws, ["--backend", "echo"], `${lines.join("\n")}\n`);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.records.length, guidance.length);
    run.records.forEach((record, index) => {
      const name = guidance[index]!.command;
      assert.equal(at(record, "externalPlatform.command"), name);
      assert.equal(at(record, "externalPlatform.status"), "guidance-only", `${name} is guidance only`);
      assert.equal(at(record, "externalPlatform.boundary.writes"), false, `${name} writes nothing`);
      assert.equal(at(record, "externalPlatform.boundary.modelTurn"), false, `${name} starts no model turn`);
    });

    // Only /voice is listed, since its guidance is how to set up voice input; the rest are exactly the retired
    // names, and the page's note names each of them once.
    const listed = new Set(rows.map((row) => row.name));
    assert.deepEqual(guidance.map((command) => command.command).filter((name) => listed.has(name)), ["/voice"], "only /voice is listed");
    const names = guidance.map((command) => command.command).filter((name) => !listed.has(name));
    assert.deepEqual([...names].sort(), Object.keys(retired).sort(), "the guidance-only commands are the retired names");
    const noted = guidanceNote(page);
    assert.equal(new Set(noted).size, noted.length, "the note names each command once");
    assert.deepEqual([...noted].sort(), [...names].sort(), "the note names every guidance-only command, and only those");

    // Without --json, each prints one line naming what to use instead.
    const human = spawnSync(process.execPath, [CLI, "chat", "--backend", "echo", "--no-tui"], {
      cwd: ws.project,
      env: keylessEnv(ws),
      input: `${lines.join("\n")}\n`,
      encoding: "utf8",
      timeout: 120_000
    });
    assert.equal(human.status, 0, human.stderr);
    for (const name of names) {
      assert.ok(human.stdout.includes(`\n  ${name} → ${retired[name]}\n`), `${name} prints its one line`);
    }

    // The maintainer note names the maintainer commands, which the registry does not list without OMEGA_MAINTAINER=1.
    const note = page.split("\n").find((line) => line.startsWith("- `/release`, `/release-notes`"));
    assert.ok(note !== undefined, "the page has the maintainer note");
    assert.deepEqual([...note.matchAll(/`(\/[a-z][a-z0-9-]*)`/g)].map((match) => match[1]), [...maintainer]);
    assert.deepEqual(maintainer.filter((name) => listed.has(name)), [], "no maintainer command is listed");
  } finally {
    ws.cleanup();
  }
});

test("line mode: /schedule writes the task to the project's schedule file, a bare /schedule schedules nothing, a monitor is refused; /mcp key does not exist; /login changes no credential", () => {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(
      ws,
      ["--backend", "echo", "--trust-directory", "trusted"],
      "/schedule in 5m summarize README.md\n/schedule\n/schedule when-file ./done.json summarize\n/mcp key GITHUB_TOKEN\n/login\n"
    );
    assert.equal(run.status, 0, run.stderr);
    const [schedule, bare, monitor, key, login] = run.records;
    // The task is in .omega/scheduled-tasks.json; it is due in five minutes, after this session ends, so it does not fire here.
    assert.equal(at(schedule, "schedule.scheduled.prompt"), "summarize README.md");
    assert.equal(at(schedule, "schedule.scheduled.trigger.kind"), "once");
    assert.equal(at(schedule, "schedule.scheduled.status"), "pending");
    const stored = JSON.parse(readFileSync(join(ws.project, ".omega", "scheduled-tasks.json"), "utf8")) as { id: string; prompt: string }[];
    assert.deepEqual(stored.map((task) => [task.id, task.prompt]), [[at(schedule, "schedule.scheduled.id"), "summarize README.md"]]);
    // A bare /schedule prints where the full scheduler is, and a file monitor needs the full-screen terminal.
    assert.equal(at(bare, "schedule.scheduled"), false);
    assert.equal(at(monitor, "schedule.error"), "monitor triggers need the interactive terminal");
    assert.equal(JSON.parse(readFileSync(join(ws.project, ".omega", "scheduled-tasks.json"), "utf8")).length, 1, "neither added a task");
    assert.equal(at(key, "commandError.reason"), "invalid-arguments");
    // Line-mode /login lists the shell commands to run and changes no credential.
    assert.equal(at(login, "auth.action"), "login");
    assert.equal(at(login, "auth.boundary.chatMutatesCredentials"), false);
    assert.equal(at(login, "auth.boundary.modelTurn"), false);
    assert.equal(at(login, "auth.commands.login"), "omega login");
    assert.ok(!existsSync(join(ws.home, ".omega", "connect.json")), "no credential was written");
  } finally {
    ws.cleanup();
  }
});

const CHAT_PAGES = ["slash-commands.md", "background-tasks.md", "mcp-plugins-and-skills.md", "customize.md"];
/** Partial names the menu docs show being typed (`/mdl` finds `/model`): queries, not commands. */
const TYPED_QUERIES = new Set(["/mdl", "/cr", "/mo"]);

test("every slash command these pages name in inline code is a command the chat has", async () => {
  const rows = await registry();
  const { native, competitor } = await tuiTables();
  const { retired, maintainer } = await unlisted();
  const known = new Set<string>([
    ...rows.flatMap((row) => [row.name, ...(row.aliases ?? [])]),
    // Unlisted, but they answer when typed.
    ...Object.keys(retired),
    ...maintainer,
    ...native.flatMap((command) => [command.name, ...(command.aliases ?? [])]),
    ...Object.keys(competitor)
  ]);
  for (const file of CHAT_PAGES) {
    const page = readFileSync(join(REPO, "docs/public-docs/chat", file), "utf8").replace(/```[\s\S]*?```/g, "");
    const named = [...page.matchAll(/`(\/[a-z][a-z0-9_-]*)/g)].map((match) => match[1]!);
    // `/tmp` and `/var/tmp` (background-tasks.md) are folders the confined shell may write, not commands.
    // `/user:<name>` (slash-commands.md) is the prefix of a project command, not a command itself.
    const unknown = [...new Set(named)].filter(
      (name) => !known.has(name) && !name.startsWith("/path") && name !== "/tmp" && name !== "/var" && name !== "/user"
        && !TYPED_QUERIES.has(name)
    );
    assert.deepEqual(unknown, [], `${file} names commands the chat does not have`);
  }
});

test("script the chat: the piped session prints one JSON receipt per command", () => {
  const ws = makeWorkspace();
  try {
    const run = pipeChat(ws, ["--backend", "echo"], readFileSync(SESSION, "utf8"));
    assert.equal(run.status, 0, run.stderr);
    const keys = run.records.map((record: ChatRecord) => Object.keys(record)[0]);
    assert.deepEqual(keys, ["model", "mode", "permissions", "privacy", "workflowRoute", "cost"]);
    assert.equal(at(run.records[1], "mode.mode"), "plan");
    assert.equal(at(run.records[2], "permissions.sandbox.enabled"), true);
    assert.equal(at(run.records[3], "privacy.telemetry"), false);
  } finally {
    ws.cleanup();
  }
});

test("script the chat: the summary the page shows, one line per command", async () => {
  const receipts = await main();
  assert.deepEqual(receipts.map((receipt) => receipt.line), sessionLines());
  assert.deepEqual(receipts.map(({ line, record }) => describe(line, record)), [
    "/model       model echo, backend echo",
    "/mode plan   mode plan: plan (read-only) — propose only; no edits or commands run",
    "/permissions sandbox enabled true, file tools enforced",
    "/privacy     telemetry false, phone home false",
    "/route       route auto",
    "/cost        0 input tokens, 0 output tokens"
  ]);
});
