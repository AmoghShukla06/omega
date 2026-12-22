/**
 * `<command> --help` HANDLED AT THE SHARED PARSING LAYER.
 *
 * `--help` is a CLI-wide convention, but it was honoured per command. Commands that read a
 * positional before checking for it treated `--help` as a value: `omega optimize --help` opened a
 * file named `--help` and died with ENOENT (OMEGA-QA-054), and a sweep of every command main()
 * dispatches found seven more in the same state — `contract`, `eval`, `simulate` (ENOENT),
 * `gaia`, `gateway`, `provider`, `providers` (non-zero exit, no help).
 *
 * The root cause is the shape of the old guard: a hard-coded allowlist of five side-effecting
 * commands. This module replaces it with an inventory, and the sweep test iterates EVERY registered
 * command so a new one cannot quietly join the broken set.
 */

/**
 * Commands whose own dispatch does not answer `--help`, so the shared layer answers for them.
 *
 * The five side-effect commands were already intercepted (a bare `omega worker --help` used to hang
 * on stdin); the rest were found by sweeping every registered command.
 */
export const COMMANDS_WITHOUT_OWN_HELP: readonly string[] = [
  // Side-effecting: `--help` must never reach the implementation. (`serve` and `deploy` answer `--help`
  // themselves, before they read a token, bind a port or call Docker.)
  "run",
  "validate",
  "worker-run",
  "worker",
  "doctor",
  "update",
  "upgrade",
  // Read a positional before checking for --help, so `--help` became a filename (ENOENT).
  "contract",
  "eval",
  "simulate",
  "optimize",
  // NOTE: `gaia`, `gateway` and `provider`/`providers` were in this state too. They own better,
  // more specific help than a slice of the generic reference, so they answer `--help` themselves
  // now; the sweep test covers them either way.
];

const CENTRAL_HELP = new Set(COMMANDS_WITHOUT_OWN_HELP);
// The complete reference documents these aliases on their canonical command's usage line.
// Resolve them before slicing so alias help does not fall back to every unrelated command.
const CENTRAL_HELP_ALIASES = new Map([["upgrade", "update"], ["feature", "features"]]);
// Dispatched only to a refusal in this build (cli-main.ts `localServerCommandUnavailable`), so the
// reference documents nothing about them and the slice below would fall back to the whole reference.
// Their help is the refusal itself. None is withheld at the top level now: `omega serve` serves a Studio
// project (serve-command.ts) and answers `--help` itself.
const WITHHELD_COMMAND_HELP = new Map<string, string>();

/** True when the shared layer must render help for this command rather than dispatching it. */
export function needsCentralHelp(command: string): boolean {
  return CENTRAL_HELP.has(command);
}

/** True when this argv asks for help. */
export function requestsHelp(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--help" || arg === "-h");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The slice of the complete reference that documents one command: its usage lines plus the indented
 * detail lines beneath them. Returns undefined when the reference says nothing about the command,
 * so the caller can fall back to the whole thing rather than print an empty page.
 */
export function commandReferenceSection(fullHelp: string, command: string): string | undefined {
  const lines = fullHelp.split("\n");
  // The last word may be one of a pipe run: `omega runtime-adapter promote|accept|reject|retire <id>` documents `promote`.
  const words = command.split(" ");
  const head = words.slice(0, -1).map((word) => `${escapeRegExp(word)} `).join("");
  const last = escapeRegExp(words.at(-1) ?? "");
  const start = new RegExp(`^\\s*omega ${head}(?:[a-z][a-z0-9-]*\\|)*${last}(?:\\|[a-z][a-z0-9-]*)*(\\s|$)`);
  const picked: string[] = [];
  let inCommand = false;
  for (const line of lines) {
    if (start.test(line)) {
      inCommand = true;
      picked.push(line);
      continue;
    }
    // A more-indented continuation belongs to the entry above it.
    if (inCommand && /^\s{4,}\S/.test(line) && !/^\s*omega\s/.test(line)) {
      picked.push(line);
      continue;
    }
    inCommand = false;
  }
  return picked.length === 0 ? undefined : picked.join("\n");
}

/** The help page the shared layer prints for one command (a withheld command's page is its refusal). */
export function renderCentralCommandHelp(fullHelp: string, command: string): string {
  const withheld = WITHHELD_COMMAND_HELP.get(command);
  if (withheld !== undefined) {
    return withheld;
  }
  const canonical = CENTRAL_HELP_ALIASES.get(command) ?? command;
  const section = commandReferenceSection(fullHelp, canonical);
  if (section === undefined) {
    return fullHelp;
  }
  return [
    command === canonical ? `omega ${canonical}` : `omega ${canonical} (alias: omega ${command})`,
    "",
    section,
    "",
    `Every public command: omega help --all`,
    ""
  ].join("\n");
}
