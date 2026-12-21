import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  TERMINAL_TITLE_BUSY_MARKER,
  TERMINAL_TITLE_POP,
  TERMINAL_TITLE_PUSH,
} from "./terminal-title.js";

/**
 * The terminal title of the real `omega chat`, from this source tree (tsx), in a real pseudo-terminal
 * (scripts/tui-e2e/discovery_pty.py), on a fresh machine with the offline echo model: no key, no network.
 *
 * Before this change the tab read "node" for the whole session. Now the process is named omega, and the
 * chat titles the tab "omega · <project>", then "omega · <task>" after the first message, follows /title,
 * /clear and /new, and gives the terminal its own title back at exit.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI_ROOT = path.resolve(here, "../../..");
const ENTRY = path.join(CLI_ROOT, "src", "index.ts");
const DRIVER = path.join(CLI_ROOT, "scripts", "tui-e2e", "discovery_pty.py");
const TSX_LOADER = createRequire(path.join(CLI_ROOT, "package.json")).resolve("tsx");
const ESC = "\u001b";
const BEL = "\u0007";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A fresh machine: its own home, Omega home, brain and project folder (named `work`), and nothing from this process's env. */
function freshMachine(extra: Readonly<Record<string, string>>): {
  readonly env: Record<string, string>;
  readonly work: string;
} {
  const root = mkdtempSync(path.join(tmpdir(), "omega-title-pty-"));
  roots.push(root);
  const dirs = {
    home: path.join(root, "home"),
    work: path.join(root, "work"),
    brain: path.join(root, "brain"),
    tmp: path.join(root, "tmp"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {
    PATH: [path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter),
    HOME: dirs.home,
    OMEGA_HOME: path.join(dirs.home, ".omega"),
    OMEGA_BRAIN_DIR: dirs.brain,
    TMPDIR: `${dirs.tmp}/`,
    TERM: "xterm-256color",
    LANG: "en_US.UTF-8",
    TSX_TSCONFIG_PATH: path.join(CLI_ROOT, "tsconfig.json"),
    // Loopback only: no catalog refresh, no update check, no local model server, no license server.
    OMEGA_MODELS_DEV_REFRESH: "0",
    OMEGA_NO_UPDATE_CHECK: "1",
    OMEGA_OFFLINE: "1",
    OLLAMA_HOST: "127.0.0.1:9",
    FUTURE_AGI_LICENSE_URL: "http://127.0.0.1:9",
    ...extra,
  };
  return { env, work: dirs.work };
}

type Step = readonly [string, ...(string | number)[]];

/** The composer is up: the trust and setup screens are answered by flags, so this is the first screen. */
const READY: readonly Step[] = [
  ["wait", "type a task, or /help", 150],
  ["quiet", 1.5, 20],
];

/** Type a line into the composer and send it, then let the screen settle. */
function send(line: string): Step[] {
  return [
    ["send", line],
    ["quiet", 0.8, 10],
    ["send", "\r"],
    ["quiet", 3, 30],
  ];
}

interface Capture {
  readonly ok: boolean;
  readonly failedWait: string | null;
  readonly marks: readonly number[];
  readonly text: string;
  /** What `ps` said the chat process was called while it ran (its command line and its process name). */
  readonly names: readonly { readonly command: string; readonly comm: string }[];
}

/** The chat process under the driver: the driver's only child. */
function childOf(
  driverPid: number,
): { readonly command: string; readonly comm: string } | undefined {
  try {
    const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" }).split("\n");
    const pid = rows
      .map((row) => row.trim().split(/\s+/u))
      .find((cells) => Number(cells[1]) === driverPid)?.[0];
    if (pid === undefined) return undefined;
    const command = execFileSync("ps", ["-o", "command=", "-p", pid], { encoding: "utf8" }).trim();
    const comm = execFileSync("ps", ["-o", "comm=", "-p", pid], { encoding: "utf8" }).trim();
    // An exiting child reads `[omega]` (its memory, and so its command line, is gone) and then `[omega] <defunct>`
    // until the driver reaps it: neither is the running process.
    return /^\[.*\]/u.test(command) || command.includes("<defunct>")
      ? undefined
      : { command, comm };
  } catch {
    return undefined; // between two polls the child exited
  }
}

async function drive(
  steps: readonly Step[],
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<Capture> {
  const { env, work } = freshMachine(extraEnv);
  const spec = {
    argv: [
      process.execPath,
      "--import",
      pathToFileURL(TSX_LOADER).href,
      ENTRY,
      "chat",
      "--backend",
      "echo",
      "--no-onboarding",
      "--trust-directory",
      "trusted",
    ],
    cwd: work,
    env,
    cols: 100,
    rows: 30,
    steps: [...READY, ...steps],
  };
  const child = spawn("python3", ["-I", DRIVER, JSON.stringify(spec)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const names: { command: string; comm: string }[] = [];
  const poll = setInterval(() => {
    if (child.pid === undefined) return;
    const seen = childOf(child.pid);
    if (seen !== undefined && names.at(-1)?.command !== seen.command) names.push(seen);
  }, 250);
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  clearInterval(poll);
  const parsed = JSON.parse(stdout) as {
    ok: boolean;
    failedWait: string | null;
    marks: number[];
    raw: string;
  };
  return {
    ok: parsed.ok,
    failedWait: parsed.failedWait,
    marks: parsed.marks,
    text: Buffer.from(parsed.raw, "base64").toString("utf8"),
    names,
  };
}

/** Every title the program set (OSC 0 and OSC 2), in order, with where each starts. */
function titles(text: string): { readonly title: string; readonly at: number }[] {
  return [...text.matchAll(/\u001b\](?:0|2);([^\u0007\u001b]*)(?:\u0007|\u001b\\)/gu)].map(
    (match) => ({ title: match[1] ?? "", at: match.index ?? 0 }),
  );
}

/** The first title equal to `expected` (with or without the busy marker) at or after `from`. */
function titleAfter(text: string, expected: string, from: number): number {
  const found = titles(text).find(
    (entry) =>
      entry.at >= from &&
      (entry.title === expected || entry.title === `${TERMINAL_TITLE_BUSY_MARKER}${expected}`),
  );
  expect(
    found,
    `no title "${expected}" after byte ${from}; titles: ${JSON.stringify(titles(text).map((entry) => entry.title))}`,
  ).toBeDefined();
  return found?.at ?? -1;
}

describe("the terminal title of the full-screen chat (real PTY, offline echo model)", () => {
  it("names the process omega, titles the tab after the project and then the task, follows /title, /clear and /new, and restores the title at exit", async () => {
    const capture = await drive([
      ...send("can you fix the flaky login test?"),
      ...send("/title Release prep"),
      ...send("/title clear"),
      ...send("/clear"),
      ...send("add retries to the webhook sender"),
      ...send("/new"),
    ]);
    expect(capture.failedWait, capture.text.slice(-2_000)).toBeNull();
    expect(capture.ok).toBe(true);

    // ps and the terminal see "omega", not "node".
    expect(capture.names.length, "the chat process was never seen").toBeGreaterThan(0);
    expect(capture.names.at(-1)).toEqual({ command: "omega", comm: "omega" });

    const { text } = capture;
    // The terminal's own title is saved first, then the project is the first title.
    const push = text.indexOf(TERMINAL_TITLE_PUSH);
    expect(push).toBeGreaterThanOrEqual(0);
    expect(text.startsWith(`${TERMINAL_TITLE_PUSH}${ESC}]0;omega · work${BEL}`, push)).toBe(true);
    const task = titleAfter(text, "omega · fix the flaky login test", push);
    const manual = titleAfter(text, "omega · Release prep", task);
    const untitled = titleAfter(text, "omega · fix the flaky login test", manual + 1);
    // The bare /clear (the App's own view clear) starts the heading over; the next message names the task.
    const cleared = titleAfter(text, "omega · work", untitled + 1);
    const next = titleAfter(text, "omega · add retries to the webhook sender", cleared + 1);
    titleAfter(text, "omega · work", next + 1);

    // Every title the session wrote starts with omega; nothing else retitled the terminal.
    const all = titles(text);
    expect(
      all
        .slice(0, -1)
        .every(
          (entry) =>
            entry.title.startsWith("omega") || entry.title.startsWith(TERMINAL_TITLE_BUSY_MARKER),
        ),
    ).toBe(true);

    // The session ended idle, so the title it ended on carries no busy marker.
    expect(all.at(-2)?.title).toBe("omega · work");
    // At exit (the driver ends the session with SIGTERM): an empty title, then the saved one popped, and no title after.
    const last = all.at(-1);
    expect(last?.title).toBe("");
    const pop = text.lastIndexOf(TERMINAL_TITLE_POP);
    expect(pop).toBe((last?.at ?? 0) + `${ESC}]0;${BEL}`.length);
    expect(text.indexOf(TERMINAL_TITLE_PUSH)).toBe(push);
    expect(text.indexOf(`${ESC}]0;`, pop)).toBe(-1);
  }, 300_000);

  it("writes no title at all with OMEGA_NO_TERMINAL_TITLE=1", async () => {
    const capture = await drive(send("can you fix the flaky login test?"), {
      OMEGA_NO_TERMINAL_TITLE: "1",
    });
    expect(capture.failedWait, capture.text.slice(-2_000)).toBeNull();
    expect(titles(capture.text)).toEqual([]);
    expect(capture.text).not.toContain(TERMINAL_TITLE_PUSH);
    expect(capture.text).not.toContain(TERMINAL_TITLE_POP);
    // The process name does not depend on the title switch.
    expect(capture.names.at(-1)?.command).toBe("omega");
  }, 300_000);
});
