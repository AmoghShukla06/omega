import { runFeaturesCommand } from "./features/feature-slash.js";

export interface ConfigCommandIo {
  readonly stdout?: { write(chunk: string): void };
  readonly stderr?: { write(chunk: string): void };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly workspaceRoot?: string;
}

export function configHelpText(): string {
  return [
    "omega config — reset and undo saved feature settings",
    "",
    "  omega config reset <key|--all> [--project|--local|--user] [--json]",
    "      Reset one or all feature settings and record a reversible snapshot.",
    "  omega config undo [--json]",
    "      Restore values captured before the most recent config reset.",
    "",
  ].join("\n");
}

export async function configCommand(
  args: readonly string[],
  io: ConfigCommandIo = {},
): Promise<number> {
  const write = (chunk: string): void => {
    (io.stdout ?? process.stdout).write(chunk);
  };
  if (args.length === 0 || args[0] === "help" || args.includes("--help") || args.includes("-h")) {
    write(configHelpText());
    return 0;
  }
  const subcommand = args[0];
  if (subcommand !== "reset" && subcommand !== "undo") {
    const message = `Unknown config command "${subcommand}". Try: omega config --help`;
    write(
      args.includes("--json")
        ? `${JSON.stringify({ ok: false, error: message })}\n`
        : `${message}\n`,
    );
    return 2;
  }
  const result = runFeaturesCommand(args, {
    ...(io.env !== undefined ? { env: io.env } : {}),
    ...(io.workspaceRoot !== undefined ? { workspaceRoot: io.workspaceRoot } : {}),
  });
  write(result.output);
  return result.exitCode;
}
