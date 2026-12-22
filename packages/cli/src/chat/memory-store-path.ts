import path from "node:path";
import { valueAfter } from "./utils.js";

/** Resolve an explicit store, then the sandbox chat state dir, otherwise the workspace-local store. */
export function resolveMemoryStorePath(
  args: readonly string[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = valueAfter(args, "--memory-store");
  if (override !== undefined) {
    return path.resolve(workspaceRoot, override);
  }
  const chatStateDir = env.OMEGA_CHAT_STATE_DIR?.trim();
  if (chatStateDir !== undefined && chatStateDir.length > 0) {
    return path.join(path.resolve(chatStateDir), "chat-memory.json");
  }
  return path.join(workspaceRoot, ".omega", "chat-memory.json");
}
