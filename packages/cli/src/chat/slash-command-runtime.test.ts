import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  ChatSlashRegistry,
  type ChatSlashCommand
} from "../chat-slash-registry.js";
import {
  chatSlashCompletionNames,
  registerChatSlashExtensions,
  registerChatSlashPluginCommands,
  type ChatSlashRuntimeContext
} from "./slash-command-runtime.js";

interface TestContext extends ChatSlashRuntimeContext {
  readonly log: string[];
}

function cmd(name: string, extra: Partial<ChatSlashCommand<TestContext>> = {}): ChatSlashCommand<TestContext> {
  return {
    name,
    summary: `summary for ${name}`,
    run: (line, ctx) => {
      ctx.log.push(`${name}:${line}`);
    },
    ...extra
  };
}

// `.omega/slash-commands` load only in a trusted folder: these cases model one, recorded in a scratch Omega home.
const TRUSTED_ROOT = mkdtempSync(path.join(tmpdir(), "omega-slash-ext-trusted-"));
const TRUSTED_ENV: NodeJS.ProcessEnv = { ...process.env, OMEGA_HOME: mkdtempSync(path.join(tmpdir(), "omega-slash-ext-home-")) };
recordDirectoryTrustDecision({ workspaceRoot: TRUSTED_ROOT, decision: "trusted", sessionId: "slash-ext", env: TRUSTED_ENV });

describe("slash-command runtime extension registration", () => {
  it("registers governed extension commands that inject normal turn prompts", async () => {
    const registry = new ChatSlashRegistry<TestContext>()
      .register(cmd("/help"))
      .register(cmd("/model", { aliases: ["/models"] }));
    const writes: string[] = [];

    registerChatSlashExtensions(registry, {
      workspaceRoot: TRUSTED_ROOT,
      json: false,
      io: { env: TRUSTED_ENV, stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } } },
      discoverExtensions: (workspaceRoot, reservedNames) => {
        expect(workspaceRoot).toBe(TRUSTED_ROOT);
        expect(reservedNames.has("/help")).toBe(true);
        expect(reservedNames.has("/models")).toBe(true);
        return {
          accepted: [
            {
              name: "/user:triage",
              summary: "triage issue",
              effect: { kind: "prompt", prompt: "Triage this issue" }
            }
          ],
          notes: [{ level: "info", message: "slash-commands: loaded 1 user command" }]
        };
      }
    });

    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    expect(await registry.dispatch("/user:triage crash on boot", ctx)).toBe(true);
    expect(ctx.pendingTurnInput).toBe("Triage this issue\n\ncrash on boot");
    expect(writes.join("")).toContain("slash-commands: loaded 1 user command");
  });

  it("registers an installed plugin command as a namespaced model-turn prompt", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(cmd("/help"));
    const writes: string[] = [];
    registerChatSlashPluginCommands(registry, {
      workspaceRoot: TRUSTED_ROOT,
      json: false,
      io: { env: TRUSTED_ENV, stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } } },
      discoverPluginCommands: () => ({
        accepted: [{
          name: "/plugin:acme.wordcount:triage",
          summary: "acme.wordcount: triage issue",
          effect: { kind: "prompt", prompt: "Investigate the issue.", usage: "/plugin:acme.wordcount:triage <issue>" }
        }],
        notes: [{ level: "info", message: "plugins: loaded 1 command" }]
      })
    });

    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    await expect(registry.dispatch("/plugin:acme.wordcount:triage crash on boot", ctx)).resolves.toBe(true);
    expect(ctx.pendingTurnInput).toBe("Investigate the issue.\n\ncrash on boot");
    expect(registry.resolve("/plugin:acme.wordcount:triage")?.command.source).toBe("extension");
    expect(writes.join("")).toContain("plugins: loaded 1 command");
  });

  it("refreshes project commands after the registry is created", async () => {
    const registry = new ChatSlashRegistry<TestContext>().register(cmd("/help"));
    const writes: string[] = [];
    let prompt = "first prompt";
    registerChatSlashExtensions(registry, {
      workspaceRoot: TRUSTED_ROOT,
      json: false,
      io: { env: TRUSTED_ENV, stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } } },
      discoverExtensions: () => ({
        accepted: [{ name: "/user:dynamic", summary: "dynamic command", effect: { kind: "prompt", prompt } }],
        notes: [],
      }),
    });
    prompt = "updated prompt";
    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    expect(await registry.dispatch("/user:dynamic", ctx)).toBe(true);
    expect(ctx.pendingTurnInput).toBe("updated prompt");
    expect(writes).toEqual([]);
  });

  it("emits JSON preview receipts for extension commands without queuing a model turn", async () => {
    const registry = new ChatSlashRegistry<TestContext>()
      .register(cmd("/help"));
    const writes: string[] = [];

    registerChatSlashExtensions(registry, {
      workspaceRoot: TRUSTED_ROOT,
      json: false,
      io: { env: TRUSTED_ENV, stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } } },
      discoverExtensions: () => ({
        accepted: [
          {
            name: "/user:triage",
            summary: "triage issue",
            effect: {
              kind: "prompt",
              prompt: "Triage this issue",
              usage: "/user:triage <issue>",
              argumentHint: "issue summary"
            }
          }
        ],
        notes: []
      })
    });

    const ctx: TestContext = { pendingTurnInput: undefined, log: [] };
    expect(await registry.dispatch("/user:triage crash on boot --json", ctx)).toBe(true);
    expect(ctx.pendingTurnInput).toBeUndefined();
    const parsed = JSON.parse(writes.find((line) => line.includes("\"slashExtension\""))!) as {
      slashExtension: {
        protocol: string;
        command: string;
        invocation: { args: string };
        effect: { usage: string; argumentHint: string; promptIncluded: boolean };
        execution: { status: string; pendingTurnQueued: boolean; modelTurn: boolean; nonJsonInvocationQueuesModelTurn: boolean };
        safety: { noShell: boolean; noWrites: boolean; noLiveNetwork: boolean; noSecretReads: boolean; modelTurn: boolean };
      };
    };
    expect(parsed.slashExtension).toMatchObject({
      protocol: "omega-chat-slash-extension/v0",
      command: "/user:triage",
      invocation: { args: "crash on boot" },
      effect: {
        usage: "/user:triage <issue>",
        argumentHint: "issue summary",
        promptIncluded: false
      },
      execution: {
        status: "preview",
        pendingTurnQueued: false,
        modelTurn: false,
        nonJsonInvocationQueuesModelTurn: true
      },
      safety: {
        noShell: true,
        noWrites: true,
        noLiveNetwork: true,
        noSecretReads: true,
        modelTurn: false
      }
    });
  });

  it("keeps runtime completion names deduped across palette and registry aliases", () => {
    const registry = new ChatSlashRegistry<TestContext>()
      .register(cmd("/help", { aliases: ["/commands"] }))
      .register(cmd("/user:triage", { source: "extension", acceptsArgs: true }));

    const names = chatSlashCompletionNames(registry);
    expect(names).toEqual(expect.arrayContaining(["/help", "/commands"]));
    expect(names).toContain("/user:triage");
    expect(names.filter((name) => name === "/help")).toHaveLength(1);
    expect(names.filter((name) => name === "/commands")).toHaveLength(1);
  });

  it("builds the commands of a dynamic source once for the whole list, not once per name", () => {
    let built = 0;
    let trusted = true;
    const registry = new ChatSlashRegistry<TestContext>().register(cmd("/help", { aliases: ["/commands"] })).registerDynamic(() => {
      built += 1;
      return trusted ? [cmd("/user:one", { source: "extension" }), cmd("/user:two", { source: "extension" })] : [];
    });
    expect(chatSlashCompletionNames(registry, {})).toEqual(["/help", "/commands", "/user:one", "/user:two"]);
    expect(built).toBe(1);
    trusted = false;
    expect(chatSlashCompletionNames(registry, {})).toEqual(["/help", "/commands"]);
  });

  // TUI-B09 (X19): line-mode Tab completes a maintainer command, or an alias of one, only for OMEGA_MAINTAINER=1.
  it("completes maintainer commands and their aliases only for OMEGA_MAINTAINER=1", () => {
    const registry = new ChatSlashRegistry<TestContext>()
      .register(cmd("/help", { aliases: ["/commands"] }))
      .register(cmd("/release", { aliases: ["/ship"] }));

    for (const env of [{}, { OMEGA_MAINTAINER: "0" }, { OMEGA_MAINTAINER: "true" }]) {
      expect(chatSlashCompletionNames(registry, env)).toEqual(["/help", "/commands"]);
    }
    expect(chatSlashCompletionNames(registry, { OMEGA_MAINTAINER: "1" })).toEqual(["/help", "/commands", "/release", "/ship"]);
  });
});
