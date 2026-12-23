import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cliMain from "./cli-main.js";
import { completionsCommand } from "./completions-command.js";
import { learnCommand } from "./learn-command.js";
import { formatStrictFlagProblems, parseStrictFlags } from "./strict-flags.js";

// The connect store is read only where text that can quote a typed
// value is printed (an echo line, or a failed command's error on its way out), never at start, never for a throw that
// is caught, never by the standard-error wrapper or the strict-flags check, and never for a refusal that says nothing
// was read (first-run's --secret=NAME refusal). Every read of connect.json through node:fs is counted.

const reads = vi.hoisted(() => ({ paths: [] as string[], stats: [] as string[] }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((file: Parameters<typeof actual.readFileSync>[0], ...rest: unknown[]) => {
    reads.paths.push(String(file));
    return (actual.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.readFileSync;
  const statSync = ((file: Parameters<typeof actual.statSync>[0], ...rest: unknown[]) => {
    reads.stats.push(String(file));
    return (actual.statSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.statSync;
  const lstatSync = ((file: Parameters<typeof actual.lstatSync>[0], ...rest: unknown[]) => {
    reads.stats.push(String(file));
    return (actual.lstatSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.lstatSync;
  const openSync = ((file: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
    reads.paths.push(String(file));
    return (actual.openSync as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.openSync;
  return { ...actual, readFileSync, statSync, lstatSync, openSync, default: { ...actual, readFileSync, statSync, lstatSync, openSync } };
});

const STORED_KEY = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b";
const EQUALS_FORM = "omega first-run: --secret= and --available-secret= (with an equals sign) are not supported. To record a variable name, use omega first-run evidence --secret OMEGA_MODEL_API_KEY or --available-secret OMEGA_MODEL_API_KEY. Nothing was read or written.";
const VARIABLES = ["HOME", "OMEGA_HOME", "OMEGA_PROFILE"] as const;
/** Read through the module namespace, as the other fw107b tests do. */
const runMain = (cliMain as unknown as { readonly runMain: (args: readonly string[]) => Promise<void> }).runMain;
const withSecretsMaskedOnStderr = (cliMain as unknown as { readonly withSecretsMaskedOnStderr: <T>(run: () => Promise<T>) => Promise<T> }).withSecretsMaskedOnStderr;

let saved: Record<string, string | undefined> = {};
let home = "";
beforeEach(async () => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "omega-store-reads-"));
  await writeFile(path.join(home, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: STORED_KEY } } }), { mode: 0o600 });
  process.env.OMEGA_HOME = home;
  reads.paths.length = 0;
  reads.stats.length = 0;
});
afterEach(async () => {
  for (const name of VARIABLES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  process.exitCode = undefined;
  await rm(home, { recursive: true, force: true });
});

const storeReads = (): number => reads.paths.filter((file) => file === path.join(home, "connect.json")).length;
/** Reads and stats of connect.json: a command that prints no typed value must not even look at the file. */
const storeTouches = (): number => storeReads() + reads.stats.filter((file) => file === path.join(home, "connect.json")).length;
const quiet = { write: (_chunk: string | Uint8Array) => true };

/** Runs `body` with process.stdout and process.stderr writes recorded instead of printed. */
async function recorded(body: () => Promise<void>): Promise<string> {
  const out = process.stdout.write;
  const err = process.stderr.write;
  let text = "";
  const record = ((chunk: unknown, ...rest: unknown[]): boolean => {
    text += String(chunk);
    (rest.find((part) => typeof part === "function") as (() => void) | undefined)?.();
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = record;
  process.stderr.write = record;
  try {
    await body();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return text;
}

describe("commands that print no typed value read no connect store", () => {
  it("learn --help, completions bash, a standard-error write and a strict-flags refusal read nothing", async () => {
    let learned = "";
    expect(await learnCommand(["--help"], { stdout: { write(chunk: string) { learned += chunk; } } })).toBe(0);
    expect(learned).not.toBe("");
    expect(await completionsCommand(["bash"], { stdout: quiet, stderr: quiet })).toBe(0);
    await recorded(() => withSecretsMaskedOnStderr(async () => {
      process.stderr.write(`Unknown shell: ${STORED_KEY}.\n`);
    }));
    const parsed = parseStrictFlags([`--bogus=${STORED_KEY}`], { command: "omega test", valueFlags: ["--out"], booleanFlags: ["--json"] });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(formatStrictFlagProblems(parsed.command, parsed.problems)).toContain("Nothing was run.");
    expect(storeTouches()).toBe(0);
  });

  it("first-run's --secret=NAME refusal goes through the bin's error mask and reads nothing (OMSTR F1-B10)", async () => {
    let refusal: unknown;
    await recorded(async () => {
      refusal = await runMain(["first-run", "evidence", "--secret=OMEGA_MODEL_API_KEY"]).then(() => undefined, (error: unknown) => error);
    });
    expect(refusal instanceof Error ? refusal.message : refusal).toBe(EQUALS_FORM);
    expect(storeTouches()).toBe(0);
  });

  it("a throw that quotes a typed value and is caught reads nothing; the same error printed by the bin reads the store once", async () => {
    // Positive control first: the bin prints `Unknown command: <typed>`, masked with the stored key.
    let printed: unknown;
    await recorded(async () => {
      printed = await runMain([STORED_KEY]).then(() => undefined, (error: unknown) => error);
    });
    expect(printed instanceof Error ? printed.message : String(printed)).toContain("Unknown command: ");
    expect(printed instanceof Error ? printed.message : String(printed)).not.toContain(STORED_KEY);
    expect(storeReads()).toBe(1);
    // A command function's own throw, caught here and never printed: nothing reads the store.
    reads.paths.length = 0;
    reads.stats.length = 0;
    const { a2aCommand } = await import("./a2a-command.js");
    const caught = await a2aCommand([STORED_KEY]).then(() => undefined, (error: unknown) => error);
    expect(caught instanceof Error ? caught.message : caught).toBe(`Unknown a2a command: ${STORED_KEY}`);
    expect(storeTouches()).toBe(0);
  });

  it("an echo of a typed value reads the store once, as the line is written (positive control)", async () => {
    let text = "";
    expect(await learnCommand([STORED_KEY], { stdout: { write(chunk: string) { text += chunk; } } })).toBe(2);
    expect(text).toContain("Unknown learn subcommand: ");
    expect(text).not.toContain(STORED_KEY);
    expect(storeReads()).toBe(1);
  });
});
