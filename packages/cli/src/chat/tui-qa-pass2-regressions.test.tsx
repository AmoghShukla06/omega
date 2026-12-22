import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createElement } from "react";
import { render } from "ink-testing-library";
import { describe, expect, it, vi } from "vitest";
import { createBaselineBashTools, InMemoryDurableRunStore, InMemoryMemoryStore, LocalSandbox, type AgentSpec, type Message } from "@omega/core";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import { createRewindCheckpointStore } from "./rewind-checkpoints.js";
import { createRewindSlashCommand } from "./rewind-surface.js";
import { resolveTuiSlash } from "./tui/slash.js";
import { sessionMutatingBackendSlash } from "./tui/busy-input-policy.js";
import { Shimmer } from "./tui/components/Shimmer.js";
import { ApprovalOverlay } from "./tui/components/ApprovalOverlay.js";
import { approvalTip } from "./tui/components/approval-card-text.js";
import { APPROVAL_FULL_VIEW_HINT, APPROVAL_REVIEW_REQUIRED_HINT } from "./tui/components/approval-card-layout.js";
import { deterministicSynthesisCapacityRequired } from "./tui/live-controller.js";
import {
  CLASSIFIED_TURN_FAILURE_HEADLINES,
  classifiedTurnFailureHeadline,
  decorateTurnError
} from "./auth-error-hint.js";
import { makeChatApproveTool, outsideWorkspacePathForCommand } from "./approval-gate.js";
import { writeApprovalPreview } from "./approval-edit-preview.js";
import { createTrajectDbBridge, createTrajectDbSlashCommand } from "./trajectdb-bridge.js";
import { redactSensitiveText } from "./local-diagnostics.js";
import { formatCompactReceipt, type ChatCompactReceipt } from "./compact-surface.js";
import { createDreamSlashCommand } from "./dream-slash-command.js";
import { createEvolveSlashCommand } from "./evolve-slash-command.js";
import { createSessionLifecycleSlashCommands } from "./session-lifecycle-surface.js";
import { searchProjectMemoryRecords } from "./memory-operator.js";
import { resolveTypedModelTarget } from "./tui/model-query.js";
import { KEYBINDINGS } from "./tui/keybindings.js";
import { freshChatSessionId } from "./new-chat-reset-target.js";
import { DESIGNER_TUI_THEMES } from "./tui/themes.js";
import { createVerificationSlashCommand } from "./verification-surface.js";

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function captureIo() {
  const chunks: string[] = [];
  return {
    io: {
      stdout: {
        write(value: string): boolean {
          chunks.push(value);
          return true;
        }
      },
      stderr: {
        write(value: string): boolean {
          chunks.push(value);
          return true;
        }
      }
    },
    text: () => chunks.join(""),
    clear: () => {
      chunks.length = 0;
    }
  };
}

const TEST_AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "test",
  model: "anthropic:claude-sonnet-5-5",
  sandbox: { mode: "none" }
};

describe("TUI QA Pass 2 regressions (M10K-001..013 & SC-001..015)", () => {
  it("M10K-001: `/rewind 1 --both` restores what `--dry-run` previews; bare `/rewind 1` never touches files", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-m10k-001-"));
    try {
      const f1 = path.join(dir, "a.txt");
      const f2 = path.join(dir, "b.txt");
      const checkpoints = createRewindCheckpointStore({ workspaceRoot: dir });
      // Turn 1: snapshot before creating a.txt, then create a.txt
      await checkpoints.captureCheckpoint({ label: "turn-1" });
      writeFileSync(f1, "v1\n", "utf8");
      // Turn 2: snapshot before creating b.txt, then create b.txt
      await checkpoints.captureCheckpoint({ label: "turn-2" });
      writeFileSync(f2, "v2\n", "utf8");

      const history: Message[] = [
        { role: "user", content: "turn 1" },
        { role: "assistant", content: "done 1" },
        { role: "user", content: "turn 2" },
        { role: "assistant", content: "done 2" }
      ];
      let restoredFilesCalled = 0;
      const cap = captureIo();
      const registry = new ChatSlashRegistry<void>().register(
        createRewindSlashCommand<void>({
          io: cap.io,
          json: false,
          workspaceRoot: dir,
          getHistory: () => history,
          checkpointStore: checkpoints,
          confirmRestore: async () => true,
          afterRewind: async () => undefined,
          afterFilesRestored: () => {
            restoredFilesCalled += 1;
          }
        })
      );

      // Bare `--dry-run` previews what bare `/rewind 1` does: conversation only.
      await registry.dispatch("/rewind 1 --dry-run", undefined);
      expect(cap.text()).toContain("mode: conversation");
      cap.clear();
      await registry.dispatch("/rewind 1 --both --dry-run", undefined);
      expect(cap.text()).toContain("mode: both");
      expect(existsSync(f2)).toBe(true);

      cap.clear();
      await registry.dispatch("/rewind 1 --both", undefined);
      expect(cap.text()).toContain("Rewound");
      expect(restoredFilesCalled).toBe(1);
      expect(history).toHaveLength(2);
      expect(existsSync(f1)).toBe(true);
      expect(existsSync(f2)).toBe(false);
      expect(checkpoints.listCheckpoints()).toHaveLength(1);

      // Bare `/rewind 1` is conversation-only even with checkpoints: it trims history and leaves files alone.
      cap.clear();
      await registry.dispatch("/rewind 1", undefined);
      expect(cap.text()).toContain("File edits are unchanged");
      expect(restoredFilesCalled).toBe(1);
      expect(history).toHaveLength(0);
      expect(existsSync(f1)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SC-001: midstream busy guard blocks mutating /rewind forms (incl. --files) but allows --dry-run", () => {
    expect(sessionMutatingBackendSlash("/rewind")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/rewind 1")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/rewind 1 --files")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/rewind 1 --both")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/rewind 1 --conversation")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/checkpoint 1")).toBe("/checkpoint");
    expect(sessionMutatingBackendSlash("/rewind 1 --files --yes")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/rewind 1 --files --include-unscoped")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/rewind 1 --both --include-unscoped --yes")).toBe("/rewind");
    expect(sessionMutatingBackendSlash("/rewind 1 --dry-run")).toBeUndefined();
    expect(sessionMutatingBackendSlash("/rewind lots")).toBeUndefined();

    expect(resolveTuiSlash("/rewind 1").kind).toBe("transcriptRewrite");
    expect(resolveTuiSlash("/rewind 1 --both").kind).toBe("transcriptRewrite");
    expect(resolveTuiSlash("/rewind 1 --conversation").kind).toBe("transcriptRewrite");
    expect(resolveTuiSlash("/rewind 1 --both --include-unscoped --yes").kind).toBe("transcriptRewrite");
    expect(resolveTuiSlash("/rewind 1 --files --include-unscoped").kind).toBe("passthrough");
    expect(resolveTuiSlash("/rewind 1 --files").kind).toBe("passthrough");
    expect(resolveTuiSlash("/rewind 1 --dry-run").kind).toBe("passthrough");
  });

  it("M10K-002: Shimmer with motion='off' renders label and schedules zero animation intervals", () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    try {
      const app = render(
        createElement(Shimmer, {
          label: "synthesizing…",
          theme: DESIGNER_TUI_THEMES["future-agi"],
          motion: "off"
        })
      );
      expect(stripAnsi(app.lastFrame() ?? "")).toContain("synthesizing…");
      expect(setIntervalSpy).not.toHaveBeenCalled();
      app.unmount();
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  it("M10K-003: hidden-diff ApprovalOverlay never shows pager-only back hint on choice screen and withholds approve digits", async () => {
    const bigPreview = writeApprovalPreview(
      "app.ts",
      undefined,
      `${Array.from({ length: 80 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n")}\n`
    );
    let decided: string | undefined;
    const app = render(
      createElement(ApprovalOverlay, {
        theme: DESIGNER_TUI_THEMES["future-agi"],
        columns: 110,
        rows: 34,
        request: {
          id: "req-m10k-003",
          command: "edit_file app.ts",
          kind: "file_edit",
          risk: "medium",
          factor: "filesystem write",
          detail: bigPreview,
          allowedDecisions: ["deny", "once", "session"],
          workspaceContained: true,
          fromLocalGate: true
        },
        onDecide: (d) => {
          decided = d;
        }
      })
    );
    await new Promise((r) => setTimeout(r, 40));
    const before = stripAnsi(app.lastFrame() ?? "").replace(/[║╔╗╚╝═]/g, " ").replace(/\s+/g, " ");
    expect(before).not.toContain(APPROVAL_FULL_VIEW_HINT);
    expect(before).not.toMatch(/\b1 once\b/);
    expect(before).not.toMatch(/\b2 allow edits this session\b/);
    // Past the 600ms arming window, pressing `1` (the exact M10K-003 repro!) must NOT silently
    // decide and must show APPROVAL_REVIEW_REQUIRED_HINT (never pager-only back hint).
    await new Promise((r) => setTimeout(r, 750));
    app.stdin.write("1");
    await new Promise((r) => setTimeout(r, 50));
    const after = stripAnsi(app.lastFrame() ?? "").replace(/[║╔╗╚╝═]/g, " ").replace(/\s+/g, " ");
    expect(decided).toBeUndefined();
    expect(after).not.toContain(APPROVAL_FULL_VIEW_HINT);
    expect(after).toContain(APPROVAL_REVIEW_REQUIRED_HINT);
    app.unmount();
  });

  it("M10K-004: normal coding prompts mentioning 'total cents/dollars' do not trigger deterministic synthesis rejection", () => {
    expect(deterministicSynthesisCapacityRequired("Create ledgercli/reports.py that formats total cents/dollars per account")).toBe(false);
    expect(deterministicSynthesisCapacityRequired("Write a parser with maximum retry count and average timeout config")).toBe(false);
    expect(deterministicSynthesisCapacityRequired("Compute the exact sum of the amount column in sales.csv")).toBe(true);
    expect(deterministicSynthesisCapacityRequired("What is the average response time in metrics.log?")).toBe(true);
  });

  it("M10K-005: safety refusals and stream stalls surface transparent headlines instead of generic /model advice", () => {
    const cyberDecorated = decorateTurnError("Request blocked by provider safety policy: cyber safeguards triggered.");
    expect(classifiedTurnFailureHeadline(cyberDecorated.split("\n")[0]!)).toBe(CLASSIFIED_TURN_FAILURE_HEADLINES.safety);
    expect(cyberDecorated).not.toContain("Use /model to choose another model");

    const stallDecorated = decorateTurnError("Model stream stalled after 120s without response bytes.");
    expect(classifiedTurnFailureHeadline(stallDecorated.split("\n")[0]!)).toBe(CLASSIFIED_TURN_FAILURE_HEADLINES.stalled);
    expect(stallDecorated).not.toContain("Use /model to choose another model");
  });

  it("M10K-007 & SC-003: quoted heredoc Python literals aren't outside-workspace paths and shell approvals omit broken session/always grants", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-m10k-007-"));
    try {
      const cmd = [
        "cat > gen_log.py <<'EOF'",
        'UA = "curl/8.4.0"',
        'ENDPOINT = "/api/v1/checkout"',
        "EOF"
      ].join("\n");
      const sandbox = new LocalSandbox({ mode: "local", root: dir });
      expect(
        outsideWorkspacePathForCommand(
          {
            id: "req-hd",
            callId: "call-hd",
            toolName: "shell",
            arguments: { command: cmd },
            risk: "high",
            reason: "shell"
          },
          sandbox,
          { workspace: dir }
        )
      ).toBeUndefined();

      let seenGrants: readonly string[] | undefined;
      const approve = makeChatApproveTool(
        {
          stdout: { write: () => true },
          workspace: dir,
          confirm: async (req) => {
            seenGrants = req.grants;
            return true;
          }
        },
        true,
        sandbox,
        false,
        () => []
      );
      const shellAnnotations = createBaselineBashTools().find((t) => t.name === "shell")?.annotations;
      await approve({
        id: "req-sc003",
        callId: "call-sc003",
        toolName: "shell",
        arguments: { command: "curl https://example.com" },
        ...(shellAnnotations !== undefined ? { annotations: shellAnnotations } : {}),
        risk: "high",
        reason: "shell"
      });
      expect(seenGrants).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M10K-009: TrajectDB prints 'unpriced' instead of '$0.0000' when costPriced is false and preserves actual model", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-m10k-009-"));
    try {
      const storePath = path.join(dir, "trajectories.jsonl");
      const bridge = createTrajectDbBridge({ storePath, workspaceRoot: dir });
      await bridge.recordTurn({
        sessionId: "s1",
        workspace: dir,
        goal: "Check pricing status",
        status: "completed",
        model: "claude-opus-5-5",
        costUsd: 0,
        costPriced: false
      });
      const cap = captureIo();
      const registry = new ChatSlashRegistry<void>().register(
        createTrajectDbSlashCommand<void>({ bridge, io: cap.io, json: false })
      );
      await registry.dispatch("/trajectdb recent", undefined);
      expect(cap.text()).toContain("claude-opus-5-5");
      expect(cap.text()).toContain("unpriced");
      expect(cap.text()).not.toContain("$0.0000");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M10K-010: command approval cards never suggest /mode auto-edit (and omit tip when offersAlways=false)", () => {
    expect(approvalTip("command", false)).toBeUndefined();
    const withAlways = approvalTip("command", true) ?? "";
    expect(withAlways).not.toContain("auto-edit");
    expect(withAlways).toContain("/mode");
    expect(withAlways).toContain("/permissions");
  });

  it("M10K-011: secret redactor preserves OCI/Docker image names containing 'token' and closing backticks", () => {
    const input = "Deploy `registry.example.com/org/token-service:v2` and avoid `AUTH_TOKEN=supersecret123456` in logs.";
    const redacted = redactSensitiveText(input);
    expect(redacted).toContain("`registry.example.com/org/token-service:v2`");
    expect(redacted).toContain("`AUTH_TOKEN=[redacted]`");
    expect(redacted).not.toContain("supersecret123456");
  });

  it("M10K-012: /compact receipt explains transcript-only token accounting vs status bar ctx%", () => {
    const receipt: ChatCompactReceipt = {
      protocol: "omega-chat-compact/v0",
      generatedAt: "2026-12-10T00:00:00.000Z",
      status: "compacted",
      request: { dryRun: false, keepRecent: 4 },
      session: { id: "s1", project: "p1", workspace: "/tmp/ws" },
      runtime: { model: "claude-opus-5-5", provider: "gateway" },
      plan: {
        totalMessages: 10,
        estimatedTokens: 4000,
        summarizeMessages: 6,
        keepMessages: 4,
        overBudget: false
      },
      boundary: {
        type: "context.compacted",
        estTokensBefore: 4000,
        estTokensAfter: 900
      },
      safety: {
        runsShell: false,
        readsSecrets: false,
        modelSummaryCall: true,
        normalTurn: false,
        writesTranscript: true
      },
      next: ["/context --json"]
    };
      const text = formatCompactReceipt(receipt, false);
      expect(text).toContain("The conversation went from about 4000 to about 900 tokens.");
      expect(text).toContain("Transcript messages only; status bar ctx% also counts system prompt & tools.");
  });

  it("SC-004: bare `/model <id>` on active gateway switches directly on gateway", () => {
    const res = resolveTypedModelTarget(
      "claude-opus-5-5",
      [{ vendor: "gateway", label: "gateway", defaultModel: "claude-sonnet-5-5", configured: true, via: "env" }],
      () => [],
      "gateway"
    );
    expect(res).toEqual({ kind: "switch", vendor: "gateway", modelId: "claude-opus-5-5" });
  });

  it("SC-006: `/dream --dry-run` does not mutate totalDreams/history and `/dream bogus` is rejected", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-sc006-"));
    try {
      const store = new InMemoryMemoryStore();
      await store.put({
        scope: "workspace",
        workspaceId: "ws-1",
        kind: "semantic",
        content: "Always run tests before merging.",
        tags: [],
        importance: 0.9
      });
      const cap = captureIo();
      const registry = new ChatSlashRegistry<void>().register(
        createDreamSlashCommand<void>({
          memory: store,
          json: false,
          io: cap.io,
          stateDir: path.join(dir, ".omega", "dream")
        })
      );
      await registry.dispatch("/dream --dry-run", undefined);
      expect(cap.text()).toContain("zero mutations");

      cap.clear();
      await registry.dispatch("/dream status", undefined);
      expect(cap.text()).toContain("0 cycle(s)");

      cap.clear();
      await registry.dispatch("/dream bogus-arg", undefined);
      expect(cap.text()).toContain("Command not run");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SC-007 & SC-012: `/export --bogus` is rejected without writing a file and internal steering prompts are filtered", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-sc007-"));
    try {
      const cap = captureIo();
      const store = new InMemoryDurableRunStore();
      const history: Message[] = [
        { role: "user", content: "Hello real user" },
        { role: "assistant", content: "Hello real assistant" },
        { role: "user", content: "[tool convergence guard] Stop repeating failed searches and conclude." }
      ];
      const cmds = createSessionLifecycleSlashCommands<void>({
        io: cap.io,
        json: false,
        workspaceRoot: dir,
        projectId: "proj-1",
        sessionStore: store,
        agent: TEST_AGENT,
        sessionId: "chat-test",
        sessionRecordId: "rec-1",
        history,
        afterArchive: async () => undefined,
        afterDelete: async () => undefined,
        afterResume: async () => undefined
      });
      const registry = new ChatSlashRegistry<void>();
      for (const cmd of cmds) registry.register(cmd);

      await registry.dispatch("/export --bogus", undefined);
      expect(cap.text()).toContain("Command not run: /export does not recognize that flag");
      expect(existsSync(path.join(dir, "--bogus"))).toBe(false);

      cap.clear();
      await registry.dispatch("/export out.md", undefined);
      expect(cap.text()).toContain("out.md");
      const exported = readFileSync(path.join(dir, "out.md"), "utf8");
      expect(exported).toContain("Hello real user");
      expect(exported).not.toContain("[tool convergence guard]");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("SC-008: `/recall <query>` filters out zero-lexical-overlap session rows", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: "ws-1",
      kind: "semantic",
      content: "Project codename is quartz-882.",
      tags: [],
      importance: 0.9
    });
    await store.put({
      scope: "session",
      sessionId: "chat-1",
      kind: "episodic",
      content: "Completely unrelated banana pancake recipe.",
      tags: [],
      importance: 0.9
    });
    const hits = await searchProjectMemoryRecords(store, "quartz-882", {
      projectId: "ws-1",
      sessionId: "chat-1",
      agentId: "omega-chat"
    });
    expect(hits.map((r) => r.content)).toEqual(["Project codename is quartz-882."]);
  });

  it("SC-009 & SC-010: `/keys` accurately describes approval shortcuts and `freshChatSessionId` avoids `chat-chat-`", () => {
    const overlays = KEYBINDINGS.find((s) => s.title.toLowerCase().includes("overlay"));
    const joined = (overlays?.bindings ?? []).map((i) => `${i.keys} ${i.action}`).join("\n");
    expect(joined).toContain("1 once · 2 session · 3 always");
    expect(joined).toContain("v · ⌃O");

    const nextId = freshChatSessionId("chat-2026-12-10-abcd", new Date("2026-12-10T12:00:00Z"));
    expect(nextId.startsWith("chat-")).toBe(true);
    expect(nextId.startsWith("chat-chat-")).toBe(false);
  });

  it("SC-011: `/evolve bogus` is rejected and `/verify bogus` adds a clarifying note", async () => {
    const store = new InMemoryMemoryStore();
    const cap = captureIo();
    const registry = new ChatSlashRegistry<void>()
      .register(
        createEvolveSlashCommand<void>({
          memory: store,
          getAgentSpec: () => TEST_AGENT,
          workspaceId: "ws-1",
          json: false,
          io: cap.io
        })
      )
      .register(createVerificationSlashCommand<void>({ io: cap.io, json: false }));

    await registry.dispatch("/evolve bogus-flag", undefined);
    expect(cap.text()).toContain("Command not run");
    expect(cap.text()).toContain("unrecognized argument");

    cap.clear();
    await registry.dispatch("/verify not-a-real-mode", undefined);
    expect(cap.text()).toContain("note:");
  });
});
