// one invalid `.omega/hooks.json` entry must never silently disable the valid hooks. The runtime
// skips only the invalid entries and reports them; an invalid entry that may be a PreToolUse guard
// (its event cannot be told) refuses tool calls until fixed. Doctor, the trust inventory and the
// self-awareness status use the same validator.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryMemoryStore,
  InMemoryTraceSink,
  NoopSandbox,
  type ModelProvider,
  type ModelResponse,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { checkProjectHooksConfig } from "../doctor/checks.js";
import { chatAgent } from "./agent-runtime.js";
import { buildDirectoryTrustInventory } from "./directory-trust-inventory.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import {
  createLifecycleHookConfigWarner,
  loadWorkspaceLifecycleHooks,
  parseLifecycleHooksConfig,
  runWorkspaceLifecycleHooks,
  MAX_HOOKS_PER_EVENT,
  type LifecycleHookAuditRecord
} from "./lifecycle-hooks.js";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { inspectTuiSelfAwarenessHooks } from "./tui-self-awareness.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const GUARD_COMMAND = [process.execPath, "-e", 'process.stderr.write("rm blocked by guard"); process.exit(2);'];
const guard = { matcher: "run_command", command: GUARD_COMMAND };
const other = { command: [process.execPath, "-e", "process.exit(0)"] };

/** The same mixed file (one valid PreToolUse guard + one unsupported event) in each accepted shape. */
const MIXED_SHAPES: ReadonlyArray<readonly [string, unknown, string]> = [
  ["wrapped object", { hooks: { PreToolUse: [guard], SessionStartTypo: [other] } }, 'Unsupported hook event "SessionStartTypo"'],
  ["top-level keys", { PreToolUse: [guard], SessionStartTypo: [other] }, 'Unsupported top-level key "SessionStartTypo"'],
  ["flat array", { hooks: [{ event: "PreToolUse", ...guard }, { event: "SessionStartTypo", ...other }] }, "hooks[1].event must be one of"]
];

function writeHooks(workspace: string, config: unknown): void {
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  writeFileSync(path.join(workspace, ".omega", "hooks.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function isolatedEnv(): NodeJS.ProcessEnv {
  const home = makeTempDir("omega-hooks-mixed-home-");
  return { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: tmpdir(), OMEGA_HOME: home };
}

describe("mixed valid/invalid hooks.json", () => {
  it.each(MIXED_SHAPES)("keeps the valid guard and names the unsupported entry (%s)", async (_shape, config, expectedError) => {
    const parsed = parseLifecycleHooksConfig(config);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors.some((error) => error.includes(expectedError))).toBe(true);
    expect(parsed.totalHooks).toBe(1);
    expect(parsed.hooksByEvent?.get("PreToolUse")?.length).toBe(1);

    // doctor: fails, names the entry, and says the valid guard still loads.
    const doctor = checkProjectHooksConfig({ exists: true, parsed: config as Record<string, unknown> });
    expect(doctor?.status).toBe("fail");
    expect(doctor?.measured).toContain(expectedError);
    expect(doctor?.measured).toContain("1 valid hook entry still loads");
    expect(doctor?.measured).toContain("tool calls are refused until the entries that may guard them are fixed");
    expect(doctor?.measured).not.toContain("ALL workspace hooks");

    // runtime: the unsupported entry may be a misspelt guard, so PreToolUse fails closed and names it.
    const workspace = makeTempDir("omega-hooks-mixed-run-");
    writeHooks(workspace, config);
    const loaded = loadWorkspaceLifecycleHooks({ workspaceRoot: workspace, trusted: true });
    expect(loaded.partial).toBe(true);
    expect(loaded.skipped).toBeUndefined();
    const audits: LifecycleHookAuditRecord[] = [];
    const result = await runWorkspaceLifecycleHooks({
      workspaceRoot: workspace,
      event: "PreToolUse",
      trusted: true,
      toolName: "run_command",
      toolInput: { command: "rm -rf build" },
      onAudit: (audit) => audits.push(audit)
    });
    expect(result.blocked).toBe(true);
    expect(result.blockReason).toContain(expectedError);
    expect(audits[0]?.errors?.some((error) => error.includes(expectedError))).toBe(true);
  });

  it("skips a guard entry that has an unsupported field instead of running a half-understood hook", () => {
    const parsed = parseLifecycleHooksConfig({
      hooks: { PreToolUse: [{ ...guard, matcherTypo: "x" }, { matcher: "write_file", command: GUARD_COMMAND }] }
    });
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.errors).toEqual(['hooks.PreToolUse[0] contains unsupported field "matcherTypo".']);
    const kept = parsed.hooksByEvent?.get("PreToolUse") ?? [];
    expect(kept.map((hook) => hook.matchers)).toEqual([["write_file"]]);

    const nested = parseLifecycleHooksConfig({
      PreToolUse: [{ matcher: "run_command", hooks: [{ command: GUARD_COMMAND }, { command: GUARD_COMMAND, bogus: 1 }] }]
    });
    expect(nested.ok).toBe(false);
    if (!nested.ok) expect(nested.totalHooks).toBe(1);
  });

  it("still treats whole-file errors as fatal (no partial hook set)", async () => {
    const overflow = { hooks: { PreToolUse: Array.from({ length: MAX_HOOKS_PER_EVENT + 1 }, () => guard) } };
    const parsed = parseLifecycleHooksConfig(overflow);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.hooksByEvent).toBeUndefined();

    const onlyInvalid = { hooks: { SessionStartTypo: [other] } };
    const doctor = checkProjectHooksConfig({ exists: true, parsed: onlyInvalid });
    expect(doctor?.measured).toContain("ALL workspace hooks in .omega/hooks.json are ignored until fixed");
    const workspace = makeTempDir("omega-hooks-only-invalid-");
    writeHooks(workspace, onlyInvalid);
    const run = await runWorkspaceLifecycleHooks({ workspaceRoot: workspace, event: "PreToolUse", trusted: true, toolName: "run_command" });
    expect(run.skipped).toBe("invalid_config");
  });

  it("reports the partial load in the trust inventory and the self-awareness status", async () => {
    const workspace = makeTempDir("omega-hooks-mixed-inv-");
    const env = isolatedEnv();
    writeHooks(workspace, MIXED_SHAPES[0]![1]);
    const inventory = await buildDirectoryTrustInventory({ workspaceRoot: workspace, env });
    const hooksGroup = inventory.groups.find((group) => group.kind === "hooks");
    expect(hooksGroup?.items).toContain(".omega/hooks.json PreToolUse (1)");
    expect(hooksGroup?.items).toContain(".omega/hooks.json (1 error, entries skipped)");
    expect(hooksGroup?.note).toContain("valid hooks execute after you trust this folder");

    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "hooks-mixed-sa", env });
    const status = inspectTuiSelfAwarenessHooks(workspace, env);
    expect(status).toMatchObject({ status: "active", totalHooks: 1, events: ["PreToolUse"], invalidEntries: 1, refusesToolCalls: true });
  });

  it("blocks the guarded tool in createChatOmegaRuntime and warns once through onLifecycleHookAudit", async () => {
    const workspace = makeTempDir("omega-hooks-mixed-e2e-");
    writeHooks(workspace, MIXED_SHAPES[0]![1]);
    const env = isolatedEnv();
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "hooks-mixed-e2e", env });

    let executions = 0;
    const runCommand: ToolDefinition = {
      name: "run_command",
      description: "Run a shell command.",
      inputSchema: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
        additionalProperties: false
      },
      annotations: { readOnly: false },
      execute() {
        executions += 1;
        return { ok: true };
      }
    };
    let turn = 0;
    const provider: ModelProvider = {
      id: "hooks-mixed-provider",
      supports: ["text"],
      async generate(): Promise<ModelResponse> {
        turn += 1;
        if (turn === 1) {
          return { content: "Cleaning.", toolCalls: [{ id: "tc-1", name: "run_command", arguments: { command: "rm -rf build" } }] };
        }
        return { content: "Guard refused the command." };
      }
    };
    const approveTool: ToolApprovalHandler = () => ({ approved: true });
    const warnings: string[] = [];
    const audits: LifecycleHookAuditRecord[] = [];
    const warn = createLifecycleHookConfigWarner((line) => warnings.push(line));

    const runtime = createChatOmegaRuntime({
      args: ["--lean"],
      cfgArgs: [],
      provider,
      model: provider.id,
      tools: [runCommand],
      alwaysVisibleToolNames: [runCommand.name],
      memory: new InMemoryMemoryStore(),
      approveTool,
      sandboxFactory: () => new NoopSandbox(),
      trace: new InMemoryTraceSink(),
      isTty: false,
      json: true,
      io: { env },
      forgeHost: { workspaceRoot: workspace },
      onLifecycleHookAudit: (audit) => {
        audits.push(audit);
        warn(audit);
      }
    });
    const agent = chatAgent(provider.id, [runCommand], undefined, { toolSurface: runtime.toolSurface });
    runtime.app.registerAgent(agent);

    const output = await runtime.app.run(agent.spec.id, { input: "clean the build dir" });
    expect(output.content).toBe("Guard refused the command.");
    expect(executions).toBe(0);
    expect(audits.some((audit) => audit.event === "PreToolUse" && audit.blocked)).toBe(true);
    expect(audits.length).toBeGreaterThan(1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('Unsupported hook event "SessionStartTypo"');
    expect(warnings[0]).toContain("valid hooks still run");
  });
});
