import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { commandPaletteRecords } from "./command-palette.js";
import { createFailoverSlashCommand, type ChatFailoverRuntimeState } from "./failover-surface.js";

function capture(): {
  readonly stdout: { write(value: string): boolean };
  readonly text: () => string;
} {
  const values: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        values.push(value);
        return true;
      },
    },
    text: () => values.join(""),
  };
}

describe("/failover", () => {
  it("reports and changes the live policy without starting a model turn", async () => {
    const out = capture();
    let state: ChatFailoverRuntimeState = {
      enabled: true,
      chain: "openrouter:openai/gpt-5.5, anthropic:claude-opus-4-8",
    };
    const registry = new ChatSlashRegistry().register(
      createFailoverSlashCommand({
        io: { stdout: out.stdout },
        json: true,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
      }),
    );

    await expect(registry.dispatch("/failover --json", undefined)).resolves.toBe(true);
    await expect(
      registry.dispatch("/failover off chain=google:gemini-2.5-flash --json", undefined),
    ).resolves.toBe(true);

    const lines = out
      .text()
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as { failover?: Record<string, unknown> });
    expect(lines[0]?.failover).toMatchObject({
      enabled: true,
      changed: false,
      chain: ["openrouter:openai/gpt-5.5", "anthropic:claude-opus-4-8"],
    });
    expect(lines[1]?.failover).toMatchObject({
      enabled: false,
      changed: true,
      chain: ["google:gemini-2.5-flash"],
    });
    expect(state).toEqual({ enabled: false, chain: "google:gemini-2.5-flash" });
  });

  it("rejects malformed chains without changing the active policy", async () => {
    const out = capture();
    let state: ChatFailoverRuntimeState = { enabled: true, chain: "openrouter:openai/gpt-5.5" };
    const registry = new ChatSlashRegistry().register(
      createFailoverSlashCommand({
        io: { stdout: out.stdout },
        json: true,
        getState: () => state,
        setState: (next) => {
          state = next;
        },
      }),
    );

    await expect(registry.dispatch("/failover chain=openrouter --json", undefined)).resolves.toBe(
      true,
    );
    expect(state).toEqual({ enabled: true, chain: "openrouter:openai/gpt-5.5" });
    expect(out.text()).toContain('"reason":"invalid-failover-setting"');
  });

  it("is listed with the other commands under its own summary, as /ingest is under memory", () => {
    const command = createFailoverSlashCommand({
      io: {},
      json: true,
      getState: () => ({ enabled: true, chain: "" }),
      setState: () => undefined,
    });
    const listed = new Map(commandPaletteRecords([]).map((row) => [row.name, row]));
    expect(listed.get("/failover")).toMatchObject({ category: "setup", summary: command.summary });
    expect(listed.get("/ingest")).toMatchObject({ category: "memory" });
  });
});
