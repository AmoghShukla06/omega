// Offline echo model identification and real-model switching catalog.

export function isEchoModel(model: string | null | undefined): boolean {
  return typeof model === "string" && model.trim().toLowerCase() === "echo";
}

export interface RealModelOption {
  readonly provider: string;
  readonly label: string;
  readonly model: string;
  readonly envVar: string;
}

/** Standard real-model targets offered when switching an entry off the offline echo stub. */
export const REAL_MODEL_OPTIONS: readonly RealModelOption[] = [
  { provider: "openai", label: "OpenAI", model: "openai:gpt-4o-mini", envVar: "OPENAI_API_KEY" },
  { provider: "anthropic", label: "Anthropic", model: "anthropic:claude-sonnet-4-5", envVar: "ANTHROPIC_API_KEY" },
  { provider: "google", label: "Google Gemini", model: "google:gemini-3.5-flash-lite", envVar: "GEMINI_API_KEY" },
  { provider: "openrouter", label: "OpenRouter", model: "openrouter:openai/gpt-4o-mini", envVar: "OPENROUTER_API_KEY" }
];

export const ECHO_RUN_COST_TEXT = "free · offline echo model";
export const ECHO_RUN_COST_HINT = "Echo runs offline on this machine and repeats your message. Switch to a real model to get live LLM answers.";
export const ECHO_NOTICE_TEXT = "Answered by the offline echo model (repeats your message).";
