import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryMemoryStore, LocalSandbox } from "@omega/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { flushWorkspaceInventories, LOAD_PROMPT_MAX_LINES, type ChatPinnedContext } from "./context-files.js";
import { createContextSlashCommands } from "./context-surface.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { renderChatShareHtml } from "./share-surface.js";
import { CHAT_AGENT_ID } from "./agent-runtime.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";
import type { ChatContextSnapshot } from "./status-formatters.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

interface TestContext {
  pendingTurnInput: string | undefined;
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function contextSurface(root: string, options: {
  readonly json?: boolean;
  readonly copyText?: boolean;
  readonly snapshot?: ChatContextSnapshot;
  readonly workflow?: ChatWorkflowTurnReceipt;
  readonly env?: NodeJS.ProcessEnv;
  readonly confirm?: () => Promise<boolean>;
  readonly preview?: boolean;
  readonly home?: string;
  readonly memory?: InMemoryMemoryStore;
} = {}) {
  const out = capture();
  const copied: string[] = [];
  let persisted = 0;
  const sandbox = new LocalSandbox(chatSandboxPolicy(root));
  const pinnedContexts: ChatPinnedContext[] = [];
  const copyText = options.copyText === false
    ? undefined
    : async (text: string) => {
        copied.push(text);
      };
  const io = copyText === undefined
    ? { stdout: out.stdout, ...(options.env !== undefined || options.home !== undefined ? { env: { ...options.env, ...(options.home !== undefined ? { HOME: options.home } : {}) } } : {}), ...(options.confirm !== undefined ? { confirm: options.confirm } : {}) }
    : { stdout: out.stdout, copyText, ...(options.env !== undefined || options.home !== undefined ? { env: { ...options.env, ...(options.home !== undefined ? { HOME: options.home } : {}) } } : {}), ...(options.confirm !== undefined ? { confirm: options.confirm } : {}) };
  const commands = createContextSlashCommands<TestContext>({
    io,
    json: options.json ?? false,
    sandbox,
    workspaceRoot: root,
    ...(options.home !== undefined ? { projectId: fixtureContextSnapshot(root).projectId } : {}),
    ...(options.memory !== undefined ? { memory: options.memory } : {}),
    pinnedContexts,
    persistPinnedContexts: async () => { persisted += 1; },
    getSnapshot: () => options.snapshot ?? fixtureContextSnapshot(root),
    getLatestAssistantMessage: () => "assistant reply",
    ...(options.workflow !== undefined ? { getLastWorkflowReceipt: () => options.workflow } : {}),
    ...(options.preview === true ? {
      previewInputCost: async () => ({ chars: 8, tokens: 2, costUsd: 0.000002 })
    } : {})
  });
  const registry = new ChatSlashRegistry<TestContext>().registerAll(commands);
  const ctx: TestContext = { pendingTurnInput: undefined };
  return { out, registry, ctx, sandbox, pinnedContexts, copied, persisted: () => persisted };
}

function parseJsonLine(text: string): unknown {
  const line = text.split("\n").find((candidate) => candidate.trim().length > 0);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

function parseJsonLines(text: string): unknown[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as unknown);
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "context and continuation integration work",
      signalCount: 3,
      signals: ["context", "handoff", "copy-context"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-context",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /context --json before claiming context handoff readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        organCoverage: {
          externalResearchNodeCount: 1,
          runtimeOrganNodeCount: 1,
          capabilityMapNodeCount: 1,
          coveredNodeCount: 3,
          coveredOrgans: ["external research", "runtime organs", "capability map"],
          fullStackOrganCoverage: true
        }
      }
    }
  };
}

describe("context chat surface", () => {
  it("rejects invalid status-style context command args as typed command errors", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-surface-"));
    try {
      for (const { line, token, args } of [
        { line: "/context now --json", token: "/context", args: "now" },
        { line: "/copy-context extra --json", token: "/copy-context", args: "extra" },
        { line: "/map --unknown --json", token: "/map", args: "--unknown" },
        { line: "/map-refresh --query --json", token: "/map-refresh", args: "--query" }
      ] as const) {
        const surface = contextSurface(root);
        await expect(surface.registry.dispatch(line, surface.ctx)).resolves.toBe(true);
        expect(parseJsonLine(surface.out.text())).toEqual({
          commandError: expect.objectContaining({
            protocol: "omega-chat-command-error/v0",
            input: line,
            token,
            reason: "invalid-arguments",
            args
          })
        });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("/context all --json aliases the full snapshot with command-only safety metadata", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-all-"));
    try {
      const pinned: ChatPinnedContext = {
        path: "README.md",
        mode: "read-only",
        addedAt: "2026-06-21T00:00:00.000Z"
      };
      const snapshot: ChatContextSnapshot = {
        ...fixtureContextSnapshot(root),
        pinnedContexts: [{
          ...pinned,
          source: "/read-only"
        }],
        sourceRefs: [{
          id: "pin:0",
          kind: "pinned-context",
          source: "/read-only",
          label: "README.md",
          path: "README.md",
          mode: "read-only"
        }],
        budget: {
          ...fixtureContextSnapshot(root).budget,
          pinnedContexts: 1,
          sourceRefs: 1
        },
        contextPack: {
          protocol: "omega-chat-context-pack/v0",
          status: "ready",
          repairLinks: [
            {
              id: "context:copy",
              effect: "copy",
              command: "/copy-context --json",
              reason: "copy current source refs and budget evidence for handoff"
            }
          ],
          next: "/context"
        }
      };

      const canonical = contextSurface(root, { snapshot });
      canonical.pinnedContexts.push(pinned);
      await expect(canonical.registry.dispatch("/context --json", canonical.ctx)).resolves.toBe(true);

      const alias = contextSurface(root, { snapshot });
      alias.pinnedContexts.push(pinned);
      const beforePins = [...alias.pinnedContexts];
      await expect(alias.registry.dispatch("/context all --json", alias.ctx)).resolves.toBe(true);

      const canonicalParsed = parseJsonLine(canonical.out.text()) as { context?: ChatContextSnapshot };
      const aliasParsed = parseJsonLine(alias.out.text()) as {
        context?: ChatContextSnapshot;
        contextAll?: {
          protocol?: string;
          command?: string;
          invokedAs?: string;
          sourceCommand?: string;
          mode?: string;
          includes?: string[];
          execution?: { modelTurn: boolean; pendingTurnQueued: boolean };
          safety?: {
            writes: boolean;
            startsServer: boolean;
            readsSecrets: boolean;
            liveNetwork: boolean;
            mutatesPinnedContext: boolean;
            modelTurn: boolean;
          };
        };
      };

      expect(aliasParsed.context).toEqual(canonicalParsed.context);
      expect(aliasParsed.contextAll).toEqual({
        protocol: "omega-chat-context-all-alias/v0",
        command: "/context all --json",
        invokedAs: "/context all --json",
        sourceCommand: "/context --json",
        mode: "full-context-snapshot",
        includes: ["context"],
        execution: {
          modelTurn: false,
          pendingTurnQueued: false
        },
        safety: {
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          mutatesPinnedContext: false,
          modelTurn: false
        }
      });
      expect(alias.ctx.pendingTurnInput).toBeUndefined();
      expect(alias.pinnedContexts).toEqual(beforePins);
      expect(alias.persisted()).toBe(0);
      expect(canonical.persisted()).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("/context next exposes context repair commands without a model turn", async () => {
    vi.stubEnv("OMEGA_MAINTAINER", "1"); // OT-FIX-TUI-1-c: this view names maintainer commands only for OMEGA_MAINTAINER=1 (maintainer-gate-named-views.test.ts covers it without).
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-next-"));
    try {
      const surface = contextSurface(root);
      await expect(surface.registry.dispatch("/context next --json", surface.ctx)).resolves.toBe(true);
      const parsed = parseJsonLine(surface.out.text()) as {
        contextNext?: {
          protocol?: string;
          command?: string;
          aliases?: string[];
          sourceCommand?: string;
          status?: string;
          m1Blocker?: boolean;
          pinnedContexts?: number;
          sourceRefs?: number;
          omittedItems?: number;
          nextCommand?: string;
          repairLinks?: Array<{ id: string; command: string; reason: string }>;
          commandGroups?: {
            inspect?: string[];
            addContext?: string[];
            proveM1?: string[];
            handoff?: string[];
          };
          bridge?: {
            protocol: string;
            command: string;
            sourceCommand: string;
            status: string;
            m1Blocker: boolean;
            nextCommand: string;
            counts: { pinnedContexts: number; sourceRefs: number; omittedItems: number; recommendations: number; repairLinks: number };
            commandQueue: {
              mode: string;
              commands: string[];
              inspectCommands: string[];
              contextMutationCommands: string[];
              promptContextReferenceCommands: string[];
              clipboardCommands: string[];
              topLevelCommandNotRun: boolean;
            };
            commandPlans: Array<{ command: string; disposition: string; kind: string; execution: string }>;
            safety: {
              receiptOnly: boolean;
              runsCommands: boolean;
              commandExecution: boolean;
              topLevelCommandNotRun: boolean;
              contextMutationExecuted: boolean;
              promptInjected: boolean;
              clipboardWritten: boolean;
            };
          };
          releasePackageSequence?: Record<string, unknown>;
          safety?: { writes: boolean; startsServer: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
      };
      expect(parsed.contextNext).toEqual(expect.objectContaining({
        protocol: "omega-chat-context-next/v0",
        command: "/context next --json",
        aliases: ["/context repair --json", "/context progress --json", "/context todo --json"],
        sourceCommand: "/context --json",
        status: "needs-context",
        m1Blocker: true,
        pinnedContexts: 0,
        sourceRefs: 0,
        omittedItems: 0,
        nextCommand: "/add <path>",
        bridge: expect.objectContaining({
          protocol: "omega-chat-context-remediation-bridge/v0",
          command: "/context next --json",
          sourceCommand: "/context --json",
          status: "needs-context",
          m1Blocker: true,
          nextCommand: "/add <path>",
          counts: {
            pinnedContexts: 0,
            sourceRefs: 0,
            omittedItems: 0,
            recommendations: 0,
            repairLinks: 4
          },
          commandQueue: expect.objectContaining({
            mode: "context-remediation",
            commands: expect.arrayContaining([
              "/context --json",
              "/map --json",
              "/context release --json",
              "/add <path>",
              "/read-only <path>",
              "/copy-context --json"
            ]),
            inspectCommands: expect.arrayContaining(["/context --json", "/map --json"]),
            contextMutationCommands: expect.arrayContaining(["/context release --json", "/add <path>", "/read-only <path>"]),
            clipboardCommands: expect.arrayContaining(["/copy-context --json"]),
            topLevelCommandNotRun: true
          }),
          safety: expect.objectContaining({
            receiptOnly: true,
            runsCommands: false,
            commandExecution: false,
            topLevelCommandNotRun: true,
            contextMutationExecuted: false,
            promptInjected: false,
            clipboardWritten: false
          })
        }),
        safety: {
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      }));
      expect(parsed.contextNext?.repairLinks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "context:pin-editable", command: "/add <path>" }),
        expect.objectContaining({ id: "context:pin-readonly", command: "/read-only <path>" })
      ]));
      expect(parsed.contextNext?.bridge?.commandPlans).toEqual(expect.arrayContaining([
        expect.objectContaining({ command: "/context --json", disposition: "safe-inspect", kind: "chat-command-only", execution: "not-run" }),
        expect.objectContaining({ command: "/context release --json", disposition: "requires-context-mutation", kind: "chat-stateful", execution: "not-run" }),
        expect.objectContaining({ command: "/add <path>", disposition: "requires-context-mutation", kind: "chat-stateful", execution: "not-run" }),
        expect.objectContaining({ command: "/read-only <path>", disposition: "requires-context-mutation", kind: "chat-stateful", execution: "not-run" }),
        expect.objectContaining({ command: "/copy-context --json", disposition: "requires-clipboard", kind: "clipboard-side-effect", execution: "not-run" })
      ]));
      expect(parsed.contextNext?.commandGroups).toEqual({
        inspect: ["/context --json", "/map --json", "/map-refresh --json"],
        addContext: ["/context release --json", "/mention <path>", "/add <path>", "/read-only <path>", "/load <path>"],
        proveM1: ["/blockers --json", "/readiness --json", "/workflow context-diff --json"],
        handoff: ["/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS]
      });
      expect(parsed.contextNext?.releasePackageSequence).toEqual({
        protocol: "omega-chat-m1-release-package-sequence/v0",
        command: "/release package --json",
        path: "releasePackage.finalSequence",
        commands: ["/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS],
        afterRunProofCommand: "/release package --json",
        runnerDisposition: "after-run-proof"
      });

      const human = contextSurface(root);
      await expect(human.registry.dispatch("/context repair", human.ctx)).resolves.toBe(true);
      expect(human.out.text()).toContain("context next:");
      expect(human.out.text()).toContain("receipt        omega-chat-context-next/v0");
      expect(human.out.text()).toContain("status         needs-context");
      expect(human.out.text()).toContain("bridge         omega-chat-context-remediation-bridge/v0 · needs-context");
      expect(human.out.text()).toContain("/add <path>");
      expect(human.out.text()).toContain("release seq    /release package --json -> releasePackage.finalSequence (omega-chat-m1-release-package-sequence/v0)");
      expect(human.out.text()).toContain("safety        writes=false secrets=false live=false model=false");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("/context all emits the full context snapshot alias receipt without a model turn", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-all-"));
    try {
      const surface = contextSurface(root);
      await expect(surface.registry.dispatch("/context all --json", surface.ctx)).resolves.toBe(true);
      const parsed = parseJsonLine(surface.out.text()) as {
        context?: ChatContextSnapshot;
        contextAll?: {
          protocol?: string;
          command?: string;
          invokedAs?: string;
          sourceCommand?: string;
          mode?: string;
          includes?: string[];
          execution?: { modelTurn?: boolean; pendingTurnQueued?: boolean };
          safety?: {
            writes?: boolean;
            startsServer?: boolean;
            readsSecrets?: boolean;
            liveNetwork?: boolean;
            mutatesPinnedContext?: boolean;
            modelTurn?: boolean;
          };
        };
      };
      expect(parsed.context).toEqual(expect.objectContaining({
        protocol: "omega-chat-context/v0",
        workspace: root
      }));
      expect(parsed.contextAll).toEqual({
        protocol: "omega-chat-context-all-alias/v0",
        command: "/context all --json",
        invokedAs: "/context all --json",
        sourceCommand: "/context --json",
        mode: "full-context-snapshot",
        includes: ["context"],
        execution: {
          modelTurn: false,
          pendingTurnQueued: false
        },
        safety: {
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          mutatesPinnedContext: false,
          modelTurn: false
        }
      });
      expect(surface.ctx.pendingTurnInput).toBeUndefined();
      expect(surface.pinnedContexts).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("/context release pins public OSS release docs without a model turn", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-release-"));
    try {
      const docsDir = path.join(root, "docs");
      mkdirSync(docsDir, { recursive: true });
      writeFileSync(path.join(root, "README.md"), "# Project\n", "utf8");
      writeFileSync(path.join(root, "CONTRIBUTING.md"), "# Contributing\n", "utf8");
      writeFileSync(path.join(root, "SECURITY.md"), "# Security\n", "utf8");
      writeFileSync(path.join(docsDir, "OPEN-CORE-BOUNDARY.md"), "# Boundary\n", "utf8");
      writeFileSync(path.join(docsDir, "REPOSITORY-MIGRATION.md"), "# Migration\n", "utf8");
      const surface = contextSurface(root);

      await expect(surface.registry.dispatch("/context release --json", surface.ctx)).resolves.toBe(true);
      const parsed = parseJsonLine(surface.out.text()) as {
        contextRelease?: {
          protocol: string;
          command: string;
          aliases: string[];
          paths: string[];
          pinned: { added: Array<{ path: string; mode: string }>; failed: Array<{ path: string; error: string }>; total: number };
          next: string[];
          safety: { writes: boolean; readsSecrets: boolean; liveNetwork: boolean; modelTurn: boolean; mutatesPinnedContext: boolean; workspaceOnly: boolean };
        };
      };

      expect(parsed.contextRelease).toEqual(expect.objectContaining({
        protocol: "omega-chat-release-context/v0",
        command: "/context release --json",
        aliases: ["/context m1 --json"],
        next: ["/context --json", "/map --json", "/handoff next --json", "/progress --json"],
        safety: expect.objectContaining({
          writes: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          mutatesPinnedContext: true,
          workspaceOnly: true
        })
      }));
      expect(parsed.contextRelease?.paths).toEqual([
        "README.md",
        "CONTRIBUTING.md",
        "SECURITY.md",
        "docs/OPEN-CORE-BOUNDARY.md",
        "docs/REPOSITORY-MIGRATION.md"
      ]);
      expect(parsed.contextRelease?.pinned.added).toEqual(parsed.contextRelease?.paths.map((releasePath) => ({
        path: releasePath,
        mode: "read-only"
      })));
      expect(parsed.contextRelease?.pinned.failed).toEqual([]);
      expect(parsed.contextRelease?.pinned.total).toBe(5);
      expect(surface.pinnedContexts.map((pin) => [pin.path, pin.mode])).toEqual(parsed.contextRelease?.paths.map((releasePath) => [releasePath, "read-only"]));
      expect(surface.persisted()).toBe(1);
      expect(surface.ctx.pendingTurnInput).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("threads latest workflow cockpit evidence through context, context-next, release, copy-context, and save receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-workflow-"));
    try {
      const docsDir = path.join(root, "docs");
      mkdirSync(docsDir, { recursive: true });
      writeFileSync(path.join(root, "README.md"), "# Project\n", "utf8");
      writeFileSync(path.join(root, "CONTRIBUTING.md"), "# Contributing\n", "utf8");
      writeFileSync(path.join(root, "SECURITY.md"), "# Security\n", "utf8");
      writeFileSync(path.join(docsDir, "OPEN-CORE-BOUNDARY.md"), "# Boundary\n", "utf8");
      writeFileSync(path.join(docsDir, "REPOSITORY-MIGRATION.md"), "# Migration\n", "utf8");
      const surface = contextSurface(root, { workflow: workflowReceipt() });

      await expect(surface.registry.dispatch("/context --json", surface.ctx)).resolves.toBe(true);
      await expect(surface.registry.dispatch("/context next --json", surface.ctx)).resolves.toBe(true);
      await expect(surface.registry.dispatch("/context release --json", surface.ctx)).resolves.toBe(true);
      await expect(surface.registry.dispatch("/copy-context --json", surface.ctx)).resolves.toBe(true);
      await expect(surface.registry.dispatch("/save workflow-reply.md --json", surface.ctx)).resolves.toBe(true);

      const lines = parseJsonLines(surface.out.text()) as Array<{
        context?: { workflow?: { summary: string; blocker?: string; inspect: string; control: string; last: { available: boolean; summary: readonly string[] } } };
        contextNext?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } } };
        contextRelease?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } } };
        copy?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } }; copiedToClipboard: boolean; modelTurn: boolean };
        save?: { workflow?: { summary: string; blocker?: string; last: { available: boolean } }; ok: boolean; path: string; chars: number };
      }>;

      expect(lines[0]?.context?.workflow).toMatchObject({
        summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
        blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
        inspect: "/route last --json",
        control: "/route elastic|auto|direct|organism|society",
        last: { available: true }
      });
      expect(lines[0]?.context?.workflow?.last.summary).toEqual(expect.arrayContaining([
        "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /context --json before claiming context handoff readiness.",
        "organs: external research 1; runtime organs 1; capability map 1; covered 3; full-stack organs yes"
      ]));
      expect(lines[1]?.contextNext?.workflow).toMatchObject({
        summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
        blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
        last: { available: true }
      });
      expect(lines[2]?.contextRelease?.workflow).toMatchObject({
        summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
        blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
        last: { available: true }
      });
      expect(lines[3]?.copy).toMatchObject({
        workflow: {
          summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          last: { available: true }
        },
        copiedToClipboard: true,
        modelTurn: false
      });
      expect(lines[4]?.save).toMatchObject({
        ok: true,
        path: "workflow-reply.md",
        chars: "assistant reply".length,
        workflow: {
          summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          last: { available: true }
        }
      });
      expect(surface.copied[0]).toContain("last turn        : needs setup: next action Inspect /context --json before claiming context handoff readiness.");

      const human = contextSurface(root, { workflow: workflowReceipt() });
      await expect(human.registry.dispatch("/context", human.ctx)).resolves.toBe(true);
      await expect(human.registry.dispatch("/context repair", human.ctx)).resolves.toBe(true);
      await expect(human.registry.dispatch("/copy-context", human.ctx)).resolves.toBe(true);
      await expect(human.registry.dispatch("/save human-workflow-reply.md", human.ctx)).resolves.toBe(true);

      expect(human.out.text()).toContain("last turn        : needs setup: next action Inspect /context --json before claiming context handoff readiness.");
      expect(human.out.text()).toContain("last turn      needs setup: next action Inspect /context --json before claiming context handoff readiness.");
      expect(human.out.text()).toContain("Workflow: needs setup: next action Inspect /context --json before claiming context handoff readiness.");
      expect(human.out.text()).toContain("Saved latest assistant reply to human-workflow-reply.md");
      expect(human.out.text()).toContain("inspect=/route last --json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("threads latest workflow cockpit evidence through context mutation receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-mutation-workflow-"));
    try {
      writeFileSync(path.join(root, "notes.md"), "handoff notes\n", "utf8");
      const surface = contextSurface(root, { workflow: workflowReceipt() });

      await expect(surface.registry.dispatch("/add notes.md --json", surface.ctx)).resolves.toBe(true);
      await expect(surface.registry.dispatch("/mention @notes.md --json", surface.ctx)).resolves.toBe(true);
      await expect(surface.registry.dispatch("/read-only notes.md --json", surface.ctx)).resolves.toBe(true);
      await expect(surface.registry.dispatch("/drop notes.md --json", surface.ctx)).resolves.toBe(true);

      const lines = parseJsonLines(surface.out.text()) as Array<{
        pin?: {
          added?: Array<{ path: string; mode: string }>;
          total?: number;
          workflow?: { summary: string; blocker?: string; last: { available: boolean } };
        };
        drop?: {
          path?: string;
          removed?: number;
          remaining?: number;
          workflow?: { summary: string; blocker?: string; last: { available: boolean } };
        };
      }>;
      for (const line of lines) {
        const workflow = line.pin?.workflow ?? line.drop?.workflow;
        expect(workflow).toMatchObject({
          summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          last: { available: true }
        });
      }
      expect(lines[0]?.pin?.added).toEqual([{ path: "notes.md", mode: "editable" }]);
      expect(lines[1]?.pin?.added).toEqual([{ path: "notes.md", mode: "read-only" }]);
      expect(lines[2]?.pin?.added).toEqual([{ path: "notes.md", mode: "read-only" }]);
      expect(lines[3]?.drop).toMatchObject({ path: "notes.md", removed: 1, remaining: 0 });
      expect(surface.pinnedContexts).toEqual([]);
      expect(surface.persisted()).toBe(4);

      const human = contextSurface(root, { workflow: workflowReceipt() });
      await expect(human.registry.dispatch("/add notes.md", human.ctx)).resolves.toBe(true);
      await expect(human.registry.dispatch("/drop notes.md", human.ctx)).resolves.toBe(true);
      expect(human.out.text()).toContain("workflow needs setup: next action Inspect /context --json before claiming context handoff readiness.");
      expect(human.out.text()).toContain("Workflow: needs setup: next action Inspect /context --json before claiming context handoff readiness.");
      expect(human.out.text()).toContain("inspect=/route last --json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("/context next treats degraded context packs as readiness blockers even when context is pinned", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-next-repair-"));
    try {
      const snapshot: ChatContextSnapshot = {
        ...fixtureContextSnapshot(root),
        pinnedContexts: [{
          path: "src/app.ts",
          mode: "editable",
          source: "/add",
          addedAt: "2026-06-21T00:00:00.000Z"
        }],
        sourceRefs: [{
          id: "pin:0",
          kind: "pinned-context",
          source: "/add",
          label: "src/app.ts",
          path: "src/app.ts",
          mode: "editable"
        }],
        budget: {
          ...fixtureContextSnapshot(root).budget,
          pinnedContexts: 1,
          sourceRefs: 1,
          omittedItems: 1
        },
        omitted: [{
          kind: "content-preview",
          reason: "pinned context preview was capped",
          count: 1
        }],
        contextPack: {
          protocol: "omega-chat-context-pack/v0",
          status: "needs-repair",
          repairLinks: [{
            id: "context:inspect-json",
            effect: "inspect",
            command: "/context --json",
            reason: "inspect capped context metadata"
          }],
          next: "/context --json"
        }
      };
      const surface = contextSurface(root, { snapshot });
      await expect(surface.registry.dispatch("/context next --json", surface.ctx)).resolves.toBe(true);
      expect(parseJsonLine(surface.out.text())).toEqual({
        contextNext: expect.objectContaining({
          status: "needs-repair",
          m1Blocker: true,
          pinnedContexts: 1,
          sourceRefs: 1,
          omittedItems: 1,
          nextCommand: "/context --json",
          recommendations: expect.objectContaining({ status: "not-needed" })
        })
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("/mention pins mentioned paths as read-only context through the sandbox", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-mention-"));
    try {
      mkdirSync(path.join(root, "src"), { recursive: true });
      mkdirSync(path.join(root, "docs"), { recursive: true });
      writeFileSync(path.join(root, "src", "app.ts"), "export const app = true;\n");
      writeFileSync(path.join(root, "docs", "README.md"), "# Docs\n");

      const surface = contextSurface(root);
      await expect(surface.registry.dispatch("/mention @src/app.ts docs --json", surface.ctx)).resolves.toBe(true);

      expect(parseJsonLine(surface.out.text())).toEqual({
        pin: {
          added: [
            { path: "src/app.ts", mode: "read-only" },
            { path: "docs", mode: "read-only" }
          ],
          failed: [],
          total: 2
        }
      });
      expect(surface.pinnedContexts).toEqual([
        expect.objectContaining({ path: "src/app.ts", mode: "read-only" }),
        expect.objectContaining({ path: "docs", mode: "read-only" })
      ]);
      expect(surface.persisted()).toBe(1);

      const human = contextSurface(root);
      await expect(human.registry.dispatch("/mention src/app.ts", human.ctx)).resolves.toBe(true);
      expect(human.out.text()).toContain("pinned context (1 total):");
      expect(human.out.text()).toContain("read-only src/app.ts");

      const emptyMention = contextSurface(root);
      await expect(emptyMention.registry.dispatch("/mention @ --json", emptyMention.ctx)).resolves.toBe(true);
      expect(parseJsonLine(emptyMention.out.text())).toEqual({
        pin: { ok: false, reason: "missing_path" }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("/context next recommends concrete safe workspace-map commands when context is empty", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-next-recommend-"));
    try {
      mkdirSync(path.join(root, "src"), { recursive: true });
      mkdirSync(path.join(root, ".ssh"), { recursive: true });
      mkdirSync(path.join(root, ".venv-langgraph", "lib", "python3.11", "site-packages"), { recursive: true });
      mkdirSync(path.join(root, "dist"), { recursive: true });
      for (let index = 0; index < 260; index += 1) {
        writeFileSync(
          path.join(root, ".venv-langgraph", "lib", "python3.11", "site-packages", `dep-${String(index).padStart(3, "0")}.py`),
          `def hidden_dependency_${index}():\n    return True\n`
        );
      }
      writeFileSync(path.join(root, "src", "order-service.ts"), [
        "export class OrderService {}",
        "export function runOrderService() { return true; }",
        ""
      ].join("\n"));
      writeFileSync(path.join(root, ".venv-langgraph", "lib", "python3.11", "site-packages", "_virtualenv.py"), "def hidden_virtualenv_symbol():\n    return True\n");
      writeFileSync(path.join(root, "dist", "generated.ts"), "export function generatedBuildArtifact() { return true; }\n");
      writeFileSync(path.join(root, "README.md"), "# Project\n");
      writeFileSync(path.join(root, ".env"), "SECRET=value\n");
      writeFileSync(path.join(root, ".ssh", "config"), "Host example\n");

      const surface = contextSurface(root);
      await expect(surface.registry.dispatch("/context next --json", surface.ctx)).resolves.toBe(true);
      const parsed = parseJsonLine(surface.out.text()) as {
        contextNext?: {
          nextCommand?: string;
          recommendations?: {
            status?: string;
            sourceCommand?: string;
            commands?: Array<{ id: string; command: string; path?: string; source?: string }>;
          };
          bridge?: {
            counts?: { recommendations: number };
            commandQueue?: {
              contextMutationCommands?: string[];
              promptContextReferenceCommands?: string[];
              clipboardCommands?: string[];
            };
            commandPlans?: Array<{ command: string; disposition: string; kind: string; execution: string }>;
          };
        };
      };
      expect(parsed.contextNext?.nextCommand).toBe("/add src/order-service.ts");
      expect(parsed.contextNext?.recommendations).toEqual({
        status: "available",
        sourceCommand: "/map --json",
        commands: expect.arrayContaining([
          expect.objectContaining({
            id: "context:recommend:add-primary",
            command: "/add src/order-service.ts",
            path: "src/order-service.ts",
            source: "workspace-map"
          }),
          expect.objectContaining({
            id: "context:recommend:read-only-reference",
            command: "/read-only README.md",
            path: "README.md"
          }),
          expect.objectContaining({
            id: "context:recommend:symbol-range",
            command: "@src/order-service.ts:1-41",
            path: "src/order-service.ts"
          })
        ])
      });
      const commands = parsed.contextNext?.recommendations?.commands?.map((command) => command.command) ?? [];
      expect(commands.some((command) => command.includes(".env"))).toBe(false);
      expect(commands.some((command) => command.includes(".ssh"))).toBe(false);
      expect(commands.some((command) => command.includes(".venv-langgraph"))).toBe(false);
      expect(commands.some((command) => command.includes("site-packages"))).toBe(false);
      expect(commands.some((command) => command.includes("dist/"))).toBe(false);
      expect(parsed.contextNext?.bridge?.counts?.recommendations).toBe(3);
      expect(parsed.contextNext?.bridge?.commandQueue?.contextMutationCommands).toEqual(expect.arrayContaining([
        "/add src/order-service.ts",
        "/read-only README.md"
      ]));
      expect(parsed.contextNext?.bridge?.commandQueue?.promptContextReferenceCommands).toEqual(expect.arrayContaining([
        "@src/order-service.ts:1-41"
      ]));
      expect(parsed.contextNext?.bridge?.commandQueue?.clipboardCommands).toEqual(expect.arrayContaining([
        "/copy-context --json"
      ]));
      expect(parsed.contextNext?.bridge?.commandPlans).toEqual(expect.arrayContaining([
        expect.objectContaining({ command: "/add src/order-service.ts", disposition: "requires-context-mutation", kind: "chat-stateful", execution: "not-run" }),
        expect.objectContaining({ command: "/read-only README.md", disposition: "requires-context-mutation", kind: "chat-stateful", execution: "not-run" }),
        expect.objectContaining({ command: "@src/order-service.ts:1-41", disposition: "requires-prompt-context-reference", kind: "prompt-context-reference", execution: "not-run" })
      ]));

      const human = contextSurface(root);
      await expect(human.registry.dispatch("/context next", human.ctx)).resolves.toBe(true);
      expect(human.out.text()).toContain("recommendations:");
      expect(human.out.text()).toContain("/add src/order-service.ts");
      expect(human.out.text()).toContain("/read-only README.md");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("installs a workflow from a portable share only after trust and confirmation", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-share-import-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const env = { OMEGA_HOME: path.join(root, "omega") };
    recordDirectoryTrustDecision({ workspaceRoot: root, decision: "trusted", sessionId: "share-import-test", env });
    const workflow = {
      id: "handoff",
      name: "handoff",
      entryNodeIds: ["input"],
      outputNodeId: "final",
      nodes: [
        { id: "input", kind: "input" },
        { id: "final", kind: "output", config: { inputFrom: "input" } }
      ],
      edges: [{ id: "input-final", source: "input", target: "final" }]
    };
    const page = renderChatShareHtml({ sessionId: "s", workspace: root, createdAt: "2026-12-20T00:00:00.000Z", messages: [], workflow });
    writeFileSync(path.join(root, "share.html"), page.html);
    const surface = contextSurface(root, { env, confirm: async () => true });
    await expect(surface.registry.dispatch("/import share.html --json", surface.ctx)).resolves.toBe(true);
    expect(parseJsonLine(surface.out.text())).toEqual({
      importWorkflow: expect.objectContaining({ ok: true, destination: ".omega/workflows/handoff.workflow.json", command: "/handoff" })
    });
    expect(readFileSync(path.join(root, ".omega/workflows/handoff.workflow.json"), "utf8")).toContain('"id": "handoff"');
    expect(surface.ctx.pendingTurnInput).toBeUndefined();
  });

  it("/context next answers from the bounded cold map without waiting for the full inventory scan", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-next-cold-"));
    let releaseScan: () => void = () => undefined;
    const scanGate = new Promise<void>((resolve) => {
      releaseScan = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const surface = contextSurface(root);
    let dispatched: Promise<"done"> | undefined;
    try {
      mkdirSync(path.join(root, "src"), { recursive: true });
      writeFileSync(path.join(root, "src", "order-service.ts"), "export function runOrderService() { return true; }\n");
      writeFileSync(path.join(root, "README.md"), "# Project\n");
      // The persistent inventory scan lists directories through listEntriesBounded; hold it open so an
      // unbounded wait for the scan would never return before the timeout below.
      let scanListings = 0;
      const originalList = surface.sandbox.listEntriesBounded.bind(surface.sandbox);
      surface.sandbox.listEntriesBounded = async (dirPath, options) => {
        scanListings += 1;
        await scanGate;
        return originalList(dirPath, options);
      };
      dispatched = surface.registry.dispatch("/context next --json", surface.ctx).then(() => "done" as const);
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), 2_000);
      });
      await expect(Promise.race([dispatched, timeout])).resolves.toBe("done");
      expect(scanListings).toBeGreaterThan(0);
      const parsed = parseJsonLine(surface.out.text()) as { contextNext?: { command?: string } };
      expect(parsed.contextNext?.command).toBe("/context next --json");
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      releaseScan();
      await dispatched?.catch(() => undefined);
      await flushWorkspaceInventories(surface.sandbox, { timeoutMs: 0 });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("strips inline --json before loading or importing a file into the next turn", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-load-"));
    try {
      writeFileSync(path.join(root, "prompt.txt"), "LOAD_PROMPT\n");
      writeFileSync(path.join(root, "import.txt"), "IMPORT_PROMPT\n");

      const load = contextSurface(root);
      await expect(load.registry.dispatch("/load --json prompt.txt", load.ctx)).resolves.toBe(true);
      expect(load.ctx.pendingTurnInput).toBe("LOAD_PROMPT\n");
      expect(load.out.text()).toBe("");

      const imported = contextSurface(root);
      await expect(imported.registry.dispatch("/import import.txt --json", imported.ctx)).resolves.toBe(true);
      expect(imported.ctx.pendingTurnInput).toBe("IMPORT_PROMPT\n");
      expect(imported.out.text()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("prints the token and cost estimate when /load queues a prompt", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-load-preview-"));
    try {
      writeFileSync(path.join(root, "prompt.txt"), "LOAD_PROMPT\n");
      const load = contextSurface(root, { preview: true });
      await expect(load.registry.dispatch("/load prompt.txt", load.ctx)).resolves.toBe(true);
      expect(load.ctx.pendingTurnInput).toBe("LOAD_PROMPT\n");
      expect(load.out.text()).toContain("Estimate: ~2 tokens · ~$0.0000 input.");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("lists and imports Claude/Codex auto-memory through the governed memory store", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-auto-memory-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-auto-memory-home-"));
    try {
      const encoded = root.replaceAll(path.sep, "-");
      const claudeMemory = path.join(home, ".claude", "projects", encoded, "memory");
      mkdirSync(claudeMemory, { recursive: true });
      writeFileSync(path.join(claudeMemory, "MEMORY.md"), [
        "- Prefer the smallest safe patch.",
        "- Run the targeted check before handoff.",
        ""
      ].join("\n"));
      const codexMemory = path.join(home, ".codex", "memories");
      mkdirSync(codexMemory, { recursive: true });
      writeFileSync(path.join(codexMemory, "MEMORY.md"), "- Keep local memory private.\n");
      const memory = new InMemoryMemoryStore();
      const status = contextSurface(root, { home, memory });
      await expect(status.registry.dispatch("/import status --json", status.ctx)).resolves.toBe(true);
      const statusReceipt = parseJsonLine(status.out.text()) as {
        importStatus: { autoMemory: { claude: { fileCount: number; files: Array<{ path: string }> }; codex: { fileCount: number } } }
      };
      expect(statusReceipt.importStatus.autoMemory.claude.fileCount).toBe(1);
      expect(statusReceipt.importStatus.autoMemory.claude.files[0]?.path).toContain("MEMORY.md");
      expect(statusReceipt.importStatus.autoMemory.codex.fileCount).toBe(1);

      const imported = contextSurface(root, { home, memory });
      await expect(imported.registry.dispatch("/import claude memory --json", imported.ctx)).resolves.toBe(true);
      const result = parseJsonLine(imported.out.text()) as {
        importMemory: { imported: number; readBack: number; skipped: unknown[]; safety: { writeGate: boolean } }
      };
      expect(result.importMemory).toMatchObject({ imported: 2, readBack: 2, skipped: [], safety: { writeGate: true } });
      const records = await memory.list();
      expect(records).toHaveLength(2);
      expect(records.every((record) => (record.metadata?.import as { status?: string } | undefined)?.status === "active")).toBe(true);
      expect(records.every((record) => typeof (record.metadata?.import as { sourceFile?: unknown } | undefined)?.sourceFile === "string")).toBe(true);

      // Active learned conventions: /learned lists them and /rollback <id> removes one.
      const transparencyOut: string[] = [];
      const transparency = new ChatSlashRegistry<void>().register(createMemoryTransparencySlashCommand<void>({
        memory, projectId: fixtureContextSnapshot(root).projectId, sessionId: "session-1", agentId: CHAT_AGENT_ID, json: false,
        io: { stdout: { write: (text: string) => { transparencyOut.push(text); return true; } } }
      }));
      await expect(transparency.dispatch("/learned --json", undefined)).resolves.toBe(true);
      for (const record of records) expect(transparencyOut.join("")).toContain(record.id);
      transparencyOut.length = 0;
      await expect(transparency.dispatch(`/rollback ${records[0]!.id}`, undefined)).resolves.toBe(true);
      expect(transparencyOut.join("")).not.toContain("cannot roll back");
      expect((await memory.list()).map((record) => record.id)).toEqual([records[1]!.id]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("imports whole rules from auto-memory and reports every block it drops", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-auto-memory-whole-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-auto-memory-whole-home-"));
    try {
      const claudeMemory = path.join(home, ".claude", "projects", root.replaceAll(path.sep, "-"), "memory");
      mkdirSync(claudeMemory, { recursive: true });
      writeFileSync(path.join(claudeMemory, "MEMORY.md"), [
        "---",
        "name: staging",
        "---",
        "Use pnpm in this repository.",
        "",
        "- Delete the staging bucket only",
        "after the export job is green.",
        "",
        "1. Drop a table only",
        "   after a backup.",
        "",
        "## Nothing here",
        ""
      ].join("\n"));
      const memory = new InMemoryMemoryStore();
      const imported = contextSurface(root, { home, memory });
      await expect(imported.registry.dispatch("/import claude memory --json", imported.ctx)).resolves.toBe(true);
      const result = parseJsonLine(imported.out.text()) as {
        importMemory: { imported: number; scannedEntries: number; skipped: Array<{ reason: string; entry: number }> }
      };
      expect((await memory.list()).map((record) => record.content).sort()).toEqual([
        "Delete the staging bucket only after the export job is green.",
        "Drop a table only after a backup.",
        "Use pnpm in this repository."
      ]);
      expect(result.importMemory).toMatchObject({ imported: 3, scannedEntries: 5 });
      expect(result.importMemory.skipped.map(({ reason, entry }) => [reason, entry])).toEqual([["frontmatter", 1], ["heading_only", 5]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("screens imported auto-memory with the write gate even when the store does not", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-auto-memory-gate-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-auto-memory-gate-home-"));
    // Token-shaped, built at run time so no literal key sits in the source.
    const token = ["ghp", "_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");
    try {
      const encoded = root.replaceAll(path.sep, "-");
      const claudeMemory = path.join(home, ".claude", "projects", encoded, "memory");
      mkdirSync(claudeMemory, { recursive: true });
      writeFileSync(path.join(claudeMemory, "MEMORY.md"), [
        "- Prefer the smallest safe patch.",
        `- The deploy bot token is ${token} for the staging repo.`,
        ""
      ].join("\n"));
      // A store with its own gate off, as a third-party connector or an ungated store would be.
      const memory = new InMemoryMemoryStore({ writeGate: false });
      const imported = contextSurface(root, { home, memory });
      await expect(imported.registry.dispatch("/import claude memory --json", imported.ctx)).resolves.toBe(true);
      const text = imported.out.text();
      expect(text).not.toContain(token);
      const result = parseJsonLine(text) as {
        importMemory: { imported: number; skipped: Array<{ reason: string; entry: number }>; safety: { writeGate: boolean } }
      };
      expect(result.importMemory.imported).toBe(1);
      expect(result.importMemory.skipped).toEqual([expect.objectContaining({ reason: "write_blocked", entry: 2 })]);
      expect(result.importMemory.safety.writeGate).toBe(true);
      const records = await memory.list();
      expect(records.map((record) => record.content)).toEqual(["Prefer the smallest safe patch."]);
      expect(JSON.stringify(records)).not.toContain(token);
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("threads latest workflow cockpit evidence through load and import prompt receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-load-workflow-"));
    try {
      writeFileSync(path.join(root, "prompt.txt"), "LOAD_PROMPT\n");
      writeFileSync(path.join(root, "import.txt"), "IMPORT_PROMPT\n");

      const load = contextSurface(root, { workflow: workflowReceipt() });
      await expect(load.registry.dispatch("/load prompt.txt --json", load.ctx)).resolves.toBe(true);
      expect(load.ctx.pendingTurnInput).toBe("LOAD_PROMPT\n");
      const loadReceipt = parseJsonLine(load.out.text()) as {
        load?: {
          ok: boolean;
          path: string;
          target: string;
          pendingTurnQueued: boolean;
          modelTurn: boolean;
          workflow?: { summary: string; blocker?: string; last: { available: boolean } };
        };
      };
      expect(loadReceipt.load).toMatchObject({
        ok: true,
        path: "prompt.txt",
        target: "next_prompt",
        pendingTurnQueued: true,
        modelTurn: false,
        workflow: {
          summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          last: { available: true }
        }
      });

      const imported = contextSurface(root, { workflow: workflowReceipt() });
      await expect(imported.registry.dispatch("/import import.txt --json", imported.ctx)).resolves.toBe(true);
      expect(imported.ctx.pendingTurnInput).toBe("IMPORT_PROMPT\n");
      const importReceipt = parseJsonLine(imported.out.text()) as {
        import?: {
          ok: boolean;
          path: string;
          workflow?: { summary: string; blocker?: string; last: { available: boolean } };
        };
      };
      expect(importReceipt.import).toMatchObject({
        ok: true,
        path: "import.txt",
        workflow: {
          summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          last: { available: true }
        }
      });

      const denied = contextSurface(root, { workflow: workflowReceipt() });
      await expect(denied.registry.dispatch("/load missing.txt", denied.ctx)).resolves.toBe(true);
      expect(denied.ctx.pendingTurnInput).toBeUndefined();
      expect(denied.out.text()).toContain("could not load missing.txt");
      expect(denied.out.text()).toContain("Workflow: needs setup: next action Inspect /context --json before claiming context handoff readiness.");
      expect(denied.out.text()).toContain("inspect=/route last --json");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects oversized load/import prompt files before setting the next turn input", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-load-cap-"));
    try {
      const tooManyLines = Array.from({ length: LOAD_PROMPT_MAX_LINES + 1 }, (_, index) => `line ${index}`).join("\n");
      writeFileSync(path.join(root, "huge.txt"), tooManyLines);

      const load = contextSurface(root);
      await expect(load.registry.dispatch("/load huge.txt --json", load.ctx)).resolves.toBe(true);
      expect(load.ctx.pendingTurnInput).toBeUndefined();
      expect(parseJsonLine(load.out.text())).toEqual({
        load: expect.objectContaining({
          ok: false,
          path: "huge.txt",
          reason: "prompt_too_large",
          lines: LOAD_PROMPT_MAX_LINES + 1,
          limits: expect.objectContaining({ maxLines: LOAD_PROMPT_MAX_LINES })
        })
      });

      const imported = contextSurface(root);
      await expect(imported.registry.dispatch("/import huge.txt --json", imported.ctx)).resolves.toBe(true);
      expect(imported.ctx.pendingTurnInput).toBeUndefined();
      expect(parseJsonLine(imported.out.text())).toEqual({
        import: expect.objectContaining({
          ok: false,
          path: "huge.txt",
          reason: "prompt_too_large"
        })
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("copy-context JSON receipts expose source, handoff, and release commands without a model turn", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-copy-"));
    try {
      const surface = contextSurface(root);
      await expect(surface.registry.dispatch("/copy-context --json", surface.ctx)).resolves.toBe(true);
      expect(surface.copied).toHaveLength(1);
      expect(surface.copied[0]).toContain("context:");
      expect(parseJsonLine(surface.out.text())).toEqual({
        copy: expect.objectContaining({
          protocol: "omega-chat-copy/v0",
          command: "/copy-context --json",
          ok: true,
          status: "copied",
          target: "context",
          sourceCommand: "/context --json",
          next: ["/handoff --json", "/readiness --json", "/release --json"],
          releasePackageSequence: {
            protocol: "omega-chat-m1-release-package-sequence/v0",
            command: "/release package --json",
            path: "releasePackage.finalSequence",
            commands: ["/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS],
            afterRunProofCommand: "/release package --json",
            runnerDisposition: "after-run-proof"
          },
          messagingHandoff: expect.objectContaining({
            protocol: "omega-chat-messaging-handoff-path/v0",
            delivery: "manual-paste",
            liveDelivery: "external-setup-required",
            path: CHAT_MANUAL_HANDOFF_COMMANDS,
            safety: expect.objectContaining({
              commandsNotExecuted: true,
              runsCommands: false,
              startsOAuth: false,
              opensBrowser: false,
              liveNetwork: false,
              readsSecrets: false,
              modelTurn: false
            })
          }),
          copiedToClipboard: true,
          fallbackReady: false,
          modelTurn: false
        })
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("copy-context JSON includes fallback text when the terminal clipboard bridge is unavailable", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-copy-fallback-"));
    try {
      const surface = contextSurface(root, { copyText: false });
      await expect(surface.registry.dispatch("/copy-context --json", surface.ctx)).resolves.toBe(true);
      expect(surface.copied).toHaveLength(0);
      const parsed = parseJsonLine(surface.out.text()) as {
        copy?: {
          protocol?: string;
          command?: string;
          ok?: boolean;
          status?: string;
          target?: string;
          reason?: string;
          sourceCommand?: string;
          next?: string[];
          releasePackageSequence?: Record<string, unknown>;
          messagingHandoff?: {
            protocol?: string;
            delivery?: string;
            liveDelivery?: string;
            path?: string[];
            safety?: Record<string, unknown>;
          };
          fallbackText?: string;
          fallbackTextChars?: number;
          copiedToClipboard?: boolean;
          fallbackReady?: boolean;
          modelTurn?: boolean;
        };
      };
      expect(parsed.copy).toEqual(expect.objectContaining({
        protocol: "omega-chat-copy/v0",
        command: "/copy-context --json",
        ok: false,
        status: "fallback-ready",
        target: "context",
        reason: "clipboard_unavailable",
        sourceCommand: "/context --json",
        next: ["/handoff --json", "/readiness --json", "/release --json"],
        releasePackageSequence: {
          protocol: "omega-chat-m1-release-package-sequence/v0",
          command: "/release package --json",
          path: "releasePackage.finalSequence",
          commands: ["/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...CHAT_MANUAL_HANDOFF_COMMANDS],
          afterRunProofCommand: "/release package --json",
          runnerDisposition: "after-run-proof"
        },
        messagingHandoff: expect.objectContaining({
          protocol: "omega-chat-messaging-handoff-path/v0",
          delivery: "manual-paste",
          liveDelivery: "external-setup-required",
          path: CHAT_MANUAL_HANDOFF_COMMANDS,
          safety: expect.objectContaining({
            commandsNotExecuted: true,
            runsCommands: false,
            startsOAuth: false,
            opensBrowser: false,
            liveNetwork: false,
            readsSecrets: false,
            modelTurn: false
          })
        }),
        copiedToClipboard: false,
        fallbackReady: true,
        modelTurn: false
      }));
      expect(parsed.copy?.fallbackText).toContain("context:");
      expect(parsed.copy?.fallbackTextChars).toBe(parsed.copy?.fallbackText?.length);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves interior literal --json in load/import paths while boundary flags request JSON receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-load-json-path-"));
    try {
      writeFileSync(path.join(root, "prompt --json file.txt"), "LOAD_INTERIOR_JSON_PATH\n");
      writeFileSync(path.join(root, "import --json file.txt"), "IMPORT_INTERIOR_JSON_PATH\n");

      const load = contextSurface(root);
      await expect(load.registry.dispatch("/load --json prompt --json file.txt --json", load.ctx)).resolves.toBe(true);
      expect(load.ctx.pendingTurnInput).toBe("LOAD_INTERIOR_JSON_PATH\n");
      expect(load.out.text()).toBe("");

      const imported = contextSurface(root);
      await expect(imported.registry.dispatch("/import --json import --json file.txt --json", imported.ctx)).resolves.toBe(true);
      expect(imported.ctx.pendingTurnInput).toBe("IMPORT_INTERIOR_JSON_PATH\n");
      expect(imported.out.text()).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits typed load/import missing-path errors while preserving denied-path receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-load-denied-"));
    try {
      mkdirSync(path.join(root, "src"));
      writeFileSync(path.join(root, ".env"), "SECRET=value\n");

      const missing = contextSurface(root);
      await expect(missing.registry.dispatch("/load --json", missing.ctx)).resolves.toBe(true);
      expect(parseJsonLine(missing.out.text())).toEqual({
        commandError: expect.objectContaining({
          protocol: "omega-chat-command-error/v0",
          input: "/load --json",
          token: "/load",
          reason: "missing-arguments",
          args: "--json",
          detail: "missing path"
        })
      });

      const denied = contextSurface(root);
      await expect(denied.registry.dispatch("/import --json .env", denied.ctx)).resolves.toBe(true);
      expect(parseJsonLine(denied.out.text())).toEqual({
        import: expect.objectContaining({
          ok: false,
          path: ".env",
          error: expect.stringContaining("could not load .env")
        })
      });
      expect(denied.ctx.pendingTurnInput).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("emits typed command errors for missing required context path arguments", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-missing-required-"));
    try {
      for (const { line, token, detail } of [
        { line: "/add --json", token: "/add", detail: "missing path" },
        { line: "/mention --json", token: "/mention", detail: "missing path" },
        { line: "/read-only --json", token: "/read-only", detail: "missing path" },
        { line: "/drop --json", token: "/drop", detail: "missing target" },
        { line: "/save --json", token: "/save", detail: "missing path" },
        { line: "/load --json", token: "/load", detail: "missing path" },
        { line: "/import --json", token: "/import", detail: "missing path" }
      ] as const) {
        const surface = contextSurface(root);
        await expect(surface.registry.dispatch(line, surface.ctx)).resolves.toBe(true);
        expect(parseJsonLine(surface.out.text())).toEqual({
          commandError: expect.objectContaining({
            protocol: "omega-chat-command-error/v0",
            input: line,
            token,
            reason: "missing-arguments",
            args: "--json",
            detail
          })
        });
        expect(surface.ctx.pendingTurnInput).toBeUndefined();
        expect(surface.pinnedContexts).toEqual([]);
      }

      const globalJson = contextSurface(root, { json: true });
      await expect(globalJson.registry.dispatch("/save", globalJson.ctx)).resolves.toBe(true);
      expect(parseJsonLine(globalJson.out.text())).toEqual({
        commandError: expect.objectContaining({
          input: "/save",
          token: "/save",
          reason: "missing-arguments",
          detail: "missing path"
        })
      });

      const human = contextSurface(root);
      await expect(human.registry.dispatch("/drop", human.ctx)).resolves.toBe(true);
      expect(human.out.text()).toContain("Command not run: /drop missing target.");
      expect(human.out.text()).toContain("Search: /help drop");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports focused workspace-map queries by path or symbol", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-map-query-"));
    try {
      mkdirSync(path.join(root, "src"), { recursive: true });
      writeFileSync(path.join(root, "src", "order-service.ts"), [
        "export class OrderService {}",
        "export function runOrderService() { return true; }",
        ""
      ].join("\n"));
      writeFileSync(path.join(root, "src", "user-repo.ts"), "export class UserRepository {}\n");

      const bySymbol = contextSurface(root);
      await expect(bySymbol.registry.dispatch("/map --query OrderService --json", bySymbol.ctx)).resolves.toBe(true);
      const symbolRecord = parseJsonLine(bySymbol.out.text()) as {
        map: {
          query: { input: string; matchedEntries: number; matchedSymbols: number; totalEntries: number; totalSymbols: number };
          entries: string[];
          symbols: Array<{ path: string; name: string }>;
          repairLinks: Array<{ id: string; command: string }>;
        };
      };
      expect(symbolRecord.map.query).toMatchObject({
        input: "OrderService",
        matchedEntries: 1,
        matchedSymbols: 2
      });
      expect(symbolRecord.map.query.totalEntries).toBeGreaterThanOrEqual(2);
      expect(symbolRecord.map.query.totalSymbols).toBeGreaterThanOrEqual(3);
      expect(symbolRecord.map.entries).toEqual(["src/order-service.ts"]);
      expect(symbolRecord.map.symbols.map((symbol) => symbol.name)).toEqual(["OrderService", "runOrderService"]);
      expect(symbolRecord.map.repairLinks).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "map:refresh", command: "/map-refresh --query OrderService --json" })
      ]));

      const byPath = contextSurface(root);
      await expect(byPath.registry.dispatch("/map user", byPath.ctx)).resolves.toBe(true);
      expect(byPath.out.text()).toContain("query: user");
      expect(byPath.out.text()).toContain("src/user-repo.ts");
      expect(byPath.out.text()).not.toContain("src/order-service.ts");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("threads latest workflow cockpit evidence through workspace map receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-map-workflow-"));
    try {
      mkdirSync(path.join(root, "src"), { recursive: true });
      writeFileSync(path.join(root, "src", "planner.ts"), [
        "export function planTaskTree() { return true; }",
        ""
      ].join("\n"));
      const map = contextSurface(root, { workflow: workflowReceipt() });
      await expect(map.registry.dispatch("/map --query plan --json", map.ctx)).resolves.toBe(true);
      const parsed = parseJsonLine(map.out.text()) as {
        map?: {
          query?: { input: string };
          entries: string[];
          workflow?: { summary: string; blocker?: string; last: { available: boolean } };
        };
      };
      expect(parsed.map).toMatchObject({
        query: { input: "plan" },
        entries: ["src/planner.ts"],
        workflow: {
          summary: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          blocker: "needs setup: next action Inspect /context --json before claiming context handoff readiness.",
          last: { available: true }
        }
      });

      const human = contextSurface(root, { workflow: workflowReceipt() });
      await expect(human.registry.dispatch("/map-refresh plan", human.ctx)).resolves.toBe(true);
      expect(human.out.text()).toContain("workspace map");
      expect(human.out.text()).toContain("Workflow: needs setup: next action Inspect /context --json before claiming context handoff readiness.");
      expect(human.out.text()).toContain("inspect=/route last --json");
      expect(human.out.text()).toContain("control=/route elastic|auto|direct|organism|society");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves interior literal --json in save and drop JSON path receipts", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-save-drop-json-path-"));
    try {
      const target = "notes --json reply.txt";

      const save = contextSurface(root);
      await expect(save.registry.dispatch(`/save --json ${target} --json`, save.ctx)).resolves.toBe(true);
      expect(parseJsonLine(save.out.text())).toEqual({
        save: {
          ok: true,
          path: target,
          chars: "assistant reply".length
        }
      });

      const drop = contextSurface(root);
      drop.pinnedContexts.push({ path: target, mode: "editable", addedAt: "2026-06-19T00:00:00.000Z" });
      await expect(drop.registry.dispatch(`/drop --json ${target} --json`, drop.ctx)).resolves.toBe(true);
      expect(parseJsonLine(drop.out.text())).toEqual({
        drop: {
          path: target,
          removed: 1,
          remaining: 0
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves interior literal --json in focused map queries while boundary flags request JSON", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-map-json-query-"));
    try {
      writeFileSync(path.join(root, "Order --json Service.txt"), "fixture\n");

      const map = contextSurface(root);
      await expect(map.registry.dispatch("/map --json --query Order --json Service --json", map.ctx)).resolves.toBe(true);
      expect((parseJsonLine(map.out.text()) as { map: { query: { input: string } } }).map.query.input).toBe("Order --json Service");

      const refresh = contextSurface(root);
      await expect(refresh.registry.dispatch("/map-refresh --json Order --json Service --json", refresh.ctx)).resolves.toBe(true);
      expect((parseJsonLine(refresh.out.text()) as { map: { query: { input: string } } }).map.query.input).toBe("Order --json Service");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("preserves interior literal --json as a pin path token", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-context-pin-json-path-"));
    try {
      const add = contextSurface(root);
      await expect(add.registry.dispatch("/add --json missing --json path --json", add.ctx)).resolves.toBe(true);
      expect(parseJsonLine(add.out.text())).toEqual({
        pin: {
          added: [],
          failed: [
            expect.objectContaining({ path: "missing" }),
            expect.objectContaining({ path: "--json" }),
            expect.objectContaining({ path: "path" })
          ],
          total: 0
        }
      });

      const readOnly = contextSurface(root);
      await expect(readOnly.registry.dispatch("/read-only --json missing --json path --json", readOnly.ctx)).resolves.toBe(true);
      expect(parseJsonLine(readOnly.out.text())).toEqual({
        pin: {
          added: [],
          failed: [
            expect.objectContaining({ path: "missing" }),
            expect.objectContaining({ path: "--json" }),
            expect.objectContaining({ path: "path" })
          ],
          total: 0
        }
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

function fixtureContextSnapshot(root: string): ChatContextSnapshot {
  return {
    protocol: "omega-chat-context/v0",
    sessionId: "session-1",
    projectId: "project-1",
    workspace: root,
    model: "fixture",
    provider: "fixture",
    historyMessages: 0,
    userTurns: 0,
    assistantTurns: 0,
    pinnedContexts: [],
    sourceRefs: [],
    budget: {
      historyMessages: 0,
      historyChars: 0,
      estimatedHistoryTokens: 0,
      pinnedContexts: 0,
      sourceRefs: 0,
      toolDefinitions: 0,
      backgroundTasks: 0,
      omittedItems: 0,
      snapshotPreviewChars: 0,
      hardLimits: {
        pinnedFileMaxLines: 400,
        pinnedDirectoryMaxEntries: 60
      }
    },
    omitted: [],
    contextPack: {
      protocol: "omega-chat-context-pack/v0",
      status: "needs-context",
      repairLinks: [
        {
          id: "context:copy",
          effect: "copy",
          command: "/copy-context --json",
          reason: "copy current source refs and budget evidence for handoff"
        },
        {
          id: "context:refresh-map",
          effect: "refresh",
          command: "/map-refresh --json",
          reason: "refresh file/symbol map before repairing pinned context"
        },
        {
          id: "context:pin-editable",
          effect: "pin",
          command: "/add <path>",
          reason: "pin a file or directory the next turn should edit"
        },
        {
          id: "context:pin-readonly",
          effect: "pin",
          command: "/read-only <path>",
          reason: "pin reference-only context for grounded answers"
        }
      ],
      next: "/add <path>"
    },
    tools: { total: 0, mcp: 0, readOnly: 0 },
    backgroundTasks: [],
    operator: {
      rawMode: false,
      verboseMode: false,
      fastMode: false,
      effort: "medium",
      personality: "default",
      goal: undefined,
      title: undefined,
      theme: "auto",
      statusline: true,
      keymap: "default",
      vimMode: false,
      activeAgent: undefined,
      sideNotes: [],
      feedbackCount: 0,
      approvedCommands: [],
      extraReadDirs: [],
      archivedAt: undefined
    }
  };
}
