/**
 * the chat-only reader of `--no-memory-blocks` (and of the chat config's `"memoryBlocks": false`).
 *
 * Memory blocks are a chat feature: `omega chat` reads this flag, and `omega code-worker` reads none of it. So the
 * reader lives here, in a module that chat-command.ts, chat/tui/live-controller.ts and chat/startup-runtime.ts load and
 * that no module of the code-worker command loads (code-worker-equals-form.test.ts and
 * code-worker-refusal-names.test.ts walk that command's imports). chat/memory-block-send.ts keeps the section itself.
 */
import type { ChatConfig } from "./config.js";
import { CHAT_MEMORY_BLOCKS_TURN_CAP_TOKENS, type ChatMemoryBlockSendSetting } from "./memory-block-send.js";
import { hasFlag } from "./utils.js";

/** The chat config's `"memoryBlocks": false` becomes `--no-memory-blocks` in the chat's launch args. */
export function augmentChatArgsWithMemoryBlocksConfig(args: readonly string[], config: ChatConfig): string[] {
  return config.memoryBlocks === false && !hasFlag(args, "--no-memory-blocks") ? [...args, "--no-memory-blocks"] : [...args];
}

/** Reads the setting from the chat's launch args (after {@link augmentChatArgsWithMemoryBlocksConfig}). */
export function resolveChatMemoryBlockSend(args: readonly string[]): ChatMemoryBlockSendSetting {
  return hasFlag(args, "--no-memory-blocks")
    ? { enabled: false, capTokens: CHAT_MEMORY_BLOCKS_TURN_CAP_TOKENS, off: "--no-memory-blocks" }
    : { enabled: true, capTokens: CHAT_MEMORY_BLOCKS_TURN_CAP_TOKENS };
}
