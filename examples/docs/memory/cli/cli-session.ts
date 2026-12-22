/**
 * Plumbing for the `omega memory` docs examples; the pages show the transcripts it prints, not this
 * file.
 *
 * A session runs the BUILT CLI (`packages/cli/dist/index.js`) in a fresh temporary directory, so the
 * default store `.omega/memory.json` lands there and nothing touches the checkout. Every command sees
 * a minimal environment: no model credentials, no update check, no colour.
 *
 * The transcript replaces what changes between runs with stable placeholders, so CI can compare it
 * line by line: record, block, link and other ids become `mem_1`, `memblock_1`, ... in order of first
 * appearance, ISO times become `<time>`, and the date in the evidence contract's
 * `Current date (UTC): YYYY-MM-DD.` line becomes `<date>`. A later command can name an earlier id by its
 * placeholder (`{mem_1}`); the session substitutes the real id before it runs the command.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
export const OMEGA_CLI = path.join(REPO, "packages", "cli", "dist", "index.js");

/** Ids the memory CLI prints: a known prefix, then a UUID or a short hex fingerprint. */
const ID = /\b(mem[a-z]*|ctxv|opr)([_-])((?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})|[0-9a-f]{64}|[0-9a-f]{8,16})\b/g;
const TIME = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z\b/g;
const CONTRACT_DATE = /^(Current date \(UTC\): )\d{4}-\d{2}-\d{2}(\.)$/gm;
const SAFE_ARG = /^[A-Za-z0-9_@%+=:,./{}-]+$/;
const WIDTH = 88;

export interface CliRun {
  /** The arguments after `omega memory`, with placeholders resolved to real ids. */
  readonly args: readonly string[];
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunOptions {
  /** Run the command without adding it to the transcript (setup the page describes in prose). */
  readonly hidden?: boolean;
  /** Text piped to the command's stdin; the transcript shows it as `echo "..." |`. */
  readonly stdin?: string;
}

/** Quote one argument the way a reader would type it in a POSIX shell. */
export function shellQuote(arg: string): string {
  if (SAFE_ARG.test(arg)) return arg;
  if (!/["$`\\!]/.test(arg)) return `"${arg}"`;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Break a long command before its flags, with `\` continuations, so it reads without scrolling. */
export function wrapCommand(words: readonly string[], prefix = "$ "): string[] {
  // A flag and its value move together, so a line never ends between `--store` and its path.
  const units: string[] = [];
  for (const word of words) {
    const last = units.length - 1;
    if (last >= 0 && !word.startsWith("--") && units[last]!.startsWith("--") && !units[last]!.includes(" ")) {
      units[last] = `${units[last]} ${word}`;
    } else {
      units.push(word);
    }
  }
  const lines: string[] = [];
  let current = prefix + (units[0] ?? "");
  for (const unit of units.slice(1)) {
    const next = `${current} ${unit}`;
    if (next.length > WIDTH && unit.startsWith("--")) {
      lines.push(`${current} \\`);
      current = `    ${unit}`;
    } else {
      current = next;
    }
  }
  lines.push(current);
  return lines;
}

export class MemoryCliSession {
  readonly dir: string;
  readonly runs: CliRun[] = [];
  private readonly lines: string[] = [];
  private readonly toAlias = new Map<string, string>();
  private readonly toReal = new Map<string, string>();
  private readonly counters = new Map<string, number>();

  constructor() {
    this.dir = mkdtempSync(path.join(tmpdir(), "omega-memory-cli-"));
  }

  /** Replace ids and times with their placeholders. */
  normalize(text: string): string {
    return text
      .replace(ID, (whole: string, prefix: string, separator: string) => {
        // A block's short id (`memblock_` and the first UUID group) and its full id share one placeholder.
        const block = /^memblock_([0-9a-f]{8})(?:-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/.exec(whole);
        const known = this.toAlias.get(block ? `memblock_${block[1]}` : whole);
        if (known !== undefined) {
          if (block && whole.length > (this.toReal.get(known) ?? "").length) this.toReal.set(known, whole);
          return known;
        }
        const n = (this.counters.get(prefix) ?? 0) + 1;
        this.counters.set(prefix, n);
        const alias = `${prefix}${separator}${n}`;
        this.toAlias.set(block ? `memblock_${block[1]}` : whole, alias);
        this.toReal.set(alias, whole);
        return alias;
      })
      .replace(TIME, "<time>")
      .replace(CONTRACT_DATE, "$1<date>$2").replace(/ t=\d{4}-\d{2}-\d{2}\b/g, " t=<date>");
  }

  /** The real id behind a placeholder such as `mem_1`. */
  real(alias: string): string {
    const id = this.toReal.get(alias);
    if (id === undefined) throw new Error(`No id has been printed as ${alias} yet.`);
    if (/^memblock_[0-9a-f]{8}$/.test(id)) {
      const full = (this.readJson<StoreFile>().blocks as Array<{ id?: unknown }> | undefined)?.map((block) => String(block.id)).find((blockId) => blockId.startsWith(`${id}-`));
      if (full !== undefined) return full;
    }
    return id;
  }

  /** Run `omega memory <args>` in the session directory. `{mem_1}` names an earlier id. */
  run(args: readonly string[], options: RunOptions = {}): CliRun {
    const resolved = args.map((arg) => arg.replace(/\{([a-z]+[_-]\d+)\}/g, (_, alias: string) => this.real(alias)));
    const result = spawnSync(process.execPath, [OMEGA_CLI, "memory", ...resolved], {
      cwd: this.dir,
      input: options.stdin ?? "",
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: this.dir,
        OMEGA_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        NODE_NO_WARNINGS: "1",
        TERM: "dumb"
      }
    });
    const run: CliRun = {
      args: resolved,
      status: result.status ?? 1,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? ""
    };
    this.runs.push(run);
    if (options.hidden === true) {
      this.normalize(`${run.stdout}\n${run.stderr}`);
      return run;
    }
    const shown = args.map((arg) => shellQuote(arg.replace(/\{([a-z]+[_-]\d+)\}/g, "$1")));
    const words = ["omega", "memory", ...shown];
    if (options.stdin !== undefined) words.unshift(`echo ${shellQuote(options.stdin.replace(/\n$/, ""))} |`);
    if (this.lines.length > 0) this.lines.push("");
    this.lines.push(...wrapCommand(words));
    const output = `${run.stdout}${run.stderr}`.replace(/\n+$/, "");
    if (output.length > 0) this.lines.push(...this.normalize(output).split("\n"));
    if (run.status !== 0) this.lines.push(`(exit status ${run.status})`);
    return run;
  }

  /** Write a file into the session directory; `show` adds a `cat` of it to the transcript. */
  writeFile(name: string, text: string, options: { readonly show?: boolean } = {}): string {
    const file = path.join(this.dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    if (options.show === true) {
      if (this.lines.length > 0) this.lines.push("");
      this.lines.push(`$ cat ${name}`, ...text.replace(/\n$/, "").split("\n"));
    }
    return file;
  }

  /** Parse a JSON file the session wrote, such as `.omega/memory.json`. */
  readJson<T = Record<string, unknown>>(name = ".omega/memory.json"): T {
    return JSON.parse(openSealedStore(path.join(this.dir, name))) as T;
  }

  /** The transcript so far: commands, their output, and the exit status of any that failed. */
  get transcript(): string {
    return this.lines.join("\n");
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** The records of a store file, in the shape `.omega/memory.json` holds them. */
export interface StoredRecord {
  readonly id: string;
  readonly content: string;
  readonly scope: string;
  readonly kind?: string;
  readonly importance: number;
  readonly tags: readonly string[];
  readonly workspaceId?: string;
  readonly orgId?: string;
  readonly agentId?: string;
  readonly ownerId?: string;
  readonly sessionId?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface StoreFile {
  readonly records: readonly StoredRecord[];
  readonly blocks: readonly Record<string, unknown>[];
  readonly links: readonly Record<string, unknown>[];
  readonly operations: readonly Record<string, unknown>[];
}

// The store file is sealed at rest by default, so a command's `.omega/memory.json` is an envelope; open it with the key
// the store keeps beside it (`<file>.key`). A clear-text file is returned as it is. Kept at the end so no line above moves.
import { createDecipheriv } from "node:crypto";
function openSealedStore(file: string): string {
  const raw = readFileSync(file, "utf8");
  let envelope: { omegaMemoryEncrypted?: unknown; iv?: string; tag?: string; data?: string };
  try { envelope = JSON.parse(raw); } catch { return raw; }
  if (envelope === null || typeof envelope !== "object" || envelope.omegaMemoryEncrypted !== 1) return raw;
  const decipher = createDecipheriv("aes-256-gcm", Buffer.from(readFileSync(`${file}.key`, "utf8").trim(), "base64"), Buffer.from(envelope.iv ?? "", "base64"), { authTagLength: 16 });
  decipher.setAAD(Buffer.from("omega-memory-file/v1", "utf8"));
  decipher.setAuthTag(Buffer.from(envelope.tag ?? "", "base64"));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data ?? "", "base64")), decipher.final()]).toString("utf8");
}
