import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "vitest";

/**
 * What is wrong with the chat config files, said once at startup: the real `omega chat` from this source tree, in a
 * pseudo-terminal (scripts/tui-e2e/screen_pty.py) and line by line with `--no-tui`. Echo backend, no key, no network.
 */
const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "screen_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");
const OMEGA = [
  process.execPath,
  "--import",
  pathToFileURL(TSX_LOADER).href,
  path.join(CLI_ROOT, "src", "index.ts"),
];

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function machine(files: { readonly user?: string; readonly project?: string }): {
  env: Record<string, string>;
  work: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), "omega-config-warnings-"));
  roots.push(root);
  const [home, work, brain] = ["home", "work", "brain"].map((name) => path.join(root, name)) as [
    string,
    string,
    string,
  ];
  for (const dir of [path.join(home, ".omega"), path.join(work, ".omega"), brain])
    mkdirSync(dir, { recursive: true });
  if (files.user !== undefined) writeFileSync(path.join(home, ".omega", "config.json"), files.user);
  if (files.project !== undefined)
    writeFileSync(path.join(work, ".omega", "chat.config.json"), files.project);
  return {
    work,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: home,
      OMEGA_HOME: path.join(home, ".omega"),
      OMEGA_BRAIN_DIR: brain,
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      OLLAMA_HOST: "127.0.0.1:9",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
    },
  };
}

const TYPED = "half a sentence";

/** The rows of the full-screen chat after the trust question, with a text typed while it starts; `asked` is before the answer. */
async function fullScreen(
  files: Parameters<typeof machine>[0],
): Promise<{ asked: string[]; rows: string[] }> {
  const { env, work } = machine(files);
  const [cols, rows] = [110, 40];
  const steps = [
    ["wait", "Trust check: do you trust this folder?", 150],
    ["quiet", 0.8, 15],
    ["mark"],
    ["send", "\u001b"],
    ["sleep", 0.3],
    ["send", TYPED],
    ["wait", "config warning", 90],
    ["quiet", 1.5, 20],
    ["sleep", 1],
  ];
  const spec = { argv: [...OMEGA, "chat", "--backend", "echo"], cwd: work, env, cols, rows, steps };
  const child = spawnSync("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    encoding: "utf8",
    timeout: 280_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const run = JSON.parse(child.stdout) as {
    failedWait: string | null;
    marks: number[];
    raw: string;
  };
  const raw = Buffer.from(run.raw, "base64");
  const screen = async (upTo: number): Promise<string[]> => {
    const terminal = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
    try {
      await new Promise<void>((resolve) =>
        terminal.write(new Uint8Array(raw.subarray(0, upTo)), resolve),
      );
      const buffer = terminal.buffer.active;
      return Array.from(
        { length: buffer.length },
        (_, i) => buffer.getLine(i)?.translateToString(true) ?? "",
      );
    } finally {
      terminal.dispose();
    }
  };
  const all = await screen(raw.length);
  expect(run.failedWait, all.join("\n")).toBeNull();
  return { asked: await screen(run.marks[1]!), rows: all };
}

function lineMode(files: Parameters<typeof machine>[0]): string {
  const { env, work } = machine(files);
  const run = spawnSync(
    OMEGA[0]!,
    [...OMEGA.slice(1), "chat", "--no-tui", "--backend", "echo", "hi"],
    { cwd: work, env, encoding: "utf8", timeout: 120_000 },
  );
  expect(run.status, run.stdout + run.stderr).toBe(0);
  return run.stdout;
}

const flat = (rows: readonly string[]): string => rows.join(" ").replace(/\s+/gu, " ");
const count = (text: string, part: string): number => text.split(part).length - 1;

const BROKEN = '{ "learning": true, "note": "words of the file" "backend": 1 }';
const NOT_PARSED =
  "⚠ config warning: project chat config ignored because it could not be parsed: invalid JSON";
/** One model that is too long and four settings the user's own replace. */
const FIVE = {
  user: JSON.stringify({
    chat: { preactionDeny: true, learning: false, tokenBudget: 1000, costBudgetUsd: 2 },
  }),
  project: JSON.stringify({
    model: "m".repeat(3_000),
    preactionDeny: false,
    learning: true,
    tokenBudget: 9000,
    costBudgetUsd: 10,
  }),
};
const FIRST_THREE = [
  "⚠ config warning: Project chat config model not used: it has 3000 characters, and a model id has at most 2048.",
  "⚠ config warning: Project chat config requested preactionDeny=false, but user config keeps preactionDeny=true.",
  "⚠ config warning: Project chat config requested learning=true, but user config keeps learning=false.",
];

describe.skipIf(process.platform === "win32")("config warnings at startup", () => {
  it("the full screen names a file that is not valid JSON once, after the trust question, and keeps the typed text", async () => {
    const { asked, rows } = await fullScreen({ project: BROKEN });
    expect(flat(asked)).not.toContain("config warning");
    const text = flat(rows);
    expect(count(text, NOT_PARSED), rows.join("\n")).toBe(1);
    expect(text).not.toContain("words of the file");
    const notice = rows.findIndex((row) => row.includes("config warning"));
    const composer = rows.map((row) => row.includes(TYPED)).lastIndexOf(true);
    expect(composer, rows.join("\n")).toBeGreaterThan(notice);
  }, 300_000);

  it("the full screen shows the first three warnings and how many more there are", async () => {
    const { rows } = await fullScreen(FIVE);
    const text = flat(rows);
    for (const warning of FIRST_THREE) expect(count(text, warning), rows.join("\n")).toBe(1);
    expect(count(text, "config warning")).toBe(3);
    expect(text).toContain("2 more: run omega doctor");
    expect(text).not.toContain("mmmmmmmm");
  }, 300_000);

  it("--no-tui prints every one", () => {
    expect(lineMode({ project: BROKEN })).toContain(NOT_PARSED);
    const printed = lineMode(FIVE);
    for (const warning of FIRST_THREE) expect(count(printed, warning)).toBe(1);
    expect(count(printed, "config warning")).toBe(5);
  }, 300_000);
});
