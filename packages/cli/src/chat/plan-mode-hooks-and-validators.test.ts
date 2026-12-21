// Two floors every tool call must meet, proven through the real chat runtime: a PreToolUse guard keeps
// guarding the reads plan mode allows, and an argument validator refuses a call whose tool never asks.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type LocalSandbox,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolApprovalPolicy,
  type ToolDefinition,
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatAgent } from "./agent-runtime.js";
import { chatApprovalRequirement, makeChatApproveTool } from "./approval-gate.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import type { ToolArgumentValidator } from "./tool-argument-validators.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function isolatedEnv(): NodeJS.ProcessEnv {
  const home = makeTempDir("omega-plan-floor-home-");
  return { PATH: process.env.PATH ?? "", HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
}

function localTool(
  name: string,
  readOnly: boolean,
  onRun: () => void,
  approval?: ToolApprovalPolicy,
): ToolDefinition {
  return {
    name,
    description: `${name} test tool`,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
    annotations: {
      readOnly,
      provenance: { kind: "local" },
      ...(approval !== undefined ? { approval } : {}),
    } as NonNullable<ToolDefinition["annotations"]>,
    execute() {
      onRun();
      return { ok: true };
    },
  };
}

function scriptedProvider(
  calls: readonly { readonly name: string; readonly path: string }[],
): ModelProvider {
  let turn = 0;
  return {
    id: "plan-floor-provider",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      turn += 1;
      if (turn === 1) {
        return {
          content: "Working.",
          toolCalls: calls.map((call, index) => ({
            id: `tc-${index}`,
            name: call.name,
            arguments: { path: call.path },
          })),
        };
      }
      return { content: "Done." };
    },
  };
}

describe("tool-call floors in the chat runtime", () => {
  it("keeps a PreToolUse deny hook on a plan-mode read, and skips hooks for calls plan mode refuses", async () => {
    const workspace = makeTempDir("omega-plan-floor-hooks-");
    const marker = path.join(workspace, "write-hook-ran.txt");
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    writeFileSync(
      path.join(workspace, ".omega", "hooks.json"),
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "file_read",
              command: [
                process.execPath,
                "-e",
                'process.stderr.write("no .env reads"); process.exit(2);',
              ],
            },
            {
              matcher: "file_write",
              command: [
                process.execPath,
                "-e",
                `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`,
              ],
            },
          ],
        },
      }),
    );
    const env = isolatedEnv();
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "plan-floor",
      env,
    });

    let reads = 0;
    const read = localTool("file_read", true, () => {
      reads += 1;
    });
    const write = localTool("file_write", false, () => undefined);
    const provider = scriptedProvider([
      { name: "file_read", path: ".env" },
      { name: "file_write", path: "a.txt" },
    ]);
    const approveTool: ToolApprovalHandler = () => ({ approved: true });
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [read, write],
      alwaysVisibleToolNames: [read.name, write.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      permissionMode: () => "plan",
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env },
      forgeHost: { workspaceRoot: workspace },
    });
    const agent = chatAgent(provider.id, [read, write], undefined, {
      toolSurface: runtime.toolSurface,
    });
    runtime.app.registerAgent(agent);

    await runtime.app.run(agent.spec.id, { input: "look around" });

    expect(reads).toBe(0);
    expect(existsSync(marker)).toBe(false);
  });

  it("never runs an approval-never tool whose arguments fail a validator", async () => {
    const workspace = makeTempDir("omega-plan-floor-validators-");
    const env = isolatedEnv();
    const validator: ToolArgumentValidator = {
      toolPattern: "read_secret",
      schema: { type: "object", properties: { path: { type: "string", pathGlob: "src/*" } } },
      rule: "toolValidators.read_secret",
    };
    const ran: string[] = [];
    const tool: ToolDefinition = {
      ...localTool("read_secret", true, () => undefined, { mode: "never" }),
      execute(args) {
        ran.push(String((args as { path?: unknown }).path));
        return { ok: true };
      },
    };
    const provider = scriptedProvider([
      { name: "read_secret", path: "/etc/passwd" },
      { name: "read_secret", path: "src/a.ts" },
    ]);
    const sandbox = new NoopSandbox() as unknown as LocalSandbox;
    const approveTool = makeChatApproveTool(
      { env, toolValidators: [validator], stdout: { write: () => true } },
      false,
      sandbox,
      true,
      () => [],
    );
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [tool],
      alwaysVisibleToolNames: [tool.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      approvalRequired: chatApprovalRequirement(
        () => "default",
        () => true,
        { env, workspaceRoot: workspace, toolValidators: [validator] },
      ),
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env },
      forgeHost: { workspaceRoot: workspace },
    });
    const agent = chatAgent(provider.id, [tool], undefined, { toolSurface: runtime.toolSurface });
    runtime.app.registerAgent(agent);

    await runtime.app.run(agent.spec.id, { input: "read things" });

    expect(ran).toEqual(["src/a.ts"]);
  });
});
