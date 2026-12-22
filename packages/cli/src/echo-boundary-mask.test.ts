import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as cliMain from "./cli-main.js";
import * as environmentNames from "./environment-variable-name.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";

// The boundary: a key saved only in connect.json must not appear in any output.
// runMain masks standard output and standard error as streams. Read scope:
// the store is read once the text shows a 16+ character run of the command line or a candidate
// run; output with neither (and a no-read refusal) reads nothing. Every read and stat of connect.json is counted.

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

// Every child-process start is counted, to show the store read starts none.
const children = vi.hoisted(() => ({ started: 0 }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const counted = <F extends (...args: never[]) => unknown>(run: F): F => ((...args: Parameters<F>) => { children.started += 1; return run(...args); }) as F;
  const wrapped = { spawn: counted(actual.spawn), spawnSync: counted(actual.spawnSync), exec: counted(actual.exec), execSync: counted(actual.execSync), execFile: counted(actual.execFile), execFileSync: counted(actual.execFileSync), fork: counted(actual.fork) };
  return { ...actual, ...wrapped, default: { ...actual, ...wrapped } };
});

// A synthetic 32-hex key (not a credential), saved only in connect.json; no shape rule knows it.
const KEY = "e3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8";
const VARIABLES = ["HOME", "OMEGA_HOME", "OMEGA_PROFILE", "USERPROFILE"] as const;
const api = cliMain as unknown as {
  readonly runMain: (args: readonly string[]) => Promise<void>;
  readonly withTypedEchoMaskedOnOutput?: <T>(args: readonly string[], run: () => Promise<T>) => Promise<T>;
};

let saved: Record<string, string | undefined> = {};
let home = "";
beforeEach(async () => {
  saved = Object.fromEntries(VARIABLES.map((name) => [name, process.env[name]]));
  for (const name of VARIABLES) delete process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "omega-echo-boundary-"));
  await writeFile(path.join(home, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY } } }), { mode: 0o600 });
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

const store = (): string => path.join(home, "connect.json");
const touches = (): number => reads.paths.filter((file) => file === store()).length + reads.stats.filter((file) => file === store()).length;

/** Everything `omega <args>` writes while runMain runs, both streams. */
async function omega(args: readonly string[]): Promise<string> {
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
    await api.runMain(args).catch(() => undefined);
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return text;
}

describe("standard output and standard error never echo a stored key typed on the command line", () => {
  it("first-run status --json, mcp list --<key> and providers <key> (the r8 review's cases)", async () => {
    const missing = path.join(home, `${KEY}.json`);
    const cases: readonly (readonly string[])[] = [
      ["first-run", "status", "--file", missing, "--json"],
      ["mcp", "list", `--${KEY}`],
      ["providers", KEY]
    ];
    for (const args of cases) {
      const text = await omega(args);
      expect(text.length, args.join(" ")).toBeGreaterThan(0);
      expect(text, args.join(" ")).not.toContain(KEY);
    }
  });

  it("a command that does not echo its long argument reads no store", async () => {
    await omega(["learn", "--help", "--dataset", path.join(home, "a-long-dataset-file-name.json")]);
    expect(touches()).toBe(0);
  });

  it("a 1 MB chunk with no echo passes whole and fast, and reads nothing", async () => {
    const wrap = api.withTypedEchoMaskedOnOutput;
    expect(typeof wrap).toBe("function");
    const big = "the quick brown fox jumps over the lazy dog 0123 ".repeat(21_400);
    const out = process.stdout.write;
    let written = "";
    process.stdout.write = ((chunk: unknown) => { written += String(chunk); return true; }) as typeof process.stdout.write;
    const started = performance.now();
    try {
      await wrap!(["omega", "some", "--file", path.join(home, "a-long-file-name-not-printed.json")], async () => { process.stdout.write(big); });
    } finally {
      process.stdout.write = out;
    }
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(written).toBe(big);
    expect(touches()).toBe(0);
  });
});

// fw107b r10 (fi-security's boundary conditions): the same boundary as a stream. A key split across two writes, a
// Buffer split inside a character, standard error on its own, a write's callback and return value, and an
// environment credential value that no command line triggers.
describe("standard output and standard error are masked as streams", () => {
  const wrap = (): (<T>(args: readonly string[], run: () => Promise<T>) => Promise<T>) => {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    return api.withTypedEchoMaskedOnOutput!;
  };
  /** Runs `run` inside the wrapper with both streams recorded as bytes; returns each stream's text. */
  async function recorded(args: readonly string[], run: () => Promise<void>): Promise<{ out: string; err: string }> {
    const saved = [process.stdout.write, process.stderr.write] as const;
    const parts = { out: [] as Buffer[], err: [] as Buffer[] };
    const recorder = (into: Buffer[]) => ((chunk: unknown, encoding?: unknown, callback?: unknown): boolean => {
      into.push(typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? (encoding as BufferEncoding) : "utf8") : Buffer.from(chunk as Uint8Array));
      const done = typeof encoding === "function" ? encoding : callback;
      if (typeof done === "function") process.nextTick(done as () => void);
      return true;
    }) as typeof process.stdout.write;
    process.stdout.write = recorder(parts.out);
    process.stderr.write = recorder(parts.err);
    try {
      await wrap()(args, run);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out: Buffer.concat(parts.out).toString("utf8"), err: Buffer.concat(parts.err).toString("utf8") };
  }

  it("a typed key echoed in two writes, split at every position, is masked on each stream", async () => {
    const line = `unknown provider ${KEY}\n`;
    for (let cut = 1; cut < line.length; cut += 1) {
      const { out, err } = await recorded(["providers", KEY], async () => {
        process.stdout.write(line.slice(0, cut));
        process.stdout.write(line.slice(cut));
        process.stderr.write(Buffer.from(line).subarray(0, cut));
        process.stderr.write(Buffer.from(line).subarray(cut));
      });
      expect(out, `stdout cut ${cut}`).toBe("unknown provider [redacted]\n");
      expect(err, `stderr cut ${cut}`).toBe("unknown provider [redacted]\n");
    }
  });

  it("a Buffer split inside a multi-byte character is written whole and unchanged", async () => {
    const text = "fertig ✓ — prüfung 𝄞 ok\n";
    const bytes = Buffer.from(text);
    for (let cut = 1; cut < bytes.length; cut += 1) {
      const { out } = await recorded(["status"], async () => {
        process.stdout.write(bytes.subarray(0, cut));
        process.stdout.write(bytes.subarray(cut));
      });
      expect(out, `cut ${cut}`).toBe(text);
    }
    expect(touches()).toBe(0);
  });

  it("an environment credential value is masked on both streams without a trigger, and the store is not read", async () => {
    // No candidate run in it (spaces, no digit), so nothing triggers the store read (r12 option B).
    const value = "correct horse battery staple";
    process.env.OMEGA_STREAM_TEST_API_KEY = value;
    try {
      const { out, err } = await recorded(["status"], async () => {
        process.stdout.write(`token ${value.slice(0, 9)}`);
        process.stdout.write(`${value.slice(9)} end\n`);
        process.stderr.write(JSON.stringify({ header: value }) + "\n");
      });
      expect(out).toBe("token [redacted] end\n");
      expect(JSON.parse(err)).toEqual({ header: "[redacted]" });
    } finally {
      delete process.env.OMEGA_STREAM_TEST_API_KEY;
    }
    expect(touches()).toBe(0);
  });

  it("each write's callback runs once (also when its text is held back) and the return value is the writer's", async () => {
    let callbacks = 0;
    const results: boolean[] = [];
    const { out } = await recorded(["providers", KEY], async () => {
      results.push(process.stdout.write(KEY.slice(0, 6), () => { callbacks += 1; }));
      await new Promise<void>((resolve) => process.stdout.write(KEY.slice(6), () => { callbacks += 1; resolve(); }));
      results.push(process.stdout.write(" done\n", "utf8", () => { callbacks += 1; }));
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(out).toBe("[redacted] done\n");
    expect(callbacks).toBe(3);
    expect(results).toEqual([true, true]);
  });

  it("text held back at the end (a key's first characters) is written as [redacted] when the command settles, never as it is", async () => {
    const { out } = await recorded(["providers", KEY], async () => {
      process.stdout.write(`the end: ${KEY.slice(0, 10)}`);
    });
    expect(out).toBe("the end: [redacted]");
  });
});

// fw107b r11 (the fw121 review's SEC-01 / OPS-02 applied to this boundary): a value inside JSON inside JSON, and a
// value percent-encoded with lower-case hex, are masked too; both streams share one store read.
describe("every spelling output can show, and one store read for both streams", () => {
  const SPECIAL_KEY = "Zq3vT8bLm2Xr7Kp1+Wn5Yc9Hd4Gf6Js0A/=";
  const ENV_VALUE = 'corr"ect-horse\\battery-staple';
  const lowerHex = (percent: string): string => percent.split("%").map((part, index) => (index === 0 ? part : part.slice(0, 2).toLowerCase() + part.slice(2))).join("%");
  const outputSpellingsOf = (environmentNames as unknown as { readonly outputSpellingsOf?: (value: string) => string[] }).outputSpellingsOf;

  it("outputSpellingsOf gives raw, JSON-escaped one to three times, and upper- and lower-case percent spellings", () => {
    expect(typeof outputSpellingsOf).toBe("function");
    const once = JSON.stringify(ENV_VALUE).slice(1, -1);
    const twice = JSON.stringify(once).slice(1, -1);
    const thrice = JSON.stringify(twice).slice(1, -1);
    expect(outputSpellingsOf!(ENV_VALUE)).toEqual(expect.arrayContaining([ENV_VALUE, once, twice, thrice]));
    expect(outputSpellingsOf!(SPECIAL_KEY)).toEqual(expect.arrayContaining([SPECIAL_KEY, encodeURIComponent(SPECIAL_KEY), lowerHex(encodeURIComponent(SPECIAL_KEY))]));
    // Escaping stops when it no longer changes the value: a plain key has one JSON spelling, itself.
    expect(outputSpellingsOf!(KEY)).toEqual([KEY]);
  });

  it("a credential-named env value inside JSON inside JSON is masked and both documents still parse", async () => {
    process.env.OMEGA_STREAM_TEST_TOKEN = ENV_VALUE;
    const saved = process.stdout.write;
    let text = "";
    process.stdout.write = ((chunk: unknown) => { text += String(chunk); return true; }) as typeof process.stdout.write;
    try {
      expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
      await api.withTypedEchoMaskedOnOutput!(["status"], async () => {
        process.stdout.write(JSON.stringify({ stdout: JSON.stringify({ key: ENV_VALUE }) }) + "\n");
      });
    } finally {
      process.stdout.write = saved;
      delete process.env.OMEGA_STREAM_TEST_TOKEN;
    }
    expect(JSON.parse(JSON.parse(text).stdout)).toEqual({ key: "[redacted]" });
    expect(touches()).toBe(0);
  });

  it("a typed stored key percent-encoded with lower-case hex is masked; both streams echo it and the store is read once", async () => {
    await writeFile(path.join(home, "connect.json"), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { mistral: { vendor: "mistral", authMode: "apiKey", secret: SPECIAL_KEY } } }), { mode: 0o600 });
    const lower = lowerHex(encodeURIComponent(SPECIAL_KEY));
    const savedOut = process.stdout.write;
    const savedErr = process.stderr.write;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    reads.paths.length = 0;
    try {
      expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
      await api.withTypedEchoMaskedOnOutput!(["providers", SPECIAL_KEY], async () => {
        process.stdout.write(`GET /v1?key=${lower}\n`);
        process.stderr.write(`unknown provider ${SPECIAL_KEY}\n`);
      });
    } finally {
      process.stdout.write = savedOut;
      process.stderr.write = savedErr;
    }
    expect(out).toBe("GET /v1?key=[redacted]\n");
    expect(err).toBe("unknown provider [redacted]\n");
    expect(reads.paths.filter((file) => file === store())).toHaveLength(1);
  });
});

// Output that shows a candidate run (16+ characters of A-Z a-z 0-9 + /
// = _ - holding a letter and a digit) reads the store, so a saved key reaching output from a file, stdin or config is
// masked. (a) no store: nothing more is masked; a store that cannot be read fails closed, with one notice. (b) the read
// is local, non-interactive and bounded. (c) a key saved later in the same process is masked. (d) output with no
// candidate run reads nothing.
describe("a candidate run reads the store at the boundary", () => {
  const SHA = "3f2b8a8e6c1d4f7a9b2e0d4c5e6f7a8b9c0d1e2f";
  const UUID = "1b4e28ba-2fa1-11d2-883f-0016d3cca427";
  async function streams(args: readonly string[], run: () => Promise<void>): Promise<{ out: string; err: string }> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(args, run);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out, err };
  }

  it("a saved key that was never typed (read from a file, say) is masked; the store is read once", async () => {
    const { out } = await streams(["status"], async () => {
      process.stdout.write(`config says api_key=${KEY.slice(0, 11)}`);
      process.stdout.write(`${KEY.slice(11)}\n`);
    });
    expect(out).toBe("config says api_key=[redacted]\n");
    expect(reads.paths.filter((file) => file === store())).toHaveLength(1);
  });

  it("(a) with no store, SHAs and ids print unchanged; a store that cannot be read masks them and says so once", async () => {
    await rm(store(), { force: true });
    const line = `commit ${SHA} run ${UUID}\n`;
    expect((await streams(["status"], async () => { process.stdout.write(line); })).out).toBe(line);
    await writeFile(store(), "{ not json", { mode: 0o600 });
    const broken = await streams(["status"], async () => { process.stdout.write(line); process.stdout.write(`again ${SHA}\n`); });
    expect(broken.out).toBe("commit [redacted] run [redacted]\nagain [redacted]\n");
    expect(broken.err.split("\n").filter((notice) => notice.includes("could not be used"))).toEqual([
      "omega: connect.json could not be used (not JSON), so long strings of letters and digits in this output are shown as [redacted] in case they are saved keys."
    ]);
    // Fixed words only: no path, no home directory, no error text (fi-security).
    expect(broken.err).not.toContain(home);
  });

  it("(a) a connect.json that is a directory fails closed the same way, without blocking", async () => {
    await rm(store(), { force: true });
    await mkdir(store());
    const { out, err } = await streams(["status"], async () => { process.stdout.write(`commit ${SHA}\n`); });
    expect(out).toBe("commit [redacted]\n");
    expect(err).toContain("could not be used");
  });

  it("(b) the read is local and non-interactive: one stat and one read of connect.json, no child process, no network", async () => {
    let fetched = 0;
    vi.stubGlobal("fetch", (async () => { fetched += 1; throw new Error("no network in the store read"); }) as typeof fetch);
    children.started = 0;
    try {
      const { out } = await streams(["status"], async () => { process.stdout.write(`commit ${SHA} key ${KEY}\n`); });
      expect(out).toBe(`commit ${SHA} key [redacted]\n`);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(fetched).toBe(0);
    expect(children.started).toBe(0);
    // One read; stats only (a stat per write after the read checks whether the store was replaced).
    expect(reads.paths.filter((file) => file === store())).toHaveLength(1);
    expect(reads.stats.filter((file) => file === store()).length).toBeGreaterThanOrEqual(1);
  });

  it("(c) a key saved later in the same process (OmegaConnectStore) and then echoed is masked", async () => {
    await rm(store(), { force: true });
    const later = "later-saved-key-0123456789abcdefXYZ";
    const { out } = await streams(["status"], async () => {
      process.stdout.write(`before ${SHA}\n`);
      await new OmegaConnectStore({ env: process.env }).setCredential({ vendor: "mistral", authMode: "apiKey", secret: new RedactedSecret(later) } as never);
      process.stdout.write(`after ${later}\n`);
    });
    expect(out).toBe(`before ${SHA}\nafter [redacted]\n`);
  });

  it("(d) output with no candidate run reads nothing, even with a store there", async () => {
    await streams(["status"], async () => {
      process.stdout.write("Proceed? [y/N] ");
      process.stdout.write("the quick brown fox 0123\n");
      process.stderr.write('{"ok":true,"count":12}\n');
    });
    expect(touches()).toBe(0);
  });
});

// A split at any delay; bytes that are not UTF-8; passphrase-named
// variables; a store replaced by another writer.
describe("r13 at the boundary", () => {
  async function both(args: readonly string[], run: () => Promise<void>): Promise<{ out: Buffer; err: string }> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = [process.stdout.write, process.stderr.write] as const;
    const out: Buffer[] = [];
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(args, run);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out: Buffer.concat(out), err };
  }
  const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

  it("a key written in two pieces 120 ms apart is masked, typed or not, including when the trigger itself spans the pieces", async () => {
    for (const args of [["providers", KEY], ["status"]] as const) {
      for (const cut of [1, 7, 15, 16, 31]) {
        const { out } = await both(args, async () => {
          process.stdout.write(`key ${KEY.slice(0, cut)}`);
          await pause(120);
          process.stdout.write(`${KEY.slice(cut)} done\n`);
        });
        expect(out.toString(), `${args.join(" ")} cut ${cut}`).toBe("key [redacted] done\n");
      }
    }
  });

  it("a Buffer that is not UTF-8 is masked as bytes: a known key in it never passes raw, other bytes stay", async () => {
    const chunk = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(` ${KEY} `), Buffer.from([0x80, 0x41, 0x0a])]);
    const { out } = await both(["status"], async () => { process.stdout.write(chunk); });
    expect(out.includes(Buffer.from(KEY))).toBe(false);
    expect(out.equals(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(" [redacted] "), Buffer.from([0x80, 0x41, 0x0a])]))).toBe(true);
  });

  it("a string written as hex or latin1 is masked by its bytes too", async () => {
    const { out } = await both(["status"], async () => {
      process.stdout.write(Buffer.from(`hex ${KEY}\n`).toString("hex"), "hex");
      process.stdout.write(`latin1 ${KEY} \u00e9\n`, "latin1");
    });
    expect(out.equals(Buffer.concat([Buffer.from("hex [redacted]\n"), Buffer.from("latin1 [redacted] ", "latin1"), Buffer.from([0xe9, 0x0a])]))).toBe(true);
  });

  it("a passphrase-named credential variable is masked (fi-security), with no store read", async () => {
    process.env.OMEGA_TEST_SSH_PASSPHRASE = "correct horse battery staple";
    try {
      const { out } = await both(["status"], async () => { process.stdout.write("passphrase is correct horse battery staple ok\n"); });
      expect(out.toString()).toBe("passphrase is [redacted] ok\n");
    } finally {
      delete process.env.OMEGA_TEST_SSH_PASSPHRASE;
    }
    expect(touches()).toBe(0);
  });

  it("a store replaced by another writer (atomic rename) after the first read: its new key is masked", async () => {
    const replaced = "replaced-store-key-0123456789abcdefQ";
    const { out } = await both(["status"], async () => {
      process.stdout.write(`first ${KEY}\n`);
      const next = path.join(home, "connect.json.next");
      await writeFile(next, JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: replaced } } }), { mode: 0o600 });
      await rename(next, store());
      process.stdout.write(`then ${replaced}\n`);
    });
    expect(out.toString()).toBe("first [redacted]\nthen [redacted]\n");
  });
});

// Zero touch, proved through the actual wrapped runMain: runMain's own
// output for --version and learn --help reads nothing; a run with no output, or one whose output ends with nothing held,
// reads nothing; at true termination a held word reads the store once and prints unchanged unless it starts a saved key.
describe("r17: zero touch through runMain, and the read at true termination", () => {
  it("omega --version and omega learn --help through runMain print and read no store", async () => {
    for (const args of [["--version"], ["learn", "--help"]] as const) {
      reads.paths.length = 0;
      reads.stats.length = 0;
      const text = await omega(args);
      expect(text.length, args.join(" ")).toBeGreaterThan(0);
      expect(touches(), args.join(" ")).toBe(0);
    }
  });

  async function ending(args: readonly string[], run: () => Promise<void>): Promise<string> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = process.stdout.write;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(args, run);
    } finally {
      process.stdout.write = saved;
    }
    return out;
  }

  it("a run with no output, and a prompt that ends in a space, read nothing", async () => {
    expect(await ending(["init"], async () => undefined)).toBe("");
    expect(await ending(["init"], async () => { process.stdout.write("Enter the run name: "); })).toBe("Enter the run name: ");
    expect(touches()).toBe(0);
  });

  it("at true termination, a digitless start of a saved key is [redacted]; an ordinary last word prints unchanged; one read each", async () => {
    expect(await ending(["status"], async () => { process.stdout.write(`token: ${KEY.slice(0, 1)}`); })).toBe("token: [redacted]");
    expect(reads.paths.filter((file) => file === store())).toHaveLength(1);
    reads.paths.length = 0;
    expect(await ending(["status"], async () => { process.stdout.write("Press Enter to continue"); })).toBe("Press Enter to continue");
    expect(reads.paths.filter((file) => file === store()).length).toBeLessThanOrEqual(1);
  });
});

// Through the wrapper runMain uses: G1, an environment
// credential value's start glued after a word at the end of the run is [redacted]; G2, a saved key never typed and
// printed percent-encoded is read for (cold store) and masked at every split.
describe("r18 at the boundary: glued known values and cold percent spellings", () => {
  async function stdoutOf(args: readonly string[], run: () => Promise<void>): Promise<string> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = process.stdout.write;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(args, run);
    } finally {
      process.stdout.write = saved;
    }
    return out;
  }

  it("G1: 'abc' + an env credential value without its last character, at the end of the run, is 'abc[redacted]'", async () => {
    const value = "glued-env-credential-0123456789";
    process.env.OMEGA_TEST_GLUED_TOKEN = value;
    try {
      expect(await stdoutOf(["status"], async () => { process.stdout.write(`abc${value.slice(0, -1)}`); })).toBe("abc[redacted]");
    } finally {
      delete process.env.OMEGA_TEST_GLUED_TOKEN;
    }
  });

  it("G2: a cold saved key printed percent-encoded (upper, lower and mixed hex), never typed, split at every position, is masked", async () => {
    const saved = "Ab1+Cd2/Ef3=Gh4+Ij5";
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: saved } } }), { mode: 0o600 });
    const upper = encodeURIComponent(saved);
    const mixed = upper.split("%").map((part, index) => (index === 0 ? part : (index % 2 === 0 ? part.slice(0, 1).toLowerCase() + part.slice(1, 2) : part.slice(0, 1) + part.slice(1, 2).toLowerCase()) + part.slice(2))).join("%");
    for (const spelling of [upper, upper.replace(/%[0-9A-F]{2}/gu, (escape) => escape.toLowerCase()), mixed]) {
      const full = `key ${spelling}\n`;
      for (let cut = 1; cut < full.length; cut += 1) {
        reads.paths.length = 0;
        const out = await stdoutOf(["status"], async () => {
          process.stdout.write(full.slice(0, cut));
          process.stdout.write(full.slice(cut));
        });
        expect(out, `${spelling} cut ${cut}`).toBe("key [redacted]\n");
      }
    }
  });
});

// fw107b r20 (fi-security's review list): the same boundary on standard error, cold and warm.
describe("r20 at the boundary: standard error, cold and warm", () => {
  async function stderrOf(args: readonly string[], run: () => Promise<void>): Promise<string> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = process.stderr.write;
    let err = "";
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(args, run);
    } finally {
      process.stderr.write = saved;
    }
    return err;
  }

  it("cold: an untyped saved key on standard error, split at every position, is masked; warm: once read, a second key line is masked", async () => {
    const line = `warning: key ${KEY} rejected\n`;
    for (let cut = 1; cut < line.length; cut += 1) {
      const err = await stderrOf(["status"], async () => {
        process.stderr.write(line.slice(0, cut));
        process.stderr.write(line.slice(cut));
        process.stderr.write(`again ${KEY}\n`);
      });
      expect(err, `cut ${cut}`).toBe("warning: key [redacted] rejected\nagain [redacted]\n");
    }
  });

  it("G1 on standard error: 'abc' + an env credential value without its last character at the end is 'abc[redacted]'", async () => {
    const value = "glued-env-credential-on-stderr-0123";
    process.env.OMEGA_TEST_GLUED_STDERR_TOKEN = value;
    try {
      expect(await stderrOf(["status"], async () => { process.stderr.write(`abc${value.slice(0, -1)}`); })).toBe("abc[redacted]");
    } finally {
      delete process.env.OMEGA_TEST_GLUED_STDERR_TOKEN;
    }
  });
});

// fw107b r21 (the r19 review): through the wrapper runMain uses. SEC-01: once either stream reads the store, the other
// masks a saved key too (an all-letter key printed without being typed); SEC-07/OPS-05: an unfinished UTF-8 character at
// the very end goes through the masker; SEC-05: a JSON line with a credential-valued number stays valid.
describe("r21 at the boundary: shared read, an unfinished character at the end, JSON", () => {
  async function both(args: readonly string[], run: () => Promise<void>): Promise<{ out: Buffer; err: Buffer }> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = [process.stdout.write, process.stderr.write] as const;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const record = (into: Buffer[]) => ((chunk: unknown) => { into.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array)); return true; }) as typeof process.stdout.write;
    process.stdout.write = record(out);
    process.stderr.write = record(err);
    try {
      await api.withTypedEchoMaskedOnOutput!(args, run);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out: Buffer.concat(out), err: Buffer.concat(err) };
  }
  const ALL_LETTERS = "qwertyuiopasdfghjklzxcvbnmQWERTY";

  it("SEC-01: an all-letter saved key on one stream is masked once the other stream read the store (both orders)", async () => {
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: ALL_LETTERS } } }), { mode: 0o600 });
    const first = await both(["status"], async () => {
      process.stderr.write("id run_01HF8Z5K3Q9V7N2M4X\n");
      process.stdout.write(`key ${ALL_LETTERS}\n`);
    });
    expect(first.out.toString()).toBe("key [redacted]\n");
    const second = await both(["status"], async () => {
      process.stdout.write("id run_01HF8Z5K3Q9V7N2M4X\n");
      process.stderr.write(`key ${ALL_LETTERS}\n`);
    });
    expect(second.err.toString()).toBe("key [redacted]\n");
  });

  it("SEC-07: the first byte of an env value's multibyte first character, alone at the very end, is not written raw", async () => {
    const value = "\u00e9ABCDEFGH-env-credential";
    process.env.OMEGA_TEST_MULTIBYTE_TOKEN = value;
    try {
      const { out } = await both(["status"], async () => { process.stdout.write(Buffer.from(value).subarray(0, 1)); });
      expect(out.includes(Buffer.from([0xc3]))).toBe(false);
      expect(out.toString()).toBe("[redacted]");
    } finally {
      delete process.env.OMEGA_TEST_MULTIBYTE_TOKEN;
    }
  });

  it("SEC-05: a JSON number equal to an env credential value: quoted once the store was read, closed before it (contract r5)", async () => {
    process.env.OMEGA_TEST_NUMERIC_TOKEN = "12345678";
    try {
      // After the read (a candidate run in the output reads the store; it holds no quote): the number becomes a quoted value.
      await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: ALL_LETTERS } } }), { mode: 0o600 });
      const warm = await both(["status", "--json"], async () => { process.stdout.write(`${JSON.stringify({ id: "run_01HF8Z5K3Q9V7N2M4X", count: 12345678, ok: true })}\n`); });
      expect(JSON.parse(warm.out.toString())).toEqual({ id: "run_01HF8Z5K3Q9V7N2M4X", count: "[redacted]", ok: true });
      // Before any read the saved keys are not known (fi-security: never quote-free unread): the closed failure, N3, exit 1.
      const cold = await both(["status", "--json"], async () => { process.stdout.write(`${JSON.stringify({ count: 12345678, ok: true })}\n`); });
      expect(cold.out.toString()).not.toContain("12345678");
      expect(cold.err.toString()).toContain((cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>");
      expect(process.exitCode).toBe(1);
    } finally {
      delete process.env.OMEGA_TEST_NUMERIC_TOKEN;
      process.exitCode = undefined;
    }
  });
});

// fw107b r21 (fi-security (a)/(b), RL 1702): a closed failure of the masking is observable: the fixed notice once on
// standard error (site gate site-claims-gate-fw107b-cli-notices-n1n2-1102) and exit code 1; nothing raw is written.
describe("r21 at the boundary: closed failures are observable", () => {
  const notices = (): Readonly<Record<string, string>> => {
    const value = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES;
    expect(value).toBeTypeOf("object");
    return value!;
  };
  async function both(run: () => Promise<void>): Promise<{ out: string; err: string }> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(["status"], run);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out, err };
  }

  it("more occurrences in one write than the bound: that write is one [redacted], the notice once, exit code 1", async () => {
    process.env.OMEGA_TEST_REPEAT_TOKEN = "aaaaaaaa";
    try {
      const { out, err } = await both(async () => {
        process.stdout.write("x ");
        process.stdout.write(`${"a".repeat(100_008)}\n`);
        process.stdout.write(`${"a".repeat(100_008)}\n`);
      });
      expect(out).toBe("x [redacted]\n[redacted]\n");
      expect(err).toBe(notices()["too-many-matches"]);
      expect(process.exitCode).toBe(1);
    } finally {
      delete process.env.OMEGA_TEST_REPEAT_TOKEN;
    }
  });

  it("at the bound: masked as usual, no notice, the exit code unchanged", async () => {
    process.env.OMEGA_TEST_REPEAT_TOKEN = "aaaaaaaa";
    try {
      const { out, err } = await both(async () => { process.stdout.write(`x ${"a".repeat(100_007)}\n`); });
      expect(out).toBe("x [redacted]\n");
      expect(err).toBe("");
      expect(process.exitCode).toBeUndefined();
    } finally {
      delete process.env.OMEGA_TEST_REPEAT_TOKEN;
    }
  });

  it("credential values too large to admit: each stream's output is one [redacted], the notice once, exit code 1", async () => {
    process.env.OMEGA_TEST_HUGE_TOKEN = "b".repeat(2 * 1024 * 1024 + 1);
    try {
      const { out, err } = await both(async () => {
        process.stdout.write("hello\n");
        process.stderr.write("warn\n");
        process.stdout.write("more\n");
      });
      expect(out).toBe("[redacted]");
      expect(err).toBe(`${notices()["too-large"]}[redacted]`);
      expect(process.exitCode).toBe(1);
    } finally {
      delete process.env.OMEGA_TEST_HUGE_TOKEN;
    }
  });
});

// fw107b r23 (review R21-OPS-SAVED-OVERLENGTH-DROPPED / R21-OVERLENGTH-SAVED-VALUES): a saved key longer than 8192
// characters is read and masked (as segments), through the real connect.json read.
describe("r23 at the boundary: an overlength saved key", () => {
  it("a 9000-character all-letter saved key, after the store was read, is never printed", async () => {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const secret = "Q".repeat(4000) + "W".repeat(5000);
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret } } }), { mode: 0o600 });
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(["status"], async () => {
        process.stdout.write("id run_01HF8Z5K3Q9V7N2M4X\n");
        process.stdout.write(`key ${secret}\n`);
      });
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    expect(out).not.toContain("QQQQQQQQ");
    expect(out).not.toContain("WWWWWWWW");
    expect(out.startsWith("id run_01HF8Z5K3Q9V7N2M4X\nkey [redacted]")).toBe(true);
    expect(err).toBe("");
  });
});

// Where a command promised JSON on standard output, a value that cannot be
// masked without breaking the JSON fails closed: the rest is one [redacted], the fixed notice N3 once, exit code 1.
describe("r24 at the boundary: JSON mode fails closed", () => {
  async function both(args: readonly string[], run: () => Promise<void>): Promise<{ out: string; err: string }> {
    expect(typeof api.withTypedEchoMaskedOnOutput).toBe("function");
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(args, run);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out, err };
  }
  const notices = (): Readonly<Record<string, string>> => (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES ?? {};

  it("--json: a quote-holding credential value breaks no document silently; a key-character one is masked in place", async () => {
    process.env.OMEGA_TEST_QUOTE_TOKEN = '1234567"';
    process.env.OMEGA_TEST_PLAIN_TOKEN = "plainKey12345678";
    try {
      const plain = await both(["status", "--json"], async () => { process.stdout.write(`${JSON.stringify({ k: "plainKey12345678", n: 1 })}\n`); });
      expect(JSON.parse(plain.out)).toEqual({ k: "[redacted]", n: 1 });
      expect(plain.err).toBe("");
      expect(process.exitCode).toBeUndefined();
      const quoted = await both(["status", "--json"], async () => {
        process.stdout.write('{"a":"1234567"}\n');
        process.stdout.write('{"b":2}\n');
        process.stderr.write("warn 1234567\" here\n");
      });
      expect(quoted.out).not.toContain('1234567"');
      expect(quoted.out).not.toContain('{"b":2}');
      expect(quoted.err).toContain(notices()["unparseable-json"] ?? "<missing N3>");
      expect(quoted.err).toContain("warn [redacted] here\n");
      expect(process.exitCode).toBe(1);
    } finally {
      delete process.env.OMEGA_TEST_QUOTE_TOKEN;
      delete process.env.OMEGA_TEST_PLAIN_TOKEN;
      process.exitCode = undefined;
    }
  });

  it("without --json the same output is free text: masked in place, no failure", async () => {
    process.env.OMEGA_TEST_QUOTE_TOKEN = '1234567"';
    try {
      const text = await both(["status"], async () => { process.stdout.write('{"a":"1234567"}\n'); });
      expect(text.out).toBe('{"a":"[redacted]}\n');
      expect(text.err).toBe("");
      expect(process.exitCode).toBeUndefined();
    } finally {
      delete process.env.OMEGA_TEST_QUOTE_TOKEN;
    }
  });
});

// fw107b r24: which commands promise JSON on standard output (the census CLI-STRUCTURED-STDOUT-CENSUS-r1).
describe("r24: JSON mode follows the commands' structured-output contract", () => {
  it("classifies the census rules", () => {
    const promises = (cliMain as unknown as { readonly promisesJsonOutput?: (args: readonly string[]) => boolean }).promisesJsonOutput;
    expect(typeof promises).toBe("function");
    const cases: readonly (readonly [readonly string[], boolean])[] = [
      [["status"], false], [["workflow", "run", "x.json", "--json"], true], [["code-worker", "repl", "--jsonl"], true],
      [["run", "spec.json", "--json"], false], [["run", "spec.json", "--durable", "--json"], true],
      [["help", "--json"], false], [["memory", "list", "--json", "--help"], false], [["serve", "--json"], false],
      [["learn", "loop"], true], [["learn", "export"], true], [["schema"], true], [["schema", "--out", "s.json"], false],
      [["blueprint", "from-spec", "a.md"], true], [["blueprint", "validate", "x"], false], [["mcp", "get", "srv"], true],
      [["mcp", "serve"], true], [["mcp", "serve", "--http"], false], [["hub", "list", "--json=1"], true],
      // r25 (review R24-HEAD-JSON-CENSUS-DISAGREES-WITH-HANDLERS): main's dispatch and the handlers' own readers.
      [["models", "--", "--json"], true], [["schema", "agent-spec", "--out", "report.json", "--json"], false],
      [["schema", "agent-spec", "--out"], true], [["schema", "plan", "--json"], true], [["schema", "plan", "--json", "--out", "p.json"], false],
      [["schema", "list", "--json", "--out", "x"], true], [["schema", "list"], false], [["schema", "help"], false], [["--json", "status"], false],
      // r25 pre-commit review, updated by lens #15064: run reads its flags only before a bare "--" (after it is the prompt), and
      // the census reads it the same way; help (--help or -h anywhere) comes first.
      [["run", "--spec", "ok.json", "--queued", "--", "--durable", "--json"], false], [["schema", "agent-spec", "--help"], false],
      [["schema", "plan", "-h", "--json"], false],
      // r25 head review: help only where main (or blueprint itself) answers it; blueprint's --out by its own reader; hub's
      // flags before "--".
      [["models", "--json", "--", "--help"], true], [["blueprint", "from-spec", "--help"], false],
      [["blueprint", "from-spec", "--spec", "s.json", "--out"], true], [["blueprint", "from-spec", "--spec", "s.json", "--out", ""], true],
      [["blueprint", "from-spec", "--spec", "s.json", "--out", "b.json"], false], [["hub", "list", "--local", "--", "--json"], false],
      [["hub", "list", "--json"], true], [["hub", "list", "--json=1"], true],
      // r26 pre-commit review: handler-owned help, hub's consumed values and own help, --jsonl only for code-worker.
      [["learn", "loop", "--help"], false], [["release", "list", "--help", "--json"], false], [["hub", "--help", "--json"], false], [["hub"], false],
      [["hub", "list", "--local", "--tag", "--json"], false], [["hub", "list", "--tag=--json", "--json"], true], [["models", "--jsonl"], false],
      // r26 head review: the open-direction corners (CR-25..CR-32) are JSON now; the releases alias is the release family.
      [["coder", "repl", "--jsonl"], true], [["codeworker", "repl", "--jsonl"], true], [["memory", "list", "--tag=--json"], true],
      [["release", "list", "--agent-id=--json"], true], [["society", "form", "--goal=--json", "--roster", "r.json"], true],
      [["run", "--spec", "s.json", "--queued", "--input=--durable", "--json"], true], [["run", "--spec", "s.json", "--durable", "--queued", "--input=--json"], true],
      [["runtime-session", "get", "sess-1", "--server", "http://127.0.0.1:1"], true], [["realtime", "get", "sess-1", "--server", "http://127.0.0.1:1"], true],
      [["releases", "list", "--help", "--json"], false]
    ];
    for (const [args, expected] of cases) expect(promises!(args), args.join(" ")).toBe(expected);
  });

  it("classifies the own help of `permissions trust-directory` and `trace ship` as text, with --json after the help flag", () => {
    const promises = (cliMain as unknown as { readonly promisesJsonOutput?: (args: readonly string[]) => boolean }).promisesJsonOutput;
    const cases: readonly (readonly [readonly string[], boolean])[] = [
      [["permissions", "trust-directory", "--help", "--json"], false], [["permissions", "trust-directory", "-h", "--json"], false],
      [["trace", "ship", "--help", "--json"], false], [["traces", "ship", "-h", "--json"], false],
      [["permissions", "trust-directory", "reduced", "--json"], true], [["permissions", "trust-directory", "--json"], true]
    ];
    for (const [args, expected] of cases) expect(promises!(args), args.join(" ")).toBe(expected);
  });
});

// fw107b r26 (r26 pre-commit review): the startup progress guard, installed before the output mask, never puts its raw
// writer back over it; the usage error is masked stream-first; a known value inside an unreadable store's key.
describe("r26 pre-commit: startup guard, usage error, a known value inside an unreadable saved key", () => {
  it("R26-STARTUP-GUARD-RESTORES-UNMASKED-STDOUT: with startup progress running, a later stdout write is still masked", async () => {
    const progress = await import("./startup-progress.js") as { startStartupProgress?: () => void; stopStartupProgress?: () => void };
    expect(typeof progress.startStartupProgress).toBe("function");
    process.env.OMEGA_TEST_STARTUP_TOKEN = "orchidfox-review";
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      progress.startStartupProgress!();
      await api.withTypedEchoMaskedOnOutput!(["chat"], async () => {
        process.stdout.write("ready\n");
        process.stdout.write("orchidfox-review\n");
      });
    } finally {
      progress.stopStartupProgress?.();
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_TEST_STARTUP_TOKEN;
    }
    expect(out).toContain("ready\n");
    expect(out).not.toContain("orchidfox-review");
  });

  it("R26-USAGE-ERROR-CORE-PREPASS-STILL-RELEASES-PREFIX: a usage error quoting an escaped credential leaves no prefix", async () => {
    process.env.OMEGA_A_REVIEW_API_KEY = "efghijkl";
    process.env.OMEGA_B_REVIEW_API_KEY = 'ORCHIDAA"efghijklmnop';
    const saved = [process.stdout.write, process.stderr.write] as const;
    let err = "";
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await cliMain.runMain(["worker", "--max-turns", 'ORCHIDAA"efghijklmnop']).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_A_REVIEW_API_KEY;
      delete process.env.OMEGA_B_REVIEW_API_KEY;
      process.exitCode = undefined;
    }
    expect(err).toContain("--max-turns");
    expect(err).not.toContain("ORCHIDAA");
    expect(err).not.toContain("efghijkl");
  });

  it("R26-OPS-UNREADABLE-CANDIDATE-SPLIT-BY-KNOWN-MATCH: an unreadable store's key holding a known env value, typed as a command, is masked whole", async () => {
    process.env.OMEGA_C_REVIEW_API_KEY = "efghijkl";
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: "R7vK2nQ9efghijklT4mX8pL" } }, padding: "x".repeat(1_100_000) }), { mode: 0o600 });
    const saved = [process.stdout.write, process.stderr.write] as const;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    let message = "";
    try {
      await cliMain.runMain(["R7vK2nQ9efghijklT4mX8pL"]);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_C_REVIEW_API_KEY;
      process.exitCode = undefined;
    }
    expect(message).toContain("Unknown command");
    expect(message).not.toContain("R7vK2nQ9");
    expect(message).not.toContain("T4mX8pL");
  });
});

// One test per closed-direction residual row
// and each distinct dispatch variant in it. The boundary is driven with that exact argv and human text holding a
// credential: the classifier says JSON (the residual), no credential byte or 4-byte start is written, nothing later in
// the stream, N3 once with its output-only sentence (mutating rows: the operation may already have completed), exit 1.
// No command is dispatched (no provider, network or store mutation): only the output boundary's decision is exercised.
describe("r29: every closed-direction argv residual fails closed (FW107B-ARGV-CORNERS-r1)", () => {
  const rows: readonly (readonly [string, boolean, readonly string[]])[] = [
    ["CR-01", false, ["init", "--help", "--json"]],
    ["CR-01", false, ["init", "-h", "--json"]],
    ["CR-01", false, ["init", "--json", "--help"]],
    ["CR-01", false, ["init", "--json", "-h"]],
    ["CR-02", false, ["prompt", "--help", "--json"]],
    ["CR-02", false, ["prompts", "--help", "--json"]],
    ["CR-02", false, ["context", "--help", "--json"]],
    ["CR-02", false, ["contexts", "--help", "--json"]],
    ["CR-02", false, ["deployment", "--help", "--json"]],
    ["CR-02", false, ["deployments", "--help", "--json"]],
    ["CR-02", false, ["framework", "--help", "--json"]],
    ["CR-02", false, ["frameworks", "--help", "--json"]],
    ["CR-02", false, ["prototype", "--help", "--json"]],
    ["CR-02", false, ["prototypes", "--help", "--json"]],
    ["CR-02", false, ["first-run", "--help", "--json"]],
    ["CR-02", false, ["firstrun", "--help", "--json"]],
    ["CR-03", false, ["model", "--help", "--json"]],
    ["CR-03", false, ["models", "--help", "--json"]],
    ["CR-03", false, ["speech-provider", "--help", "--json"]],
    ["CR-03", false, ["speech-providers", "--help", "--json"]],
    ["CR-03", false, ["speech", "--help", "--json"]],
    ["CR-03", false, ["trace", "--help", "--json"]],
    ["CR-03", false, ["traces", "--help", "--json"]],
    ["CR-03", false, ["proof", "--help", "--json"]],
    ["CR-03", false, ["proofs", "--help", "--json"]],
    ["CR-03", false, ["portable", "--help", "--json"]],
    ["CR-03", false, ["pcl", "--help", "--json"]],
    ["CR-03", false, ["realtime", "--help", "--json"]],
    ["CR-03", false, ["model", "-h", "--json"]],
    ["CR-03", false, ["models", "-h", "--json"]],
    ["CR-04", false, ["os", "--help", "--json"]],
    ["CR-04", false, ["runtime-adapter", "--help", "--json"]],
    ["CR-04", false, ["runtime-adapters", "--help", "--json"]],
    ["CR-04", false, ["runtime-session", "--help", "--json"]],
    ["CR-04", false, ["runtime-sessions", "--help", "--json"]],
    ["CR-04", false, ["worker-runtime", "--help", "--json"]],
    ["CR-04", false, ["worker-runtimes", "--help", "--json"]],
    ["CR-04", false, ["worker-engine", "--help", "--json"]],
    ["CR-04", false, ["code-worker", "--help", "--json"]],
    ["CR-04", false, ["codeworker", "--help", "--json"]],
    ["CR-04", false, ["coder", "--help", "--json"]],
    ["CR-04", false, ["workers", "--help", "--json"]],
    ["CR-04", false, ["orchestrate", "--help", "--json"]],
    ["CR-04", false, ["orchestration", "--help", "--json"]],
    ["CR-04", false, ["os", "-h", "--json"]],
    ["CR-04", false, ["workers", "-h", "--json"]],
    ["CR-04", false, ["orchestrate", "-h", "--json"]],
    ["CR-04", false, ["orchestration", "-h", "--json"]],
    ["CR-05", false, ["audit", "--help", "--json"]],
    ["CR-05", false, ["audit", "-h", "--json"]],
    ["CR-05", false, ["living-agents", "--help", "--json"]],
    ["CR-05", false, ["living-agents", "-h", "--json"]],
    ["CR-05", false, ["skill", "--help", "--json"]],
    ["CR-05", false, ["skill", "-h", "--json"]],
    ["CR-05", false, ["skills", "--help", "--json"]],
    ["CR-05", false, ["skills", "-h", "--json"]],
    ["CR-05", false, ["experiment", "--help", "--json"]],
    ["CR-05", false, ["experiment", "-h", "--json"]],
    ["CR-05", false, ["attribute", "--help", "--json"]],
    ["CR-05", false, ["attribute", "-h", "--json"]],
    ["CR-05", false, ["society", "--help", "--json"]],
    ["CR-05", false, ["society", "-h", "--json"]],
    ["CR-05", false, ["gaia", "--help", "--json"]],
    ["CR-05", false, ["gaia", "-h", "--json"]],
    ["CR-05", false, ["chat", "--help", "--json"]],
    ["CR-05", false, ["chat", "-h", "--json"]],
    ["CR-06", false, ["setup", "--help", "--json"]],
    ["CR-06", false, ["setup", "-h", "--json"]],
    ["CR-06", false, ["connect", "--help", "--json"]],
    ["CR-06", false, ["connect", "-h", "--json"]],
    ["CR-06", false, ["onboarding", "--help", "--json"]],
    ["CR-06", false, ["onboarding", "-h", "--json"]],
    ["CR-06", false, ["onboard", "--help", "--json"]],
    ["CR-06", false, ["onboard", "-h", "--json"]],
    ["CR-06", false, ["provider", "--help", "--json"]],
    ["CR-06", false, ["provider", "-h", "--json"]],
    ["CR-06", false, ["providers", "--help", "--json"]],
    ["CR-06", false, ["providers", "-h", "--json"]],
    ["CR-07", false, ["agent-mailbox", "--help", "--json"]],
    ["CR-07", false, ["mailbox", "--help", "--json"]],
    ["CR-07", false, ["mailboxes", "--help", "--json"]],
    ["CR-07", false, ["agent-bus", "--help", "--json"]],
    ["CR-07", false, ["learn", "--help", "--json"]],
    ["CR-07", false, ["capability-packs", "--help", "--json"]],
    ["CR-07", false, ["skillpacks", "--help", "--json"]],
    ["CR-07", false, ["subagent", "--help", "--json"]],
    ["CR-07", false, ["a2a", "--help", "--json"]],
    ["CR-07", false, ["permissions", "--help", "--json"]],
    ["CR-07", false, ["memory", "--help", "--json"]],
    ["CR-07", false, ["learning", "--help", "--json"]],
    ["CR-07", false, ["durable-task", "--help", "--json"]],
    ["CR-07", false, ["durable-tasks", "--help", "--json"]],
    ["CR-07", false, ["mcp", "--help", "--json"]],
    ["CR-07", false, ["plugin", "--help", "--json"]],
    ["CR-07", false, ["plugins", "--help", "--json"]],
    ["CR-07", false, ["runs", "--help", "--json"]],
    ["CR-07", false, ["agent-mailbox", "-h", "--json"]],
    ["CR-07", false, ["mailbox", "-h", "--json"]],
    ["CR-07", false, ["mailboxes", "-h", "--json"]],
    ["CR-07", false, ["agent-bus", "-h", "--json"]],
    ["CR-07", false, ["plugin", "-h", "--json"]],
    ["CR-07", false, ["plugins", "-h", "--json"]],
    ["CR-07", false, ["runs", "-h", "--json"]],
    ["CR-08", false, ["workflow", "--help", "--json"]],
    ["CR-08", false, ["delegated-work", "--help", "--json"]],
    ["CR-08", false, ["delegated", "--help", "--json"]],
    ["CR-08", false, ["personal", "--help", "--json"]],
    ["CR-08", false, ["bench", "--help", "--json"]],
    ["CR-10", false, ["release", "help", "--json"]],
    ["CR-10", false, ["prompt", "help", "--json"]],
    ["CR-10", false, ["workflow", "help", "--json"]],
    ["CR-11", true, ["mcp", "add", "demo", "node", "--", "--json"]],
    ["CR-11", true, ["mcp", "add", "demo", "--url", "http://127.0.0.1:1", "--", "--json"]],
    ["CR-12", false, ["release", "list", "--", "--help", "--json"]],
    ["CR-12", false, ["release", "list", "--", "-h", "--json"]],
    ["CR-12", false, ["society", "run", "--", "--help", "--json"]],
    ["CR-12", false, ["society", "run", "--", "-h", "--json"]],
    ["CR-12", false, ["deploy", "--", "--help", "--json"]],
    ["CR-12", false, ["deploy", "--", "-h", "--json"]],
    ["CR-13", false, ["audit", "logs", "--", "--help", "--json"]],
    ["CR-13", false, ["audit", "logs", "--", "-h", "--json"]],
    ["CR-13", false, ["model", "smoke", "--", "--help", "--json"]],
    ["CR-13", false, ["model", "smoke", "--", "-h", "--json"]],
    ["CR-13", false, ["gaia", "run", "--", "--help", "--json"]],
    ["CR-13", false, ["gaia", "run", "--", "-h", "--json"]],
    ["CR-14", false, ["mcp", "serve", "--", "--help", "--json"]],
    ["CR-14", false, ["mcp", "serve", "--", "--help"]],
    ["CR-15", true, ["provider", "add", "openai", "--key-stdin", "--json"]],
    ["CR-15", true, ["providers", "add", "openai", "--key-stdin", "--json"]],
    ["CR-15", true, ["providers", "add", "ollama", "--json"]],
    ["CR-16", true, ["provider", "remove", "acct1", "--json"]],
    ["CR-16", true, ["providers", "rm", "acct1", "--json"]],
    ["CR-16", true, ["provider", "default", "openai", "acct1", "--json"]],
    ["CR-16", true, ["providers", "default", "openai", "acct1", "--json"]],
    ["CR-17", false, ["provider", "check", "openai/gpt-4o", "--json"]],
    ["CR-17", false, ["providers", "check", "openai/gpt-4o", "--json"]],
    ["CR-18", true, ["living-agents", "deploy", "--agent", "a1", "--tenant", "t1", "--spec", "s.json", "--json"]],
    ["CR-19", true, ["living-agents", "record", "--tenant", "t1", "--agent", "a1", "--outcome", "success", "--input", "hello", "--json"]],
    ["CR-20", false, ["a2a", "card-url", "http://127.0.0.1:1", "--json"]],
    ["CR-21", false, ["mcp", "add", "demo", "node", "--json"]],
    ["CR-21", false, ["mcp", "add-json", "demo", "{\"command\":\"node\"}", "--json"]],
    ["CR-21", false, ["mcp", "enable", "demo", "--json"]],
    ["CR-21", false, ["mcp", "disable", "demo", "--json"]],
    ["CR-22", false, ["plugin", "enable", "plugin-1", "--json"]],
    ["CR-22", false, ["plugin", "disable", "plugin-1", "--json"]],
    ["CR-22", false, ["plugin", "remove", "plugin-1", "--json"]],
    ["CR-22", false, ["plugin", "uninstall", "plugin-1", "--json"]],
    ["CR-22", false, ["plugin", "rm", "plugin-1", "--json"]],
    ["CR-22", false, ["plugins", "enable", "plugin-1", "--json"]],
    ["CR-22", false, ["plugins", "disable", "plugin-1", "--json"]],
    ["CR-22", false, ["plugins", "remove", "plugin-1", "--json"]],
    ["CR-22", false, ["plugins", "uninstall", "plugin-1", "--json"]],
    ["CR-22", false, ["plugins", "rm", "plugin-1", "--json"]],
    ["CR-23", false, ["hub", "add", "x", "--json"]],
    ["CR-23", false, ["hub", "add", "x", "--json=1"]],
    ["CR-23", false, ["hub", "run", "x", "--json"]],
    ["CR-23", false, ["hub", "run", "x", "--json=1"]],
    ["CR-23", false, ["hub", "new", "x", "--json"]],
    ["CR-23", false, ["hub", "new", "x", "--json=1"]],
    ["CR-23", false, ["hub", "index", "x", "--json"]],
    ["CR-23", false, ["hub", "index", "x", "--json=1"]],
    ["CR-23", false, ["hub", "login", "x", "--json"]],
    ["CR-23", false, ["hub", "login", "x", "--json=1"]],
    ["CR-23", false, ["hub", "logout", "x", "--json"]],
    ["CR-23", false, ["hub", "logout", "x", "--json=1"]],
    ["CR-23", false, ["hub", "publish", "x", "--json"]],
    ["CR-23", false, ["hub", "publish", "x", "--json=1"]],
    ["CR-23", false, ["hub", "outdated", "x", "--json"]],
    ["CR-23", false, ["hub", "outdated", "x", "--json=1"]],
    ["CR-24", false, ["code-worker", "status", "--jsonl"]],
    ["CR-24", false, ["code-worker", "history", "--jsonl"]],
    ["CR-24", false, ["code-worker", "sessions", "--jsonl"]],
    ["CR-24", false, ["code-worker", "brief", "--jsonl"]],
    ["CR-24", false, ["code-worker", "handoff", "--jsonl"]],
    ["CR-24", false, ["code-worker", "summary", "--jsonl"]],
    ["CR-24", false, ["code-worker", "eval", "--dry-run", "--jsonl"]],
    ["CR-24", false, ["code-worker", "evaluate", "--dry-run", "--jsonl"]],
    ["CR-24", false, ["code-worker", "score", "--dry-run", "--jsonl"]],
    ["CR-31", false, ["runtime-session", "get", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-session", "show", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-sessions", "get", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-sessions", "show", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-32", false, ["realtime", "get", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-session", "list", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-session", "ls", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-session", "sessions", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-sessions", "list", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-sessions", "ls", "--server", "http://127.0.0.1:1"]],
    ["CR-31", false, ["runtime-sessions", "sessions", "--server", "http://127.0.0.1:1"]],
    ["CR-32", false, ["realtime", "events", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-32", false, ["realtime", "replay", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-33", false, ["realtime", "--help"]],
    ["CR-33", false, ["runtime-session", "--help"]],
    ["CR-33", false, ["runtime-sessions", "--help"]],
    ["CR-34", false, ["models", "--json=1"]],
    ["CR-34", false, ["models", "--json=false"]],
    ["CR-34", false, ["model", "list", "--json=1"]],
    // r30 (review R29-OPS-REALTIME-START-SUMMARY-ADDS-A-MUTATING-CLOSED-CORNER): the families are JSON whole, and their
    // leaves without --json print human summaries. CR-32 gains realtime list; CR-35 is every leaf that POSTs (mutating).
    ["CR-32", false, ["realtime", "list", "--server", "http://127.0.0.1:1"]],
    ["CR-32", false, ["realtime", "sessions", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "start", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "input", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "turn", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "commit", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "signal", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "media-frame-speech-input", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "frame-speech", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "stats", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "transport-stats", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "interrupt", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "close", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["realtime", "frame-speech", "sess-1", "--stream", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-session", "communication-eval", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-session", "comm-eval", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-session", "eval", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-session", "orchestration-plan", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-session", "plan", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-session", "orchestration-receipt", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-session", "receipt", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-sessions", "communication-eval", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-sessions", "comm-eval", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-sessions", "eval", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-sessions", "orchestration-plan", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-sessions", "plan", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-sessions", "orchestration-receipt", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-35", true, ["runtime-sessions", "receipt", "sess-1", "--server", "http://127.0.0.1:1"]],
  ];
  const credential = "Zq3vCornerCred0147";
  for (const [id, mutating, argv] of rows) {
    it(`FW107B-ARGV-${id}${mutating ? " (mutating)" : ""}: ${argv.join(" ")}`, async () => {
      const promises = (cliMain as unknown as { readonly promisesJsonOutput?: (args: readonly string[]) => boolean }).promisesJsonOutput;
      expect(promises!(argv)).toBe(true);
      const n3 = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>";
      expect(n3).toContain("The error is about the output only: the operation may already have completed, so check before running it again.");
      process.env.OMEGA_TEST_CORNER_TOKEN = credential;
      const saved = [process.stdout.write, process.stderr.write] as const;
      let out = "";
      let err = "";
      process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
      try {
        await api.withTypedEchoMaskedOnOutput!(argv, async () => {
          process.stdout.write(`usage: omega ${argv[0]} help text ${credential} here\n`);
          process.stdout.write("a later line of the same page\n");
        });
      } finally {
        process.stdout.write = saved[0];
        process.stderr.write = saved[1];
        delete process.env.OMEGA_TEST_CORNER_TOKEN;
      }
      try {
        expect(out).not.toContain(credential);
        expect(out).not.toContain(credential.slice(0, 4));
        expect(out).not.toContain("a later line");
        expect(err.split(n3).length - 1).toBe(1);
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = undefined;
      }
    });
  }

  it("FW107B-ARGV-CR-09 is fixed at r28: releases help (the release family by the resolver's alias map) is text", () => {
    const promises = (cliMain as unknown as { readonly promisesJsonOutput?: (args: readonly string[]) => boolean }).promisesJsonOutput;
    for (const argv of [["releases", "--help", "--json"], ["releases", "list", "--help", "--json"], ["releases", "list", "-h", "--json"]]) expect(promises!(argv), argv.join(" ")).toBe(false);
  });
});

// Argv classified as JSON where the command prints text is a declared
// CLOSED residual: a credential in that text outside a string fails closed (no raw bytes, no malformed JSON written as a
// success), N3 and exit 1. One representative argv per known class.
describe("r26: closed-direction argv residuals fail closed", () => {
  const corners: readonly (readonly [string, readonly string[]])[] = [
    ["a top-level handler's own help with --json (no central or resolved help)", ["workflow", "--help", "--json"]],
    ["--json only after \"--\", where a strict parser takes it as an operand", ["eval", "suite.json", "--", "--json"]],
    // The corner classes of the r26 review's census (CR-01..CR-24, CR-31/32 routed as JSON): one argv per class.
    ["CR-01 a top-level handler's help (init)", ["init", "--help", "--json"]],
    ["CR-11 mutating: mcp add with --json after \"--\"", ["mcp", "add", "demo", "node", "--", "--json"]],
    ["CR-15 mutating: providers add with --json the leaf ignores", ["providers", "add", "openai", "--key-stdin", "--json"]],
    ["CR-18 mutating: living-agents deploy with --json the leaf ignores", ["living-agents", "deploy", "--agent", "a1", "--tenant", "t1", "--spec", "s.json", "--json"]],
    ["CR-20 a2a card-url prints a bare URL", ["a2a", "card-url", "http://127.0.0.1:1", "--json"]],
    ["CR-24 code-worker status with --jsonl the leaf ignores", ["code-worker", "status", "--jsonl"]],
    ["CR-31 runtime-session get, its human summary lines", ["runtime-session", "get", "sess-1", "--server", "http://127.0.0.1:1"]],
    ["CR-32 realtime get, its human summary lines", ["realtime", "get", "sess-1", "--server", "http://127.0.0.1:1"]]
  ];
  for (const [name, argv] of corners) {
    it(`${name}: ${argv.join(" ")}`, async () => {
      const promises = (cliMain as unknown as { readonly promisesJsonOutput?: (args: readonly string[]) => boolean }).promisesJsonOutput;
      expect(promises!(argv)).toBe(true);
      process.env.OMEGA_TEST_CORNER_TOKEN = "corner-text-0123";
      const saved = [process.stdout.write, process.stderr.write] as const;
      let out = "";
      let err = "";
      process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
      try {
        await api.withTypedEchoMaskedOnOutput!(argv, async () => { process.stdout.write("usage: omega corner-text-0123 and more\nsecond line\n"); });
      } finally {
        process.stdout.write = saved[0];
        process.stderr.write = saved[1];
        delete process.env.OMEGA_TEST_CORNER_TOKEN;
      }
      expect(out).not.toContain("corner-text-0123");
      expect(out).not.toContain("second line");
      expect(err).toContain((cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>");
      expect(process.exitCode).toBe(1);
      process.exitCode = undefined;
    });
  }
});

// fw107b r29 (r28 head review, both lenses): source-side echoes mask with the output boundary's own matcher over the
// original text (every spelling, overlaps merged, passphrases, mixed-case percent, an unreadable store failing closed),
// so no weaker pass can split a protected spelling first. The help header is the reported path.
describe("r29: source-side echoes use the boundary's policy (help header)", () => {
  async function helpOutput(argv: readonly string[]): Promise<string> {
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await cliMain.runMain([...argv]).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      process.exitCode = undefined;
    }
    return out;
  }
  const cases: readonly (readonly [string, Readonly<Record<string, string>>, string, readonly string[]])[] = [
    ["crossing overlapping credentials", { OMEGA_A_REVIEW_API_KEY: "efghijklMNOPQRSTUVWX", OMEGA_B_REVIEW_API_KEY: "ORCHIDAAefghijkl" }, "ORCHIDAAefghijklMNOPQRSTUVWX", ["ORCHIDAA", "MNOPQRST"]],
    ["a passphrase-named value holding an API key", { OMEGA_A_REVIEW_API_KEY: "efghijkl", OMEGA_B_REVIEW_PASSPHRASE: "ORCHIDAAefghijklmnop" }, "ORCHIDAAefghijklmnop", ["ORCHIDAA"]],
    ["a mixed-case percent spelling holding an API key", { OMEGA_A_REVIEW_API_KEY: "efghijkl", OMEGA_B_REVIEW_API_KEY: "ORCHIDAA/efghijkl+mnop" }, "ORCHIDAA%2fefghijkl%2Bmnop", ["ORCHIDAA"]]
  ];
  for (const [name, env, typed, absent] of cases) {
    it(`${name}: workflow <it> --help prints none of it`, async () => {
      for (const [key, value] of Object.entries(env)) process.env[key] = value;
      try {
        const out = await helpOutput(["workflow", typed, "--help"]);
        expect(out).not.toBe("");
        for (const fragment of absent) expect(out).not.toContain(fragment);
        expect(out).not.toContain("efghijkl");
      } finally {
        for (const key of Object.keys(env)) delete process.env[key];
      }
    });
  }
  it("an unreadable store's key holding a known env value: workflow <key> --help prints none of it", async () => {
    process.env.OMEGA_A_REVIEW_API_KEY = "efghijkl";
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: "R7vK2nQ9efghijklT4mX8pL" } }, padding: "x".repeat(1_100_000) }), { mode: 0o600 });
    try {
      const out = await helpOutput(["workflow", "R7vK2nQ9efghijklT4mX8pL", "--help"]);
      expect(out).not.toBe("");
      expect(out).not.toContain("R7vK2nQ9");
      expect(out).not.toContain("T4mX8pL");
    } finally {
      delete process.env.OMEGA_A_REVIEW_API_KEY;
    }
  });
});

// fw107b r27 (r26 head review R26-HEAD-HELP-CORE-PREPASS-STILL-EXPOSES-PROTECTED-PREFIX): source-side echoes (the help
// header here) replace every spelling of every known value together, longest first, so a shorter credential inside a
// longer one's escaped spelling cannot split it.
describe("r27: the help header with an escaped credential holding another", () => {
  it("workflow <escaped B> --help prints neither credential's bytes", async () => {
    process.env.OMEGA_A_REVIEW_API_KEY = "efghijkl";
    process.env.OMEGA_B_REVIEW_API_KEY = 'ORCHIDAA"efghijklmnop';
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await cliMain.runMain(["workflow", JSON.stringify('ORCHIDAA"efghijklmnop').slice(1, -1), "--help"]).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_A_REVIEW_API_KEY;
      delete process.env.OMEGA_B_REVIEW_API_KEY;
      process.exitCode = undefined;
    }
    expect(out).not.toBe("");
    expect(out).not.toContain("ORCHIDAA");
    expect(out).not.toContain("efghijkl");
  });
});

// fw107b r26 (r25 head review): the bin's error message, with a store that cannot be read whole (its candidate runs are
// masked, as at the output boundary), and with a complete escaped spelling that holds another credential (the stream
// masker reads the original message before core's redactor can split it).
describe("r26: the bin's error message, an unreadable store and an escaped overlap", () => {
  async function thrown(args: readonly string[]): Promise<string> {
    const saved = [process.stdout.write, process.stderr.write] as const;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await cliMain.runMain([...args]);
      return "";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      process.exitCode = undefined;
    }
  }

  it("R25-HEAD-BIN-ERROR-DROPS-UNREADABLE-STORE-FALLBACK: the 513th saved key (the store not read whole) typed as a command is masked", async () => {
    const credentials: Record<string, unknown> = {};
    for (let index = 0; index < 512; index += 1) credentials[`vendor${index}`] = { vendor: `vendor${index}`, authMode: "apiKey", secret: `saved-value-${String(index).padStart(6, "0")}-filler` };
    credentials.last = { vendor: "last", authMode: "apiKey", secret: "R7vK2nQ9sT4mX8pL" };
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials }), { mode: 0o600 });
    const message = await thrown(["R7vK2nQ9sT4mX8pL"]);
    expect(message).toContain("Unknown command");
    expect(message).not.toContain("R7vK2nQ9sT4mX8pL");
  });

  it("R25-HEAD-BIN-ERROR-DROPS-UNREADABLE-STORE-FALLBACK: a store over 1 MiB, an unprefixed saved key typed as a command, is masked", async () => {
    const key = "abcdef0123456789abcdef0123456789";
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: key } }, padding: "x".repeat(1_100_000) }), { mode: 0o600 });
    const message = await thrown([key]);
    expect(message).toContain("Unknown command");
    expect(message).not.toContain(key);
  });

  it("R25-HEAD-BIN-CORE-PREPASS-EXPOSES-PROTECTED-PREFIX: a complete escaped spelling holding another credential leaves no prefix", async () => {
    process.env.OMEGA_A_REVIEW_API_KEY = "efghijkl";
    process.env.OMEGA_B_REVIEW_API_KEY = 'ORCHIDAA"efghijklmnop';
    try {
      const message = await thrown([JSON.stringify('ORCHIDAA"efghijklmnop').slice(1, -1)]);
      expect(message).toContain("Unknown command");
      expect(message).not.toContain("ORCHIDAA");
      expect(message).not.toContain("efghijkl");
    } finally {
      delete process.env.OMEGA_A_REVIEW_API_KEY;
      delete process.env.OMEGA_B_REVIEW_API_KEY;
    }
  });
});

// fw107b r25 (review R25-BIN-ERROR-BYPASSES-PROTECTED-SPELLINGS): the message the bin prints for a failed command, which
// it writes with the writer it had before masking, is masked as the output boundary masks: passphrase-named environment
// values too, and every output spelling (JSON-escaped, percent-encoded), not only the raw value.
describe("r25: the bin's error message holds no protected spelling", () => {
  const cases: readonly (readonly [string, string, string])[] = [
    ["OMEGA_REVIEW_PASSPHRASE", "orchidfox-review", "orchidfox-review"],
    ["OMEGA_REVIEW_API_KEY", 'ab"cdefgh-review', JSON.stringify('ab"cdefgh-review').slice(1, -1)],
    ["OMEGA_REVIEW_TOKEN", "alphabet soup review", encodeURIComponent("alphabet soup review")]
  ];
  for (const [name, value, typed] of cases) {
    it(`${name}: an unknown command typed as its ${typed === value ? "raw" : "escaped"} spelling is masked in the thrown message`, async () => {
      process.env[name] = value;
      const saved = [process.stdout.write, process.stderr.write] as const;
      process.stdout.write = (() => true) as typeof process.stdout.write;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      let message = "";
      try {
        await cliMain.runMain([typed]);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      } finally {
        process.stdout.write = saved[0];
        process.stderr.write = saved[1];
        delete process.env[name];
        process.exitCode = undefined;
      }
      expect(message).toContain("Unknown command");
      expect(message).not.toContain(typed);
      expect(message).not.toContain(value);
    });
  }
});


// At the boundary:
// source-side printers mask boundary-strength first, a start glued
// to a marker is replaced on both streams, and the fixed notices reach the operator unaltered.
describe("r30 at the boundary: source-side printers, glued markers, notice transport", () => {
  for (const value of ["ORCHIDAA!sk-abcdefghijklmnopq", "ORCHIDAA/sk-abcdefghijklmnopqrstuv"]) {
    it(`first-run with an unknown command holding an env credential (${value.slice(8, 9)}): no start of it anywhere`, async () => {
      process.env.OMEGA_R30_REVIEW_API_KEY = value;
      const saved = [process.stdout.write, process.stderr.write] as const;
      let streams = "";
      process.stdout.write = ((chunk: unknown) => { streams += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown) => { streams += String(chunk); return true; }) as typeof process.stderr.write;
      let message = "";
      try {
        await cliMain.runMain(["first-run", value]);
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      } finally {
        process.stdout.write = saved[0];
        process.stderr.write = saved[1];
        delete process.env.OMEGA_R30_REVIEW_API_KEY;
        process.exitCode = undefined;
      }
      expect(message).toContain("Unknown first-run command");
      for (const text of [message, streams]) {
        expect(text).not.toContain("ORCHIDAA");
        expect(text).not.toContain(value);
      }
    });
  }

  it("a2a send --json against a synthetic agent: the input's credential start is not printed; the agent got it whole", async () => {
    const value = "ORCHIDAA/sk-abcdefghijklmnopqrstuv";
    const received: { method?: string; params?: { message?: { parts?: { text?: string }[] } } }[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: unknown; method?: string; params?: { message?: { parts?: { text?: string }[] } } };
        received.push(rpc);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { kind: "message", messageId: "m-1", role: "agent", parts: [{ kind: "text", text: "done" }] } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/a2a`;
    process.env.OMEGA_R30_REVIEW_API_KEY = value;
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await cliMain.runMain(["a2a", "send", "--endpoint", endpoint, "--input", value, "--json"]);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_R30_REVIEW_API_KEY;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try {
      expect(received.some((rpc) => rpc.method === "message/send" && rpc.params?.message?.parts?.some((part) => part.text === value))).toBe(true);
      for (const text of [out, err]) {
        expect(text).not.toContain("ORCHIDAA");
        expect(text).not.toContain(value);
      }
      expect(() => JSON.parse(out)).not.toThrow();
      expect(process.exitCode ?? 0).toBe(0);
    } finally {
      process.exitCode = undefined;
    }
  });

  it("a start glued to a marker on standard error and standard output is replaced (both streams)", async () => {
    process.env.OMEGA_R30_REVIEW_API_KEY = "ORCHIDAA/sk-abcdefghijklmnopqrstuv";
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!(["status"], async () => {
        process.stdout.write("token ORCHIDAA/[redacted] set\n");
        process.stderr.write("warning: ORCHIDAA/[REDACTED:SENSITIVE_ENV]\n");
      });
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_R30_REVIEW_API_KEY;
    }
    expect(out).toBe("token [redacted][redacted] set\n");
    expect(err).toBe("warning: [redacted][REDACTED:SENSITIVE_ENV]\n");
    expect(process.exitCode).toBeUndefined();
  });

  it("an env credential whose spellings exceed the cap: N2 reaches standard error unaltered, once; exit code 1", async () => {
    const n2 = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["too-large"] ?? "<missing N2>";
    expect(n2).toContain("exceeded their size limit");
    process.env.OMEGA_R30_REVIEW_API_KEY = '"'.repeat(120_000);
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await cliMain.runMain(["--version"]).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_R30_REVIEW_API_KEY;
    }
    try {
      expect(err.split(n2).length - 1).toBe(1);
      expect(out).not.toContain('""""');
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
    }
  });
});

// fw107b r32 (author review of r30's a2a change): the JSON walker that masks known values before a2a's renderer sees
// values as JSON.stringify does, so a Date or URL is not flattened to {} (core's renderer applies toJSON the same way).
describe("r32: maskKnownSecretValuesInJson keeps values with their own JSON form", () => {
  it("a Date, a URL and nested toJSON values print as before; a credential inside them is still masked", () => {
    const mask = (environmentNames as unknown as { readonly maskKnownSecretValuesInJson?: <T>(value: T) => T }).maskKnownSecretValuesInJson;
    expect(typeof mask).toBe("function");
    process.env.OMEGA_R32_REVIEW_API_KEY = "ORCHIDAA/sk-abcdefghijklmnopqrstuv";
    try {
      const value = { at: new Date(0), card: new URL("http://127.0.0.1:1/.well-known/agent-card.json"), list: [new Date(86_400_000), { own: { toJSON: () => "ORCHIDAA/sk-abcdefghijklmnopqrstuv" } }], text: "plain" };
      const printed = JSON.stringify(mask!(value));
      expect(printed).toContain('"at":"1970-01-01T00:00:00.000Z"');
      expect(printed).toContain('"card":"http://127.0.0.1:1/.well-known/agent-card.json"');
      expect(printed).toContain('"1970-01-02T00:00:00.000Z"');
      expect(printed).toContain('"text":"plain"');
      expect(printed).not.toContain("ORCHIDAA");
    } finally {
      delete process.env.OMEGA_R32_REVIEW_API_KEY;
    }
  });
});

// fw107b r32 (review R31-SEC-A2A-KEY-PREPASS / R31-OPS-A2A-KEY-PREPASS): a2a's known-value prepass keeps JSON keys, so
// core still judges the original field names, and a key that holds a credential value fails closed at the --json
// boundary (N3, exit 1) instead of being renamed; the trace file refuses such a key.
describe("r32 at the boundary: a2a JSON keys are kept for the field rules and fail closed on a collision", () => {
  async function a2aJson(envValue: string, metadata: Record<string, unknown>): Promise<{ out: string; err: string; code: number | string | undefined }> {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: unknown };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { kind: "message", messageId: "m-1", role: "agent", parts: [{ kind: "text", text: "done" }], metadata } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const endpoint = `http://127.0.0.1:${(server.address() as { port: number }).port}/a2a`;
    process.env.OMEGA_R32_REVIEW_API_KEY = envValue;
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await cliMain.runMain(["a2a", "send", "--endpoint", endpoint, "--input", "hello", "--json"]).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_R32_REVIEW_API_KEY;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    const code = process.exitCode ?? undefined;
    process.exitCode = undefined;
    return { out, err, code };
  }
  const n3 = (): string => (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>";

  it("a credential value equal to a sensitive field name: the remote secret under it is never printed; N3, exit 1", async () => {
    const { out, err, code } = await a2aJson("credentials", { credentials: "Zq7vRemoteOpaque5841" });
    expect(out).not.toContain("Zq7vRemoteOpaque5841");
    expect(out).not.toContain('"credentials"');
    expect(err.split(n3()).length - 1).toBe(1);
    expect(code).toBe(1);
  });

  it("a credential value equal to a top-level key of the document: N3, exit 1, not a renamed key", async () => {
    const { out, err, code } = await a2aJson("responses", {});
    expect(out).not.toContain('"responses"');
    expect(out).not.toContain('"[redacted]":');
    expect(err.split(n3()).length - 1).toBe(1);
    expect(code).toBe(1);
  });

  it("with no collision, a sensitive field's remote value is fingerprinted as before", async () => {
    const { out, code } = await a2aJson("ORCHIDAA/sk-abcdefghijklmnopqrstuv", { credentials: "Zq7vRemoteOpaque5841" });
    expect(out).not.toContain("Zq7vRemoteOpaque5841");
    expect(out).toMatch(/\[redacted:sha256:[0-9a-f]{12}\]/);
    expect(() => JSON.parse(out)).not.toThrow();
    expect(code ?? 0).toBe(0);
  });

  it("maskKnownSecretValuesInJson: keys are masked by default, kept with 'keep', refused with 'refuse'", () => {
    const mask = (environmentNames as unknown as { readonly maskKnownSecretValuesInJson?: <T>(value: T, keys?: string) => T }).maskKnownSecretValuesInJson;
    process.env.OMEGA_R32_REVIEW_API_KEY = "ORCHIDAA/sk-abcdefghijklmnopqrstuv";
    try {
      const value = { "ORCHIDAA/sk-abcdefghijklmnopqrstuv": "x", plain: "ORCHIDAA/sk-abcdefghijklmnopqrstuv" };
      expect(JSON.stringify(mask!(value))).not.toContain("ORCHIDAA");
      const kept = JSON.stringify(mask!(value, "keep"));
      expect(kept).toContain('"ORCHIDAA/sk-abcdefghijklmnopqrstuv":"x"');
      expect(kept).toContain('"plain":"[redacted]"');
      expect(() => mask!(value, "refuse")).toThrow(/a JSON key in this output may contain a saved key or credential value, or could not be checked for one/);
      expect(JSON.stringify(mask!({ plain: "ORCHIDAA/sk-abcdefghijklmnopqrstuv" }, "refuse"))).toBe('{"plain":"[redacted]"}');
    } finally {
      delete process.env.OMEGA_R32_REVIEW_API_KEY;
    }
  });
});

// fw107b r32 pre-commit review (R32-*-CUT-HELPER-INTRODUCES-NONCANDIDATE-COLD-STORE-READS, R32-OPS-SOURCE-CUT-MASKING-
// SUPPRESSES-UNREADABLE-STORE-NOTICE): the cut helper reads the saved keys only for a candidate run, and an unusable
// store it reads gives the run's fixed notice once.
describe("r32 at the boundary: the display-cut helper's store reads and notice", () => {
  const cutMasked = (environmentNames as unknown as { readonly cutMasked?: (text: string, max: number) => string }).cutMasked;

  it("ordinary words, dates and short hashes cut for display read no store; a candidate run reads it and masks a saved key's start", () => {
    expect(typeof cutMasked).toBe("function");
    expect(cutMasked!("abcdefghijklmnop rest", 8)).toBe("abcdefgh");
    expect(cutMasked!("2026-11-02T08:21:00Z", 10)).toBe("2026-11-02");
    expect(cutMasked!("0123456789abcdef0123", 12)).toBe("0123456789ab");
    expect(touches()).toBe(0);
    const out = cutMasked!(`id ${KEY} and more`, 23);
    expect(touches()).toBeGreaterThan(0);
    expect(out).not.toContain(KEY.slice(0, 4));
  });

  it("an unusable connect.json read by the helper gives the fixed notice once, even when masking leaves no candidate", async () => {
    await writeFile(store(), "{ not json", { mode: 0o600 });
    const display = (await import("./display-cut.js")) as { readonly cutForDisplay: (text: string, max: number) => string };
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(`${display.cutForDisplay("Ab1cDef2Gh3iJk4Ltail", 16)}\n`); });
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    expect(out).toBe("[redacted]\n");
    expect(err.split("connect.json could not be used").length - 1).toBe(1);
  });
});

// fw107b r32 pre-commit 2 (R32S2-OPS-SOURCE-CUT-CONSUMES-THE-BOUNDARY-WARMING-TRIGGER, R32S2-*-CAP-...): the helper reads
// the saved keys through the boundary's own read, so a later saved key with no candidate run is masked as before; a
// capture cut at its cap is masked as cut, also at an exact fill and after a lone surrogate.
describe("r32 at the boundary: the helper shares the boundary's read; capped captures", () => {
  it("a preview cut through one saved key warms the boundary for another saved key that is all letters", async () => {
    const letters = "ORCHIDAAalphabeticonlysecret";
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY }, other: { vendor: "openai", authMode: "apiKey", secret: letters } } }), { mode: 0o600 });
    const display = (await import("./display-cut.js")) as { readonly cutForDisplay: (text: string, max: number) => string };
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!([], async () => {
        process.stdout.write(`${display.cutForDisplay(`${KEY} rest`, 16)}\n`);
        process.stdout.write(`${letters}\n`);
      });
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    expect(out).not.toContain(KEY.slice(0, 4));
    expect(out).not.toContain(letters);
    expect(out).not.toContain("ORCHIDAA");
  });

  it("maskCapturedCut: a capture filled exactly to its cap, or ending in a lone surrogate, keeps no registered start", () => {
    const maskCapturedCut = (environmentNames as unknown as { readonly maskCapturedCut?: (text: string) => string }).maskCapturedCut;
    expect(typeof maskCapturedCut).toBe("function");
    process.env.OMEGA_R32_REVIEW_API_KEY = `ORCHIDAA\u{1F600}${"Kq7".repeat(40)}`;
    try {
      expect(maskCapturedCut!(`${"x".repeat(19_992)}ORCHIDAA`)).not.toContain("ORCH");
      expect(maskCapturedCut!(`${"x".repeat(100)}ORCHIDAA\uD83D`)).not.toContain("ORCH");
      expect(maskCapturedCut!("ordinary capture\n")).toBe("ordinary capture\n");
    } finally {
      delete process.env.OMEGA_R32_REVIEW_API_KEY;
    }
  });
});

// fw107b r32 pre-commit 3 (R32S3-*-NONCANDIDATE-CUT-IGNORES-ALREADY-LOADED-SAVED-KEYS, R32S3-OPS-A2A-KEEP-CAN-PRINT-A-SAVED-KEY-
// FROM-A-COLD-BOUNDARY): once the boundary has the saved keys, a cut with no candidate run is masked with them (no read);
// a2a's key-keeping prepass reads through the boundary, so a saved key kept as a JSON key fails closed (N3).
describe("r32 at the boundary: loaded keys reach every cut; a2a keys meet a warm boundary", () => {
  const letters = "ORCHIDAAalphabeticonlysecret";
  const twoKeys = async (): Promise<void> => {
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY }, other: { vendor: "openai", authMode: "apiKey", secret: letters } } }), { mode: 0o600 });
  };

  it("a short cut of an all-letter saved key after the boundary warmed keeps none of its start (bare and inside JSON)", async () => {
    await twoKeys();
    const display = (await import("./display-cut.js")) as { readonly cutForDisplay: (text: string, max: number) => string };
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await api.withTypedEchoMaskedOnOutput!([], async () => {
        process.stdout.write(`${display.cutForDisplay(`${KEY} rest`, 16)}\n`);
        process.stdout.write(`id ${display.cutForDisplay(letters, 8)}\n`);
        process.stderr.write(`${JSON.stringify({ preview: display.cutForDisplay(letters, 8) })}\n`);
      });
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    expect(out).not.toContain("ORCHIDAA");
    expect(err).not.toContain("ORCHIDAA");
  });

  it("a2a auth-profile --json with a saved key as a security-scheme key in a local card: N3 and exit 1, the key never printed", async () => {
    await twoKeys();
    const card = path.join(home, "card.json");
    await writeFile(card, JSON.stringify({ name: "demo", url: "http://agent/", securitySchemes: { [letters]: { type: "apiKey", in: "header", name: "X-Key" } }, security: [{}, { [letters]: [] }] }));
    const n3 = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>";
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await cliMain.runMain(["a2a", "auth-profile", "--card-file", card, "--json"]).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    const code = process.exitCode ?? undefined;
    process.exitCode = undefined;
    expect(out).not.toContain(letters);
    expect(out).not.toContain("ORCHIDAA");
    expect(err.split(n3).length - 1).toBe(1);
    expect(code).toBe(1);
  });
});

// fw107b r32 pre-commit 4 (R32S4-OPS-NESTED-BOUNDARY-RESTORE-DISCONNECTS-OUTER-READER): a nested boundary that ends (or
// throws) puts back the outer one's shared read, so a later helper cut still warms the outer boundary.
describe("r32 at the boundary: a nested boundary restores the outer shared read", () => {
  it("after an inner boundary ends or throws, a preview cut through one saved key still warms the outer boundary for an all-letter one", async () => {
    const letters = "ORCHIDAAalphabeticonlysecret";
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY }, other: { vendor: "openai", authMode: "apiKey", secret: letters } } }), { mode: 0o600 });
    const display = (await import("./display-cut.js")) as { readonly cutForDisplay: (text: string, max: number) => string };
    for (const inner of [async () => undefined, async () => { throw new Error("inner failed"); }]) {
      const saved = [process.stdout.write, process.stderr.write] as const;
      let out = "";
      process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = (() => true) as typeof process.stderr.write;
      try {
        await api.withTypedEchoMaskedOnOutput!([], async () => {
          await api.withTypedEchoMaskedOnOutput!([], inner).catch(() => undefined);
          process.stdout.write(`${display.cutForDisplay(`${KEY} rest`, 16)}\n`);
          process.stdout.write(`${letters}\n`);
        });
      } finally {
        process.stdout.write = saved[0];
        process.stderr.write = saved[1];
      }
      expect(out).not.toContain(letters);
      expect(out).not.toContain(KEY.slice(0, 4));
    }
  });
});

// fw107b r32 pre-commit 5 (R32S5-*-NESTED-*, R32S5-*-WARM-CUT-*-STORE-REPLACEMENT/ROTATION): nested boundaries share one
// read; a short cut after the store was replaced masks with the current keys.
describe("r32 at the boundary: one read across nested boundaries; a warm cut after a store rotation", () => {
  const letters = "ORCHIDAAalphabeticonlysecret";
  const capture = async (run: () => Promise<void>): Promise<{ out: string; err: string }> => {
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await run();
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out, err };
  };
  const twoKeys = async (): Promise<void> => {
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY }, other: { vendor: "openai", authMode: "apiKey", secret: letters } } }), { mode: 0o600 });
  };
  const display = async (): Promise<{ readonly cutForDisplay: (text: string, max: number) => string }> => (await import("./display-cut.js")) as { readonly cutForDisplay: (text: string, max: number) => string };

  it("a read inside a nested boundary warms the outer one (also when the inner one throws after reading)", async () => {
    await twoKeys();
    const { cutForDisplay } = await display();
    for (const fail of [false, true]) {
      const { out } = await capture(() => api.withTypedEchoMaskedOnOutput!([], async () => {
        await api.withTypedEchoMaskedOnOutput!([], async () => {
          process.stdout.write(`${cutForDisplay(KEY, 16)}\n`);
          if (fail) throw new Error("inner failed");
        }).catch(() => undefined);
        process.stdout.write(`${letters}\n`);
        process.stderr.write(`${letters}\n`);
      }));
      expect(out).not.toContain(letters);
    }
  });

  it("the outer loaded set reaches a short cut made while an inner boundary is active", async () => {
    await twoKeys();
    const { cutForDisplay } = await display();
    const { out } = await capture(() => api.withTypedEchoMaskedOnOutput!([], async () => {
      process.stdout.write(`${cutForDisplay(`${KEY} rest`, 16)}\n`);
      await api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(`id ${cutForDisplay(letters, 8)}\n`); });
    }));
    expect(out).not.toContain("ORCHIDAA");
  });

  it("after connect.json is replaced, a short cut of the new key masks with the current set", async () => {
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY } } }), { mode: 0o600 });
    const { cutForDisplay } = await display();
    const { out } = await capture(() => api.withTypedEchoMaskedOnOutput!([], async () => {
      process.stdout.write(`${cutForDisplay(`${KEY} rest`, 16)}\n`);
      const next = path.join(home, "connect.next.json");
      await writeFile(next, JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY }, other: { vendor: "openai", authMode: "apiKey", secret: letters } } }), { mode: 0o600 });
      await rename(next, store());
      process.stdout.write(`id ${cutForDisplay(letters, 8)}\n`);
    }));
    expect(out).not.toContain("ORCHIDAA");
  });
});

// fw107b r32 pre-commit 6 (R32S6-OPS-NESTED-BOUNDARY-LEAVES-NOTICES-ROUTED-THROUGH-OUTER-MASKER): a nested boundary keeps
// the outermost raw notice writer, so a fixed notice is never masked by the outer masker, and is said once.
describe("r32 round 6: a nested boundary keeps the raw notice writer", () => {
  it("an empty (or throwing) inner boundary, then an outer --json key collision: the exact N3 once, exit 1", async () => {
    const n3 = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>";
    for (const inner of [async () => undefined, async () => { throw new Error("inner failed"); }]) {
      process.env.OMEGA_REVIEW_API_KEY = "credential";
      const saved = [process.stdout.write, process.stderr.write] as const;
      let out = "";
      let err = "";
      process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
      try {
        await api.withTypedEchoMaskedOnOutput!(["a2a", "--json"], async () => {
          await api.withTypedEchoMaskedOnOutput!([], inner).catch(() => undefined);
          process.stdout.write('{"credential":"x"}\n');
        });
      } finally {
        process.stdout.write = saved[0];
        process.stderr.write = saved[1];
        delete process.env.OMEGA_REVIEW_API_KEY;
      }
      const code = process.exitCode ?? undefined;
      process.exitCode = undefined;
      expect(out).not.toContain('"credential"');
      expect(err.split(n3).length - 1).toBe(1);
      expect(code).toBe(1);
    }
  });
});

// fw107b r32 pre-commit 7 (R32S7-SEC-STDERR-POSTPASS-INSERTS-A-MARKER-AFTER-THE-FINAL-STREAM-CHECK): core's shape redactor
// runs on standard error after the stream masker; a [redacted] it inserts is a marker head, so a registered start it
// would leave right before one is replaced (through both wrappers, in runMain's order).
describe("r32 round 7: core's shapes on standard error never leave a registered start before their marker", () => {
  const withStderrMask = (cliMain as unknown as { readonly withSecretsMaskedOnStderr: <T>(run: () => Promise<T>) => Promise<T> }).withSecretsMaskedOnStderr;
  const value = "ORCHIDAA/longalphabeticsecret";
  const startBeforeMarker = (text: string, protectedValue: string): boolean => {
    for (let length = 4; length < protectedValue.length; length += 1) if (text.includes(`${protectedValue.slice(0, length)}[redacted`)) return true;
    return false;
  };
  const captureErr = async (run: () => Promise<void>): Promise<string> => {
    const saved = [process.stdout.write, process.stderr.write] as const;
    let err = "";
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await run();
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return err;
  };
  const line = "ORCHIDAA/sk-abcdefghijklmnopqrstuv\n";
  for (const pieces of [[line], ["ORCHIDAA/", line.slice(9)], ["ORCH", line.slice(4)], [...line]]) {
    it(`an environment value's start before an sk- token (${pieces.length} write(s))`, async () => {
      process.env.OMEGA_REVIEW_API_KEY = value;
      try {
        const err = await captureErr(() => withStderrMask(() => api.withTypedEchoMaskedOnOutput!([], async () => { for (const piece of pieces) process.stderr.write(piece); })));
        expect(startBeforeMarker(err, value)).toBe(false);
        expect(err).not.toContain(value);
      } finally {
        delete process.env.OMEGA_REVIEW_API_KEY;
      }
    });
  }
  it("a saved key the boundary already loaded: its start before core's marker is replaced too", async () => {
    const saved = "ORCHIDAA/savedalphabetickey";
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY }, other: { vendor: "openai", authMode: "apiKey", secret: saved } } }), { mode: 0o600 });
    const err = await captureErr(() => withStderrMask(() => api.withTypedEchoMaskedOnOutput!([], async () => {
      process.stderr.write("id a1b2c3d4e5f6g7h8i9j0\n");
      process.stderr.write(line);
    })));
    expect(startBeforeMarker(err, saved)).toBe(false);
  });
});

// fw107b r32 pre-commit 7 (R32S7-OPS-A2A-NUMERIC-TRACE-VALUES-BYPASS-KNOWN-VALUE-PROTECTION): a JSON number whose text is a
// credential value is the quoted placeholder where values are masked or keys refused (the trace file), never bare.
describe("r32 round 7: a credential value as a JSON number", () => {
  it("maskKnownSecretValuesInJson: the quoted placeholder in mask and refuse modes; left to the JSON boundary in keep mode", () => {
    process.env.OMEGA_REVIEW_API_KEY = "48271639";
    try {
      const mask = (environmentNames as unknown as { readonly maskKnownSecretValuesInJson: <T>(value: T, keys?: "mask" | "keep" | "refuse") => T }).maskKnownSecretValuesInJson;
      expect(mask({ sequence: 48271639, list: [1, 48271639] }, "refuse")).toEqual({ sequence: "[redacted]", list: [1, "[redacted]"] });
      expect(mask({ sequence: 48271639 }, "mask")).toEqual({ sequence: "[redacted]" });
      expect(mask({ sequence: 48271639 }, "keep")).toEqual({ sequence: 48271639 });
      expect(mask({ other: 12345 }, "refuse")).toEqual({ other: 12345 });
    } finally {
      delete process.env.OMEGA_REVIEW_API_KEY;
    }
  });
  it("a2a send --trace-out --json with the value as a metadata number: neither the trace file nor standard output holds it", async () => {
    process.env.OMEGA_REVIEW_API_KEY = "48271639";
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: string | number; params: { message: Record<string, unknown> } };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { kind: "task", id: "task_numeric", status: { state: "completed" }, history: [rpc.params.message, { messageId: "reply", role: "agent", parts: [{ kind: "text", text: "ok" }] }] } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const traceOut = path.join(home, "trace.json");
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await api.runMain(["a2a", "send", "--endpoint", `http://127.0.0.1:${port}/a2a`, "--input", "hello", "--metadata-json", '{"sequence":48271639}', "--trace-out", traceOut, "--json"]).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      server.close();
      delete process.env.OMEGA_REVIEW_API_KEY;
    }
    const { readFile } = await import("node:fs/promises");
    const trace = await readFile(traceOut, "utf8");
    expect(trace).toContain("task_numeric");
    expect(trace).not.toContain("48271639");
    expect(out).not.toContain("48271639");
  });
});

// fw107b r32 pre-commit 8 (R32S8-SEC-A2A-TRACE-LACKS-FINAL-RENDERED-OUTPUT-PROTECTION, R32S8-OPS-A2A-TRACE-SHAPE-PASS-*): the
// saved trace is masked last, over the exact serialized text; (R32S8-*-SHAPE-POSTPASS-*-REFRESHES-THE-CONNECT-STORE) a no-read
// path's shape postpass reads nothing.
describe("r32 round 8: the a2a trace file is masked last; no-read stays no-read", () => {
  const agent = async (): Promise<{ readonly port: number; readonly close: () => void }> => {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += String(chunk); });
      request.on("end", () => {
        const rpc = JSON.parse(body) as { id: string | number; params: { message: Record<string, unknown> } };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { kind: "task", id: "task_trace_final", status: { state: "completed" }, history: [rpc.params.message, { messageId: "reply", role: "agent", parts: [{ kind: "text", text: "ok" }] }] } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { port: (server.address() as { port: number }).port, close: () => server.close() };
  };
  const send = async (metadata: string, traceOut: string): Promise<string> => {
    const { port, close } = await agent();
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await api.runMain(["a2a", "send", "--endpoint", `http://127.0.0.1:${port}/a2a`, "--input", "hello", "--metadata-json", metadata, "--trace-out", traceOut, "--json"]).catch(() => undefined);
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      close();
    }
    return out;
  };
  it("a registered start before core's fingerprint marker never reaches the trace file", async () => {
    process.env.OMEGA_REVIEW_API_KEY = "ORCHIDAA/longalphabeticsecret";
    const traceOut = path.join(home, "trace-start.json");
    try {
      const out = await send('{"note":"ORCHIDAA/sk-abcdefghijklmnopqrstuv"}', traceOut);
      expect(out).not.toContain("ORCHIDAA");
    } finally {
      delete process.env.OMEGA_REVIEW_API_KEY;
    }
    const { readFile } = await import("node:fs/promises");
    const trace = await readFile(traceOut, "utf8");
    expect(trace).toContain("task_trace_final");
    expect(trace).not.toContain("ORCHIDAA");
    expect(() => JSON.parse(trace)).not.toThrow();
  });
  it("a spelling joined across serialized key and value syntax: the trace is refused, nothing written", async () => {
    process.env.OMEGA_REVIEW_API_KEY = '"sequence": 48271639';
    const traceOut = path.join(home, "trace-span.json");
    try {
      await send('{"sequence":48271639}', traceOut);
    } finally {
      delete process.env.OMEGA_REVIEW_API_KEY;
    }
    const { access } = await import("node:fs/promises");
    await expect(access(traceOut)).rejects.toThrow();
  });
  it("a no-read refusal whose shapes change, with a warm boundary and a replaced connect.json, reads no file", async () => {
    const saved = [process.stdout.write, process.stderr.write] as const;
    process.stdout.write = (() => true) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    let touched = -1;
    try {
      await api.withTypedEchoMaskedOnOutput!([], async () => {
        process.stdout.write(`${KEY}\n`);
        const next = path.join(home, "connect.next.json");
        await writeFile(next, JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY }, other: { vendor: "openai", authMode: "apiKey", secret: "ORCHIDAAalphabeticonlysecret" } } }), { mode: 0o600 });
        await rename(next, store());
        const before = touches();
        const names = environmentNames as unknown as { readonly noReadRefusal: <T extends object>(error: T) => T; readonly maskPrintedError: (error: unknown, text: string) => string };
        const error = names.noReadRefusal(new Error("no memory store at /tmp/sk-abcdefghijklmnopqrstuv; nothing was read."));
        names.maskPrintedError(error, (error as Error).message);
        touched = touches() - before;
      });
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    expect(touched).toBe(0);
  });
});

// fw107b r32 pre-commit 10 (R32S10-SEC-FINAL-ANSWER-TRIM-RELEASES-A-REGISTERED-START): the society run's final answer is
// masked whole before it is trimmed, so a registered value ending in whitespace never leaves its start.
describe("r32 round 10: the society answer is masked before trimEnd", () => {
  it("a credential-named value ending in a tab, as the whole final answer, through the output boundary", async () => {
    process.env.OMEGA_REVIEW_PASSPHRASE = "ORCHIDAA\t";
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      const { formatSocietyRun } = (await import("./society-run-command.js")) as unknown as { readonly formatSocietyRun: (report: unknown) => string };
      const report = { route: "fixed", goal: "g", model: "m", members: [], roles: [], usage: { inputTokens: 1, outputTokens: 1 }, terminatedBy: undefined, result: "Answer: ORCHIDAA\t" };
      await api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(formatSocietyRun(report)); });
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
      delete process.env.OMEGA_REVIEW_PASSPHRASE;
    }
    expect(out).toContain("Result:");
    expect(out).not.toContain("ORCHIDAA");
  });
});

// fw107b r32 pre-commit 11 (R32S11-SEC-PLAN-NORMALIZATION-RELEASES-A-REGISTERED-START): a chat plan field holding a registered
// spelling is kept whole, so the boundary masks it in the card and in --json output; (R32S11-OPS-NESTED-TEXT-BOUNDARY-BYPASSES-
// OUTER-JSON-CONTRACT) a nested text-mode boundary inside a --json boundary masks stdout as JSON.
describe("r32 round 11: plan normalization and nested JSON contracts", () => {
  const capture = async (run: () => Promise<void>): Promise<{ out: string; err: string }> => {
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await run();
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out, err };
  };
  it("a plan step whose title is a credential ending in a tab: neither the card nor the JSON plan prints its start", async () => {
    process.env.OMEGA_REVIEW_PASSPHRASE = "ORCHIDAA\t";
    try {
      const plan = (await import("./chat-plan.js")) as unknown as { readonly parseChatPlan: (text: string, goal: string) => unknown; readonly renderChatPlanCard: (plan: unknown) => string };
      const parsed = plan.parseChatPlan(JSON.stringify({ steps: [{ title: "ORCHIDAA\t", risk: "low", reversible: true }], summary: "ORCHIDAA\t" }), "ordinary goal");
      const card = await capture(() => api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(plan.renderChatPlanCard(parsed)); }));
      expect(card.out).toContain("plan ·");
      expect(card.out).not.toContain("ORCHIDAA");
      const json = await capture(() => api.withTypedEchoMaskedOnOutput!(["chat", "--json"], async () => { process.stdout.write(`${JSON.stringify(parsed)}\n`); }));
      expect(json.out).not.toContain("ORCHIDAA");
    } finally {
      delete process.env.OMEGA_REVIEW_PASSPHRASE;
      process.exitCode = undefined;
    }
  });
  it("outer --json, inner text-mode scope: a protected number stays valid JSON; a protected key fails closed (N3, exit 1)", async () => {
    const n3 = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>";
    process.env.OMEGA_REVIEW_API_KEY = "48271639";
    try {
      const numeric = await capture(() => api.withTypedEchoMaskedOnOutput!(["a2a", "--json"], async () => {
        await api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write('{"n":48271639}\n'); });
      }));
      expect(numeric.out).not.toContain("48271639");
      if (process.exitCode !== 1) expect(() => JSON.parse(numeric.out)).not.toThrow();
    } finally {
      delete process.env.OMEGA_REVIEW_API_KEY;
      process.exitCode = undefined;
    }
    process.env.OMEGA_REVIEW_API_KEY = "credential";
    try {
      const keyed = await capture(() => api.withTypedEchoMaskedOnOutput!(["a2a", "--json"], async () => {
        await api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write('{"credential":"ok"}\n'); });
      }));
      const code = process.exitCode;
      expect(keyed.out).not.toContain('"[redacted]":');
      expect(keyed.out).not.toContain('"credential"');
      expect(keyed.err.split(n3).length - 1).toBe(1);
      expect(code).toBe(1);
    } finally {
      delete process.env.OMEGA_REVIEW_API_KEY;
      process.exitCode = undefined;
    }
  });
});

// fw107b r32 pre-commit 12 (R32S12-SEC-OS-NORMALIZATION-*, R32S12-OPS-PLUGIN-SPAWN-PREVIEW-TRIM-*, R32S12-OPS-ELASTIC-UNIT-
// TRIM-*): a credential holding whitespace is protected in the forms display normalization makes of it (trimmed, spaces,
// collapsed), whatever producer trims or normalizes it; (R32S12-SEC-NESTED-JSON-KEY-FRAGMENT-IS-RENAMED) a nested scope
// inside --json is a JSON fragment: a protected key written there fails closed, never renamed.
describe("r32 round 12: whitespace-normalized credentials; nested JSON fragments", () => {
  const capture = async (run: () => Promise<void>): Promise<{ out: string; err: string }> => {
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    let err = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
    try {
      await run();
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return { out, err };
  };
  const cases: readonly (readonly [string, string, string])[] = [
    ["trailing tab, trimmed (plugin spawn preview, elastic unit)", "ORCHIDAA\t", "  $ node ORCHIDAA\n"],
    ["leading space, trimmed", " ORCHIDAAbravo", "  unit: ORCHIDAAbravo\n"],
    ["internal tab made a space, then truncated (os inlineText)", `ORCHIDAA\t${"z".repeat(172)}`, `  id ORCHIDAA ${"z".repeat(148)}...\n`],
    ["internal newline collapsed", "ORCHIDAA\n\nsecondline", "  ORCHIDAA secondline\n"],
  ];
  for (const [name, value, printed] of cases) {
    it(name, async () => {
      process.env.OMEGA_REVIEW_PASSPHRASE = value;
      try {
        const { out } = await capture(() => api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(printed); }));
        expect(out).not.toContain("ORCHIDAA");
      } finally {
        delete process.env.OMEGA_REVIEW_PASSPHRASE;
      }
    });
  }
  it("a value without whitespace is unchanged: ordinary text sharing its pieces prints as before", async () => {
    process.env.OMEGA_REVIEW_PASSPHRASE = "correct horse battery staple";
    try {
      const { out } = await capture(() => api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write("a correct horse ran past the battery\n"); }));
      expect(out).toBe("a correct horse ran past the battery\n");
    } finally {
      delete process.env.OMEGA_REVIEW_PASSPHRASE;
    }
  });
  it("outer --json writes '{', a nested scope writes the protected key, the outer writes the value: N3 once and exit 1", async () => {
    const n3 = (cliMain as unknown as { readonly OUTPUT_MASK_FAILURE_NOTICES?: Readonly<Record<string, string>> }).OUTPUT_MASK_FAILURE_NOTICES?.["unparseable-json"] ?? "<missing N3>";
    process.env.OMEGA_REVIEW_API_KEY = "credential";
    try {
      const result = await capture(() => api.withTypedEchoMaskedOnOutput!(["a2a", "--json"], async () => {
        process.stdout.write("{");
        await api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write('"credential"'); });
        process.stdout.write(':"ok"}\n');
      }));
      const code = process.exitCode;
      expect(result.out).not.toContain('"[redacted]":');
      expect(result.out).not.toContain('"credential"');
      expect(result.err.split(n3).length - 1).toBe(1);
      expect(code).toBe(1);
    } finally {
      delete process.env.OMEGA_REVIEW_API_KEY;
      process.exitCode = undefined;
    }
  });
});

// fw107b r32 pre-commit 13 (R32S13-*-NORMALIZED-FORM-FLOOR / NORMALIZED-FORMS-DROP-SHORT-PROTECTED-STARTS; R32S13-*-OS-CR-
// DELETION / TERMINAL-SANITIZATION-DELETES-WHITESPACE): derived normalized forms are protected down to 4 bytes, and the
// terminal sanitizer's deletions (lone CR, escape sequences) are among the forms.
describe("r32 round 13: short normalized forms and sanitizer deletions", () => {
  const capture = async (run: () => Promise<void>): Promise<string> => {
    const saved = [process.stdout.write, process.stderr.write] as const;
    let out = "";
    process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await run();
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return out;
  };
  const cases: readonly (readonly [string, string, string, string])[] = [
    ["an 8-character credential trimmed to 7", "ORCHIDZ\t", "  node ORCHIDZ\n", "ORCHIDZ"],
    ["an 8-character credential trimmed to 6", "ORCHID\t\t", "  node ORCHID\n", "ORCHID"],
    ["a lone CR the sanitizer deletes, then truncated", `ORCHIDAA\r${"z".repeat(172)}`, `  id ORCHIDAA${"z".repeat(149)}...\n`, "ORCHIDAA"],
    ["an escape sequence the sanitizer deletes", "ORCHIDAA\u001b[31mzzzzzzzz", "  id ORCHIDAAzzzzzzzz\n", "ORCHIDAA"],
  ];
  for (const [name, value, printed, start] of cases) {
    it(name, async () => {
      process.env.OMEGA_REVIEW_PASSPHRASE = value;
      try {
        const out = await capture(() => api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(printed); }));
        expect(out).not.toContain(start);
      } finally {
        delete process.env.OMEGA_REVIEW_PASSPHRASE;
      }
    });
  }
});

describe("r32 round 14: byte floor for normalized forms; linear sanitizer; argv triggers stay encodings", () => {
  const TAB = "\t";
  const ESC = String.fromCharCode(0x1b);
  const names = environmentNames as unknown as { readonly sanitizedTerminalText?: (text: string) => string; readonly outputSpellingsOf: (value: string) => string[] };
  const captureBytes = async (run: () => Promise<void>): Promise<string> => {
    const saved = [process.stdout.write, process.stderr.write] as const;
    const chunks: Buffer[] = [];
    process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { chunks.push(Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk), "utf8")); const cb = rest.find((x) => typeof x === "function") as (() => void) | undefined; cb?.(); return true; }) as typeof process.stdout.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await run();
    } finally {
      process.stdout.write = saved[0];
      process.stderr.write = saved[1];
    }
    return Buffer.concat(chunks).toString("utf8");
  };
  // Originals of 8 UTF-16 units (admitted) whose trimmed forms have fewer than 4 units but 4 or more UTF-8 bytes.
  const cases: readonly (readonly [string, string, string])[] = [
    ["2 units, 4 bytes (the elastic fallback header)", `éé${TAB.repeat(6)}`, "éé"],
    ["3 units, 6 bytes (a code-worker errorName)", `ééé${TAB.repeat(5)}`, "ééé"],
  ];
  for (const [name, value, trimmed] of cases) {
    it(`${name}: no form is printed, raw, percent-encoded or split at every byte`, async () => {
      expect(names.outputSpellingsOf(value)).toEqual(expect.arrayContaining([trimmed, encodeURIComponent(trimmed)]));
      process.env.OMEGA_REVIEW_PASSPHRASE = value;
      try {
        for (const printed of [`[part 1 — ${trimmed}]\n`, `{ "errorName": "${trimmed}" }\n`, `GET /x?q=${encodeURIComponent(trimmed)}\n`]) {
          const out = await captureBytes(() => api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(printed); }));
          expect(out).not.toContain(trimmed);
          expect(out).not.toContain(encodeURIComponent(trimmed));
          const bytes = Buffer.from(printed, "utf8");
          for (let cut = 1; cut < bytes.length; cut += 1) {
            const split = await captureBytes(() => api.withTypedEchoMaskedOnOutput!([], async () => { process.stdout.write(bytes.subarray(0, cut)); process.stdout.write(bytes.subarray(cut)); }));
            expect(split).not.toContain(trimmed);
          }
        }
      } finally {
        delete process.env.OMEGA_REVIEW_PASSPHRASE;
      }
    });
  }
  it("an injected child printing the trimmed 4-byte form does not print it", async () => {
    const spawnWithMaskedOutput = (cliMain as unknown as { readonly spawnWithMaskedOutput?: (command: string, args: readonly string[], env?: Record<string, string>) => Promise<number> }).spawnWithMaskedOutput;
    const value = `éé${TAB.repeat(6)}`;
    const out = await captureBytes(async () => {
      await spawnWithMaskedOutput!(process.execPath, ["-e", "const v = process.env.OMEGA_REVIEW_API_KEY.trim(); process.stdout.write('result ' + v + '\\n' + encodeURIComponent(v) + '\\n');"], { OMEGA_REVIEW_API_KEY: value });
    });
    expect(out).toContain("result ");
    expect(out).not.toContain("éé");
    expect(out).not.toContain(encodeURIComponent("éé"));
  });

  it("sanitizedTerminalText equals the shared terminal sanitizer (seeded differential)", async () => {
    const { sanitizeExternalTerminalText } = await import("./chat/terminal-text-sanitizer.js");
    const linear = names.sanitizedTerminalText!;
    const alphabet = [0x1b, 0x5d, 0x50, 0x58, 0x5e, 0x5f, 0x5b, 0x5c, 0x07, 0x9c, 0x90, 0x98, 0x9d, 0x9e, 0x9f, 0x9b, 0x0d, 0x0a, 0x09, 0x30, 0x3b, 0x3f, 0x20, 0x2f, 0x40, 0x6d, 0x7e, 0x61, 0xe9, 0x202e, 0x01, 0x7f, 0xd800, 0x21].map((code) => String.fromCharCode(code));
    let seed = 12345;
    const next = (k: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
    for (let t = 0; t < 40000; t += 1) {
      let text = "";
      for (let i = next(28); i > 0; i -= 1) text += alphabet[next(alphabet.length)];
      expect(linear(text)).toBe(sanitizeExternalTerminalText(text));
    }
  });

  it("repeated unterminated OSC/DCS introducers are prepared in linear time (no quadratic prepass before the work meter)", () => {
    const linear = names.sanitizedTerminalText!;
    const big = `${(ESC + "]").repeat(500_000)}x`;
    let started = performance.now();
    expect(linear(big)).toBe("x");
    expect(performance.now() - started).toBeLessThan(2000);
    const value = `${(ESC + "P").repeat(100_000)}ORCHIDAA`; // the shared sanitizer's lazy search is quadratic here (about 10^10 steps)
    started = performance.now();
    expect(names.outputSpellingsOf(value)).toContain("ORCHIDAA");
    expect(performance.now() - started).toBeLessThan(5000);
  }, 120_000);

  it("a long argument whose normalized form is a short ordinary word is not a read trigger", async () => {
    await writeFile(store(), "{ not json", { mode: 0o600 }); // unreadable: a read would also print the unusable-store notice
    for (const [arg, printed] of [[`help${" ".repeat(12)}`, "help\n"], [`ping${TAB.repeat(12)}`, "ping ok\n"], [`ping${String.fromCharCode(7).repeat(12)}`, "ping ok\n"]] as const) {
      reads.paths.length = 0;
      reads.stats.length = 0;
      let err = "";
      let out = "";
      const saved = [process.stdout.write, process.stderr.write] as const;
      process.stdout.write = ((chunk: unknown) => { out += String(chunk); return true; }) as typeof process.stdout.write;
      process.stderr.write = ((chunk: unknown) => { err += String(chunk); return true; }) as typeof process.stderr.write;
      try {
        await api.withTypedEchoMaskedOnOutput!([arg], async () => { process.stdout.write(printed); });
      } finally {
        process.stdout.write = saved[0];
        process.stderr.write = saved[1];
      }
      expect(out).toBe(printed);
      expect(touches()).toBe(0);
      expect(err).toBe("");
    }
    // Positive control: a 16+ character run of the command line still reads.
    await writeFile(store(), JSON.stringify({ version: 1, tosAcknowledged: false, credentials: { groq: { vendor: "groq", authMode: "apiKey", secret: KEY } } }), { mode: 0o600 });
    reads.paths.length = 0;
    reads.stats.length = 0;
    await captureBytes(() => api.withTypedEchoMaskedOnOutput!([`abcdefghijklmnopqrst${" ".repeat(4)}`], async () => { process.stdout.write("abcdefghijklmnopqrst\n"); }));
    expect(touches()).toBeGreaterThan(0);
  });

  it("runMain help with a tab-padded extra operand reads the store no more than plain help (help aligns with spaces, never tabs)", async () => {
    reads.paths.length = 0;
    reads.stats.length = 0;
    await omega(["learn", "--help"]);
    const plain = touches();
    reads.paths.length = 0;
    reads.stats.length = 0;
    await omega(["learn", "--help", `learn${TAB.repeat(12)}`]); // its normalized form "learn" is in the help text; the operand itself is not
    expect(touches()).toBe(plain);
  });
});

describe("RL 1906: the r32 spelling forms use the regular-expression methods captured at load", () => {
  it("with RegExp.prototype test/exec/Symbol.replace replaced, normalized forms and the sanitized form are the same", () => {
    const names = environmentNames as unknown as { readonly sanitizedTerminalText: (text: string) => string; readonly outputSpellingsOf: (value: string) => string[] };
    const ESC = String.fromCharCode(0x1b);
    const values = [`ORCHIDAA${"\t".repeat(3)}`, `  ORCHIDAA  bravo  `, `ORCHIDAA\r\nzz${ESC}[31mzzzzzz`];
    const before = values.map((value) => [names.outputSpellingsOf(value), names.sanitizedTerminalText(value)] as const);
    const proto = RegExp.prototype as unknown as Record<PropertyKey, unknown>;
    const saved = { test: proto.test, exec: proto.exec, replace: proto[Symbol.replace] };
    let after: (readonly [string[], string])[] = [];
    proto.test = () => false;
    proto.exec = () => null;
    proto[Symbol.replace] = function replace(this: RegExp, value: string): string { return value; };
    try {
      after = values.map((value) => [names.outputSpellingsOf(value), names.sanitizedTerminalText(value)] as const);
    } finally {
      proto.test = saved.test;
      proto.exec = saved.exec;
      proto[Symbol.replace] = saved.replace;
    }
    expect(after).toEqual(before);
    expect(before[0]![0]).toContain("ORCHIDAA");
    expect(before[1]![0]).toContain("ORCHIDAA bravo");
    expect(before[2]![1]).toBe("ORCHIDAA\nzzzzzzzz");
  });
});
