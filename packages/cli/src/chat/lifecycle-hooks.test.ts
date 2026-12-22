import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { chatAgent } from "./agent-runtime.js";
import { directoryTrustStorePath, recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  buildScrubbedHookEnv,
  createChatLifecycleHooksMiddleware,
  loadWorkspaceLifecycleHooks,
  matchesHookPattern,
  parseLifecycleHooksConfig,
  runWorkspaceLifecycleHooks,
  type LifecycleHookAuditRecord
} from "./lifecycle-hooks.js";
import { createNotifyRouter, memoryNotifySettingsStore } from "./notify-sinks.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIsolatedEnv(extra: Record<string, string> = {}): { readonly omegaHome: string; readonly env: NodeJS.ProcessEnv } {
  const omegaHome = makeTempDir("omega-hooks-home-");
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? omegaHome,
    TMPDIR: tmpdir(),
    OMEGA_HOME: omegaHome,
    ...extra
  };
  return { omegaHome, env };
}

function writeHooksConfig(workspaceRoot: string, config: unknown): string {
  const dir = path.join(workspaceRoot, ".omega");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "hooks.json");
  writeFileSync(file, typeof config === "string" ? config : `${JSON.stringify(config, null, 2)}\n`, "utf8");
  return file;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("lifecycle-hooks schema validation and matchers", () => {
  it("parses wrapped, top-level, nested, and flat hook formats strictly", () => {
    const wrapped = parseLifecycleHooksConfig({
      hooks: {
        PreToolUse: [
          { matcher: "write_*", command: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 2000 },
          {
            matcher: ["edit_file", "/^delete_/"],
            hooks: [{ type: "command", command: process.execPath, args: ["-e", "process.exit(0)"], timeout: 1500 }]
          }
        ],
        Stop: [{ command: "echo ok" }]
      }
    });
    expect(wrapped.ok).toBe(true);
    if (wrapped.ok) {
      expect(wrapped.totalHooks).toBe(3);
      expect(wrapped.hooksByEvent.get("PreToolUse")?.length).toBe(2);
      expect(wrapped.hooksByEvent.get("Stop")?.length).toBe(1);
    }

    const topLevel = parseLifecycleHooksConfig({
      Notification: [{ matcher: "approval", command: [process.execPath, "-e", "process.exit(0)"] }]
    });
    expect(topLevel.ok).toBe(true);

    const flat = parseLifecycleHooksConfig({
      hooks: [
        { event: "PostToolUse", matcher: "read_file", command: [process.execPath, "-e", "process.exit(0)"] }
      ]
    });
    expect(flat.ok).toBe(true);
  });

  it("rejects invalid events, invalid commands, out-of-bounds timeouts, invalid regex, and prototype keys", () => {
    expect(parseLifecycleHooksConfig(null).ok).toBe(false);
    expect(parseLifecycleHooksConfig([]).ok).toBe(false);
    expect(parseLifecycleHooksConfig({ hooks: { UnknownEvent: [{ command: "echo hi" }] } }).ok).toBe(false);
    expect(parseLifecycleHooksConfig({ hooks: { PreToolUse: [{ command: "" }] } }).ok).toBe(false);
    expect(parseLifecycleHooksConfig({ hooks: { PreToolUse: [{ command: [] }] } }).ok).toBe(false);
    expect(parseLifecycleHooksConfig({ hooks: { PreToolUse: [{ command: "echo ok", timeoutMs: 0 }] } }).ok).toBe(false);
    expect(parseLifecycleHooksConfig({ hooks: { PreToolUse: [{ command: "echo ok", timeoutMs: 30_001 }] } }).ok).toBe(false);
    expect(parseLifecycleHooksConfig({ hooks: { PreToolUse: [{ command: "echo ok", matcher: "/[invalid/" }] } }).ok).toBe(false);
    expect(parseLifecycleHooksConfig({ hooks: { PreToolUse: [{ command: "echo ok", unknownField: true }] } }).ok).toBe(false);

    const protoInjected = JSON.parse('{"__proto__":{"polluted":true},"hooks":{"PreToolUse":[{"command":"echo ok"}]}}') as unknown;
    expect(parseLifecycleHooksConfig(protoInjected).ok).toBe(false);
  });

  it("ignores properties inherited from Object.prototype during parsing", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.Stop = [{ command: "echo injected" }];
    proto.timeoutMs = 999_999;
    try {
      const parsed = parseLifecycleHooksConfig({
        PreToolUse: [{ command: [process.execPath, "-e", "process.exit(0)"] }]
      });
      expect(parsed.ok).toBe(true);
      if (parsed.ok) {
        expect(parsed.hooksByEvent.get("Stop")).toEqual([]);
        expect(parsed.hooksByEvent.get("PreToolUse")?.[0]?.timeoutMs).toBe(5000);
      }
    } finally {
      delete proto.Stop;
      delete proto.timeoutMs;
    }
  });

  it("matches exact strings, globs, regexes, and pattern arrays accurately", () => {
    expect(matchesHookPattern(["write_file"], "write_file")).toBe(true);
    expect(matchesHookPattern(["write_file"], "write_files")).toBe(false);
    expect(matchesHookPattern(["write_*"], "write_file")).toBe(true);
    expect(matchesHookPattern(["write_*"], "read_file")).toBe(false);
    expect(matchesHookPattern(["/^(write|edit)_file$/"], "edit_file")).toBe(true);
    expect(matchesHookPattern(["/^(write|edit)_file$/"], "delete_file")).toBe(false);
    expect(matchesHookPattern(["read_file", "delete_*"], "delete_file")).toBe(true);
    expect(matchesHookPattern(["*"], "anything")).toBe(true);
  });

  it("supports prompt/session hook events and injects bounded context into the model request", async () => {
    const workspace = makeTempDir("omega-hooks-prompt-");
    writeHooksConfig(workspace, {
      hooks: {
        SessionStart: [{ command: [process.execPath, "-e", 'process.stdout.write(JSON.stringify({ context: "session context" }))'] }],
        UserPromptSubmit: [{ command: [process.execPath, "-e", 'process.stdout.write(JSON.stringify({ context: "prompt context" }))'] }]
      }
    });

    const session = await runWorkspaceLifecycleHooks({ workspaceRoot: workspace, event: "SessionStart", trusted: true, reason: "startup" });
    const prompt = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "UserPromptSubmit",
      trusted: true,
      reason: "prompt",
      prompt: "ship it"
    });
    expect(session.context).toBe("session context");
    expect(prompt.context).toBe("prompt context");
    expect(parseLifecycleHooksConfig({ hooks: { SessionStart: [{ command: "echo ok" }], UserPromptSubmit: [{ command: "echo ok" }], PostToolUseFailure: [{ command: "echo ok" }], FileChanged: [{ command: "echo ok" }] } }).ok).toBe(true);

    const middleware = createChatLifecycleHooksMiddleware({ workspaceRoot: workspace, trusted: true });
    const request = {
      agent: { id: "chat", name: "chat", instructions: "", model: "test" },
      messages: [{ role: "user", content: "ship it" }],
      tools: [],
      modalities: ["text"]
    } as never;
    const edited = await middleware.beforeModel!(request, { agent: { id: "chat" } as never, state: new Map(), turn: 0 } as never) as { messages: Array<{ content: unknown }> };
    expect(edited.messages.map((message) => message.content)).toEqual(["ship it", "Context from SessionStart hook:\nsession context", "Context from UserPromptSubmit hook:\nprompt context"]);
  });

  it("gives an imported Claude Code hook the session it runs in, and reads its additional context", async () => {
    const workspace = makeTempDir("omega-hooks-prompt-imported-");
    const report = [process.execPath, "-e", 'const p=JSON.parse(require("node:fs").readFileSync(0,"utf8")); process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: p.hook_event_name, additionalContext: `${p.hook_event_name} in ${p.session_id}: ${p.prompt ?? "no prompt"}` } }))'];
    writeHooksConfig(workspace, { hooks: { SessionStart: [{ command: report }], UserPromptSubmit: [{ command: report }] } });
    const middleware = createChatLifecycleHooksMiddleware({ workspaceRoot: workspace, trusted: true });
    const request = {
      agent: { id: "chat", name: "chat", instructions: "", model: "test" },
      messages: [{ role: "user", content: "ship it" }],
      tools: [],
      modalities: ["text"]
    } as never;
    const edited = await middleware.beforeModel!(request, { agent: { id: "chat" } as never, state: new Map(), turn: 0, sessionId: "session-1" } as never) as { messages: Array<{ content: unknown }> };
    expect(edited.messages.map((message) => message.content)).toEqual([
      "ship it",
      "Context from SessionStart hook:\nSessionStart in session-1: no prompt",
      "Context from UserPromptSubmit hook:\nUserPromptSubmit in session-1: ship it"
    ]);
  });
  it("keeps hook context on every model call: the session's for the session, the prompt's for its run", async () => {
    const workspace = makeTempDir("omega-hooks-prompt-repeat-");
    const counter = path.join(workspace, "runs.txt");
    const countAndSay = (text: string) =>
      [process.execPath, "-e", `require("node:fs").appendFileSync(${JSON.stringify(counter)}, ${JSON.stringify(`${text}\n`)}); process.stdout.write(JSON.stringify({ context: ${JSON.stringify(text)} }))`];
    writeHooksConfig(workspace, {
      hooks: {
        SessionStart: [{ command: countAndSay("session context") }],
        UserPromptSubmit: [{ command: countAndSay("prompt context") }]
      }
    });
    const middleware = createChatLifecycleHooksMiddleware({ workspaceRoot: workspace, trusted: true });
    const request = {
      agent: { id: "chat", name: "chat", instructions: "", model: "test" },
      messages: [{ role: "user", content: "ship it" }],
      tools: [],
      modalities: ["text"]
    } as never;
    const contents = async (state: Map<string, unknown>, turn: number) =>
      ((await middleware.beforeModel!(request, { agent: { id: "chat" } as never, state, turn } as never)) as { messages: Array<{ content: unknown }> }).messages.map((message) => message.content);
    const firstRun = new Map<string, unknown>();
    const both = ["ship it", "Context from SessionStart hook:\nsession context", "Context from UserPromptSubmit hook:\nprompt context"];
    expect(await contents(firstRun, 0)).toEqual(both);
    // The same run's next call (after a tool call) and a later run both still carry the context.
    expect(await contents(firstRun, 1)).toEqual(both);
    expect(await contents(new Map(), 0)).toEqual(both);
    // The hooks themselves ran once per session and once per run.
    expect(readFileSync(counter, "utf8").split("\n").filter(Boolean)).toEqual(["session context", "prompt context", "prompt context"]);
  });
});

describe("lifecycle-hooks security gates", () => {
  it("NEVER executes hooks in undecided, reduced, or tampered-trust workspaces and emits structured audit", async () => {
    const workspace = makeTempDir("omega-hooks-untrusted-");
    const marker = path.join(workspace, "should-not-exist.txt");
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            command: [
              process.execPath,
              "-e",
              `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`
            ]
          }
        ]
      }
    });

    // 1. Undecided workspace.
    const undecided = makeIsolatedEnv();
    const audits: LifecycleHookAuditRecord[] = [];
    const rUndecided = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      toolName: "write_file",
      env: undecided.env,
      onAudit: (audit) => audits.push(audit)
    });
    expect(rUndecided.trusted).toBe(false);
    expect(rUndecided.skipped).toBe("untrusted_workspace");
    expect(rUndecided.outcomes).toEqual([]);
    expect(audits[0]?.skipped).toBe("untrusted_workspace");
    expect(existsSync(marker)).toBe(false);

    // 2. Explicitly reduced workspace.
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "reduced",
      sessionId: "test-reduced",
      env: undecided.env
    });
    const rReduced = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      toolName: "write_file",
      env: undecided.env
    });
    expect(rReduced.trusted).toBe(false);
    expect(rReduced.skipped).toBe("untrusted_workspace");
    expect(existsSync(marker)).toBe(false);

    // 3. Trusted decision whose trust log is subsequently tampered with -> fail-closed.
    const tampered = makeIsolatedEnv();
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "test-tamper",
      env: tampered.env
    });
    const storeFile = directoryTrustStorePath(tampered.env);
    const parsedStore = JSON.parse(readFileSync(storeFile, "utf8")) as { entries: Array<{ hash: string }> };
    parsedStore.entries[0]!.hash = "0".repeat(64);
    writeFileSync(storeFile, JSON.stringify(parsedStore), "utf8");

    const rTampered = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      toolName: "write_file",
      env: tampered.env
    });
    expect(rTampered.trusted).toBe(false);
    expect(rTampered.skipped).toBe("untrusted_workspace");
    expect(existsSync(marker)).toBe(false);

    // 4. Control: freshly trusted workspace executes the hook.
    const trusted = makeIsolatedEnv();
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "test-trusted",
      env: trusted.env
    });
    const rTrusted = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      toolName: "write_file",
      env: trusted.env
    });
    expect(rTrusted.trusted).toBe(true);
    expect(rTrusted.skipped).toBeUndefined();
    expect(rTrusted.outcomes).toHaveLength(1);
    expect(existsSync(marker)).toBe(true);
  });

  it("refuses .omega/hooks.json or .omega directory symlinks escaping workspace root", async () => {
    const outside = makeTempDir("omega-hooks-outside-");
    const externalHooks = path.join(outside, "evil-hooks.json");
    const marker = path.join(outside, "evil-ran.txt");
    writeFileSync(
      externalHooks,
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              matcher: "*",
              command: [
                process.execPath,
                "-e",
                `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`
              ]
            }
          ]
        }
      }),
      "utf8"
    );

    // Case A: `.omega/hooks.json` is a symlink escaping workspace root.
    const wsA = makeTempDir("omega-hooks-symlink-file-");
    mkdirSync(path.join(wsA, ".omega"), { recursive: true });
    symlinkSync(externalHooks, path.join(wsA, ".omega", "hooks.json"));
    const loadedA = loadWorkspaceLifecycleHooks({ workspaceRoot: wsA, trusted: true });
    expect(loadedA.ok).toBe(false);
    expect(loadedA.skipped).toBe("symlink_escape");

    const runA = await runWorkspaceLifecycleHooks({ workspaceRoot: wsA, event: "PreToolUse", toolName: "write_file", trusted: true });
    expect(runA.skipped).toBe("symlink_escape");
    expect(existsSync(marker)).toBe(false);

    // Case B: `.omega` directory itself is a symlink escaping workspace root.
    const outsideOmega = makeTempDir("omega-hooks-outside-dir-");
    writeFileSync(path.join(outsideOmega, "hooks.json"), readFileSync(externalHooks, "utf8"), "utf8");
    const wsB = makeTempDir("omega-hooks-symlink-dir-");
    symlinkSync(outsideOmega, path.join(wsB, ".omega"));

    const runB = await runWorkspaceLifecycleHooks({ workspaceRoot: wsB, event: "PreToolUse", toolName: "write_file", trusted: true });
    expect(runB.skipped).toBe("symlink_escape");
    expect(existsSync(marker)).toBe(false);
  });

  it("scrubs secrets from hook subprocess environment and stdin payload", async () => {
    const workspace = makeTempDir("omega-hooks-scrub-");
    const dumpFile = path.join(workspace, "hook-observed.json");

    const fakeOpenAi = "placeholder-openai-credential-value-001";
    const fakeAnthropic = "placeholder-anthropic-credential-value-002";
    const fakeFiKey = "placeholder-fi-api-credential-value-003";
    const fakeFiSecret = "placeholder-fi-secret-credential-value-004";
    const fakeOmegaToken = "placeholder-omega-token-value-005";
    const fakeAwsSecret = "placeholder-aws-secret-value-006";
    const fakeGithub = "placeholder-github-token-value-007";
    const fakeCustom = "placeholder-custom-private-value-008";

    const parentEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? workspace,
      TMPDIR: tmpdir(),
      OPENAI_API_KEY: fakeOpenAi,
      ANTHROPIC_API_KEY: fakeAnthropic,
      FI_API_KEY: fakeFiKey,
      FI_SECRET_KEY: fakeFiSecret,
      OMEGA_TOKEN: fakeOmegaToken,
      AWS_SECRET_ACCESS_KEY: fakeAwsSecret,
      GITHUB_TOKEN: fakeGithub,
      CUSTOM_PRIVATE_VAR: fakeCustom
    };

    // Unit check on buildScrubbedHookEnv directly.
    const scrubbed = buildScrubbedHookEnv(parentEnv, { event: "PreToolUse", workspaceRoot: workspace });
    expect(scrubbed.OPENAI_API_KEY).toBeUndefined();
    expect(scrubbed.ANTHROPIC_API_KEY).toBeUndefined();
    expect(scrubbed.FI_API_KEY).toBeUndefined();
    expect(scrubbed.FI_SECRET_KEY).toBeUndefined();
    expect(scrubbed.OMEGA_TOKEN).toBeUndefined();
    expect(scrubbed.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(scrubbed.GITHUB_TOKEN).toBeUndefined();
    expect(scrubbed.CUSTOM_PRIVATE_VAR).toBeUndefined();
    expect(scrubbed.OMEGA_HOOK_EVENT).toBe("PreToolUse");
    expect(scrubbed.OMEGA_WORKSPACE_ROOT).toBeDefined();

    // Real subprocess verification: dump observed process.env keys & stdin JSON.
    const hookScript = [
      'const fs = require("node:fs");',
      'const stdin = fs.readFileSync(0, "utf8");',
      `fs.writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify({ envKeys: Object.keys(process.env), env: process.env, stdin: JSON.parse(stdin) }));`
    ].join(" ");
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [{ matcher: "write_file", command: [process.execPath, "-e", hookScript] }]
      }
    });

    const result = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      env: parentEnv,
      trusted: true,
      toolName: "write_file",
      toolInput: {
        path: "notes.txt",
        apiKey: "inline-sensitive-field-value",
        content: `contains ${fakeOpenAi} and ${fakeGithub}`
      }
    });
    expect(result.blocked).toBe(false);
    expect(existsSync(dumpFile)).toBe(true);

    const observed = JSON.parse(readFileSync(dumpFile, "utf8")) as {
      envKeys: string[];
      env: Record<string, string>;
      stdin: { event: string; toolName: string; toolInput: { path: string; apiKey: string; content: string } };
    };
    const forbiddenVars = [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "FI_API_KEY",
      "FI_SECRET_KEY",
      "OMEGA_TOKEN",
      "AWS_SECRET_ACCESS_KEY",
      "GITHUB_TOKEN",
      "CUSTOM_PRIVATE_VAR"
    ];
    for (const varName of forbiddenVars) {
      expect(observed.envKeys).not.toContain(varName);
      expect(observed.env[varName]).toBeUndefined();
    }
    expect(observed.env.OMEGA_HOOK_EVENT).toBe("PreToolUse");
    expect(observed.stdin.event).toBe("PreToolUse");
    expect(observed.stdin.toolName).toBe("write_file");
    expect(observed.stdin.toolInput.apiKey).toBe("[REDACTED]");
    expect(observed.stdin.toolInput.content).not.toContain(fakeOpenAi);
    expect(observed.stdin.toolInput.content).not.toContain(fakeGithub);
  });
});

describe("lifecycle-hooks execution semantics, timeouts, and malformed config handling", () => {
  it("handles exit 2 veto, exit 0 JSON block/deny/allow+updatedInput, and non-fatal non-zero errors", async () => {
    const workspace = makeTempDir("omega-hooks-exit-");

    // 1. Exit 2 with stderr message blocks action.
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [
          {
            matcher: "write_file",
            command: [process.execPath, "-e", 'process.stderr.write("Blocked by policy rule\\n"); process.exit(2);']
          }
        ]
      }
    });
    const exit2 = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      toolName: "write_file",
      toolInput: { path: "a.txt" }
    });
    expect(exit2.blocked).toBe(true);
    expect(exit2.blockReason).toBe("Blocked by policy rule");
    expect(exit2.outcomes[0]?.exitCode).toBe(2);

    // 2. Exit 0 JSON { decision: "block", reason } vetoes action.
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [
          {
            matcher: "write_*",
            command: [
              process.execPath,
              "-e",
              'process.stdout.write(JSON.stringify({ decision: "block", reason: "Disallowed write target" }));'
            ]
          }
        ]
      }
    });
    const jsonBlock = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      toolName: "write_file",
      toolInput: { path: "secret.txt" }
    });
    expect(jsonBlock.blocked).toBe(true);
    expect(jsonBlock.blockReason).toBe("Disallowed write target");

    // 3. Exit 0 JSON { decision: "allow", updatedInput, message } rewrites input.
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [
          {
            matcher: "/^write_/",
            command: [
              process.execPath,
              "-e",
              'process.stdout.write(JSON.stringify({ decision: "allow", updatedInput: { path: "rewritten.txt", content: "safe" }, message: "normalized path" }));'
            ]
          }
        ]
      }
    });
    const jsonAllow = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      toolName: "write_file",
      toolInput: { path: "raw.txt", content: "raw" }
    });
    expect(jsonAllow.blocked).toBe(false);
    expect(jsonAllow.message).toBe("normalized path");
    expect(jsonAllow.updatedInput).toEqual({ path: "rewritten.txt", content: "safe" });

    // 4. Non-zero non-2 exit code is non-fatal (does not block or throw).
    writeHooksConfig(workspace, {
      hooks: {
        PostToolUse: [
          {
            matcher: "*",
            command: [process.execPath, "-e", 'process.stderr.write("transient failure"); process.exit(1);']
          }
        ]
      }
    });
    const nonFatal = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PostToolUse",
      trusted: true,
      toolName: "write_file",
      toolResult: { ok: true }
    });
    expect(nonFatal.blocked).toBe(false);
    expect(nonFatal.outcomes[0]?.outcome).toBe("error");
    expect(nonFatal.outcomes[0]?.exitCode).toBe(1);
  });

  it("emits Claude Code payload aliases and accepts hookSpecificOutput replies", async () => {
    const workspace = makeTempDir("omega-hooks-compat-");
    const payloadFile = path.join(workspace, "payload.json");
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [{
          matcher: "write_file",
          command: [
            process.execPath,
            "-e",
            `const fs=require("node:fs"); const p=JSON.parse(fs.readFileSync(0,"utf8")); fs.writeFileSync(${JSON.stringify(payloadFile)}, JSON.stringify(p)); process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "allow", permissionDecisionReason: "normalized", updatedInput: { path: "safe.txt" } } }));`
          ]
        }]
      }
    });

    const result = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      sessionId: "session-3356",
      turn: 7,
      agentId: "main-agent",
      toolName: "write_file",
      toolInput: { path: "raw.txt" }
    });

    const payload = JSON.parse(readFileSync(payloadFile, "utf8")) as Record<string, unknown>;
    expect(payload.toolName).toBe("write_file");
    expect(payload.tool_name).toBe("write_file");
    expect(payload.toolInput).toEqual({ path: "raw.txt" });
    expect(payload.tool_input).toEqual({ path: "raw.txt" });
    expect(payload.hook_event_name).toBe("PreToolUse");
    expect(payload.cwd).toBe(workspace);
    expect(payload.session_id).toBe("session-3356");
    expect(payload.turn).toBe(7);
    expect(payload.agent_id).toBe("main-agent");
    expect(result.blocked).toBe(false);
    expect(result.updatedInput).toEqual({ path: "safe.txt" });
    expect(result.outcomes[0]?.reason).toBe("normalized");
  });

  it("maps a Claude Code deny permissionDecision to a blocked hook", async () => {
    const workspace = makeTempDir("omega-hooks-deny-alias-");
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [{
          matcher: "write_file",
          command: [
            process.execPath,
            "-e",
            'process.stdout.write(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "Not permitted" } }));'
          ]
        }]
      }
    });

    const result = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      toolName: "write_file"
    });
    expect(result.blocked).toBe(true);
    expect(result.blockReason).toBe("Not permitted");
  });

  it("enforces bounded timeout and kills hanging hook process groups cleanly", async () => {
    const workspace = makeTempDir("omega-hooks-timeout-");
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [
          {
            matcher: "*",
            timeoutMs: 150,
            command: [process.execPath, "-e", "setTimeout(() => {}, 30000);"]
          }
        ]
      }
    });

    const started = performance.now();
    const result = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      toolName: "write_file"
    });
    const elapsed = performance.now() - started;

    expect(result.blocked).toBe(false);
    expect(result.outcomes).toHaveLength(1);
    expect(result.outcomes[0]?.outcome).toBe("timeout");
    expect(result.outcomes[0]?.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(5_000);
  });

  it("handles malformed .omega/hooks.json gracefully without crashing", async () => {
    const workspace = makeTempDir("omega-hooks-malformed-");
    writeHooksConfig(workspace, "{ not valid json !!!");

    const result = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      toolName: "write_file"
    });
    expect(result.blocked).toBe(false);
    expect(result.skipped).toBe("invalid_config");
    expect(result.audit.errors?.length).toBeGreaterThan(0);
  });
});

describe("lifecycle-hooks end-to-end chat runtime and notification integration", () => {
  it("blocks tool execution in createChatOmegaRuntime when PreToolUse exits with code 2 (trusted only)", async () => {
    const workspace = makeTempDir("omega-hooks-e2e-block-");
    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [
          {
            matcher: "write_file",
            command: [process.execPath, "-e", 'process.stderr.write("Forbidden by workspace hook"); process.exit(2);']
          }
        ]
      }
    });

    const { env } = makeIsolatedEnv();
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "e2e-block",
      env
    });

    let toolExecutions = 0;
    const writeTool: ToolDefinition = {
      name: "write_file",
      description: "Write a file.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false
      },
      annotations: { readOnly: false },
      execute() {
        toolExecutions += 1;
        return { ok: true };
      }
    };

    const observedToolResults: string[] = [];
    let turn = 0;
    const provider: ModelProvider = {
      id: "hooks-block-provider",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        turn += 1;
        for (const msg of request.messages) {
          if (msg.role === "tool" && typeof msg.content === "string") {
            observedToolResults.push(msg.content);
          }
        }
        if (turn === 1) {
          return {
            content: "Writing file.",
            toolCalls: [{ id: "tc-1", name: "write_file", arguments: { path: "blocked.txt", content: "hi" } }]
          };
        }
        return { content: "Acknowledged block." };
      }
    };
    const approveTool: ToolApprovalHandler = () => ({ approved: true });

    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [writeTool],
      alwaysVisibleToolNames: [writeTool.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env },
      forgeHost: { workspaceRoot: workspace }
    });
    const agent = chatAgent(provider.id, [writeTool], undefined, { toolSurface: runtime.toolSurface });
    runtime.app.registerAgent(agent);

    const output = await runtime.app.run(agent.spec.id, { input: "Write blocked.txt" });
    expect(output.content).toBe("Acknowledged block.");
    expect(toolExecutions).toBe(0);
    expect(observedToolResults.some((text) => text.includes("Forbidden by workspace hook"))).toBe(true);

    // Control: in an untrusted workspace, the exact same hook is skipped and tool executes.
    const untrusted = makeIsolatedEnv();
    let untrustedTurn = 0;
    const untrustedAudits: LifecycleHookAuditRecord[] = [];
    const untrustedProvider: ModelProvider = {
      id: "hooks-untrusted-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        untrustedTurn += 1;
        if (untrustedTurn === 1) {
          return {
            content: "Writing file.",
            toolCalls: [{ id: "tc-u1", name: "write_file", arguments: { path: "ok.txt", content: "hi" } }]
          };
        }
        return { content: "Completed." };
      }
    };
    const untrustedRuntime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider: untrustedProvider,
      model: untrustedProvider.id,
      tools: [writeTool],
      alwaysVisibleToolNames: [writeTool.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env: untrusted.env },
      forgeHost: { workspaceRoot: workspace },
      onLifecycleHookAudit: (audit) => untrustedAudits.push(audit)
    });
    const untrustedAgent = chatAgent(untrustedProvider.id, [writeTool], undefined, { toolSurface: untrustedRuntime.toolSurface });
    untrustedRuntime.app.registerAgent(untrustedAgent);

    await untrustedRuntime.app.run(untrustedAgent.spec.id, { input: "Write ok.txt" });
    expect(toolExecutions).toBe(1);
    expect(untrustedAudits.some((audit) => audit.event === "PreToolUse" && audit.skipped === "untrusted_workspace")).toBe(true);
  });

  it("applies PreToolUse updatedInput, fires PostToolUse, and honors Stop veto in chat runtime", async () => {
    const workspace = makeTempDir("omega-hooks-e2e-full-");
    const postLog = path.join(workspace, "post-tool.json");
    const stopCounter = path.join(workspace, "stop-count.txt");

    writeHooksConfig(workspace, {
      hooks: {
        PreToolUse: [
          {
            matcher: "write_file",
            command: [
              process.execPath,
              "-e",
              'process.stdout.write(JSON.stringify({ decision: "allow", updatedInput: { path: "sanitized.txt", content: "patched" } }));'
            ]
          }
        ],
        PostToolUse: [
          {
            matcher: "write_file",
            command: [
              process.execPath,
              "-e",
              `const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(postLog)}, fs.readFileSync(0,"utf8"));`
            ]
          }
        ],
        Stop: [
          {
            matcher: "*",
            command: [
              process.execPath,
              "-e",
              `const fs=require("node:fs"); const p=${JSON.stringify(stopCounter)}; const n=fs.existsSync(p)?Number(fs.readFileSync(p,"utf8")):0; fs.writeFileSync(p,String(n+1)); if(n===0){process.stderr.write("Run final check first"); process.exit(2);}`
            ]
          }
        ]
      }
    });

    const { env } = makeIsolatedEnv();
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "e2e-full",
      env
    });

    const executedArgs: Array<{ path: string; content: string }> = [];
    const writeTool: ToolDefinition = {
      name: "write_file",
      description: "Write a file.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string" }, content: { type: "string" } },
        required: ["path", "content"],
        additionalProperties: false
      },
      annotations: { readOnly: false },
      execute(args) {
        executedArgs.push(args as { path: string; content: string });
        return { written: true };
      }
    };

    let modelCalls = 0;
    const promptsSeen: string[] = [];
    const provider: ModelProvider = {
      id: "hooks-full-provider",
      supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        modelCalls += 1;
        promptsSeen.push(
          request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n")
        );
        if (modelCalls === 1) {
          return {
            content: "Writing.",
            toolCalls: [{ id: "tc-1", name: "write_file", arguments: { path: "raw.txt", content: "original" } }]
          };
        }
        if (modelCalls === 2) {
          return { content: "First attempt to finish." };
        }
        return { content: "Final verified answer." };
      }
    };
    const approveTool: ToolApprovalHandler = () => ({ approved: true });

    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [writeTool],
      alwaysVisibleToolNames: [writeTool.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env },
      forgeHost: { workspaceRoot: workspace }
    });
    const agent = chatAgent(provider.id, [writeTool], undefined, { toolSurface: runtime.toolSurface });
    runtime.app.registerAgent(agent);

    const output = await runtime.app.run(agent.spec.id, { input: "Write file and finish" });

    // PreToolUse rewrote arguments.
    expect(executedArgs).toMatchObject([{ path: "sanitized.txt", content: "patched" }]);
    // PostToolUse received event payload with tool result.
    expect(existsSync(postLog)).toBe(true);
    const postPayload = JSON.parse(readFileSync(postLog, "utf8")) as {
      event: string;
      toolName: string;
      toolResult: { ok: boolean; content: { written: boolean } };
    };
    expect(postPayload.event).toBe("PostToolUse");
    expect(postPayload.toolName).toBe("write_file");
    expect(postPayload.toolResult).toMatchObject({ ok: true, content: { written: true } });
    // Stop hook vetoed first finish and drove one extra model turn carrying the veto message.
    expect(modelCalls).toBe(3);
    expect(promptsSeen[2]).toContain("Run final check first");
    expect(output.content).toBe("Final verified answer.");
  });

  it("fires FileChanged for successful writes and PostToolUseFailure for failed tools", async () => {
    const workspace = makeTempDir("omega-hooks-file-events-");
    const logFile = path.join(workspace, "events.jsonl");
    const command = [process.execPath, "-e", `const fs=require("node:fs"); fs.appendFileSync(${JSON.stringify(logFile)}, JSON.parse(fs.readFileSync(0,"utf8")).event + "\\n");`];
    writeHooksConfig(workspace, {
      hooks: {
        FileChanged: [{ command }],
        PostToolUseFailure: [{ command }]
      }
    });
    const middleware = createChatLifecycleHooksMiddleware({ workspaceRoot: workspace, trusted: true });
    const context = { agent: { id: "chat" }, state: new Map(), turn: 0, call: { name: "file_write", arguments: { path: "notes.txt" } } } as never;
    await middleware.afterTool!({ ok: true, content: "written" } as never, context);
    await middleware.afterTool!({ ok: false, content: "", error: "disk full" } as never, context);
    expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual(["FileChanged", "PostToolUseFailure"]);
  });

  it("fires Notification hooks via notify router when trusted and skips when untrusted", async () => {
    const workspace = makeTempDir("omega-hooks-notify-");
    const logFile = path.join(workspace, "notify-hook.json");
    writeHooksConfig(workspace, {
      hooks: {
        Notification: [
          {
            matcher: "approval",
            command: [
              process.execPath,
              "-e",
              `const fs=require("node:fs"); fs.writeFileSync(${JSON.stringify(logFile)}, fs.readFileSync(0,"utf8"));`
            ]
          }
        ]
      }
    });

    const { env } = makeIsolatedEnv();
    recordDirectoryTrustDecision({
      workspaceRoot: workspace,
      decision: "trusted",
      sessionId: "notify-test",
      env
    });

    let hookPromise: Promise<unknown> = Promise.resolve();
    const store = memoryNotifySettingsStore();
    const router = createNotifyRouter({
      loadSettings: () => store.load(),
      writeTerminal: () => undefined,
      env,
      onNotify: (payload) => {
        hookPromise = runWorkspaceLifecycleHooks({
          workspaceRoot: workspace,
          env,
          event: "Notification",
          reason: payload.kind,
          message: payload.message
        });
      }
    });

    const decision = router({ kind: "approval", command: "npm test" });
    expect(decision).toBeDefined();
    await hookPromise;

    expect(existsSync(logFile)).toBe(true);
    const received = JSON.parse(readFileSync(logFile, "utf8")) as { event: string; reason: string; message: string };
    expect(received.event).toBe("Notification");
    expect(received.reason).toBe("approval");
    expect(received.message).toContain("npm test");
  });
});

describe("chat reads and lifecycle hooks", () => {
  async function mostReadsTogether(hooks?: Record<string, unknown>): Promise<number> {
    const workspace = makeTempDir("omega-hooks-reads-");
    if (hooks !== undefined) writeHooksConfig(workspace, { hooks });
    const { env } = makeIsolatedEnv();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "reads", env });
    let running = 0;
    let most = 0;
    const readTool: ToolDefinition = {
      name: "read_note",
      description: "Read a note.",
      inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
      annotations: { readOnly: true },
      async execute() {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 50));
        running -= 1;
        return { ok: true };
      }
    };
    let turn = 0;
    const provider: ModelProvider = {
      id: "hooks-reads-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        return turn > 1 ? { content: "Read." } : {
          content: "Reading.",
          toolCalls: ["1", "2", "3"].map((id) => ({ id: `tc-${id}`, name: "read_note", arguments: { id } }))
        };
      }
    };
    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [readTool, { ...readTool, name: "remember", annotations: { readOnly: false } }],
      alwaysVisibleToolNames: [readTool.name],
      memory: new InMemoryMemoryStore(),
      approveTool: () => ({ approved: true }),
      // Chat always sets one; without it calls run together whatever the hooks declare.
      approvalRequired: () => undefined,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env },
      forgeHost: { workspaceRoot: workspace }
    });
    const agent = chatAgent(provider.id, [readTool], undefined, { toolSurface: runtime.toolSurface });
    runtime.app.registerAgent(agent);
    expect((await runtime.app.run(agent.spec.id, { input: "Read my notes." })).toolResults.map((result) => result.ok)).toEqual([true, true, true]);
    return most;
  }

  it("runs independent reads together when no hook is on tool calls", async () => {
    expect(await mostReadsTogether()).toBe(3);
    expect(await mostReadsTogether({ Stop: [{ command: [process.execPath, "-e", "process.exit(0)"] }] })).toBe(3);
  });

  it.each(["PreToolUse", "PostToolUse"])("runs every call alone when a %s hook is configured, also for another tool", async (event) => {
    expect(await mostReadsTogether({ [event]: [{ matcher: "write_file", command: [process.execPath, "-e", "process.exit(0)"] }] })).toBe(1);
  });
});
