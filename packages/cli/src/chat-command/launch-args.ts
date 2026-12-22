/**
 * Two launch arguments `omega chat` used to drop without a word, both reached from scripts:
 *
 * - A prompt given as an argument (`omega chat --json "hello"`). Every token that is not a flag or a
 *   flag's value was ignored, so the command opened a session, read no turn, printed nothing and exited 0.
 *   {@link chatPromptArgument} collects those tokens; chat runs them as one turn and exits.
 * - `--model <backend>:<model>` with no `--backend`, the form `omega agents run --model` takes. The colon
 *   form is not a registry route (`<provider>/<model>`), so it was read as a bare model id with no backend,
 *   and chat fell back to the offline echo model. {@link expandBackendModelArgument} turns it into
 *   `--backend <backend> --model <model>`, so a missing key fails with that backend's own message.
 */
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog-data.js";
import type { ChatAttachmentRef } from "../chat/attachment-input.js";
import { chatLaunchFlagTakesValue } from "./launch-flag-redirects.js";
import { CHAT_TUI_VALUE_FLAGS } from "./tui-routing.js";

export interface ChatPromptArgument {
  /** The prompt: the positional tokens joined with single spaces. */
  readonly text: string;
  /** The launch arguments without the prompt tokens. */
  readonly rest: readonly string[];
}

export interface ChatAttachmentArguments {
  /** The launch arguments without attachment flags or their values. */
  readonly rest: readonly string[];
  /** Attachment paths in the order they appeared on the command line. */
  readonly attachments: readonly ChatAttachmentRef[];
}

/** Extract repeatable launch-level --image and --attach flags without changing their order. */
export function chatAttachmentArguments(args: readonly string[]): ChatAttachmentArguments {
  const rest: string[] = [];
  const attachments: ChatAttachmentRef[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    const equals = token.indexOf("=");
    const flag = equals < 0 ? token : token.slice(0, equals);
    if (flag !== "--image" && flag !== "--attach") {
      rest.push(token);
      continue;
    }
    const value = equals < 0 ? args[index + 1] : token.slice(equals + 1);
    if (value !== undefined && value.length > 0 && (equals >= 0 || !value.startsWith("--"))) {
      attachments.push({ kind: flag === "--image" ? "image" : "file", path: value });
      if (equals < 0) index += 1;
    }
  }
  return { rest, attachments };
}

/**
 * The positional tokens of a chat launch, joined into one prompt, or `undefined` when there are none.
 * A value flag consumes the next token when that token is not itself a flag, as `unknownChatTuiFlags`
 * and `valueAfter` read it, so `--continue "release notes"` keeps its title and `--model gpt-5` its value.
 * Tokens that start with `-` are never part of the prompt.
 */
export function chatPromptArgument(args: readonly string[]): ChatPromptArgument | undefined {
  const prompt: string[] = [];
  const rest: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      prompt.push(...args.slice(index + 1));
      break;
    }
    if (token.startsWith("-")) {
      rest.push(token);
      const takesValue = !token.includes("=") && chatLaunchFlagTakesValue(token, CHAT_TUI_VALUE_FLAGS);
      const next = args[index + 1];
      if (takesValue && next !== undefined && !next.startsWith("--")) {
        rest.push(next);
        index += 1;
      }
      continue;
    }
    prompt.push(token);
  }
  const text = prompt.join(" ").trim();
  return text.length > 0 ? { text, rest } : undefined;
}

/**
 * True when the caller explicitly passed a prompt argument that is empty/whitespace
 * (e.g. `omega chat ""` or `omega chat -p ""` or `omega chat -p`), so the CLI rejects it
 * immediately with a usage error instead of falling through into interactive mode.
 */
export function hasEmptyChatPromptArgument(args: readonly string[]): boolean {
  let sawPromptFlag = false;
  const prompt: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === "--") {
      prompt.push(...args.slice(index + 1));
      break;
    }
    if (token === "-p" || token === "--prompt") {
      sawPromptFlag = true;
      const next = args[index + 1];
      if (next === undefined || next.startsWith("--")) {
        return true;
      }
      prompt.push(next);
      index += 1;
      continue;
    }
    if (token.startsWith("--prompt=")) {
      sawPromptFlag = true;
      prompt.push(token.slice("--prompt=".length));
      continue;
    }
    if (token.startsWith("-")) {
      const takesValue = !token.includes("=") && chatLaunchFlagTakesValue(token, CHAT_TUI_VALUE_FLAGS);
      const next = args[index + 1];
      if (takesValue && next !== undefined && !next.startsWith("--")) {
        index += 1;
      }
      continue;
    }
    prompt.push(token);
  }
  if (prompt.length === 0) return sawPromptFlag;
  return prompt.join(" ").trim().length === 0;
}

/** One turn of input: the prompt, then end of input, so chat answers it and exits. */
export async function* singleTurnInput(text: string): AsyncIterable<string> {
  yield text;
}

/**
 * `--model <backend>:<model>` with no `--backend` becomes `--backend <backend> --model <model>` when
 * `<backend>` is a chat backend (`openai:gpt-4o-mini`, `ollama:qwen2.5:3b`). Anything else is returned
 * unchanged: an explicit `--backend` wins, and a colon inside a bare model id (`qwen2.5:3b`) is not a
 * backend name.
 */
export function expandBackendModelArgument(args: readonly string[]): readonly string[] {
  if (args.includes("--backend") || args.some((arg) => arg.startsWith("--backend="))) {
    return args;
  }
  const index = args.indexOf("--model");
  const value = index >= 0 ? args[index + 1] : undefined;
  const match = value === undefined ? null : /^([A-Za-z0-9._-]+):(\S.*)$/u.exec(value);
  if (match === null || chatProviderCatalogEntryForBackend(match[1]) === undefined) {
    return args;
  }
  return [...args.slice(0, index), "--backend", match[1]!, "--model", match[2]!, ...args.slice(index + 2)];
}
/**
 * `args` with every value flag given as `--flag=value` made into `--flag value`, the one form each reader knows. Left as
 * typed: what follows `--`, a switch or an unknown flag, a value that starts with `--` (the launch check refuses it, as it
 * does after a space, except in a title), and `--continue`, whose word is optional and may be the prompt instead of a title.
 */
export function splitChatFlagValues(args: readonly string[]): readonly string[] {
  const end = args.indexOf("--");
  return args.flatMap((token, index) => {
    const equals = token.indexOf("=");
    if (equals < 0 || (end >= 0 && index > end)) return [token];
    const flag = token.slice(0, equals), value = token.slice(equals + 1);
    if (flag === "--continue" || value.startsWith("--") || !chatLaunchFlagTakesValue(flag, CHAT_TUI_VALUE_FLAGS)) return [token];
    return [flag, value];
  });
}
