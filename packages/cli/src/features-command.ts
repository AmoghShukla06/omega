import { requestsHelp } from "./cli-command-help.js";
import { FEATURES_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { runFeaturesCommand } from "./features/feature-slash.js";

export interface FeaturesCommandIo {
  readonly stdout?: { write(chunk: string): void };
  readonly stderr?: { write(chunk: string): void };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly workspaceRoot?: string;
}

export function featuresHelpText(): string {
  return [
    "omega features — inspect and toggle Omega features without editing JSON",
    "",
    renderFamilyHelp(FEATURES_COMMANDS),
    "",
  ].join("\n");
}

export async function featuresCommand(
  args: readonly string[],
  io: FeaturesCommandIo = {},
): Promise<number> {
  const write = (chunk: string): void => {
    (io.stdout ?? process.stdout).write(chunk);
  };
  if (requestsHelp(args) || args[0] === "help") {
    write(featuresHelpText());
    return 0;
  }
  const result = runFeaturesCommand(args, {
    ...(io.env !== undefined ? { env: io.env } : {}),
    ...(io.workspaceRoot !== undefined ? { workspaceRoot: io.workspaceRoot } : {}),
  });
  write(result.output);
  return result.exitCode;
}
