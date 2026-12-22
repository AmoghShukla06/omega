/**
 * An interactive or piped `omega chat` whose backend is a name the chat does not know.
 *
 * The backend comes from `--backend` or, without it, from the saved chat config (`.omega/chat.config.json` or
 * `$OMEGA_HOME/config.json`). Such a start used to open the session in setup mode (the full-screen TUI, or the line
 * chat's setup card) and exit 1 once input ended. It is now a usage error before any session starts: exit code 2,
 * the closest backends and every one the chat knows, and nothing is run. A one-shot chat (a prompt given as an
 * argument) keeps its own card, which already exits 2 (`chatStartupFailureExitCode`, chat/startup-runtime.ts).
 */
import path from "node:path";
import { isChatBackendName, unknownBackendMessage, UNKNOWN_PROVIDER_EXIT_CODE } from "../backend-name-refusal.js";
import { augmentArgsWithConfig, loadChatConfig, type ChatConfig } from "../chat/config.js";
import { chatProviderBackendId } from "../chat/provider-catalog.js";
import type { ChatCommandIo } from "../chat/types.js";
import { valueAfter, writeOut } from "../chat/utils.js";

const LEAD = "omega chat did not start: it has no backend";
const savedSource = (file: string) => `(the backend saved in ${file})`;
const savedHint = (file: string) => `Pass --backend <name> for this launch, or change "backend" in ${file}. `;
const HINT = "Add your own with `omega providers add --openai-compatible <url> --id <name>`.";

/**
 * The refusal text when the backend this start would use is a name the chat does not know, else `undefined`.
 * `undefined` too for a one-shot start, `--demo`, an injected provider, a missing `--backend` value (refused by its
 * own check), and a canonical `--model <backend>/<model>`, which the model registry resolves.
 */
export function chatUnknownBackendText(args: readonly string[], io: ChatCommandIo): string | undefined {
  if (io.oneShot === true || io.provider !== undefined || args.includes("--demo")) return undefined;
  const env = io.env ?? process.env;
  const workspaceRoot = path.resolve(io.workspace ?? valueAfter(args, "--workspace") ?? process.cwd());
  let config: ChatConfig = {};
  try {
    config = loadChatConfig(workspaceRoot, env);
  } catch {
    // An unreadable config names no backend; the chat's own start reports it.
  }
  const cfgArgs = augmentArgsWithConfig(args, config, env);
  const backend = valueAfter(cfgArgs, "--backend");
  if (backend === undefined || backend.trim() === "" || backend.startsWith("-") || isChatBackendName(backend, env)) return undefined;
  const model = valueAfter(cfgArgs, "--model");
  if (model !== undefined && model.toLowerCase().startsWith(`${chatProviderBackendId(backend)}/`)) return undefined;
  const saved = savedBackendFile(args, cfgArgs, config, { workspaceRoot, env });
  return `${unknownBackendMessage({ lead: LEAD, typed: backend, env, ...(saved !== undefined ? { source: savedSource(saved), notShown: savedBackendNotShown(saved), hint: savedHint(saved) + HINT } : { hint: HINT }) })}\n`;
}

/** Writes {@link chatUnknownBackendText} and returns exit code 2 when it applies, else `undefined` (the start goes on). */
export function refuseUnknownChatBackend(args: readonly string[], io: ChatCommandIo): number | undefined {
  const text = chatUnknownBackendText(args, io);
  if (text === undefined) return undefined;
  if (args.includes("--json")) {
    writeOut(io, `${JSON.stringify({
      ok: false,
      cause: "startup-unknown-backend",
      error: text.trim()
    })}\n`);
  } else {
    writeOut(io, text);
  }
  return UNKNOWN_PROVIDER_EXIT_CODE;
}

import { savedBackendFile, savedBackendNotShown } from "../chat/config-model-choice.js"; // appended so no line above moves
