import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { BRANDING_TAGLINE, BRANDING_TAGLINE_CHAT_ONLY } from "./components/Branding.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { createMockTuiController } from "./mock-controller.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";
import { CLAUDE_CODE_CHAT_ONLY_NOTE, isClaudeCodeRoute } from "../claude-code-chat-only.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => cleanup());

const STATUS: TuiStatus = {
  model: "claude-opus-5-5",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready",
};

const flat = (frame: string | undefined): string =>
  (frame ?? "")
    .replace(/[│╭╮╰╯─]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
const count = (text: string, needle: string): number => text.split(needle).length - 1;

function controllerWithStatusPush(): {
  controller: ChatTuiController;
  push: (status: Partial<TuiStatus>) => void;
} {
  const base = createMockTuiController({ schedule: () => {} });
  let handlers: TuiEventHandlers | undefined;
  return {
    controller: {
      ...base,
      start(nextHandlers) {
        handlers = nextHandlers;
        void base.start(nextHandlers);
      },
    },
    push: (status) => handlers?.onStatus(status),
  };
}

describe("claude-code chat-only onboarding copy", () => {
  it("recognizes bare and model-qualified claude-code routes only", () => {
    expect(isClaudeCodeRoute("claude-code")).toBe(true);
    expect(isClaudeCodeRoute("claude-code:opus-5-5")).toBe(true);
    expect(isClaudeCodeRoute("anthropic")).toBe(false);
    expect(isClaudeCodeRoute("claude-opus-5-5")).toBe(false);
    expect(isClaudeCodeRoute(undefined)).toBe(false);
  });

  it("starts with an honest chat-only welcome and no tool examples", async () => {
    const { controller } = controllerWithStatusPush();
    const { lastFrame } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...STATUS, providerId: "claude-code:opus-5-5" }}
        columns={110}
      />,
    );

    await vi.waitFor(() => expect(flat(lastFrame())).toContain(BRANDING_TAGLINE_CHAT_ONLY));
    const frame = flat(lastFrame());
    expect(frame).not.toContain(BRANDING_TAGLINE);
    expect(frame).not.toContain("explain this repo");
    expect(frame).not.toContain(CLAUDE_CODE_CHAT_ONLY_NOTE);
  });

  it("adds the switch note once when claude-code is selected after the welcome", async () => {
    const { controller, push } = controllerWithStatusPush();
    const { lastFrame } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={140} />,
    );

    await vi.waitFor(() => expect(flat(lastFrame())).toContain(BRANDING_TAGLINE));
    push({ providerId: "claude-code:opus-5-5" });
    await vi.waitFor(() => expect(flat(lastFrame())).toContain(CLAUDE_CODE_CHAT_ONLY_NOTE));

    push({ providerId: "anthropic" });
    push({ providerId: "claude-code:sonnet" });
    await vi.waitFor(() => expect(count(flat(lastFrame()), CLAUDE_CODE_CHAT_ONLY_NOTE)).toBe(1));
  });

  it("keeps the normal welcome for other providers", async () => {
    const { controller } = controllerWithStatusPush();
    const { lastFrame } = render(
      <ChatApp
        controller={controller}
        initialStatus={{ ...STATUS, providerId: "anthropic" }}
        columns={110}
      />,
    );

    await vi.waitFor(() => expect(flat(lastFrame())).toContain(BRANDING_TAGLINE));
    expect(flat(lastFrame())).toContain("explain this repo");
    expect(flat(lastFrame())).not.toContain(CLAUDE_CODE_CHAT_ONLY_NOTE);
  });
});
