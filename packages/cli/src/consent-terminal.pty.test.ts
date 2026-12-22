/**
 * The same rules as consent-surfaces.test.tsx, read from the real CLI in a real pseudo-terminal: `omega mcp`, `omega
 * plugins add`, `omega chat --no-tui` and the full-screen chat's trust card. A test's own output object can say it is a
 * terminal when the one a command really gets does not.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Terminal } from "@xterm/headless";
import { afterAll, describe, expect, it } from "vitest";

const CLI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "screen_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function machine(): { readonly root: string; readonly work: string } {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-consent-tty-")));
  roots.push(root);
  const work = path.join(root, "work");
  mkdirSync(path.join(work, ".omega", "slash-commands"), { recursive: true });
  return { root, work };
}

type Step = readonly [string, ...(string | number)[]];
interface Row {
  readonly text: string;
  /** The terminal itself continued the row above it here. */
  readonly wrapped: boolean;
}

/** Runs `omega <args>` in a pseudo-terminal; every row the terminal then holds, and the rows on its screen. */
async function drive(run: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly root: string;
  readonly size: readonly [columns: number, rows: number];
  readonly steps: readonly Step[];
  readonly env?: Record<string, string>;
}): Promise<{ readonly rows: Row[]; readonly screen: string[] }> {
  const [cols, rows] = run.size;
  const spec = {
    argv: [
      process.execPath,
      "--import",
      pathToFileURL(TSX_LOADER).href,
      path.join(CLI_ROOT, "src", "index.ts"),
      ...run.args,
    ],
    cwd: run.cwd,
    env: {
      PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: run.root,
      OMEGA_HOME: path.join(run.root, "omega"),
      OMEGA_BRAIN_DIR: path.join(run.root, "brain"),
      TERM: "xterm-256color",
      LANG: "en_US.UTF-8",
      TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
      OMEGA_TELEMETRY: "0",
      DO_NOT_TRACK: "1",
      OMEGA_MODELS_DEV_REFRESH: "0",
      OMEGA_NO_UPDATE_CHECK: "1",
      OMEGA_OFFLINE: "1",
      OLLAMA_HOST: "127.0.0.1:9",
      FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
      ...run.env,
    },
    cols,
    rows,
    steps: run.steps,
  };
  const result = spawnSync("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    encoding: "utf8",
    timeout: 200_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(result.stdout) as {
    failedWait: string | null;
    marks: number[];
    raw: string;
  };
  const raw = Buffer.from(parsed.raw, "base64");
  expect(parsed.failedWait, raw.toString("utf8").slice(-3000)).toBeNull();
  const terminal = new Terminal({ cols, rows, scrollback: 5000, allowProposedApi: true });
  // The last step is a mark: what the program prints while it is being stopped is not looked at.
  let from = 0,
    mark = 0;
  for (const step of run.steps) {
    if (step[0] === "resize") terminal.resize(step[1] as number, step[2] as number);
    if (step[0] !== "wait" && step[0] !== "mark") continue;
    const to = parsed.marks[mark++]!;
    await new Promise<void>((done) => terminal.write(raw.subarray(from, to), done));
    from = to;
  }
  const buffer = terminal.buffer.active;
  const all = Array.from({ length: buffer.length }, (_, i): Row => {
    const line = buffer.getLine(i);
    return { text: line?.translateToString(true) ?? "", wrapped: line?.isWrapped === true };
  });
  const screen = all.slice(buffer.baseY, buffer.baseY + terminal.rows).map(({ text }) => text);
  terminal.dispose();
  return { rows: all, screen };
}

const compact = (rows: readonly string[]): string => rows.join("").replace(/[\s\u21b3]+/gu, "");

describe("a server's address, in a window of any width", () => {
  const VALUE = Array.from({ length: 10 }, (_, i) => `v${i}x${(i * 7) % 10}`).join("");
  const url = `http://127.0.0.1:9/sse?${"w".repeat(9)}=${VALUE}`;
  const env = { EXAMPLE_API_KEY: VALUE };

  it.each([60, 80, 160])(
    "%d columns: mcp list, mcp test and plugins add show the same text",
    async (columns) => {
      const { root, work } = machine();
      writeFileSync(
        path.join(work, ".omega", "chat.config.json"),
        JSON.stringify({ mcpServers: [{ name: "far", url }] }),
      );
      writeFileSync(
        path.join(work, "omega.plugin.json"),
        JSON.stringify({
          manifest: "omega-plugin/v1",
          id: "acme.fmt",
          name: "Formatter",
          version: "1.0.0",
          description: "Formats code.",
          contributes: { mcpServers: [{ name: "far", transport: "http", url }] },
        }),
      );
      for (const [args, until] of [
        [["mcp", "list", "--scope", "project"], "never auto-load"],
        [["mcp", "test", "far", "--scope", "project"], "retry:"],
        [["plugins", "add", work], "[y/N]"],
      ] as const) {
        const { rows } = await drive({
          ...{ args, cwd: work, root, env, size: [columns, 40] },
          steps: [["wait", until, 90], ["quiet", 0.6, 10], ["mark"]],
        });
        const shown = compact(rows.map(({ text }) => text));
        expect(shown, args.join(" ")).toContain("wwwwwwwww=[redacted]");
        for (let at = 0; at + 8 <= VALUE.length; at += 1) {
          expect(shown, args.join(" ")).not.toContain(VALUE.slice(at, at + 8));
        }
      }
    },
    300_000,
  );
});

describe("omega chat --no-tui", () => {
  it.each([
    [80, "/help all", "/user:go"],
    [80, "/cd next", "[y/N]"],
    [50, "/cd next", "[y/N]"],
  ] as const)(
    "%d columns, %s: every row that continues outside text is marked",
    async (columns, command, until) => {
      const { root } = machine();
      const long = "Z".repeat(150);
      const work = path.join(root, long);
      mkdirSync(path.join(work, "next"), { recursive: true });
      mkdirSync(path.join(work, ".omega", "slash-commands"), { recursive: true });
      writeFileSync(
        path.join(work, ".omega", "slash-commands", "go.json"),
        JSON.stringify({ name: "go", summary: `start ${long}`, prompt: "Go." }),
      );
      const { rows } = await drive({
        args: [
          "chat",
          "--no-tui",
          "--backend",
          "echo",
          "--no-onboarding",
          "--trust-directory",
          "trusted",
        ],
        ...{ cwd: work, root, size: [120, 40] },
        steps: [
          ["wait", "/help", 90],
          ["quiet", 1.5, 20],
          // The width is read when the command prints, not when the chat starts.
          ["resize", columns, 40],
          ["quiet", 1, 10],
          ["send", `${command}\\r`],
          ["wait", until, 60],
          ["quiet", 1, 10],
          ["mark"],
        ],
      });
      const typed = rows.map(({ text }) => text.endsWith(command)).lastIndexOf(true);
      expect(typed).toBeGreaterThan(-1);
      const continued = rows.slice(typed + 1).filter(({ text }) => /^\s*(?:\u21b3 )?Z/u.test(text));
      expect(continued.length, rows.map(({ text }) => text).join("\n")).toBeGreaterThan(0);
      for (const { text, wrapped } of continued) {
        expect(text).toMatch(/^\s*\u21b3 Z/u);
        expect(wrapped).toBe(false);
      }
    },
    200_000,
  );
});

describe("the full-screen chat's trust card in a small window", () => {
  const CYRILLIC = "\u0440\u0430\u0431\u043e\u0447\u0430\u044f-\u043a\u043e\u043f\u0438\u044f";
  it.each([
    [
      "Cyrillic",
      [
        "\u043f\u0440\u043e\u0435\u043a\u0442\u044b",
        "\u043a\u043b\u0438\u0435\u043d\u0442\u044b",
        "\u0431\u0438\u043b\u043b\u0438\u043d\u0433-\u0441\u0435\u0440\u0432\u0438\u0441",
        "\u043f\u043b\u0430\u0442\u0435\u0436\u0438-\u0438-\u0441\u0447\u0435\u0442\u0430",
        `${CYRILLIC}-1`,
      ],
    ],
    [
      "ASCII",
      [
        "projects",
        "clients-of-the-company",
        "billing-service-monorepo",
        "payments-and-invoices",
        "worktree-LEAF1",
      ],
    ],
    ["a long name", ["projects", `${"n".repeat(118)}1`]],
  ] as const)(
    "%s: the folder's own name is whole, and a cut is visible",
    async (_which, names) => {
      const { root, work } = machine();
      const folder = path.join(work, ...names);
      mkdirSync(folder, { recursive: true });
      for (const size of [
        [80, 16],
        [40, 16],
      ] as const) {
        const { screen } = await drive({
          args: ["chat", "--backend", "echo", "--no-onboarding"],
          ...{ cwd: folder, root, size },
          steps: [["wait", "Selected:", 120], ["quiet", 1.5, 20], ["mark"]],
        });
        const shown = compact(screen);
        expect(shown, screen.join("\n")).toContain(`/${names.at(-1)}`);
        if (!shown.includes(folder)) expect(shown).toContain("\u2026");
        expect(shown).toContain("Selected:");
        expect(shown).toContain("Enter");
      }
    },
    300_000,
  );
});
