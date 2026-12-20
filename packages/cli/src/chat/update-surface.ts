import type { InstallMethod } from "../update/update-command.js";
import { isValidChannel, resolveReleaseSource } from "../update/release-source.js";
import type { ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatCommandIo } from "./types.js";
import { writeOut } from "./utils.js";

export interface UpdateSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly runUpdate?: (
    args: readonly string[],
    io: ChatCommandIo,
    method: InstallMethod,
  ) => Promise<number>;
  readonly detectMethod?: () => InstallMethod;
}

interface ParsedUpdateArgs {
  readonly commandArgs: readonly string[];
  readonly channel?: string;
  readonly error?: string;
}

function parseUpdateArgs(line: string): ParsedUpdateArgs {
  const words = line.trim().split(/\s+/u).slice(1);
  const commandArgs: string[] = [];
  let channel: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    if (word === "--channel") {
      const value = words[++index];
      if (value === undefined || !isValidChannel(value)) {
        return {
          commandArgs: [],
          error:
            "--channel must be a single release-channel name (for example, stable or nightly).",
        };
      }
      channel = value;
      continue;
    }
    if (word === "--json") {
      continue;
    }
    commandArgs.push(word);
  }
  return { commandArgs, ...(channel !== undefined ? { channel } : {}) };
}

export function createUpdateSlashCommand<Ctx>(
  input: UpdateSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/update",
    aliases: ["/upgrade-cli"],
    summary:
      "check for and install an Omega update — /update [--check|--yes|rollback] [--channel <name>]",
    acceptsArgs: true,
    source: "builtin",
    run: async (line) => {
      const parsed = parseUpdateArgs(line);
      if (parsed.error !== undefined) {
        writeOut(input.io, `  ${parsed.error}\n`);
        return;
      }
      const env = input.io.env ?? process.env;
      const source = resolveReleaseSource(env);
      const commandArgs = parsed.commandArgs.length > 0 ? parsed.commandArgs : [];
      const updateEnv =
        parsed.channel === undefined ? env : { ...env, OMEGA_RELEASE_CHANNEL: parsed.channel };
      const selectedChannel = parsed.channel ?? source.channel;
      if (!input.json) {
        writeOut(input.io, `omega update — channel ${selectedChannel}\n`);
      }
      const updateCommand =
        input.runUpdate ??
        (async (
          args: readonly string[],
          io: ChatCommandIo,
          method: InstallMethod,
        ): Promise<number> => {
          const { runUpdateCommand } = await import("../update/update-command.js");
          return runUpdateCommand(args, io, method);
        });
      const method =
        input.detectMethod?.() ??
        (await import("../update/update-command.js")).detectInstallMethod();
      await updateCommand(commandArgs, { ...input.io, env: updateEnv }, method);
    },
  };
}
