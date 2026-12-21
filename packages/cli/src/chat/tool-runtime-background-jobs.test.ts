// The chat tool runtime (`omega chat`, TUI and headless alike) registers background shell jobs; the lean core surface loads them on demand.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EchoModelProvider } from "@omega/core";
import { createChatToolRuntime } from "./tool-runtime.js";
import { resolveChatToolSurface } from "./tool-surface.js";

const roots: string[] = [];
afterAll(async () => { for (const root of roots) await rm(root, { recursive: true, force: true }); });

describe("16: omega chat and background shell jobs", () => {
  it("headless chat registers shell_output and shell_kill next to a shell that takes background", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "omega-chat-background-jobs-"));
    roots.push(root);
    const workspaceRoot = path.join(root, "workspace");
    await mkdir(workspaceRoot);
    const env = { HOME: root, PATH: process.env.PATH ?? "" } as NodeJS.ProcessEnv;
    const runtime = await createChatToolRuntime({
      provider: new EchoModelProvider(), config: {}, workspaceRoot, io: { env }, json: true, isTty: false,
      loadMcpTools: async () => ({ tools: [], notes: [], diagnostics: [] }),
      discoverPlatformTools: async () => ({ tools: [], notes: [] })
    });
    try {
      const names = runtime.tools.map((tool) => tool.name);
      expect(names).toEqual(expect.arrayContaining(["shell", "shell_output", "shell_kill"]));
      const shell = runtime.tools.find((tool) => tool.name === "shell")!;
      expect(Object.keys(shell.inputSchema.properties as object)).toEqual(expect.arrayContaining(["background", "wallClockMs"]));
      // The lean core surface stays as it is: the two tools load on demand and stay callable by name.
      expect(runtime.tools.find((tool) => tool.name === "shell_output")!.description).toContain("background:true");
      const surface = resolveChatToolSurface({ env: {}, tools: runtime.tools });
      expect(surface.deferred.has("shell")).toBe(false);
      expect(surface.deferred.has("shell_output")).toBe(false);
      expect(surface.deferred.has("shell_kill")).toBe(false);
    } finally {
      await runtime.dispose?.();
    }
  });
});
