import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createBuildAgentSlashCommand, type BuildAgentSandbox } from "./build-agent-surface.js";

function capture(): {
  readonly stdout: { write(value: string): boolean };
  readonly text: () => string;
} {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      },
    },
    text: () => chunks.join(""),
  };
}

function sandbox(files: Map<string, string>): BuildAgentSandbox {
  return {
    async readFile(path) {
      const content = files.get(path);
      if (content === undefined) throw new Error("not found");
      return content;
    },
    async writeFile(path, content) {
      files.set(path, content);
    },
  };
}

describe("agent build slash surface", () => {
  it("shows a draft card and writes only after confirmation", async () => {
    const files = new Map<string, string>();
    const out = capture();
    const confirmations: string[] = [];
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createBuildAgentSlashCommand({
        sandbox: sandbox(files),
        io: { stdout: out.stdout },
        json: false,
        getModel: () => "echo",
        confirm: async (request) => {
          confirmations.push(request.detail ?? "");
          return true;
        },
      }),
    );

    await expect(
      registry.dispatch("/build triage support tickets with approval", undefined),
    ).resolves.toBe(true);

    expect(files.has("omega.agent.json")).toBe(true);
    expect(files.has("omega.workflow.json")).toBe(true);
    expect(out.text()).toContain("Agent draft:");
    expect(out.text()).toContain("omega.agent.json");
    expect(out.text()).toContain("omega.workflow.json");
    expect(out.text()).toContain("Draft hash:");
    expect(confirmations[0]).toContain("Model: echo");
    expect(confirmations[0]).toContain("Tools:");
  });

  it("refuses a stale draft when a target changes while confirmation is pending", async () => {
    const files = new Map<string, string>();
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createBuildAgentSlashCommand({
        sandbox: sandbox(files),
        io: { stdout: out.stdout },
        json: false,
        getModel: () => "echo",
        confirm: async () => {
          files.set("omega.agent.json", "edited by another process");
          return true;
        },
      }),
    );

    await expect(registry.dispatch("/build answer customer questions", undefined)).resolves.toBe(
      true,
    );

    expect(files.get("omega.agent.json")).toBe("edited by another process");
    expect(files.has("omega.workflow.json")).toBe(false);
    expect(out.text()).toContain("target files changed after the draft was shown");
  });

  it("lists overwrites in the draft and keeps them gated", async () => {
    const files = new Map<string, string>([["omega.agent.json", "existing agent"]]);
    const out = capture();
    let confirmed = false;
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(
      createBuildAgentSlashCommand({
        sandbox: sandbox(files),
        io: { stdout: out.stdout },
        json: false,
        getModel: () => "echo",
        confirm: async (request) => {
          confirmed =
            request.risk === "high" &&
            request.detail?.includes("overwrite omega.agent.json") === true;
          return false;
        },
      }),
    );

    await expect(registry.dispatch("/build summarize documents", undefined)).resolves.toBe(true);

    expect(confirmed).toBe(true);
    expect(files.get("omega.agent.json")).toBe("existing agent");
    expect(out.text()).toContain("~ omega.agent.json (overwrite)");
    expect(out.text()).toContain("Agent draft not written");
  });
});
