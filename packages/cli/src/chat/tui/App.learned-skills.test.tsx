import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import { COMPOSER_ALT_ENTER_MS } from "./terminal-input.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

/**
 * SW-TOOLS-11: the full-screen `/skills` lists the learned skills and runbooks the session loaded, each marked LEARNED
 * with its source and admission (the rows come from the controller's listLearnedSkills, learned-skills-loader.ts), after
 * the tools Omega built for itself. At 129b30f3e it listed forged tools only, and its empty state claimed Omega "gets
 * more capable the more you use it" (claim ban, ruling 176). Drives the real App through stdin, like App.test.tsx.
 */

vi.mock("../reusable-login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../reusable-login.js")>()),
  detectReusableLogins: () => []
}));

const { render, cleanup: cleanupInkRenders } = createTrackedInkRenderer();
afterEach(cleanupInkRenders);

const STATUS: TuiStatus = {
  model: "fixture",
  branch: "main",
  sandbox: true,
  turn: 0,
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
  costPriced: false,
  bgTasks: 0,
  busy: false,
  statusLabel: "ready"
};

const settleInkInput = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function submitLine(stdin: { write: (s: string) => void }, lastFrame: () => string | undefined, line: string): Promise<void> {
  stdin.write(line);
  await vi.waitFor(() => expect(lastFrame() ?? "").toContain(line));
  await settleInkInput();
  stdin.write(String.fromCharCode(27));
  await vi.waitFor(() => expect(lastFrame() ?? "").not.toMatch(/run command/i));
  await settleInkInput();
  await new Promise((resolve) => setTimeout(resolve, COMPOSER_ALT_ENTER_MS + 10));
  stdin.write("\r");
}

function controllerWith(learned: readonly string[]): ChatTuiController {
  return {
    start(h: TuiEventHandlers) { h.onStatus({ statusLabel: "ready", busy: false }); },
    stop() {},
    submit() {},
    interrupt() {},
    resolveApproval() {},
    dispatchSlash() {},
    listForgedSkills: () => [],
    listLearnedSkills: () => learned
  };
}

const ROW = "  • release-notes — Draft release notes from merged pull requests  [LEARNED learned skill · applied (review learnrev_1 by support-lead) · .omega/learning-skills.json (learnskill_1)]";

describe("SW-TOOLS-11: the full-screen /skills lists learned skills", () => {
  it("shows each loaded learned skill marked LEARNED with its admission and source", async () => {
    const controller = controllerWith(["◇ Learned skills loaded this session (1; the model reads one with load_skill; none grants a permission):", ROW]);
    const { lastFrame, stdin } = render(<ChatApp controller={controller} initialStatus={STATUS} columns={240} />);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    await submitLine(stdin, lastFrame, "/skills");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("LEARNED learned skill"));
    const frame = lastFrame() ?? "";
    expect(frame).toContain("applied (review learnrev_1 by support-lead)");
    expect(frame).toContain(".omega/learning-skills.json (learnskill_1)");
    expect(frame).toContain("No custom tools listed.");
    expect(frame).toContain("◇ No custom tools listed.");
    expect(frame).not.toContain("more capable the more you use it");
  });
});
