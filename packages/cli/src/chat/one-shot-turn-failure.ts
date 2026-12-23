/**
 * A failed turn when the prompt was given as an argument (`omega chat --backend ollama --model qwen2.5:3b "hello"`).
 *
 * That launch is one turn: when the model call fails after a good start (the model does not exist, the key is
 * wrong, the server is down), chat has nothing left to run. The interactive recovery copy ("the session is still
 * alive", "/retry starts a fresh model turn") would point at a prompt that is gone. This module says what failed,
 * in the provider's own words, the fix for that cause, and the commands that work from the shell: fix it and run
 * the same command again, or reopen the saved session with the same backend and model
 * (`omega chat --session <id> --backend ollama --model qwen2.5:3b`), with the message in its transcript. A bare
 * `omega chat --continue` would reopen it on the configured default backend, often the offline echo model, so the
 * resume command carries the launch's own --backend and --model. The caller exits 1.
 */
import { VENDOR_PROFILES } from "../connect/backend.js";
import { isAuthError, isModelUnavailableError, isNetworkError, isQuotaError, isRateLimitError } from "./auth-error-hint.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog.js";
import { requestedChatBackend } from "./requested-backend.js";
import { safeTuiDetailText } from "./tui/error-safety.js";
import { oneLine, truncateText, valueAfter } from "./utils.js";

export type OneShotTurnFailureCause = "credential" | "model-not-found" | "unreachable" | "rate-limit" | "quota" | "other";

export interface OneShotTurnFailureInput {
  /** The provider error, as the turn raised it. */
  readonly message: string;
  /** The backend the launch asked for (`--backend`, or the vendor prefix of `--model`); undefined when none was named. */
  readonly backend?: string;
  readonly model: string;
  /** The session that holds the failed message; undefined when nothing was saved. */
  readonly sessionId?: string;
  /** The shell command that reopens that session on the launch's backend and model (see {@link oneShotFailureContext}). */
  readonly resume?: string;
}

export interface OneShotTurnFailure {
  readonly protocol: "omega-chat-one-shot-turn-failure/v0";
  readonly status: "failed";
  readonly summary: string;
  readonly cause: { readonly kind: OneShotTurnFailureCause; readonly detail: string };
  readonly fix: string;
  /** Shell commands, in the order to try them. Never a slash command: there is no session to type it into. */
  readonly next: readonly string[];
  readonly session?: { readonly id: string; readonly resume: string };
}

const NOT_FOUND = /(^|[^0-9])404([^0-9]|$)|not[_ ]found|unknown model|no such model|does not exist|invalid model/iu;

/** The provider's own words: `401 Incorrect API key provided: ...` from `Model provider x failed: 401 {"error":{...}}`. */
export function oneShotFailureDetail(message: string): string {
  const flat = oneLine(message);
  const body = /(?:^|\s)(\d{3})\s*(\{.*\})\s*$/u.exec(flat);
  if (body !== null) {
    try {
      const parsed = JSON.parse(body[2]!) as { error?: { message?: unknown } | string; message?: unknown };
      const text = typeof parsed.error === "string" ? parsed.error : parsed.error?.message ?? parsed.message;
      if (typeof text === "string" && text.trim().length > 0) {
        return truncateText(safeTuiDetailText(`${body[1]} ${oneLine(text)}`, Number.MAX_SAFE_INTEGER), 300);
      }
    } catch {
      // Not JSON after all: the whole line below.
    }
  }
  const stripped = flat.replace(/^Model provider \S+ failed:\s*/u, "");
  return truncateText(safeTuiDetailText(stripped.length > 0 ? stripped : "the provider returned an empty error", Number.MAX_SAFE_INTEGER), 300);
}

export function classifyOneShotTurnFailure(message: string): OneShotTurnFailureCause {
  if (isAuthError(message)) return "credential";
  if (isQuotaError(message)) return "quota";
  if (isRateLimitError(message)) return "rate-limit";
  if (isNetworkError(message)) return "unreachable";
  if (NOT_FOUND.test(message) || isModelUnavailableError(message)) return "model-not-found";
  return "other";
}

export function buildOneShotTurnFailure(input: OneShotTurnFailureInput): OneShotTurnFailure {
  const kind = classifyOneShotTurnFailure(input.message);
  const detail = oneShotFailureDetail(input.message);
  const entry = chatProviderCatalogEntryForBackend(input.backend);
  const backend = entry?.backend ?? input.backend?.trim().toLowerCase();
  const name = backend ?? "the model backend";
  const again = "then run this command again";
  const fixes: { fix: string; next: string[] } = (() => {
    switch (kind) {
      case "credential":
        return entry?.credential === "omega-connect"
          ? { fix: `${name} refused the key. Store a working one with \`omega login ${entry.backend} --api-key\`${entry.apiKeyEnv !== undefined ? ` (or set ${entry.apiKeyEnv})` : ""}, ${again}.`, next: [`omega login ${entry.backend} --api-key`] }
          : entry?.credential === "service-account" && entry.apiKeyEnv !== undefined
            ? { fix: `${name} refused the credential. Point ${entry.apiKeyEnv} at a service-account key file that can use this model, ${again}.`, next: [] }
            : { fix: `${name} refused the credential. Fix it, ${again}.`, next: [] };
      case "model-not-found":
        return backend === "ollama"
          ? { fix: `Ollama has no model named "${input.model}". Download it with \`ollama pull ${input.model}\`, or pick one that \`ollama list\` shows, ${again}.`, next: [`ollama pull ${input.model}`, "ollama list"] }
          : isModelUnavailableError(input.message)
            ? { fix: `${name} says "${input.model}" is not available on this account. Pick another model (\`omega models\` lists them) or check that the account's plan includes it, ${again}.`, next: ["omega models"] }
            : { fix: `${name} has no model named "${input.model}". \`omega models\` lists the model ids this install knows; run this command again with one of them.`, next: ["omega models"] };
      case "unreachable":
        return entry?.vendor !== undefined && VENDOR_PROFILES[entry.vendor].keyless === true
          ? { fix: `Omega could not reach the ${name} server. Start it${backend === "ollama" ? " (`ollama serve`), or point OLLAMA_HOST at it" : ""}, ${again}.`, next: backend === "ollama" ? ["ollama serve"] : [] }
          : { fix: `Omega could not reach ${name}. Check the network connection, ${again}.`, next: [] };
      case "rate-limit":
        return { fix: `${name} is rate-limiting or overloaded. Wait a minute, ${again}.`, next: [] };
      case "quota":
        return { fix: `The ${name} account is out of credit or quota. Add credit with the provider, ${again}.`, next: [] };
      default:
        return { fix: `Fix the cause above, ${again}.`, next: [] };
    }
  })();
  const resume = input.sessionId === undefined ? undefined : input.resume ?? `omega chat --session ${input.sessionId}`;
  return {
    protocol: "omega-chat-one-shot-turn-failure/v0",
    status: "failed",
    summary: resume !== undefined
      ? `The message was not answered, and chat has exited. It is saved: after the fix, ${resume} reopens the session.`
      : "The message was not answered, and chat has exited.",
    cause: { kind, detail },
    fix: fixes.fix,
    next: [...fixes.next, ...(resume !== undefined ? [resume] : [])],
    ...(input.sessionId !== undefined && resume !== undefined ? { session: { id: input.sessionId, resume } } : {})
  };
}

/** The human block: what failed, the fix, and where the message is kept. Printed once; the caller exits 1. */
export function formatOneShotTurnFailure(failure: OneShotTurnFailure): string {
  return [
    "",
    `  ✗ The message failed: ${failure.cause.detail}`,
    `  Fix: ${failure.fix}`,
    ...(failure.session !== undefined
      ? [`  The message is saved in session ${failure.session.id}. After the fix, \`${failure.session.resume}\` reopens it.`]
      : ["  The message was not saved."]),
    ""
  ].join("\n");
}

/**
 * What the failure needs from the chat loop: the backend the launch asked for, the model, the session that holds
 * the message (none when the session store failed and the session is ephemeral), and the command that reopens
 * that session with the launch's own --backend and --model, so the reopened session talks to the same model.
 */
export function oneShotFailureContext(
  args: readonly string[],
  model: string,
  sessionId: string,
  sessionRecordId: string
): Omit<OneShotTurnFailureInput, "message"> {
  const backend = requestedChatBackend(args);
  const saved = !sessionRecordId.startsWith("chat-ephemeral-");
  const flags = (["--backend", "--model"] as const).flatMap((flag) => {
    const value = valueAfter(args, flag);
    return value === undefined ? [] : [flag, shellWord(value)];
  });
  return {
    ...(backend !== undefined ? { backend } : {}),
    model: modelOnBackend(args, model),
    ...(saved ? { sessionId, resume: ["omega chat --session", sessionId, ...flags].join(" ") } : {})
  };
}

/**
 * The model id the backend was asked for. `--model ollama/qwen2.5:3b` with no --backend runs `qwen2.5:3b` on ollama,
 * so the fix says `ollama pull qwen2.5:3b`, not `ollama pull ollama/qwen2.5:3b`. With --backend the id is passed whole
 * (`--backend openrouter --model openai/gpt-4o-mini` is an OpenRouter model id).
 */
function modelOnBackend(args: readonly string[], model: string): string {
  const slash = model.indexOf("/");
  if (valueAfter(args, "--backend") !== undefined || slash <= 0) return model;
  return chatProviderCatalogEntryForBackend(model.slice(0, slash)) !== undefined ? model.slice(slash + 1) : model;
}

/** A flag value as a shell word: bare when it is plain, single-quoted otherwise. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:@+=-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}
