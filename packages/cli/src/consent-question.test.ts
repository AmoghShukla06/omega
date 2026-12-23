/**
 * A question about commands must never be answered from a screen that does not show them: whatever the window's size, and
 * however it changes while the question is open, either the first command is on the screen, whole, or the question says to
 * scroll up. The screen is read from a headless terminal; the second suite runs the real CLI in a real pseudo-terminal.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "vitest";
import {
  CONSENT_ANSWERS,
  CONSENT_SCROLL_UP,
  type ConsentCommandList,
  consentCommandLine,
  consentQuestion,
} from "./consent-text.js";

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "screen_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");

interface Server {
  readonly name: string;
  readonly args: readonly string[];
}
interface Case {
  readonly name: string;
  readonly servers: readonly Server[];
  /** Text printed above the list. */
  readonly description?: string;
  /** Makes the question itself take several rows. */
  readonly id?: string;
  /** How many prompt commands the plugin adds. */
  readonly prompts?: number;
}

const servers = (count: number, args: (i: number) => readonly string[]): Server[] =>
  Array.from({ length: count }, (_, i) => ({ name: `s${i}`, args: args(i) }));
const TAB = String.fromCharCode(9);

const CASES: readonly Case[] = [
  { name: "one short command", servers: servers(1, () => ["a.mjs"]) },
  { name: "nine short commands, two rows each", servers: servers(9, (i) => [`a${i}.mjs`]) },
  { name: "wide characters", servers: servers(2, () => ["\u6771\u4eac".repeat(180)]) },
  { name: "emoji and accents", servers: servers(3, () => ["\u{1f680}\u00e9\u00b1".repeat(90)]) },
  { name: "one long unbroken word", servers: servers(2, () => ["x".repeat(620)]) },
  {
    name: "tabs and spaces",
    servers: servers(3, () => [`${`a${TAB}`.repeat(60)}b${" ".repeat(100)}c`]),
  },
  { name: "a long question", servers: servers(7, () => ["a.mjs"]), id: `acme.${"n".repeat(58)}` },
  {
    name: "long text above the list",
    servers: servers(6, () => ["a.mjs"]),
    description: "word ".repeat(400),
  },
  { name: "prompt commands above the list", servers: servers(1, () => ["a.mjs"]), prompts: 14 },
  { name: "prompt commands and no program", servers: [], prompts: 17 },
];

/** Without white space and without the marks of continued rows: wrapping adds both. */
const compact = (text: string): string => text.replace(/[\s\u21b3]+/gu, "");
const promptLine = (id: string, i: number): string => `/plugin:${id}:p${i}:  does ${i}`;
const SCROLL_UP = compact(CONSENT_SCROLL_UP).slice(-30);
/** What the list opens with: the first prompt command, or else the first program. */
const firstCommand = ({ id = "acme.fmt", prompts = 0, servers: [server] }: Case): string =>
  compact(
    prompts > 0
      ? promptLine(id, 0)
      : `${id}.${server!.name}:  ${consentCommandLine("node", server!.args)}`,
  );

/** The rows of the visible screen, without white space: wrapping leaves gaps that are not in the text. */
function visible(terminal: Terminal): string {
  const { active } = terminal.buffer;
  return compact(
    Array.from(
      { length: terminal.rows },
      (_, row) => active.getLine(active.baseY + row)?.translateToString(true) ?? "",
    ).join(""),
  );
}
const write = (terminal: Terminal, data: string | Uint8Array): Promise<void> =>
  new Promise((done) => terminal.write(data, done));

function expectReadable(
  screen: string,
  item: Case,
  where: string,
): { readonly shown: boolean; readonly warned: boolean } {
  // Only the question being asked counts: a withdrawn one may still be on the screen above it.
  const shown = screen.includes(firstCommand(item)),
    warned = screen.slice(screen.lastIndexOf("@1.0.0?") + 1).includes(SCROLL_UP);
  expect(
    shown || warned,
    `${item.name} at ${where}: the first command is off the screen and nothing says so\n${screen}`,
  ).toBe(true);
  return { shown, warned };
}

// Each case is drawn at 88 sizes, which takes longer than the default limit on a busy machine.
describe("the question under a list of commands", { timeout: 100_000 }, () => {
  const list = ({ id = "acme.fmt", prompts = 0, servers: all }: Case): ConsentCommandList => ({
    prompts: Array.from({ length: prompts }, (_, i) => promptLine(id, i)),
    heading: "Will run OUT OF PROCESS, behind Omega's MCP supervisor and approval gates:",
    commands: all.map(({ name, args }) => ({
      line: `${id}.${name}:  ${consentCommandLine("node", args)}`,
      note: `tools bridge as ${id}.${name}_<tool>`,
    })),
  });

  it.each(CASES)(
    "$name: at every size the first command is on the screen or the question says to scroll up",
    async (item) => {
      const question = `Install ${item.id ?? "acme.fmt"}@1.0.0?`;
      let quiet = 0;
      for (const columns of [20, 33, 40, 61, 80, 81, 120, 200]) {
        for (const rows of [6, 7, 9, 12, 17, 20, 23, 24, 25, 40, 80]) {
          const asked = consentQuestion(list(item), question, { columns, rows });
          const terminal = new Terminal({
            cols: columns,
            rows,
            allowProposedApi: true,
            convertEol: true,
          });
          await write(
            terminal,
            `${item.description ?? ""}\n${asked.above}${asked.question}${CONSENT_ANSWERS}yes`,
          );
          const { warned } = expectReadable(visible(terminal), item, `${columns}x${rows}`);
          if (!warned) quiet += 1;
          terminal.dispose();
        }
      }
      // The warning is not simply always there.
      expect(quiet).toBeGreaterThan(5);
    },
  );

  it.each([
    {},
    { columns: 80 },
    { rows: 24 },
    { columns: 0, rows: 0 },
    { columns: Number.NaN, rows: 24 },
  ])("a size it does not know (%o): says to scroll up", (screen) => {
    expect(consentQuestion(list(CASES[0]!), "Install?", screen).question).toBe(
      `Install? ${CONSENT_SCROLL_UP}`,
    );
  });

  it("fits to the last row and cell, the typed answer included", () => {
    // 1 heading row, 2 rows for the command, a blank row, the question.
    const fits = (columns: number, rows: number): boolean =>
      consentQuestion(list(CASES[0]!), "Install?", { columns, rows }).question === "Install?";
    expect([fits(80, 5), fits(80, 4), fits(78, 5), fits(76, 5), fits(75, 5), fits(75, 6)]).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
    ]);
  });
});

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

type Step = readonly [string, ...(string | number)[]];
type Size = readonly [columns: number, rows: number];

/** `omega plugins add` from this source tree in a pseudo-terminal; one screen per `mark` step, read at that step's size. */
async function drive(
  item: Case,
  first: Size,
  steps: readonly Step[],
): Promise<{ readonly screens: string[]; readonly raw: string; readonly installed: boolean }> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-consent-pty-"));
  roots.push(root);
  const home = path.join(root, "home"),
    plugin = path.join(root, "plugin");
  mkdirSync(home);
  mkdirSync(plugin);
  writeFileSync(
    path.join(plugin, "omega.plugin.json"),
    JSON.stringify({
      manifest: "omega-plugin/v1",
      id: item.id ?? "acme.fmt",
      name: "Formatter",
      version: "1.0.0",
      description: item.description ?? "Formats code.",
      contributes: {
        mcpServers: item.servers.map(({ name, args }) => ({ name, command: "node", args })),
        commands: Array.from({ length: item.prompts ?? 0 }, (_, i) => ({
          name: `p${i}`,
          summary: `does ${i}`,
          prompt: "Do it.",
        })),
      },
    }),
  );
  const spec = {
    argv: [
      // The shell prints how the command ended, once it has.
      ...["sh", "-c", '"$@"; echo "ended with $?"', "sh"],
      process.execPath,
      "--import",
      pathToFileURL(TSX_LOADER).href,
      path.join(CLI_ROOT, "src", "index.ts"),
      "plugins",
      "add",
      plugin,
    ],
    cwd: root,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
    },
    cols: first[0],
    rows: first[1],
    steps: [["wait", "[y/N]", 90], ["quiet", 0.6, 10], ["mark"], ...steps],
  };
  const result = spawnSync("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    encoding: "utf8",
    timeout: 160_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    failedWait: string | null;
    marks: number[];
    raw: string;
  };
  const raw = Buffer.from(parsed.raw, "base64");
  expect(parsed.failedWait, raw.toString("utf8").slice(-2000)).toBeNull();
  const terminal = new Terminal({
    cols: first[0] || 80,
    rows: first[1] || 24,
    allowProposedApi: true,
  });
  const screens: string[] = [];
  let at = 0,
    mark = 0;
  for (const step of spec.steps) {
    if (step[0] === "resize") terminal.resize(step[1] as number, step[2] as number);
    if (step[0] !== "mark" && step[0] !== "wait") continue;
    const end = parsed.marks[mark++]!;
    await write(terminal, raw.subarray(at, end));
    at = end;
    if (step[0] === "mark") screens.push(visible(terminal));
  }
  terminal.dispose();
  return {
    screens,
    raw: raw.toString("utf8"),
    installed: existsSync(path.join(home, ".omega", "plugins.json")),
  };
}

const resizeTo = ([columns, rows]: Size): Step[] => [
  ["resize", columns, rows],
  ["quiet", 0.8, 10],
  ["mark"],
];
const sizeName = ([columns, rows]: Size): string => `${columns}x${rows}`;

describe("omega plugins add in a pseudo-terminal", () => {
  const SIZES: readonly Size[] = [
    [80, 24],
    [40, 24],
    [120, 24],
    [80, 10],
    [30, 8],
    [20, 6],
    [200, 60],
    [80, 24],
  ];

  it.each(CASES)(
    "$name: as asked, and after every change of the window's size",
    async (item) => {
      const { screens } = await drive(item, SIZES[0]!, SIZES.slice(1).flatMap(resizeTo));
      expect(screens).toHaveLength(SIZES.length);
      const seen = screens.map((screen, i) => expectReadable(screen, item, sizeName(SIZES[i]!)));
      // 200x60 has room for every one of them.
      expect(seen[6]).toEqual({ shown: true, warned: false });
    },
    200_000,
  );

  it.each([
    [40, 24],
    [80, 10],
    [24, 7],
  ] as const)(
    "asked in a window of %dx%d",
    async (columns, rows) => {
      for (const item of [CASES[1]!, CASES[2]!]) {
        const { screens } = await drive(item, [columns, rows], []);
        expectReadable(screens[0]!, item, sizeName([columns, rows]));
      }
    },
    200_000,
  );

  it("a terminal that gives no size: says to scroll up", async () => {
    const { screens } = await drive(CASES[0]!, [0, 0], []);
    expect(expectReadable(screens[0]!, CASES[0]!, "0x0").warned).toBe(true);
  }, 100_000);

  it("text typed before the window changed does not answer the question asked after it", async () => {
    const before = await drive(
      CASES[1]!,
      [80, 40],
      [
        ["send", "y"],
        ["resize", 80, 12],
        ["quiet", 0.8, 10],
        ["send", "\\r"],
        ["quiet", 0.8, 10],
        ["mark"],
      ],
    );
    expect(before.raw).toContain("Nothing was installed.");
    expect(before.installed).toBe(false);
    const after = await drive(
      CASES[1]!,
      [80, 40],
      [
        ["resize", 80, 12],
        ["quiet", 0.8, 10],
        ["send", "y\\r"],
        ["wait", "Installed acme.fmt@1.0.0", 20],
        ["mark"],
      ],
    );
    expect(after.installed).toBe(true);
  }, 200_000);

  it.each(
    [20, 150, 280, 295, 600].flatMap((ms) => [
      ["Ctrl-C", "\\x03", ms] as const,
      ["Ctrl-D", "\\x04", ms] as const,
    ]),
  )(
    "%s (%s) %d ms after the window changed ends the command",
    async (_name, key, ms) => {
      const { raw, installed } = await drive(
        CASES[1]!,
        [80, 40],
        [
          ["resize", 80, 12],
          ["sleep", ms / 1000],
          ["send", key],
          ["wait", "ended with 1", 10],
          ["mark"],
        ],
      );
      expect(raw).toMatch(/Nothing was installed\.|Aborted with Ctrl\+/u);
      expect(installed).toBe(false);
    },
    100_000,
  );

  it.each([20, 50, 100, 140])(
    "a key typed %d ms after the window changed does not answer the question asked after it",
    async (ms) => {
      const typed = await drive(
        CASES[1]!,
        [80, 40],
        [
          ["resize", 80, 12],
          ["sleep", ms / 1000],
          ["send", "y"],
          ["quiet", 0.8, 10],
          ["send", "\\r"],
          ["quiet", 0.8, 10],
          ["mark"],
        ],
      );
      expect(typed.raw).toContain("Nothing was installed.");
      expect(typed.installed).toBe(false);
    },
    100_000,
  );
});
