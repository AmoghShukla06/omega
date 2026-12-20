import { InMemoryMemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createIncognitoSlashCommand } from "./incognito-surface.js";
import { withIncognitoMemoryWrites } from "./memory-tools.js";

function output() {
  const chunks: string[] = [];
  return {
    io: {
      stdout: {
        write: (value: string) => {
          chunks.push(value);
          return true;
        },
      },
    },
    text: () => chunks.join(""),
  };
}

describe("/incognito", () => {
  it("enables the mode once and emits an honest human receipt", async () => {
    const out = output();
    let enabled = false;
    let enableCalls = 0;
    const command = createIncognitoSlashCommand({
      io: out.io,
      json: false,
      isIncognito: () => enabled,
      enableIncognito: () => {
        enabled = true;
        enableCalls += 1;
      },
    });

    await command.run("/incognito", {});
    await command.run("/incognito", {});

    expect(enabled).toBe(true);
    expect(enableCalls).toBe(1);
    expect(out.text()).toContain(
      "New turns will not be saved to the transcript, memory, learning, or trajectory store.",
    );
  });

  it("blocks runtime-owned memory writes when the mode is enabled", async () => {
    let enabled = false;
    const memory = withIncognitoMemoryWrites(new InMemoryMemoryStore(), () => enabled);
    const record = {
      scope: "workspace" as const,
      workspaceId: "project",
      agentId: "omega-chat",
      content: "private fact",
      tags: ["test"],
      importance: 0.5,
    };

    await expect(memory.put(record)).resolves.toMatchObject({ content: "private fact" });
    enabled = true;
    await expect(memory.put(record)).rejects.toThrow("incognito");
  });

  it("returns a machine-readable receipt", async () => {
    const out = output();
    const command = createIncognitoSlashCommand({
      io: out.io,
      json: true,
      isIncognito: () => true,
      enableIncognito: () => {
        throw new Error("must not be called");
      },
    });

    await command.run("/incognito", {});

    expect(JSON.parse(out.text())).toEqual({
      incognito: {
        command: "/incognito",
        ok: true,
        enabled: true,
        detail:
          "Incognito is on for this chat. New turns will not be saved to the transcript, memory, learning, or trajectory store.",
      },
    });
  });
});
