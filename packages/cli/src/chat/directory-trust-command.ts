/**
 * `omega permissions trust-directory <trusted|reduced>` — the one command that changes a directory-trust decision
 * already recorded.
 *
 * A directory the operator ran REDUCED refuses commands and network tools on every surface that cannot ask (`omega
 * web`, `omega code-worker`), and the chat asks before each one. Those refusals have to name a way out that works.
 * `--trust-directory trusted` is not one: it answers only a directory with no decision yet, so a scripted launch can
 * never overturn what the operator chose (`directory-trust-argv.ts`). Before this command the only way out was
 * deleting the machine-wide trust log, which re-asks about every directory.
 *
 * The decision goes through the same receipted, hash-chained log as the ceremony and the flag. The log is append-only
 * and the latest verified entry for a directory wins (`resolveDirectoryTrust`), so a new receipt IS the change, and
 * every running session reads it on its next tool call.
 *
 * Trusting needs a person at a terminal: stdin and stdout must be a TTY, and the operator answers `y` after the two
 * risks the ceremony names. Recording `reduced` needs no terminal when the log verifies: it only takes relaxations away.
 *
 * It refuses to run under an Omega tool call, whatever it records (tool-call-ancestry.ts): when `OMEGA_TOOL_CALL` is set,
 * which Omega's tool sandboxes set on every command, or when a process above it is Omega or a process sandbox. A model's
 * shell tool has no terminal, but `script` can give it one; this check is what stops that. It stops a model-initiated or
 * accidental change and is not a security boundary: code a trusted session runs already has the user's shell rights,
 * so it can double-fork away from Omega, unset the variable or edit the trust files, and the hash-chained log is
 * tamper-evident, not tamper-proof (its key is a file the user's account can read).
 *
 * A log that fails verification makes every directory read REDUCED. Recording anything then moves it aside and starts
 * a new log (`recordDirectoryTrustDecision`), which drops every directory's decision, so every other directory is
 * undecided again (reduced, and asked at its next launch). Either decision then needs the terminal and the `y`,
 * after the command says so, and the result names where the old log went, as the full-screen interface's ceremony does.
 */
import path from "node:path";
import {
  DIRECTORY_TRUST_THREAT_MODEL,
  describeTrustPersistFailure,
  recordDirectoryTrustDecision,
  resolveDirectoryKey,
  resolveDirectoryTrust,
  resolveGitRoot,
  type DirectoryTrustDecision
} from "./directory-trust.js";
import { connectHomeDir } from "../connect/store.js";
import { omegaToolCallContext, processAncestry, type ProcessEntry } from "./tool-call-ancestry.js";

/** The session id recorded on a decision this command wrote. */
export const TRUST_DIRECTORY_COMMAND_SESSION_ID = "cli-trust-directory";

export interface TrustDirectoryCommandIo {
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  /** True only when both stdin and stdout are a terminal. */
  readonly isTty: boolean;
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  /** Ask one question at the terminal; resolves with the answer line. */
  /** `providers`: the entries a yes covers, for the question to show as they were read. */
  readonly ask: (question: string, providers?: readonly ProjectProviderEntry[]) => Promise<string>;
  /** The processes above this one, parent first (`processAncestry`); `undefined` when they cannot be read. */
  readonly ancestry?: () => readonly ProcessEntry[] | undefined;
}

const USAGE = "usage: omega permissions trust-directory <trusted|reduced> [--json]   (records the decision for the current directory)";

/** `--help`: what the command does, when it refuses, and what that refusal is not. */
export const TRUST_DIRECTORY_HELP = [
  "usage: omega permissions trust-directory <trusted|reduced> [--json]",
  "",
  "Records the directory-trust decision for the current directory, replacing one already recorded. A running session",
  "reads it on its next tool call. Trusting asks you to confirm at a terminal (stdin and stdout), and so does either",
  "decision when the trust log fails verification, since recording then drops every directory's decision.",
  "",
  "It refuses to run under an Omega tool call: when OMEGA_TOOL_CALL is set (Omega's local tool sandboxes set it on every",
  "command they run), when a process above it is Omega or a process sandbox (bwrap, firejail, nsjail), or when the",
  "processes above it cannot be read. Run it yourself, in a terminal outside Omega.",
  "",
  "That refusal stops a model-initiated or accidental change. It is not a security boundary: code a trusted session",
  "runs already has your shell rights, so it can double-fork away from Omega, unset the variable or edit the trust",
  "files. The trust log is hash-chained and keyed, so an edit made without the key is detected and every directory",
  "then runs reduced; the key is a file your account can read, so the log is tamper-evident, not tamper-proof.",
  "On Windows only OMEGA_TOOL_CALL is checked.",
  trustDirectoryHelpDetails()
].join("\n");

function processIo(): TrustDirectoryCommandIo {
  return withDirectoryTrustInventory({ // the question lists what the folder brings (directory-trust-status.ts)
    cwd: process.cwd(),
    env: process.env,
    isTty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    stdout: process.stdout,
    stderr: process.stderr,
    ask: async (question) => {
      const { createInterface } = await import("node:readline/promises");
      const readline = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await readline.question(question);
      } finally {
        readline.close();
      }
    },
    ancestry: () => processAncestry()
  }, process.stdout.isTTY === true && typeof process.stdout.columns === "number" ? process.stdout.columns : undefined);
}

/** Run the command. Exit codes: 0 recorded (or already so), 1 refused or declined, 2 usage. */
export async function trustDirectoryCommand(args: readonly string[], io: TrustDirectoryCommandIo = processIo()): Promise<number> {
  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(TRUST_DIRECTORY_HELP);
    return 0;
  }
  const json = args.includes("--json");
  const positional = args.filter((arg) => !arg.startsWith("--"));
  const value = positional[0]?.trim().toLowerCase();
  if (positional.length !== 1 || (value !== "trusted" && value !== "reduced") || args.some((arg) => arg.startsWith("--") && arg !== "--json")) {
    io.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const decision: DirectoryTrustDecision = value;
  const directory = resolveDirectoryKey(io.cwd), shown = printableName(directory); // `shown` is for text lines; the JSON keeps the path
  // Under an Omega tool call nothing is recorded, either decision (tool-call-ancestry.ts). Not a security boundary.
  const underToolCall = omegaToolCallContext(io.env, (io.ancestry ?? processAncestry)());
  if (underToolCall !== undefined) {
    const refusal = "omega permissions trust-directory: not recorded. It is running under an Omega tool call " +
      `(${underToolCall}), and a directory's trust is for you to change, not a model. Run it yourself in ${shown}, ` +
      "in a terminal outside Omega. This stops a model-initiated or accidental change; it is not a security boundary " +
      "(`omega permissions trust-directory --help`).";
    if (json) io.stdout.write(`${JSON.stringify({ directory, decision, outcome: "refused", reason: "tool_call" })}\n`);
    io.stderr.write(`${wrapOutside(refusal, terminalColumns())}\n`);
    return 1;
  }
  const before = resolveDirectoryTrust({ workspaceRoot: directory, env: io.env });
  const previous = before.chainOk ? before.decision : undefined;
  // An unverifiable log: every directory reads reduced now, and recording drops every directory's decision.
  const resetsLog = !before.chainOk;
  const report = (outcome: "recorded" | "unchanged" | "declined" | "refused", message: string, movedTo?: string): void => {
    if (json) {
      io.stdout.write(`${JSON.stringify({ directory, decision, previous: previous ?? null, outcome, ...(movedTo !== undefined ? { movedTo } : {}) })}\n`);
    }
    (outcome === "refused" || outcome === "declined" ? io.stderr : json ? undefined : io.stdout)?.write(`${wrapOutside(message, terminalColumns())}\n`);
  };
  // Read before the question: the answer covers the providers it shows, not an edit made while it is open.
  const providers = decision === "trusted" ? projectProviderEntries(directory, io.env) : [];
  const unconfirmed = decision === "trusted" && previous === "trusted" ? unconfirmedProjectProviders(directory, io.env) : [];
  if (previous === decision && unconfirmed.length === 0) {
    report("unchanged", `${shown} is already recorded ${decision}.`);
    return 0;
  }
  if (decision === "trusted" || resetsLog) {
    if (!io.isTty) {
      report("refused", resetsLog
        ? "omega permissions trust-directory: not recorded. The directory-trust log failed verification, and recording starts a " +
          "new log that drops the decision of every directory. That needs you at a terminal, and this command has no terminal " +
          `(stdin or stdout is not a TTY). Run it yourself in ${shown}.`
        : "omega permissions trust-directory: not recorded. Trusting a directory needs you at a terminal, " +
          `and this command has no terminal (stdin or stdout is not a TTY). Run it yourself in ${shown}.`);
      return 1;
    }
    if (resetsLog) {
      io.stdout.write("The directory-trust log failed verification, so every directory runs reduced. Recording moves it aside and " +
        "starts a new log, which drops the decision of every directory: each other directory is undecided again, which runs " +
        "reduced and asks at its next launch.\n");
    }
    if (decision === "trusted") {
      io.stdout.write(`${wrapOutside(`Trust ${shown}?`, terminalColumns())}\n${DIRECTORY_TRUST_THREAT_MODEL.map((line) => `  - ${line}`).join("\n")}\n`);
      io.stdout.write("Trusted, it gets back saved approvals, its instruction files, and commands and network tools that run without asking.\n");
    }
    if (unconfirmed.length > 0) {
      io.stdout.write(`This directory is already trusted. These providers in its .omega/models.json wait for your answer:\n${wrapOutside(unconfirmed.map((entry) => `  - ${printableName(projectProviderLine(entry))}`).join("\n"), terminalColumns())}\n`);
    }
    const answer = (await io.ask(unconfirmed.length > 0 ? "Confirm where these providers connect? [y/N] " : resetsLog ? `Move the log aside and record this directory ${decision}? [y/N] ` : "Trust this directory? [y/N] ", decision === "trusted" ? providers : undefined)).trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      report("declined", unconfirmed.length > 0
        ? `Not confirmed: ${shown} stays trusted, and ${unconfirmed.map((entry) => printableName(entry.id)).join(", ")} stays out of use.`
        : `Not recorded: ${shown} stays ${previous ?? (resetsLog ? "reduced" : "undecided")}.`);
      return 1;
    }
  }
  const gitRoot = resolveGitRoot(directory);
  let movedTo: string | undefined;
  try {
    const recorded = recordDirectoryTrustDecision({
      workspaceRoot: directory,
      decision,
      sessionId: TRUST_DIRECTORY_COMMAND_SESSION_ID,
      ...(gitRoot !== undefined ? { gitRoot } : {}),
      env: io.env
    });
    if (recorded.quarantinedTo !== undefined) movedTo = path.join(connectHomeDir(io.env), recorded.quarantinedTo);
  } catch (error) {
    report("refused", `omega permissions trust-directory: not recorded (${describeTrustPersistFailure(error)}).`);
    return 1;
  }
  const kept = confirmProjectProviders({ workspaceRoot: directory, entries: unconfirmed.length > 0 ? unconfirmed : providers, save: true, env: io.env }); // only what it showed
  report("recorded", `Recorded: ${shown} is ${decision}${previous !== undefined && previous !== decision ? ` (it was ${previous})` : ""}.` +
    (kept ? "" : " Its models.json providers could not be confirmed (the Omega home could not be written), so they stay out of use; run this again.") +
    (movedTo !== undefined ? ` The log that failed verification was moved aside to ${movedTo}.` : ""), movedTo);
  return 0;
}

/**
 * The rest of `--help`: each argument, the trust store, the exit codes and examples. A function declaration, so the help
 * above can read it while the lines that docs cite keep their numbers.
 */
function trustDirectoryHelpDetails(): string {
  return [
    "",
    "Arguments:",
    "  trusted     Trust the current directory. It names the two risks and asks you to confirm at a terminal.",
    "              Trusted, it gets back saved approvals and its instruction files, and commands and network",
    "              tools run without asking.",
    "  reduced     Take the trust back: saved approvals and its instruction files are withheld, and commands and",
    "              network tools ask before they run. It asks first only when the trust log fails verification.",
    "  --json      Write the result as a JSON line on stdout with directory, decision and outcome (`recorded`, `unchanged`,",
    "              `declined` or `refused`), plus previous (reason instead, on a refusal under a tool call) and movedTo",
    "              when the log was moved aside. A refusal or a decline also prints its message on stderr.",
    "  -h, --help  Print this help.",
    "",
    "Before it asks, the question lists what the folder brings: its instruction files, skills, MCP servers, hooks,",
    "approval settings and tools, grouped and counted, by name, and each provider of its .omega/models.json with the",
    "address it connects to and the variables it sends. In a directory already trusted, `trusted` asks again only",
    "when such a provider is new or changed since; until you confirm it, it is not used. It shows no file contents and no env values.",
    "",
    "omega permissions trust-directory status [<dir>] [--json]",
    "  Prints the decision for <dir> (the current directory by default), the log it is recorded in, what applies there",
    "  and the same list. It records nothing, needs no terminal and runs under an Omega tool call too. --json gives",
    "  one JSON object with directory, state (trusted, reduced, undecided or unverified), decision, decidedAt,",
    "  relaxations, log, gitRoot, scope and inventory. It exits 0, or 2 on a usage error.",
    "",
    "Trust store (outside every workspace, so a cloned repository cannot trust itself):",
    "  <omega home>/directory-trust/decisions.json   the hash-chained, keyed log of decisions",
    "  <omega home>/directory-trust.key              the key the log is checked with (mode 0600)",
    "The Omega home is ~/.omega, or OMEGA_HOME when it is set; OMEGA_PROFILE selects <omega home>/profiles/<name>.",
    "A log that fails verification is moved aside to decisions.json.corrupt-<time> when the next decision is recorded.",
    "",
    "Exit codes:",
    "  0  recorded, or already recorded so",
    "  1  refused (under an Omega tool call, without a terminal, or the write failed), or declined at the question",
    "  2  usage error",
    "",
    "Examples:",
    "  omega permissions trust-directory trusted          trust this directory; it asks you to confirm",
    "  omega permissions trust-directory reduced          take the trust back",
    "  omega permissions trust-directory reduced --json   the same, with the outcome as one JSON line",
    "  omega permissions trust-directory status           what is decided here and what the folder brings",
    ""
  ].join("\n");
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, keep their place.
import { confirmProjectProviders, projectProviderEntries, projectProviderLine, unconfirmedProjectProviders, type ProjectProviderEntry } from "../connect/project-provider-boundary.js";
import { printableText } from "./directory-trust-inventory.js";
import { withDirectoryTrustInventory } from "./directory-trust-status.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { printableName, terminalColumns, wrapOutside } from "../consent-text.js";
