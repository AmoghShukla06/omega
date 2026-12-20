/**
 * The remote-workspace launch flags of `omega chat`: which values `--workspace-transport` and
 * `--workspace-mode` take, and which flags mean something only with a daemon transport. One table for
 * the launch check (`chat-command/tui-routing.ts`, which runs before either surface starts) and for the
 * full-screen workspace controller (`chat/tui/workspace-controller.ts`), so the two cannot disagree.
 *
 * What was wrong. The controller read `--url`, `--server`, `--server-url` and `--api-key` only when the
 * transport was `daemon`, `remote` or `workspace`, while every launch accepted them: `omega chat
 * --server http://127.0.0.1:8787` opened the local project and said nothing. An unknown transport
 * (`--workspace-transport daemn`) was read as no transport, and a `--workspace-mode` other than `agent`
 * or `society` as no mode. Each of these is now refused before a session starts, naming what the flag
 * takes. Both argv forms are read (`--workspace-mode society` and `--workspace-mode=society`), by the
 * check and by the controller alike.
 *
 * Pure (no imports), so the line-mode launch path can load it without the full-screen interface.
 */

/** `local` keeps the session in this process; the other three attach to a workspace server. */
export const WORKSPACE_TRANSPORTS = ["local", "daemon", "remote", "workspace"] as const;
export type WorkspaceTransport = (typeof WORKSPACE_TRANSPORTS)[number];

/** The transports that attach to a workspace server, and so read the flags below. */
export const DAEMON_WORKSPACE_TRANSPORTS: readonly WorkspaceTransport[] = ["daemon", "remote", "workspace"];

export const WORKSPACE_MODES = ["agent", "society"] as const;
export type WorkspaceMode = (typeof WORKSPACE_MODES)[number];

/** The per-session local runtime. `wsl:<distribution>` is validated against `wsl.exe` at startup. */
export const WORKSPACE_RUNTIME_FLAGS: readonly string[] = ["--workspace-runtime"];

/** Read only with a daemon transport: the server URL aliases and the server's inline key. */
export const DAEMON_TRANSPORT_ONLY_FLAGS: readonly string[] = ["--url", "--server", "--server-url", "--api-key"];

/** The two spellings of the transport flag; the first one present wins, and they must agree. */
const TRANSPORT_FLAGS: readonly string[] = ["--workspace-transport", "--tui-workspace-transport"];

/** A flag's presence and value in either argv form. A value that starts with `--` is not a value. */
export interface LaunchFlagValue {
  readonly present: boolean;
  readonly value?: string;
}

/**
 * Reads `--flag value` and `--flag=value`. The space form wins when both are given, as the controller's
 * reads always did. An empty `=` value, or a next token that is another flag, counts as no value.
 */
export function launchFlagValue(args: readonly string[], flag: string): LaunchFlagValue {
  const index = args.indexOf(flag);
  if (index >= 0) {
    const next = args[index + 1];
    return next !== undefined && !next.startsWith("--") ? { present: true, value: next } : { present: true };
  }
  const prefix = `${flag}=`;
  const inline = args.find((token) => token.startsWith(prefix));
  if (inline === undefined) return { present: false };
  const value = inline.slice(prefix.length);
  return value.length > 0 ? { present: true, value } : { present: true };
}

function oneOf(values: readonly string[]): string {
  return values.length <= 1 ? values.join("") : `${values.slice(0, -1).join(", ")} or ${values[values.length - 1]}`;
}

/**
 * The transport the launch names, or `undefined` when it names none. Throws on a value that is not one
 * of {@link WORKSPACE_TRANSPORTS}, so a caller that skipped the launch check fails closed too.
 */
export function workspaceLaunchTransport(args: readonly string[]): WorkspaceTransport | undefined {
  const problems = workspaceLaunchFlagProblems(args);
  if (problems.length > 0) throw new Error(problems.join(" "));
  for (const flag of TRANSPORT_FLAGS) {
    const read = launchFlagValue(args, flag);
    if (read.value !== undefined) return read.value as WorkspaceTransport;
  }
  return undefined;
}

/** The mode the launch names, or `undefined` when it names none. Throws on any other value. */
export function workspaceLaunchMode(args: readonly string[]): WorkspaceMode | undefined {
  const problems = workspaceLaunchFlagProblems(args);
  if (problems.length > 0) throw new Error(problems.join(" "));
  return launchFlagValue(args, "--workspace-mode").value as WorkspaceMode | undefined;
}

/**
 * Every remote-workspace flag problem in `args`, one sentence each, in a fixed order. Empty when the
 * launch is consistent. The checks:
 *   - `--workspace-transport` / `--tui-workspace-transport` need a value from {@link WORKSPACE_TRANSPORTS},
 *     and the two must agree when both are given;
 *   - `--workspace-mode` needs `agent` or `society`;
 *   - {@link DAEMON_TRANSPORT_ONLY_FLAGS} need a daemon transport, since nothing reads them without one.
 */
export function workspaceLaunchFlagProblems(args: readonly string[]): string[] {
  const problems: string[] = [];
  const transports: { readonly flag: string; readonly value: string }[] = [];
  for (const flag of TRANSPORT_FLAGS) {
    const read = launchFlagValue(args, flag);
    if (!read.present) continue;
    if (read.value === undefined) {
      problems.push(`${flag} needs a value: ${oneOf(WORKSPACE_TRANSPORTS)}.`);
    } else if (!(WORKSPACE_TRANSPORTS as readonly string[]).includes(read.value)) {
      problems.push(`${flag} is ${oneOf(WORKSPACE_TRANSPORTS)}, not "${read.value}".`);
    } else {
      transports.push({ flag, value: read.value });
    }
  }
  const [first, second] = transports;
  if (first !== undefined && second !== undefined && first.value !== second.value) {
    problems.push(`${first.flag} ${first.value} and ${second.flag} ${second.value} disagree; pass one of them.`);
  }
  const mode = launchFlagValue(args, "--workspace-mode");
  if (mode.present && mode.value === undefined) {
    problems.push(`--workspace-mode needs a value: ${oneOf(WORKSPACE_MODES)}.`);
  } else if (mode.value !== undefined && !(WORKSPACE_MODES as readonly string[]).includes(mode.value)) {
    problems.push(`--workspace-mode is ${oneOf(WORKSPACE_MODES)}, not "${mode.value}".`);
  }
  const runtime = launchFlagValue(args, "--workspace-runtime");
  if (runtime.present && runtime.value === undefined) {
    problems.push("--workspace-runtime needs a value: native or wsl:<distribution>.");
  } else if (runtime.value !== undefined && !/^native$|^wsl:.+$/iu.test(runtime.value.trim())) {
    problems.push(`--workspace-runtime must be native or wsl:<distribution>, not "${runtime.value}".`);
  }
  const transport = first?.value;
  const daemon = transport !== undefined && (DAEMON_WORKSPACE_TRANSPORTS as readonly string[]).includes(transport);
  if (!daemon) {
    for (const flag of DAEMON_TRANSPORT_ONLY_FLAGS) {
      if (!launchFlagValue(args, flag).present) continue;
      const without = transport === undefined ? "without one" : `with --workspace-transport ${transport}`;
      problems.push(
        `${flag} is read only with --workspace-transport ${oneOf(DAEMON_WORKSPACE_TRANSPORTS)}, so ${without} it would be ignored.`
      );
    }
  }
  return problems;
}

/** The refusal an operator reads when {@link workspaceLaunchFlagProblems} found any. */
export function formatWorkspaceLaunchRefusal(problems: readonly string[]): string {
  const mentionsDaemonOnly = problems.some((line) => line.includes("is read only with --workspace-transport"));
  const mentionsApiKey = problems.some((line) => line.startsWith("--api-key "));
  return [
    "omega chat did not start: a remote-workspace flag it cannot use.",
    ...problems.map((line) => `  ${line}`),
    ...(mentionsDaemonOnly
      ? [
          "To attach to a workspace server, pass --workspace-server <url> (its key: --workspace-api-key <key> or",
          "--workspace-api-key-env <NAME>), or add --workspace-transport daemon. The full-screen terminal attaches;",
          "line mode (--json, --no-tui, piped input) always runs in this directory.",
        ]
      : []),
    ...(mentionsApiKey ? ["A model provider's key is not passed to omega chat: run `omega login <vendor> --api-key`."] : []),
    "",
  ].join("\n");
}
