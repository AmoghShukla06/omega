import { describe, expect, it } from "vitest";
import { InMemoryOmegaDurableTaskJournalStore } from "@omega/core";
import {
  brownoutReason,
  countSucceededCheckpoints,
  crossesPlanToMeteredFailover,
  decideTurnRecovery,
  durableTurnRunId,
  failoverChainEntryKey,
  failoverContextWindow,
  formatFailoverReceipt,
  formatFailoverRollbackReceipt,
  formatResumeReceipt,
  isModelFamilyFailure,
  isVendorBrownout,
  meteredFailoverPermission,
  modelSwitchCommand,
  paidRouteCardDetail,
  pickFailoverChainCandidate,
  pickFailoverProvider,
  parseProviderFailoverChain,
  remoteChatRouteBlockReason,
  localOnlyChatEnabled,
  type TurnRecoveryInput
} from "./durable-turn.js";
import type { TuiModelOption } from "./tui/types.js";

const gemini: TuiModelOption = { vendor: "google", label: "Google (Gemini)", defaultModel: "gemini-2.5-flash", configured: true, via: "env" };
const anthropic: TuiModelOption = { vendor: "anthropic", label: "Anthropic (Claude)", defaultModel: "claude-opus-4-8", configured: true, via: "connect", authMode: "apiKey" };
const anthropicOauth: TuiModelOption = { ...anthropic, authMode: "oauth" };
const customEnv: TuiModelOption = { vendor: "custom", label: "Custom", defaultModel: "custom-model", configured: true, via: "env" };
const openaiOff: TuiModelOption = { vendor: "openai", label: "OpenAI", defaultModel: "gpt-5.5", configured: false };
const ollama: TuiModelOption = { vendor: "ollama", label: "Ollama", defaultModel: "llama3.2", configured: true, via: "local" };

function input(over: Partial<TurnRecoveryInput> = {}): TurnRecoveryInput {
  return {
    error: new Error("429 too many requests"),
    aborted: false,
    budgetExhausted: false,
    visibleTrace: false,
    toolsStarted: 0,
    checkpointCount: 0,
    resumeReplaySafe: false,
    ...over
  };
}

describe("isVendorBrownout (W3-08)", () => {
  it("flags this-vendor-is-down failures that failing over could fix", () => {
    expect(isVendorBrownout(new Error("429 too many requests"))).toBe(true);
    expect(isVendorBrownout(Object.assign(new Error("provider failure"), { status: 429 }))).toBe(true);
    expect(isVendorBrownout(new Error("model overloaded"))).toBe(true);
    expect(isVendorBrownout(new Error("503 Service Unavailable"))).toBe(true);
    expect(isVendorBrownout(new Error("temporarily unavailable"))).toBe(true);
    expect(isVendorBrownout(new Error("gateway timeout"))).toBe(true);
  });
  it("does NOT flag purely local faults — switching vendor would not help", () => {
    expect(isVendorBrownout(new Error("fetch failed: ECONNRESET"))).toBe(false);
    expect(isVendorBrownout(new Error("getaddrinfo ENOTFOUND api.host"))).toBe(false);
    expect(isVendorBrownout(new Error("socket hang up EPIPE"))).toBe(false);
    expect(isVendorBrownout(new Error("401 Unauthorized: invalid api key"))).toBe(false);
  });
});

describe("isModelFamilyFailure", () => {
  it("recognizes provider model and tool-schema failures", () => {
    expect(isModelFamilyFailure(Object.assign(new Error("400 invalid tool schema"), { status: 400 }))).toBe(true);
    expect(isModelFamilyFailure(Object.assign(new Error("400 unknown field: tools"), { status: 400 }))).toBe(true);
    expect(isModelFamilyFailure(Object.assign(new Error("404 model not found"), { status: 404 }))).toBe(true);
    expect(isModelFamilyFailure(new Error("model not supported by this deployment"))).toBe(true);
  });

  it("does not classify a plain user bad request as a family failure", () => {
    expect(isModelFamilyFailure(new Error("400 invalid request: prompt is too long"))).toBe(false);
    expect(isModelFamilyFailure(new Error("400 invalid request field: city"))).toBe(false);
  });
});

describe("brownoutReason", () => {
  it("gives a plain-words cause for the failover receipt", () => {
    expect(brownoutReason(new Error("429 too many requests"))).toBe("rate limiting us");
    expect(brownoutReason(new Error("model overloaded"))).toBe("overloaded");
    expect(brownoutReason(new Error("service unavailable"))).toBe("unavailable");
    expect(brownoutReason(new Error("503 bad gateway"))).toBe("returning server errors");
    expect(brownoutReason(new Error("something odd"))).toBe("browning out");
  });
});

describe("pickFailoverProvider", () => {
  it("picks the next configured alternate that is not the current model or already tried", () => {
    const picked = pickFailoverProvider({ options: [gemini, anthropic, openaiOff], currentVendor: "google", tried: new Set() });
    expect(picked).toBe(anthropic);
  });
  it("skips unconfigured providers", () => {
    const picked = pickFailoverProvider({ options: [gemini, openaiOff], currentVendor: "google", tried: new Set() });
    expect(picked).toBeUndefined();
  });
  it("accepts configured env providers without stored auth metadata", () => {
    const picked = pickFailoverProvider({ options: [gemini, customEnv], currentVendor: "google", tried: new Set() });
    expect(picked).toBe(customEnv);
  });
  it("skips configured OAuth profiles whose stored token has not been validated", () => {
    const picked = pickFailoverProvider({ options: [gemini, anthropicOauth], currentVendor: "google", tried: new Set() });
    expect(picked).toBeUndefined();
  });
  it("does not mistake another endpoint or model from the active vendor for cross-vendor failover", () => {
    const alternateGoogleModel: TuiModelOption = {
      ...gemini,
      defaultModel: "gemini-2.5-pro",
    };
    const picked = pickFailoverProvider({
      options: [alternateGoogleModel, anthropic],
      currentVendor: "GOOGLE",
      tried: new Set(),
    });
    expect(picked).toBe(anthropic);
  });
  it("skips vendors already tried this turn (no ping-pong)", () => {
    const picked = pickFailoverProvider({ options: [gemini, anthropic], currentVendor: "google", tried: new Set(["ANTHROPIC"]) });
    expect(picked).toBeUndefined();
  });
  it("returns undefined when the only configured provider is the current one", () => {
    expect(pickFailoverProvider({ options: [gemini], currentVendor: "google", tried: new Set() })).toBeUndefined();
  });
  it("allows a different vendor even when it serves the same model id", () => {
    const sameModelOnAnthropic: TuiModelOption = {
      ...anthropic,
      defaultModel: gemini.defaultModel,
    };
    expect(pickFailoverProvider({
      options: [gemini, sameModelOnAnthropic],
      currentVendor: "google",
      tried: new Set(),
    })).toBe(sameModelOnAnthropic);
  });
  it("skips a target whose context window cannot hold the current prompt", () => {
    expect(failoverContextWindow(anthropic)).toBe(200_000);
    expect(pickFailoverProvider({
      options: [gemini, anthropic],
      currentVendor: "google",
      tried: new Set(),
      currentContextTokens: 200_001,
    })).toBeUndefined();
  });
  it("continues to a larger-window target after skipping a smaller one", () => {
    const openai: TuiModelOption = {
      vendor: "openai",
      label: "OpenAI",
      defaultModel: "gpt-5.5",
      configured: true,
      via: "env",
    };
    expect(pickFailoverProvider({
      options: [anthropic, openai],
      currentVendor: "google",
      tried: new Set(),
      currentContextTokens: 250_000,
    })).toBe(openai);
  });
});

describe("privacy-gated provider failover", () => {
  it("does not move a local session to a remote vendor unless explicitly allowed", () => {
    expect(pickFailoverProvider({
      options: [ollama, anthropic],
      currentVendor: "ollama",
      currentOption: ollama,
      tried: new Set(),
      env: {},
    })).toBeUndefined();
    expect(pickFailoverProvider({
      options: [ollama, anthropic],
      currentVendor: "ollama",
      currentOption: ollama,
      tried: new Set(),
      env: { OMEGA_ALLOW_REMOTE_FAILOVER: "1" },
    })).toBe(anthropic);
  });
  it("keeps failover local under OMEGA_OFFLINE, blocks remote routes under OMEGA_LOCAL_ONLY, and preserves managed provider policy", () => {
    expect(localOnlyChatEnabled({ OMEGA_OFFLINE: "1" })).toBe(true);
    expect(remoteChatRouteBlockReason({ option: anthropic, env: { OMEGA_OFFLINE: "1" } })).toBeUndefined();
    expect(remoteChatRouteBlockReason({ option: anthropic, env: { OMEGA_LOCAL_ONLY: "1" } })).toContain("Remote chat is disabled");
    expect(remoteChatRouteBlockReason({ option: ollama, env: { OMEGA_LOCAL_ONLY: "1" } })).toBeUndefined();
    expect(pickFailoverProvider({
      options: [ollama, anthropic],
      currentVendor: "ollama",
      currentOption: ollama,
      tried: new Set(),
      env: { OMEGA_OFFLINE: "1", OMEGA_ALLOW_REMOTE_FAILOVER: "1" },
      isProviderAllowed: () => false,
    })).toBeUndefined();
  });
});

describe("parseProviderFailoverChain", () => {
  it("parses ordered provider:model pairs, keeping slashes and colons in the model half", () => {
    expect(parseProviderFailoverChain("openrouter:openai/gpt-5.5, openrouter:qwen/qwen3-coder")).toEqual({
      ok: true,
      entries: [
        { vendor: "openrouter", model: "openai/gpt-5.5" },
        { vendor: "openrouter", model: "qwen/qwen3-coder" },
      ],
    });
    expect(parseProviderFailoverChain("ollama:llama3:70b")).toEqual({
      ok: true,
      entries: [{ vendor: "ollama", model: "llama3:70b" }],
    });
  });
  it("treats an unset or blank value as an empty chain (registry-only behavior)", () => {
    expect(parseProviderFailoverChain(undefined)).toEqual({ ok: true, entries: [] });
    expect(parseProviderFailoverChain("   ")).toEqual({ ok: true, entries: [] });
  });
  it("rejects the whole chain on any malformed segment (fail fast, never a partial chain)", () => {
    expect(parseProviderFailoverChain("openrouter").ok).toBe(false);
    expect(parseProviderFailoverChain("openrouter:openai/gpt-5.5,").ok).toBe(false);
    expect(parseProviderFailoverChain("openrouter:").ok).toBe(false);
    expect(parseProviderFailoverChain(":gpt-5.5").ok).toBe(false);
    expect(parseProviderFailoverChain("OPENROUTER:openai/gpt-5.5")).toEqual({
      ok: true,
      entries: [{ vendor: "openrouter", model: "openai/gpt-5.5" }],
    });
  });
});

describe("pickFailoverChainCandidate", () => {
  const openrouter: TuiModelOption = { vendor: "openrouter", label: "OpenRouter", defaultModel: "openai/gpt-4o-mini", configured: true, via: "env" };
  const chain = [
    { vendor: "openrouter", model: "openai/gpt-5.5" },
    { vendor: "openrouter", model: "qwen/qwen3-coder" },
  ];

  it("walks the chain in declared order, pinning each entry's model", () => {
    const picked = pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openai",
      currentModel: "gpt-5.6-terra",
      tried: new Set(),
    });
    expect(picked).toEqual({ vendor: "openrouter", model: "openai/gpt-5.5" });
  });
  it("advances to the next entry when the first was tried — same vendor, different model is allowed", () => {
    const picked = pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openrouter",
      currentModel: "openai/gpt-5.5",
      tried: new Set([failoverChainEntryKey(chain[0]!)]),
    });
    expect(picked).toEqual({ vendor: "openrouter", model: "qwen/qwen3-coder" });
  });
  it("skips the exact live route, per-turn vendor tries of OTHER vendors, and quarantines", () => {
    expect(pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openrouter",
      currentModel: "openai/gpt-5.5",
      tried: new Set(),
    })).toEqual({ vendor: "openrouter", model: "qwen/qwen3-coder" });
    expect(pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openai",
      currentModel: "gpt-5.6-terra",
      tried: new Set(["openrouter"]),
    })).toBeUndefined();
    expect(pickFailoverChainCandidate({
      chain,
      options: [openrouter],
      currentVendor: "openai",
      currentModel: "gpt-5.6-terra",
      tried: new Set(),
      quarantined: new Set(["openrouter"]),
    })).toBeUndefined();
  });
  it("requires the entry's vendor to be a configured env/apiKey registry provider", () => {
    const off: TuiModelOption = { ...openrouter, configured: false, via: "none" };
    const oauth: TuiModelOption = { ...openrouter, via: "connect", authMode: "oauth" };
    expect(pickFailoverChainCandidate({ chain, options: [off], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
    expect(pickFailoverChainCandidate({ chain, options: [oauth], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
    expect(pickFailoverChainCandidate({ chain, options: [], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
  });
  it("returns undefined for an empty chain so the caller keeps the registry pick", () => {
    expect(pickFailoverChainCandidate({ chain: [], options: [openrouter], currentVendor: "openai", currentModel: "x", tried: new Set() }))
      .toBeUndefined();
  });
  it("skips a chain model whose window cannot hold the current prompt", () => {
    expect(pickFailoverChainCandidate({
      chain: [{ vendor: "openrouter", model: "claude-opus-4-8" }],
      options: [openrouter],
      currentVendor: "google",
      currentModel: "gemini-2.5-flash",
      currentContextTokens: 200_001,
      tried: new Set(),
    })).toBeUndefined();
  });
});

describe("crossesPlanToMeteredFailover", () => {
  it("requires consent when a subscription route would switch to an env/API-key route", () => {
    expect(crossesPlanToMeteredFailover({ sourceBilling: "plan", target: gemini })).toBe(true);
    expect(crossesPlanToMeteredFailover({ sourceBilling: "plan", target: anthropic })).toBe(true);
  });

  it("does not gate metered-to-metered or subscription-only failover", () => {
    expect(crossesPlanToMeteredFailover({ sourceBilling: undefined, target: gemini })).toBe(false);
    expect(crossesPlanToMeteredFailover({ sourceBilling: "plan", target: anthropicOauth })).toBe(false);
  });
});

describe("meteredFailoverPermission", () => {
  it("asks interactively but denies headless crossings without explicit opt-in", () => {
    expect(meteredFailoverPermission({ crossesBillingBoundary: true, explicitOptIn: false, headless: false, canAsk: true })).toBe("ask");
    expect(meteredFailoverPermission({ crossesBillingBoundary: true, explicitOptIn: false, headless: true, canAsk: false })).toBe("deny");
  });

  it("allows an explicit opt-in and leaves same-billing recovery unchanged", () => {
    expect(meteredFailoverPermission({ crossesBillingBoundary: true, explicitOptIn: true, headless: true, canAsk: false })).toBe("allow");
    expect(meteredFailoverPermission({ crossesBillingBoundary: false, explicitOptIn: false, headless: true, canAsk: false })).toBe("allow");
  });
});

describe("decideTurnRecovery", () => {
  it("fails (rethrows) an aborted, exhausted, or fatal turn", () => {
    expect(decideTurnRecovery(input({ aborted: true }))).toEqual({ kind: "fail" });
    expect(decideTurnRecovery(input({ budgetExhausted: true }))).toEqual({ kind: "fail" });
    expect(decideTurnRecovery(input({ error: new Error("401 invalid api key") }))).toEqual({ kind: "fail" });
  });

  it("fails when visible narration already streamed — a re-run would duplicate it (no core narration replay)", () => {
    expect(decideTurnRecovery(input({ visibleTrace: true, failoverProvider: anthropic }))).toEqual({ kind: "fail" });
  });

  it("resumes past the W1-02 line when a real checkpoint exists and replay is vouched safe", () => {
    expect(decideTurnRecovery(input({ resumeReplaySafe: true, checkpointCount: 2, toolsStarted: 3 })))
      .toEqual({ kind: "resume", keptResults: 2 });
  });

  it("keeps the W1-02 floor: a started-but-unsucceeded tool with no safe checkpoint fails", () => {
    expect(decideTurnRecovery(input({ toolsStarted: 1, checkpointCount: 0 }))).toEqual({ kind: "fail" });
    // Even a checkpoint stays inert while the caller cannot vouch safe replay (the live default).
    expect(decideTurnRecovery(input({ toolsStarted: 1, checkpointCount: 2, resumeReplaySafe: false }))).toEqual({ kind: "fail" });
  });

  it("fails over in the clean window on a brownout with a configured alternate", () => {
    expect(decideTurnRecovery(input({ failoverProvider: anthropic })))
      .toEqual({ kind: "failover", provider: anthropic, reason: "rate limiting us" });
  });

  it("fails over a model-family rejection and names its cause", () => {
    expect(decideTurnRecovery(input({
      error: Object.assign(new Error("400 invalid tool schema"), { status: 400 }),
      failoverProvider: anthropic,
    }))).toEqual({ kind: "failover", provider: anthropic, reason: "tool schema rejected" });
    expect(decideTurnRecovery(input({
      error: Object.assign(new Error("404 model not found"), { status: 404 }),
      failoverProvider: anthropic,
    }))).toEqual({ kind: "failover", provider: anthropic, reason: "model unavailable" });
  });

  it("does not fail over a plain user bad request", () => {
    expect(decideTurnRecovery(input({
      error: new Error("400 invalid request: prompt is too long"),
      failoverProvider: anthropic,
      isTransient: () => true,
    }))).toEqual({ kind: "rerequest" });
  });

  it("re-requests the same provider on a brownout with no configured alternate", () => {
    expect(decideTurnRecovery(input())).toEqual({ kind: "rerequest" });
  });

  it("never re-requests a model the account cannot use; another vendor is the only recovery", () => {
    const error = new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}');
    // The full-screen chat treats any brownout (a 503 included) as failover-eligible.
    expect(decideTurnRecovery(input({ error, isTransient: isVendorBrownout }))).toEqual({ kind: "fail" });
    expect(decideTurnRecovery(input({ error, isTransient: isVendorBrownout, failoverProvider: anthropic })).kind).toBe("failover");
    expect(decideTurnRecovery(input({ error }))).toEqual({ kind: "fail" });
  });

  it("re-requests when a proxy's whole credential pool is cooling down (auth_unavailable alone)", () => {
    const error = new Error('Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: no auth available","type":"server_error"}}');
    expect(decideTurnRecovery(input({ error }))).toEqual({ kind: "rerequest" });
    expect(decideTurnRecovery(input({ error, isTransient: isVendorBrownout }))).toEqual({ kind: "rerequest" });
  });

  it("re-requests (does NOT fail over) on a local network fault even with an alternate configured", () => {
    expect(decideTurnRecovery(input({ error: new Error("fetch failed: ECONNRESET"), failoverProvider: anthropic })))
      .toEqual({ kind: "rerequest" });
  });

  it("does not resume when the checkpoint is empty even with replay vouched safe", () => {
    expect(decideTurnRecovery(input({ resumeReplaySafe: true, checkpointCount: 0, failoverProvider: anthropic })))
      .toEqual({ kind: "failover", provider: anthropic, reason: "rate limiting us" });
  });
});

describe("durableTurnRunId", () => {
  it("is stable for a given session + turn (identical across retries and re-submits)", () => {
    expect(durableTurnRunId({ sessionId: "chat-ab12", turn: 3 })).toBe("chat-turn-chat-ab12-3");
    expect(durableTurnRunId({ sessionId: "chat-ab12", turn: 3 })).toBe(durableTurnRunId({ sessionId: "chat-ab12", turn: 3 }));
  });
  it("falls back to a stable stem for a blank session id", () => {
    expect(durableTurnRunId({ sessionId: "  ", turn: 0 })).toBe("chat-turn-chat-0");
  });
});

describe("countSucceededCheckpoints", () => {
  it("counts only succeeded tool steps for the run id against the real durable journal store", async () => {
    const store = new InMemoryOmegaDurableTaskJournalStore();
    const runId = durableTurnRunId({ sessionId: "sess", turn: 4 });
    await store.save({ taskId: runId, epochId: "runtime", stepId: "call_0", idempotencyKey: `${runId}/runtime/call_0`, stepKind: "activity", status: "succeeded", result: { ok: true } });
    await store.save({ taskId: runId, epochId: "runtime", stepId: "call_1", idempotencyKey: `${runId}/runtime/call_1`, stepKind: "activity", status: "succeeded", result: 42 });
    await store.save({ taskId: runId, epochId: "runtime", stepId: "call_2", idempotencyKey: `${runId}/runtime/call_2`, stepKind: "activity", status: "started" });
    // A different run id must not leak in.
    await store.save({ taskId: "chat-turn-other-1", epochId: "runtime", stepId: "call_0", idempotencyKey: "chat-turn-other-1/runtime/call_0", stepKind: "activity", status: "succeeded", result: 1 });
    expect(await countSucceededCheckpoints(store, runId)).toBe(2);
  });
  it("is zero for a run id with no journaled steps", async () => {
    expect(await countSucceededCheckpoints(new InMemoryOmegaDurableTaskJournalStore(), "chat-turn-empty-0")).toBe(0);
  });
});

describe("receipts", () => {
  it("names the outgoing model, the honest cause, and the provider switched to", () => {
    expect(formatFailoverReceipt({ from: "gemini-2.5-flash", to: "Anthropic (Claude)", reason: "rate limiting us" }))
      .toBe("⇄ failover — gemini-2.5-flash was rate limiting us; switched to Anthropic (Claude), re-running this turn");
  });
  it("says the chat stays on a paid route, and what to type to go back", () => {
    const switchBack = modelSwitchCommand("openai", "gpt-5.4");
    expect(switchBack).toBe("/model openai gpt-5.4");
    expect(formatFailoverReceipt({ from: "gpt-5.4", to: "OpenRouter", reason: "at its limit", switchBack }))
      .toBe("⇄ failover — gpt-5.4 was at its limit; switched to OpenRouter, re-running this turn · every later message also goes to OpenRouter, which may charge for it; type /model openai gpt-5.4 to go back to the subscription");
    const detail = paidRouteCardDetail("OpenRouter", switchBack);
    expect(detail).toContain("this message and every later one in this chat go to OpenRouter");
    expect(detail).toContain("until you type /model openai gpt-5.4 to go back to the subscription");
  });
  it("names a smaller target context window so the switch is explicit", () => {
    expect(formatFailoverReceipt({
      from: "gemini-2.5-flash",
      to: "Anthropic (Claude)",
      reason: "rate limiting us",
      targetContextWindow: 200_000,
      currentContextWindow: 1_048_576,
    })).toContain("switched to Anthropic (Claude) (200k context window)");
  });
  it("reports a failed alternate as a rollback instead of a committed switch", () => {
    expect(formatFailoverRollbackReceipt({ target: "OpenRouter", restored: "gpt-5.6-terra" }))
      .toBe("⇄ automatic failover to OpenRouter did not complete; restored gpt-5.6-terra");
  });
  it("reports the kept tool-result count with correct pluralization", () => {
    expect(formatResumeReceipt(1)).toBe("↺ resumed from checkpoint — kept 1 tool result; continuing this turn");
    expect(formatResumeReceipt(3)).toBe("↺ resumed from checkpoint — kept 3 tool results; continuing this turn");
  });
});
