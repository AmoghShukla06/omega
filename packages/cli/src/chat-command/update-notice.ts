import type { ChatCommandIo } from "../chat/types.js";
import { hasFlag } from "../chat/utils.js";

export async function maybeShowChatUpdateNotice(
  args: readonly string[],
  io: ChatCommandIo,
): Promise<void> {
  if (hasFlag(args, "--json") || io.stdout !== undefined) {
    return;
  }
  const env = io.env ?? process.env;
  try {
    const { maybeShowUpdateNotice } = await import("../update/update-command.js");
    maybeShowUpdateNotice(io, io.workspace ?? process.cwd(), env);
  } catch {
    /* the update check must never block or break chat startup */
  }
}
