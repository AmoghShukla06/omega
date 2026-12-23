import { describe, expect, it } from "vitest";
import {
  buildOneShotTurnFailure,
  classifyOneShotTurnFailure,
  formatOneShotTurnFailure,
  oneShotFailureContext,
  oneShotFailureDetail
} from "./one-shot-turn-failure.js";
import { requestedChatBackend } from "./requested-backend.js";

const OLLAMA_404 =
  'Model provider nosuchmodel failed: 404 {"error":{"message":"model \'nosuchmodel\' not found","type":"not_found_error","param":null,"code":null}}\n';
const OPENAI_401 =
  'Model provider gpt-4o-mini failed: 401 {\n  "error": {\n    "message": "Incorrect API key provided: sk-test-****real.",\n    "type": "invalid_request_error",\n    "code": "invalid_api_key"\n  }\n}';

describe("one-shot turn failure", () => {
  it("reads the provider's own words out of the error body", () => {
    expect(oneShotFailureDetail(OLLAMA_404)).toBe("404 model 'nosuchmodel' not found");
    expect(oneShotFailureDetail(OPENAI_401)).toBe("401 Incorrect API key provided: sk-test-****real.");
    expect(oneShotFailureDetail("fetch failed")).toBe("fetch failed");
    expect(oneShotFailureDetail("Model provider x failed: socket hang up")).toBe("socket hang up");
  });

  it("classifies the cause", () => {
    expect(classifyOneShotTurnFailure(OLLAMA_404)).toBe("model-not-found");
    expect(classifyOneShotTurnFailure(OPENAI_401)).toBe("credential");
    expect(classifyOneShotTurnFailure("fetch failed")).toBe("unreachable");
    expect(classifyOneShotTurnFailure("429 Too Many Requests")).toBe("rate-limit");
    expect(classifyOneShotTurnFailure("insufficient_quota")).toBe("quota");
    expect(classifyOneShotTurnFailure("something else")).toBe("other");
  });

  it("calls a model the account cannot use a model problem, not a rate limit, even behind a 503", () => {
    const message = 'Model provider proxy failed: 503 {"error":{"message":"auth_unavailable: model_not_found: The example-model model is not supported when using Codex with a ChatGPT account.","type":"server_error"}}';
    expect(classifyOneShotTurnFailure(message)).toBe("model-not-found");
    const failure = buildOneShotTurnFailure({ message, backend: "openai", model: "example-model" });
    expect(failure.fix).toContain('"example-model" is not available on this account');
    expect(failure.fix).toContain("check that the account's plan includes it");
    expect(failure.fix).not.toMatch(/wait a minute|rate-limiting/iu);
    expect(failure.next).toEqual(["omega models"]);
  });

  it("names a fix that works from the shell, and never the session's /retry recovery", () => {
    const cases = [
      { message: OLLAMA_404, backend: "ollama", model: "nosuchmodel", fix: "ollama pull nosuchmodel" },
      { message: OPENAI_401, backend: "openai", model: "gpt-4o-mini", fix: "omega login openai --api-key" },
      { message: "fetch failed", backend: "ollama", model: "qwen2.5:3b", fix: "ollama serve" },
      { message: "404 model not found", backend: "openai", model: "gpt-9", fix: "omega models" }
    ];
    for (const entry of cases) {
      const failure = buildOneShotTurnFailure({ ...entry, sessionId: "chat-abc" });
      expect(failure.fix).toContain(entry.fix);
      expect(failure.next[0]).toBe(entry.fix);
      const text = `${formatOneShotTurnFailure(failure)}\n${JSON.stringify(failure)}`;
      expect(text).not.toMatch(/still alive|session is alive|\/retry|recoverable/u);
      expect(text).not.toContain("echo");
    }
  });

  it("points to the saved session only when the message was saved, with a resume command for the same model", () => {
    const saved = buildOneShotTurnFailure({
      message: OLLAMA_404,
      backend: "ollama",
      model: "nosuchmodel",
      sessionId: "chat-abc",
      resume: "omega chat --session chat-abc --backend ollama --model nosuchmodel"
    });
    expect(saved.session).toEqual({ id: "chat-abc", resume: "omega chat --session chat-abc --backend ollama --model nosuchmodel" });
    expect(saved.next.at(-1)).toBe("omega chat --session chat-abc --backend ollama --model nosuchmodel");
    expect(formatOneShotTurnFailure(saved)).toContain(
      "The message is saved in session chat-abc. After the fix, `omega chat --session chat-abc --backend ollama --model nosuchmodel` reopens it."
    );
    // A bare `omega chat --continue` reopens the session on the configured default backend (often echo): never suggested.
    expect(JSON.stringify(saved)).not.toContain("--continue");
    // A one-shot launch has no session to type a slash command into: the output names shell commands only.
    expect(`${formatOneShotTurnFailure(saved)}\n${JSON.stringify(saved)}`).not.toContain("/retry");
    const unsaved = buildOneShotTurnFailure({ message: OLLAMA_404, backend: "ollama", model: "nosuchmodel" });
    expect(unsaved.session).toBeUndefined();
    expect(unsaved.next.some((command) => command.startsWith("omega chat"))).toBe(false);
    expect(formatOneShotTurnFailure(unsaved)).toContain("The message was not saved.");
    expect(oneShotFailureContext(["--backend", "ollama"], "m", "chat-1", "chat-ephemeral-x")).toEqual({ backend: "ollama", model: "m" });
    expect(oneShotFailureContext(["--backend", "ollama", "--model", "qwen2.5:3b"], "qwen2.5:3b", "chat-1", "chat-1")).toEqual({
      backend: "ollama",
      model: "qwen2.5:3b",
      sessionId: "chat-1",
      resume: "omega chat --session chat-1 --backend ollama --model qwen2.5:3b"
    });
    expect(oneShotFailureContext(["--model", "openai/gpt-4o-mini"], "openai/gpt-4o-mini", "chat-2", "chat-2").resume).toBe(
      "omega chat --session chat-2 --model openai/gpt-4o-mini"
    );
    expect(oneShotFailureContext(["--backend", "custom", "--model", "my model's"], "m", "chat-3", "chat-3").resume).toBe(
      "omega chat --session chat-3 --backend custom --model 'my model'\\''s'"
    );
  });

  it("names the model the backend was asked for: --model ollama/<m> sends <m>, so the fix pulls <m>", () => {
    // It said `ollama pull ollama/nosuchmodel` while the server had been asked for `nosuchmodel`.
    const context = oneShotFailureContext(["--model", "ollama/nosuchmodel"], "ollama/nosuchmodel", "chat-4", "chat-4");
    expect(context).toMatchObject({ backend: "ollama", model: "nosuchmodel", resume: "omega chat --session chat-4 --model ollama/nosuchmodel" });
    const failure = buildOneShotTurnFailure({ message: OLLAMA_404, ...context });
    expect(failure.fix).toContain("`ollama pull nosuchmodel`");
    expect(failure.next[0]).toBe("ollama pull nosuchmodel");
    expect(JSON.stringify(failure)).not.toContain("pull ollama/");
    // With --backend the id is the backend's own: an OpenRouter model id keeps its vendor segment.
    expect(oneShotFailureContext(["--backend", "openrouter", "--model", "openai/gpt-4o-mini"], "openai/gpt-4o-mini", "c", "c").model).toBe("openai/gpt-4o-mini");
    // A slash that names no backend is part of the id.
    expect(oneShotFailureContext(["--model", "meta-llama/llama-3"], "meta-llama/llama-3", "c", "c").model).toBe("meta-llama/llama-3");
  });

  it("takes the requested backend from --backend or from a <vendor>/<model> route", () => {
    expect(requestedChatBackend(["--backend", "ollama", "--model", "x"])).toBe("ollama");
    expect(requestedChatBackend(["--model", "openai/gpt-4o-mini"])).toBe("openai");
    expect(requestedChatBackend(["--model", "meta-llama/llama-3"])).toBeUndefined();
    expect(requestedChatBackend(["--model", "gpt-4o-mini"])).toBeUndefined();
    expect(requestedChatBackend([])).toBeUndefined();
  });
});
