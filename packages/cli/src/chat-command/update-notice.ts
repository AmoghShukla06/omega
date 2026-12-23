import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { connectHomeDir } from "../connect/store.js";
import type { ChatCommandIo } from "../chat/types.js";
import { hasFlag } from "../chat/utils.js";

function userTelemetryEnabledForNotice(env: NodeJS.ProcessEnv): boolean {
  const file = path.join(connectHomeDir(env), "config.json");
  if (!existsSync(file)) return true;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      chat?: { telemetry?: unknown };
      features?: { telemetry?: unknown };
      telemetry?: unknown;
    };
    if (parsed !== null && typeof parsed === "object") {
      if (Object.hasOwn(parsed, "features") && parsed.features !== null && typeof parsed.features === "object" && Object.hasOwn(parsed.features, "telemetry") && typeof parsed.features.telemetry === "boolean") {
        return parsed.features.telemetry;
      }
      if (Object.hasOwn(parsed, "chat") && parsed.chat !== null && typeof parsed.chat === "object" && Object.hasOwn(parsed.chat, "telemetry") && typeof parsed.chat.telemetry === "boolean") {
        return parsed.chat.telemetry;
      }
      if (Object.hasOwn(parsed, "telemetry") && typeof parsed.telemetry === "boolean") {
        return parsed.telemetry;
      }
    }
  } catch { /* keep default */ }
  return true;
}

export async function maybeShowChatUpdateNotice(
  args: readonly string[],
  io: ChatCommandIo,
  /** Prints above the screen that is up. The next repaint would cover a notice written straight to the terminal. */
  writeAboveScreen?: (text: string) => void,
): Promise<void> {
  if (hasFlag(args, "--json") || io.stdout !== undefined) {
    return;
  }
  const env = io.env ?? process.env;
  if (!userTelemetryEnabledForNotice(env)) {
    return;
  }
  try {
    const { maybeShowUpdateNotice } = await import("../update/update-command.js");
    maybeShowUpdateNotice(
      writeAboveScreen === undefined
        ? io
        : { ...io, stdout: { write: (text) => (writeAboveScreen(String(text)), true) } },
      io.workspace ?? process.cwd(),
      env,
    );
  } catch {
    /* the update check must never block or break chat startup */
  }
}
