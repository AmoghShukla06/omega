/**
 * `omega permissions trust-directory status [<dir>] [--json]`: what is decided for a directory, where that is
 * recorded, and what the folder brings (directory-trust-inventory.ts). It reads and records nothing, so it needs no
 * terminal and runs under an Omega tool call too.
 *
 * The decision and the line about what applies come from one read, `directoryTrustStatusReading` in
 * directory-trust.ts: the line about what applies is the trust predicate's answer, the gate every surface reads, so
 * the command reports what a session in that directory gets rather than a reading of its own.
 *
 * It also wraps the `trusted` question of `omega permissions trust-directory` ({@link withDirectoryTrustInventory}):
 * before the operator answers, the folder's inventory is printed under the two risks.
 */
import { statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  assessGitRootEscalation,
  directoryTrustStatusReading,
  directoryTrustStorePath,
  resolveDirectoryKey,
  resolveGitRoot,
  type DirectoryTrustDecision
} from "./directory-trust.js";
import type { TrustDirectoryCommandIo } from "./directory-trust-command.js";
import {
  buildDirectoryTrustInventory,
  directoryTrustInventoryJson,
  directoryTrustInventoryLines,
  printableText,
  type DirectoryTrustInventory
} from "./directory-trust-inventory.js";

/** The directory's trust state as the status command names it. */
export type DirectoryTrustStatusState = "trusted" | "reduced" | "undecided" | "unverified";

export interface DirectoryTrustStatus {
  readonly directory: string;
  readonly state: DirectoryTrustStatusState;
  /** The verified decision, when there is one. */
  readonly decision?: DirectoryTrustDecision;
  readonly decidedAt?: string;
  /** Whether saved approvals and instruction files apply here (the trust predicate's answer). */
  readonly relaxations: "apply" | "withheld";
  /** The machine-wide trust log, and whether it verifies under this machine's key. */
  readonly log: { readonly path: string; readonly verifies: boolean };
  readonly gitRoot?: string;
  readonly scope: string;
  readonly inventory: DirectoryTrustInventory;
}

export const TRUST_DIRECTORY_STATUS_USAGE = "usage: omega permissions trust-directory status [<dir>] [--json]";

export const TRUST_DIRECTORY_STATUS_HELP = [
  TRUST_DIRECTORY_STATUS_USAGE,
  "",
  "Prints the directory-trust decision for <dir> (the current directory by default), where it is recorded, what applies",
  "there, and what the folder brings: its instruction files, skills, MCP servers, hooks, approval settings and tools.",
  "It shows no file contents and no env values, records nothing, and needs no terminal.",
  "",
  "  --json      Write the status as one JSON object on stdout.",
  "  -h, --help  Print this help.",
  "",
  "Exit codes: 0 printed, 2 usage error (an unknown option, more than one directory, or a path that is not a directory).",
  ""
].join("\n");

/** Read the status of `workspaceRoot` (read-only). `gitRoot` is a seam for tests; by default it asks git. */
export async function readDirectoryTrustStatus(input: {
  readonly workspaceRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly gitRoot?: string | null;
  readonly homeDir?: string;
}): Promise<DirectoryTrustStatus> {
  const env = input.env ?? process.env;
  const directory = resolveDirectoryKey(input.workspaceRoot);
  const reading = directoryTrustStatusReading({ workspaceRoot: directory, env });
  const state: DirectoryTrustStatusState = !reading.verifies ? "unverified" : reading.decision ?? "undecided";
  const gitRoot = input.gitRoot === null ? undefined : input.gitRoot ?? resolveGitRoot(directory);
  const escalation = assessGitRootEscalation({ workspaceRoot: directory, ...(gitRoot !== undefined ? { gitRoot } : {}), homeDir: input.homeDir ?? homedir() });
  return {
    directory,
    state,
    ...(reading.decision !== undefined ? { decision: reading.decision } : {}),
    ...(reading.decidedAt !== undefined ? { decidedAt: reading.decidedAt } : {}),
    relaxations: reading.allowsRelaxations ? "apply" : "withheld",
    log: { path: directoryTrustStorePath(env), verifies: reading.verifies },
    ...(escalation.gitRoot !== undefined ? { gitRoot: escalation.gitRoot } : {}),
    scope: escalation.scopeNote,
    inventory: await buildDirectoryTrustInventory({ workspaceRoot: directory, env })
  };
}

const STATE_LINE: Readonly<Record<DirectoryTrustStatusState, string>> = {
  trusted: "trusted",
  reduced: "reduced",
  undecided: "undecided (no decision is recorded for this directory)",
  unverified: "unknown: the trust log fails verification, so every directory runs reduced"
};

/** The status as text lines; `width` wraps the inventory. */
export function formatDirectoryTrustStatus(status: DirectoryTrustStatus, width?: number): string {
  const decided = status.decidedAt !== undefined && (status.state === "trusted" || status.state === "reduced") ? `, recorded ${status.decidedAt}` : "";
  const applies = status.relaxations === "apply"
    ? "saved approvals and its instruction files apply"
    : "saved approvals and its instruction files are withheld; commands and network tools ask before they run";
  // A path is text a folder name chose: it is printed without control, bidi or invisible characters.
  const log = `${printableText(status.log.path)} (${status.log.verifies ? "verifies" : "fails verification"})`;
  return [
    `directory  ${printableText(status.directory)}`,
    `decision   ${STATE_LINE[status.state]}${decided}`,
    `applies    ${applies}`,
    `recorded   ${log}`,
    `scope      ${printableText(status.scope)}`,
    ...directoryTrustInventoryLines(status.inventory, width !== undefined ? { width } : {}),
    ""
  ].join("\n");
}

/** The status as one JSON object. */
export function directoryTrustStatusJson(status: DirectoryTrustStatus): Record<string, unknown> {
  return {
    directory: status.directory,
    state: status.state,
    decision: status.decision ?? null,
    decidedAt: status.decidedAt ?? null,
    relaxations: status.relaxations,
    log: status.log,
    gitRoot: status.gitRoot ?? null,
    scope: status.scope,
    inventory: directoryTrustInventoryJson(status.inventory)
  };
}

export interface TrustDirectoryStatusIo {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  /** Terminal width for wrapping; absent when stdout is not a terminal. */
  readonly columns?: number;
}

function statusProcessIo(): TrustDirectoryStatusIo {
  return {
    cwd: process.cwd(),
    env: process.env,
    stdout: process.stdout,
    stderr: process.stderr,
    ...(process.stdout.isTTY === true && typeof process.stdout.columns === "number" ? { columns: process.stdout.columns } : {})
  };
}

/** Run `status`. `args` follow the word `status`. Exit codes: 0 printed, 2 usage. */
export async function trustDirectoryStatusCommand(args: readonly string[], io: TrustDirectoryStatusIo = statusProcessIo()): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(TRUST_DIRECTORY_STATUS_HELP);
    return 0;
  }
  const json = args.includes("--json");
  const unknown = args.filter((arg) => arg.startsWith("-") && arg !== "--json");
  const positional = args.filter((arg) => !arg.startsWith("-"));
  if (unknown.length > 0 || positional.length > 1) {
    io.stderr.write(`${TRUST_DIRECTORY_STATUS_USAGE}\n`);
    return 2;
  }
  const target = path.resolve(io.cwd, positional[0] ?? ".");
  let isDirectory = false;
  try {
    isDirectory = statSync(target).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    io.stderr.write(`omega permissions trust-directory status: ${printableText(target)} is not a directory.\n${TRUST_DIRECTORY_STATUS_USAGE}\n`);
    return 2;
  }
  const status = await readDirectoryTrustStatus({ workspaceRoot: target, env: io.env });
  io.stdout.write(json ? `${JSON.stringify(directoryTrustStatusJson(status))}\n` : formatDirectoryTrustStatus(status, io.columns));
  return 0;
}

/**
 * The `trusted` question with the folder's inventory: `io` with an `ask` that prints what the folder brings, wrapped
 * at `columns`, before it asks. `omega permissions trust-directory` asks once, right before it records, so the
 * operator sees the list after the two risks and before the answer.
 */
export function withDirectoryTrustInventory(io: TrustDirectoryCommandIo, columns?: number): TrustDirectoryCommandIo {
  return {
    ...io,
    ask: async (question, providers) => {
      const inventory = await buildDirectoryTrustInventory({ workspaceRoot: resolveDirectoryKey(io.cwd), env: io.env, ...(providers !== undefined ? { providers } : {}) });
      io.stdout.write(`${directoryTrustInventoryLines(inventory, columns !== undefined ? { width: columns } : {}).join("\n")}\n`);
      return io.ask(question);
    }
  };
}
