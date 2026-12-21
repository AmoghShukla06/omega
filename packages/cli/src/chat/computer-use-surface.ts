import { slashToken, type ChatSlashCommand } from "../chat-slash-registry.js";
import type { ChatComputerUseRuntime } from "./computer-use-runtime.js";
import { writeOut } from "./utils.js";
import { ownField } from "../own-fields.js";
import type { ChatCommandIo } from "./types.js";

export interface ComputerUseSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly getRuntime: () => ChatComputerUseRuntime | undefined;
}

export function createComputerUseSlashCommand<Ctx>(
  input: ComputerUseSlashCommandInput,
): ChatSlashCommand<Ctx> {
  return {
    name: "/computer",
    summary: "inspect or take over the sandboxed computer-use desktop",
    source: "builtin",
    match: (line) => slashToken(line) === "/computer",
    run: async (line) => {
      const runtime = input.getRuntime();
      const action = line.trim().split(/\s+/u)[1]?.toLowerCase() ?? "status";
      if (runtime === undefined) {
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ computerUse: { enabled: false, reason: "launch with --computer-use or OMEGA_COMPUTER_USE=1" } })}\n`
            : "computer use is not configured; relaunch with `omega chat --computer-use` (or OMEGA_COMPUTER_USE=1)\n",
        );
        return;
      }
      if (action === "status") {
        const status = runtime.status();
        writeOut(
          input.io,
          input.json
            ? `${JSON.stringify({ computerUse: status })}\n`
            : formatComputerStatus(status),
        );
        return;
      }
      if (action === "take-over" || action === "takeover") {
        const reason = line.trim().split(/\s+/u).slice(2).join(" ") || "operator take-over";
        try {
          const viewer = await runtime.takeOver(reason);
          const viewerUrl = viewer === undefined ? undefined : ownField(viewer, "url");
          const status = runtime.status();
          const result = {
            computerUse: status,
            ...(viewer === undefined
              ? {}
              : {
                  viewer: {
                    ...(viewerUrl !== undefined ? { url: viewerUrl } : {}),
                    host: viewer.host,
                    port: viewer.port,
                    password: viewer.password,
                  },
                }),
          };
          writeOut(
            input.io,
            input.json ? `${JSON.stringify(result)}\n` : formatTakeoverResult(result),
          );
        } catch (error: unknown) {
          writeOut(input.io, formatComputerError(input.json, error));
        }
        return;
      }
      if (action === "hand-back" || action === "handback") {
        const note = line.trim().split(/\s+/u).slice(2).join(" ") || "operator handed desktop back";
        try {
          await runtime.handBack(note);
          const status = runtime.status();
          writeOut(
            input.io,
            input.json
              ? `${JSON.stringify({ computerUse: status })}\n`
              : `computer use: control returned to agent · ${status.desktop} (${status.image})\n`,
          );
        } catch (error: unknown) {
          writeOut(input.io, formatComputerError(input.json, error));
        }
        return;
      }
      writeOut(
        input.io,
        input.json
          ? `${JSON.stringify({ ok: false, error: "use /computer status, /computer take-over [reason], or /computer hand-back [note]" })}\n`
          : "computer use: use `/computer status`, `/computer take-over [reason]`, or `/computer hand-back [note]`\n",
      );
    },
  };
}

function formatComputerStatus(status: ReturnType<ChatComputerUseRuntime["status"]>): string {
  return `computer use: enabled · desktop=${status.desktop} · image=${status.image} · ${status.running ? "running" : "ready on first use"} · control=${status.takeover} · tools=${status.toolCount}\n`;
}

function formatTakeoverResult(result: {
  readonly computerUse: ReturnType<ChatComputerUseRuntime["status"]>;
  readonly viewer?: {
    readonly url?: string;
    readonly host: string;
    readonly port: number;
    readonly password: string;
  };
}): string {
  const viewer = result.viewer;
  if (viewer === undefined)
    return `computer use: take-over active · ${result.computerUse.desktop} (${result.computerUse.image}) · no viewer endpoint\n`;
  const address = ownField(viewer, "url") ?? `vnc://${viewer.host}:${viewer.port}`;
  return `computer use: take-over active · open ${address} · password=${viewer.password}\n`;
}

function formatComputerError(json: boolean, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return json ? `${JSON.stringify({ ok: false, error: message })}\n` : `computer use: ${message}\n`;
}
