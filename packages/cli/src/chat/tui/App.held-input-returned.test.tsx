import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatApp } from "./App.js";
import { createTrackedInkRenderer } from "./ink-test-renderer.test-helper.js";
import type { ChatTuiController, TuiEventHandlers, TuiStatus } from "./types.js";

const { render, cleanup } = createTrackedInkRenderer();
afterEach(cleanup);

const STATUS: TuiStatus = {
  model: "fixture",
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

describe("messages a failed start could not run", () => {
  it("come back to the composer in full, before what is being typed", async () => {
    let handlers: TuiEventHandlers | undefined;
    const submitted: string[] = [];
    const controller = {
      start(next: TuiEventHandlers) {
        handlers = next;
      },
      submit(text: string) {
        submitted.push(text);
      },
      interrupt() {},
      resolveApproval() {},
      stop() {},
    } as unknown as ChatTuiController;
    const { stdin, lastFrame } = render(
      <ChatApp controller={controller} initialStatus={STATUS} columns={100} />,
    );
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("type a task"));
    for (const ch of "half typed") stdin.write(ch);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("half typed"));

    const long = `review ${"every row of ".repeat(12)}the export`;
    for (const text of ["first message", long]) handlers!.onTextReturned!(text);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("first message"));
    stdin.write("\r");
    await vi.waitFor(() => expect(submitted).toEqual([`first message\n${long}\nhalf typed`]));
  });
});
