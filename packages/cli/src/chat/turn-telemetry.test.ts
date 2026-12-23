import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { getTelemetryClient, resetTelemetryClientForTests } from "../telemetry/client.js";

describe("the tui_turn_completed event of a line-mode chat", () => {
  let workspace: string | undefined;

  afterEach(() => {
    resetTelemetryClientForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (workspace !== undefined) rmSync(workspace, { recursive: true, force: true, maxRetries: 3 });
  });

  it("reports is_streamed as true or false", async () => {
    workspace = mkdtempSync(path.join(tmpdir(), "omega-turn-telemetry-"));
    vi.stubEnv("HOME", workspace);
    vi.stubEnv("OMEGA_HOME", path.join(workspace, ".omega-home"));
    resetTelemetryClientForTests();
    const capture = vi.spyOn(getTelemetryClient(), "capture");
    const code = await chatCommand(["--lean", "--no-learning", "--trust-directory", "trusted"], {
      workspace,
      isTty: false,
      provider: {
        id: "local-stub",
        supports: ["text"],
        generate: async () => ({ content: "two lines" }),
      },
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      stdout: { write: () => true },
      stdin: (async function* () {
        yield "summarize the notes\n";
      })(),
    });
    expect(code).toBe(0);
    const turns = capture.mock.calls.filter(([event]) => event === "tui_turn_completed");
    expect(turns.map(([, properties]) => properties?.is_streamed)).toEqual([true]);
  });
});
