import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "@omega/core";
import { describe, expect, it, vi } from "vitest";

// Every test here spawns the REAL `chatCommand` (subprocess-class work). Under full-suite parallel load
// the default 5s deadline is too tight and they flake; give generous headroom (assertions unchanged).
vi.setConfig({ testTimeout: 45000 });
import { chatCommand } from "../chat-command.js";
import {
  chatM1ReleasePackageProofArtifactRelativePath,
  chatM1ReleaseRunArtifactRelativePath,
  inspectChatM1ReleasePackageProofArtifact,
  inspectChatM1ReleaseRunArtifact,
  persistChatM1ReleasePackageProofArtifact,
  persistChatM1ReleaseRunArtifact
} from "./m1-release-acceptance.js";
import { recordDirectoryTrustDecision } from "./directory-trust.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import {
  buildM1Readiness,
  formatM1Release,
  type ChatM1ReleasePackageProofReceipt,
  type ChatM1ReleaseRunReceipt
} from "./readiness-surface.js";

const RELEASE_COMMANDS = [
  "/help --cheatsheet",
  "/models --json",
  "/setup bootstrap --json",
  "/readiness --json",
  "/components --json",
  "/framework --json",
  "/progress --json",
  "/blockers --json",
  "/tools --json",
  "/sandbox --json",
  "/permissions --json",
  "/context next --json",
  "/handoff next --json",
  "/copy-context --json",
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/handoff --json",
  "/exit"
] as const;

const SETUP_TO_HANDOFF_COMMANDS = [
  "/setup verify --json",
  "/setup smoke --json",
  "/add README.md --json",
  "/context --json",
  "/readiness --json",
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/copy-context --json",
  "/handoff --json",
  "/sessions --json",
  "/exit"
] as const;

const FIRST_RELEASE_CHAT_UX_COMMANDS = [
  "/now --json",
  "/commands home --json",
  "/setup status --json",
  "/setup next --json",
  "/setup bootstrap --json",
  "/copy-context --json",
  "/verify m1 release --json",
  "/models --json",
  "/sessions --json",
  "/exit"
] as const;

const SETUP_PROOF_EVIDENCE_COMMANDS = [
  "/setup status --json",
  "/setup next --json",
  "/onboarding --json",
  "/onboard --json",
  "/setup progress --json",
  "/setup questions --json",
  "/setup plan --json",
  "/setup bootstrap --json",
  "/setup plan --answers .omega/setup.answers.json --json",
  "/setup apply --answers .omega/setup.answers.json --yes --json",
  "/setup check --json",
  "/setup verify --json",
  "/setup smoke --json",
  "/setup wizard",
  "/setup plan --answers <answers.json> --json",
  "/setup apply --answers <answers.json> --yes --json"
] as const;

const SETUP_PROOF_EXPECTED_EVIDENCE = [
  "omega-chat-setup-status/v0 reports setup readiness and exact next setup commands",
  "omega-chat-setup-next/v0 exposes canonical setup triage and onboarding aliases",
  "omega-chat-setup-progress/v0 reports required setup gates and exact next commands",
  "omega-chat-setup-questions/v0 exposes the no-secret answer schema/template",
  "omega-chat-setup-plan/v0 previews non-secret config without writing",
  "omega-chat-setup-bootstrap/v0 names the answer-file template and commands",
  "interactive /setup wizard is visible as the non-JSON remediation path",
  "omega-chat-setup-bootstrap/v0 answer-file receipt plus redacted/no-secret dry-run preview",
  "omega-chat-setup-apply/v0 apply receipt with explicit --yes confirmation",
  "setup verification reports project chat config can be parsed"
] as const;

const RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS = [
  "/release --json",
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  "/readiness --json",
  "/components --json",
  "/framework --json",
  "/progress --json",
  "/blockers --json",
  "/workflow m1 --json",
  "/copy-context --json",
  "/handoff --json",
  "/sessions --json"
] as const;

const RELEASE_HANDOFF_PACKAGE_COMMANDS = CHAT_MANUAL_HANDOFF_COMMANDS;
const RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS = [
  "/release run --json",
  "/release evidence --json",
  "/release package --json",
  "/release package-proof --json",
  "/release package-evidence --json",
  ...RELEASE_HANDOFF_PACKAGE_COMMANDS
] as const;
const RELEASE_PACKAGE_HANDOFF_PROOF_COMMANDS = ["/release package --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS] as const;
const RELEASE_HANDOFF_PACKAGE_RECORD_KEYS = ["releasePackage", "copy", "handoff", "sessions", "channels", "notifications"] as const;
const RELEASE_BRIDGE_COVERAGE = {
  protocol: "omega-chat-m1-route-bridge-coverage/v0",
  status: "complete",
  expected: 21,
  present: 21,
  missing: 0,
  missingCommands: []
} as const;

const RELEASE_CANDIDATE_EXPECTED_PROTOCOLS = [
  "omega-chat-m1-readiness/v0",
  "omega-chat-m1-release/v0",
  "omega-chat-handoff/v0",
  "omega-chat-external-platform-inventory/v0",
  "omega-chat-external-platform-command-parity/v0"
] as const;

const RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS = [
  "omega-chat-live-terminal-ux/v0",
  "omega-chat-active-turn-queue/v0",
  "omega-chat-now-terminal-receipt/v0",
  "omega-chat-external-platform-terminal-ux-parity/v0",
  "omega-chat-external-platform-native-command-proof/v0",
  "omega-chat-external-platform-native-alias-proof/v0"
] as const;

const RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS = [
  "readiness",
  "release",
  "handoff",
  "externalPlatformInventory",
  "externalPlatformParity"
] as const;

const SECRET_ENV_KEYS = [
  "OMEGA_BRAVE_API_KEY",
  "BRAVE_API_KEY",
  "OMEGA_CHAT_LIVE"
] as const;

type JsonRecord = Record<string, unknown>;

class NoModelTurnProvider implements ModelProvider {
  readonly id = "fixture-no-model-turn";
  readonly supports = ["text"] as const;
  calls = 0;

  async generate(_request: ModelRequest): Promise<ModelResponse> {
    this.calls += 1;
    throw new Error("M-1 release acceptance must not start a model turn");
  }

  async *stream(_request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.calls += 1;
    throw new Error("M-1 release acceptance must not stream a model turn");
  }
}

describe("M-1 chat release acceptance", () => {
  it("emits command-only JSON receipts for the fresh-engineer release path without model or network", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-m1-home-"));
    const provider = new NoModelTurnProvider();
    const out = capture();
    const copied: string[] = [];
    let fetchCalls = 0;
    let mcpClientCalls = 0;

    await withBlankedProcessEnv(async () => {
      try {
        const code = await chatCommand([
          "--json",
          "--model",
          provider.id,
          "--session",
          "m1-release-acceptance",
          "--project",
          "m1-release"
        ], {
          stdout: out.stdout,
          isTty: false,
          provider,
          workspace,
          env: {
            OMEGA_HOME: home,
            NO_COLOR: "1"
          } as NodeJS.ProcessEnv,
          fetch: async () => {
            fetchCalls += 1;
            throw new Error("network disabled in M-1 release acceptance");
          },
          mcpClientFactory: () => {
            mcpClientCalls += 1;
            throw new Error("MCP live probing disabled in M-1 release acceptance");
          },
          copyText: async (text) => {
            copied.push(text);
          },
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          stdin: scriptedLines(RELEASE_COMMANDS)
        });

        expect(code).toBe(0);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    });

    expect(provider.calls).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(mcpClientCalls).toBe(0);
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("context:");

    const text = out.text();
    expect(text).not.toContain("M-1 release acceptance must not");
    expect(text).not.toContain("network disabled");
    expect(text).not.toContain("MCP live probing disabled");
    expect(text).not.toContain("session m1-release-acceptance ended");

    const records = parseJsonLines(text);
    expect(records).toHaveLength(RELEASE_COMMANDS.length - 1);
    expect(records.some((record) => Object.prototype.hasOwnProperty.call(record, "turn"))).toBe(false);
    expect(records.some((record) => Object.prototype.hasOwnProperty.call(record, "error"))).toBe(false);

    const cheatsheet = requiredPayload(records, "cheatsheet");
    expect(cheatsheet).toMatchObject({
      protocol: "omega-chat-command-cheatsheet/v0",
      modelTurn: false
    });
    expect(cheatsheet.sections).toEqual(expect.arrayContaining([
      expect.objectContaining({
        title: "Manage Session",
        commands: expect.arrayContaining(["/handoff --json", "/exit"])
      })
    ]));

    const model = requiredPayload(records, "model");
    expect(model).toMatchObject({
      protocol: "omega-chat-model/v0",
      status: "current",
      current: {
        model: provider.id,
        // QA #15: provider surfaces the backend id when the provider id duplicates the model string.
        provider: "echo",
        providerId: provider.id,
        backend: "echo",
        switchable: false
      },
      safety: {
        modelTurn: false,
        networkCall: false,
        mutatesCredentials: false,
        printsSecrets: false
      }
    });

    const setupBootstrap = requiredPayload(records, "setupBootstrap");
    expect(setupBootstrap).toMatchObject({
      protocol: "omega-chat-setup-bootstrap/v0",
      answerFile: {
        path: ".omega/setup.answers.json",
        absolutePath: path.join(workspace, ".omega", "setup.answers.json")
      },
      commands: {
        inspect: "/setup questions --json",
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json"
      },
      safety: commandOnlySafety()
    });

    const readiness = requiredPayload(records, "readiness");
    expect(readiness).toMatchObject({
      protocol: "omega-chat-m1-readiness/v0",
      modelTurn: false,
      safety: commandOnlySafety(),
      acceptanceRun: {
        protocol: "omega-chat-m1-acceptance-run/v0",
        receiptOnly: true,
        modelTurn: false,
        completionCommand: "/handoff --json",
        safety: commandOnlySafety()
      }
    });

    const release = requiredPayload(records, "release");
    expect(release).toMatchObject({
      protocol: "omega-chat-m1-release/v0",
      releaseLabel: "omega-chat-terminal-baseline/m1-r0",
      releaseVersionId: "m1-r0",
      phase: "M-1",
      version: "0.1.0",
      versionIdentity: {
        scope: "m1-chat-release-contract",
        releaseVersion: "0.1.0",
        packageVersionsSynced: false,
        packageVersionMarker: "0.0.1",
        note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
      },
      status: "blocked",
      sourceCommands: ["/readiness --json", "/components --json", "/framework --json", "/progress --json", "/blockers --json"],
      components: {
        protocol: "omega-chat-m1-component-release-manifest/v0",
        releaseLabel: "omega-chat-terminal-baseline/m1-r0",
        versionIdentity: {
          scope: "m1-chat-release-contract",
          releaseVersion: "0.1.0",
          packageVersionsSynced: false,
          packageVersionMarker: "0.0.1",
          note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
        },
        coverage: {
          total: 9,
          versioned: 9
        }
      },
      verification: {
        protocol: "omega-chat-m1-release-verification/v0",
        source: "readiness.acceptanceRun.steps[].verification",
        verificationCatalog: "chat/m1-acceptance-verification.ts",
        acceptanceStepCount: 6,
        evidenceCommands: expect.arrayContaining([
          ...SETUP_PROOF_EVIDENCE_COMMANDS,
          "/models --json",
          "/readiness --json",
          "/copy-context --json",
          "/release --json",
          "/release run --json",
          "/release evidence --json",
          "/release package --json",
          "/handoff --json"
        ]),
        expectedEvidence: expect.arrayContaining([
          ...SETUP_PROOF_EXPECTED_EVIDENCE,
          "omega-chat-m1-release/v0 embeds omega-chat-m1-release-verification/v0 proof block",
          "omega-chat-m1-release-run/v0 persists an omega-chat-m1-release-run-artifact/v0 workspace artifact",
          "omega-chat-m1-release-run-artifact-inspection/v0 inspects persisted release-run artifacts without raw child output",
          "omega-chat-m1-release-package/v0 reports release package status over release gates, persisted evidence, candidate status, and handoff package commands",
          `omega-chat-m1-release-handoff-package/v0 at release.handoffPackage lists first-release packageCommands: ${RELEASE_HANDOFF_PACKAGE_COMMANDS.join(", ")}`,
          "omega-chat-model/v0 exposes provider/model options without secrets",
          "omega-chat-handoff/v0 includes resume command and M-1 acceptance guide metadata"
        ]),
        passCriteria: expect.arrayContaining([
          "dry-run succeeds before apply",
          "operator can discover setup, model, readiness, and acceptance commands from chat",
          "release verification proof block carries evidence, expected evidence, pass criteria, command queue, and receipt-only safety",
          "release run persists a deterministic artifact and release evidence inspects it without rerunning commands",
          "release package verdict is available after persisted run evidence and before final handoff packaging",
          `release.handoffPackage names ${RELEASE_HANDOFF_PACKAGE_COMMANDS.slice(0, -1).join(", ")}, and ${RELEASE_HANDOFF_PACKAGE_COMMANDS[RELEASE_HANDOFF_PACKAGE_COMMANDS.length - 1]} as first-release acceptance proof commands`,
          "handoff commands do not read secrets or start a model turn"
        ]),
        commandQueue: {
          command: "/readiness --json",
          path: "readiness.acceptanceRun.commandQueue",
          mode: "blockers",
          commands: expect.arrayContaining(["/setup next --json", "/setup bootstrap --write --yes --json"])
        },
        safety: {
          receiptOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      },
      acceptanceExecution: {
        protocol: "omega-chat-m1-release-acceptance-execution/v0",
        source: "readiness.acceptanceRun.steps",
        status: "not-run",
        proofMode: "receipt-only-preflight",
        preflightStatus: "needs-action",
        preflightReadyOrAvailable: 2,
        executedSteps: 0,
        notRunSteps: 6,
        totalSteps: 6,
        commandQueue: {
          command: "/readiness --json",
          path: "readiness.acceptanceRun.commandQueue",
          mode: "blockers",
          commands: expect.arrayContaining(["/setup next --json", "/setup bootstrap --write --yes --json"])
        },
        safety: {
          receiptOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      },
      handoffPackage: {
        protocol: "omega-chat-m1-release-handoff-package/v0",
        command: "/release --json",
        status: "blocked",
        sourceCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
        proofCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
        packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        gates: { readiness: "blocked", components: "blocked", acceptance: "blocked" },
        commandQueue: {
          command: "/readiness --json",
          path: "readiness.acceptanceRun.commandQueue",
          mode: "blockers",
          commands: expect.arrayContaining(["/setup next --json", "/setup bootstrap --write --yes --json"])
        },
        next: expect.arrayContaining(["/blockers --json", "/progress --json"]),
        safety: {
          receiptOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      },
      safety: {
        auditOnly: true,
        runsCommands: false,
        ...commandOnlySafety()
      }
    });
    expect(release.next).toEqual(expect.arrayContaining(["/blockers --json", "/progress --json"]));

    const releaseRun = requiredPayload(records, "releaseRun");
    const releaseRunPersistence = expectedPersistedReleaseRun(
      "m1-release",
      "m1-release-acceptance",
      workspace
    );
    expect(releaseRun).toMatchObject({
      protocol: "omega-chat-m1-release-run/v0",
      command: "/release run --json",
      status: "blocked",
      proofMode: "command-only-dispatch",
      executionStatus: "executed",
      preflightStatus: "needs-action",
      commandQueue: {
        mode: "blockers",
        commands: expect.arrayContaining(["/setup next --json", "/setup bootstrap --write --yes --json"])
      },
      counts: {
        eligibleCommands: 6,
        skippedCommands: 0,
        executedCommands: 6
      },
      eligibleCommands: expect.arrayContaining([
        expect.objectContaining({
          command: "/setup next --json",
          kind: "chat-command-only",
          execution: "executed"
        })
      ]),
      childReceipts: expect.arrayContaining([
        expect.objectContaining({
          command: "/setup next --json",
          handled: true,
          outputKind: "json-lines",
          outputSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          recordCount: 1
        })
      ]),
      evidence: {
        protocol: "omega-chat-m1-release-run-evidence/v0",
        source: "releaseRun.childReceipts + releaseRun.skippedCommands",
        childReceiptCount: 6,
        childRecordCount: 6,
        handledCommandCount: 6,
        modelTurnRequestedCount: 0,
        outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        outputContentIncluded: false,
        compactedRecords: true,
        protocols: expect.arrayContaining([
          "omega-chat-setup-next/v0",
          "omega-chat-context-next/v0",
          "omega-chat-handoff-next/v0"
        ]),
        nestedProtocols: expect.arrayContaining([
          "omega-chat-setup-remediation-bridge/v0",
          "omega-chat-context-remediation-bridge/v0",
          "omega-chat-handoff-remediation-bridge/v0"
        ]),
        recordKeys: expect.arrayContaining(["setupNext", "contextNext", "handoffNext"]),
        skippedByKind: [],
        manualCommandCount: 0,
        summary: "6 command-only receipt(s) captured; 0 manual/skipped command(s); 6 protocol(s)."
      },
      skippedCommands: [],
      persistence: releaseRunPersistence,
      safety: {
        receiptOnly: true,
        runsCommands: true,
        dispatchesSlashCommands: true,
        writes: true,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });

    const releasePackage = requiredPayload(records, "releasePackage");
    expect(releasePackage).toMatchObject({
      protocol: "omega-chat-m1-release-package/v0",
      command: "/release package --json",
      status: "blocked",
      release: expect.objectContaining({
        bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE)
      }),
      sourceCommands: [
        "/release --json",
        "/release run --json",
        "/release evidence --json",
        "/release package --json",
        "/release package-proof --json",
        "/release package-evidence --json",
        "/copy-context --json",
        "/handoff --json",
        "/sessions --json"
      ],
      packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
      proofCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
      manualWork: {
        protocol: "omega-chat-m1-release-manual-work/v0",
        source: "releaseRun.commandQueue + releaseRun.evidence.skippedByKind",
        command: "/release package --json",
        count: 0,
        skippedByKind: [],
        commands: [],
        summary: "No manual or skipped release-run commands remain classified.",
        safety: {
          executedInReceipt: false,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      finalSequence: {
        protocol: "omega-chat-m1-release-package-sequence/v0",
        mode: "release-proof-to-handoff",
        status: "blocked",
        commands: RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS,
        proofCommands: ["/release run --json", "/release evidence --json", "/release package --json"],
        packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        afterRunProofCommand: "/release package --json",
        runnerDisposition: "after-run-proof",
        guidance: "Resolve release blockers, then run the full proof-to-handoff sequence."
      },
      safety: {
        readOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        outputContentIncluded: false
      }
    });

    const progress = requiredPayload(records, "progress");
    expect(progress).toMatchObject({
      protocol: "omega-chat-m1-completion/v0",
      command: "/progress --json",
      sourceCommand: "/readiness --json",
      safety: commandOnlySafety()
    });

    const blockers = requiredPayload(records, "blockers");
    expect(blockers).toMatchObject({
      protocol: "omega-chat-m1-blockers/v0",
      command: "/blockers --json",
      sourceCommand: "/readiness --json",
      commandQueue: {
        mode: "blockers"
      },
      safety: commandOnlySafety()
    });

    const componentRoutes = requiredPayload(records, "componentRoutes");
    expect(componentRoutes).toMatchObject({
      protocol: "omega-chat-m1-route-coverage/v0",
      wiringStatus: "wired",
      coverage: {
        wired: 9,
        total: 9
      },
      wiring: {
        wired: 9,
        missing: 0,
        total: 9,
        allWired: true
      },
      safety: {
        auditOnly: true,
        runsCommands: false,
        ...commandOnlySafety()
      },
      releaseManifest: {
        commandRegistrationProof: {
          status: "ready",
          source: "slash-registry-resolution",
          missing: 0,
          missingCommands: []
        },
        focusedTestProof: {
          status: "ready",
          readyComponents: 9,
          needsActionComponents: 0
        }
      }
    });

    const framework = requiredPayload(records, "framework");
    expect(framework).toMatchObject({
      release: {
        protocol: "omega-chat-m1-component-release-manifest/v0",
        milestone: "M-1 usable terminal chat layer",
        releaseLabel: "omega-chat-terminal-baseline/m1-r0",
        releaseVersionId: "m1-r0",
        componentVersionIdFormat: "omega-chat.<component>@m1-r0",
        ownerRoute: "/components --json",
        sourceCommand: "/framework --json",
        phase: "M-1",
        version: "0.1.0",
        versionIdentity: {
          scope: "m1-chat-release-contract",
          releaseVersion: "0.1.0",
          packageVersionsSynced: false,
          packageVersionMarker: "0.0.1",
          note: "0.1.0 is the M-1 release identity; workspace package versions remain pre-baseline until the deferred version-sync slice."
        },
        safety: {
          auditOnly: true,
          deterministic: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      },
      surfaceAudit: {
        protocol: "omega-chat-framework-surface-audit/v0",
        wiringStatus: "wired",
        sessionStatus: "needs-action",
        coverage: {
          wired: 9,
          total: 9
        },
        wiring: {
          wired: 9,
          missing: 0,
          total: 9,
          allWired: true
        },
        sessionReadiness: {
          needsAction: 1,
          blockers: ["setup-onboarding"]
        },
        safety: {
          auditOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      }
    });

    const toolsRecord = requiredRecord(records, "tools");
    expect(toolsRecord.total).toEqual(expect.any(Number));
    expect(toolsRecord.available).toEqual(expect.any(Number));
    expect(toolsRecord.viaMcp).toBe(0);
    expect(toolsRecord.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "file_read", readOnly: true, source: "builtin" }),
      expect.objectContaining({ name: "terminal_exec", readOnly: false, source: "builtin" }),
      expect.objectContaining({ name: "tool_search", readOnly: true, source: "builtin" }),
      expect.objectContaining({ name: "delegate_to_society", readOnly: false, source: "builtin" })
    ]));

    const sandbox = requiredPayload(records, "sandbox");
    expect(sandbox).toEqual(expect.objectContaining({
      protocol: "omega-chat-sandbox-status/v0",
      command: "/sandbox --json",
      status: "enabled",
      workspaceRoot: workspace,
      writableRoots: [workspace],
      safety: expect.objectContaining({
        readOnly: true,
        commandExecution: false,
        sandboxMutation: false,
        modelTurn: false
      })
    }));

    const permissions = requiredPayload(records, "permissions");
    expect(permissions).toMatchObject({
      workspace,
      sandbox: {
        enabled: true,
        writableRoot: workspace
      },
      approval: {
        preactionDeny: false
      },
      tools: {
        mcp: []
      }
    });

    const contextNext = requiredPayload(records, "contextNext");
    expect(contextNext).toMatchObject({
      protocol: "omega-chat-context-next/v0",
      command: "/context next --json",
      sourceCommand: "/context --json",
      m1Blocker: true,
      safety: commandOnlySafety()
    });

    const handoffNext = requiredPayload(records, "handoffNext");
    expect(handoffNext).toMatchObject({
      protocol: "omega-chat-handoff-next/v0",
      command: "/handoff next --json",
      sourceCommand: "/handoff --json",
      m1Blocker: true,
      commandGroups: {
        reviewM1: ["/blockers --json", "/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/workflow m1 --json"],
        proveM1: ["/blockers --json", "/readiness --json", "/release --json", "/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", "/workflow m1 --json"]
      },
      safety: commandOnlySafety()
    });

    const copy = requiredPayload(records, "copy");
    expect(copy).toMatchObject({
      protocol: "omega-chat-copy/v0",
      command: "/copy-context --json",
      ok: true,
      sourceCommand: "/context --json",
      next: ["/handoff --json", "/readiness --json", "/release --json"],
      copiedToClipboard: true,
      modelTurn: false
    });

    const handoff = requiredPayload(records, "handoff");
    expect(handoff).toMatchObject({
      protocol: "omega-chat-handoff/v0",
      session: {
        id: "m1-release-acceptance",
        project: "m1-release"
      },
      runtime: {
        turns: 0,
        historyMessages: 0
      },
      acceptance: {
        protocol: "omega-chat-handoff-acceptance/v0",
        milestone: "M-1 usable terminal chat layer",
        readinessCommand: "/readiness --json",
        releaseCommand: "/release --json",
        workflowCommand: "/workflow m1 --json",
        completionCommand: "/handoff --json"
      }
    });
  });

  it("proves first-release chat UX slash receipts expose next actions and stay out of model/loading turns", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-first-release-chat-ux-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-first-release-home-"));
    const provider = new NoModelTurnProvider();
    const out = capture();
    let fetchCalls = 0;
    let mcpClientCalls = 0;

    await withBlankedProcessEnv(async () => {
      try {
        const code = await chatCommand([
          "--json",
          "--model",
          provider.id,
          "--session",
          "first-release-chat-ux",
          "--project",
          "first-release-chat-ux"
        ], {
          stdout: out.stdout,
          isTty: false,
          provider,
          workspace,
          env: {
            OMEGA_HOME: home,
            NO_COLOR: "1"
          } as NodeJS.ProcessEnv,
          fetch: async () => {
            fetchCalls += 1;
            throw new Error("network disabled in first-release chat UX acceptance");
          },
          mcpClientFactory: () => {
            mcpClientCalls += 1;
            throw new Error("MCP live probing disabled in first-release chat UX acceptance");
          },
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          stdin: scriptedLines(FIRST_RELEASE_CHAT_UX_COMMANDS)
        });

        expect(code).toBe(0);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    });

    expect(provider.calls).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(mcpClientCalls).toBe(0);

    const text = out.text();
    expect(text).not.toContain("first-release chat UX acceptance");
    expect(text).not.toMatch(/\r\s+[-\\|/]\s+thinking/);
    expect(text).not.toContain("Ctrl-C to interrupt");
    expect(text).not.toContain("\u001b[K");

    const records = parseJsonLines(text);
    expect(records).toHaveLength(FIRST_RELEASE_CHAT_UX_COMMANDS.length - 1);
    expect(records.some((record) => Object.prototype.hasOwnProperty.call(record, "turn"))).toBe(false);
    expect(records.some((record) => Object.prototype.hasOwnProperty.call(record, "error"))).toBe(false);

    const nowReceipt = requiredPayload(records, "now");
    expect(nowReceipt).toMatchObject({
      protocol: "omega-chat-now/v0",
      command: "/now",
      nextCommand: "/onboarding --json",
      safety: {
        modelTurn: false,
        runsShell: false,
        liveNetwork: false,
        opensBrowser: false,
        startsOAuth: false
      }
    });
    expect(nowReceipt.lanes).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "setup", command: "/onboarding --json" }),
      expect.objectContaining({ id: "components", command: "/components --json" }),
      expect.objectContaining({ id: "messaging", command: "/copy-context --json" }),
      expect.objectContaining({ id: "release", command: "/onboarding --json" })
    ]));

    const homeReceipt = requiredPayload(records, "home");
    expect(homeReceipt).toMatchObject({
      protocol: "omega-chat-command-home/v0",
      modelTurn: false
    });
    expect(homeReceipt.sections).toEqual(expect.arrayContaining([
      expect.objectContaining({
        title: "First-Run Setup",
        commands: expect.arrayContaining([
          expect.objectContaining({ name: "/home", displayCommand: "/home", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/setup", displayCommand: "/onboarding --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/setup", displayCommand: "/setup next --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/setup", displayCommand: "/setup wizard", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/setup", displayCommand: "/setup verify --json", turnEffect: "command-only" })
        ])
      }),
      expect.objectContaining({
        title: "Live Status",
        commands: expect.arrayContaining([
          expect.objectContaining({ name: "/now", displayCommand: "/now --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/status", displayCommand: "/status --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/activity", displayCommand: "/activity --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/queue", displayCommand: "/queue --json", turnEffect: "command-only" })
        ])
      }),
      expect.objectContaining({
        title: "Manual Handoff",
        commands: expect.arrayContaining([
          expect.objectContaining({ name: "/copy-context", displayCommand: "/copy-context --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/handoff", displayCommand: "/handoff --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/channels", displayCommand: "/channels --json", turnEffect: "command-only" })
        ])
      }),
      expect.objectContaining({
        title: "Release Readiness",
        commands: expect.arrayContaining([
          expect.objectContaining({ name: "/release", displayCommand: "/release checklist --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/readiness", displayCommand: "/readiness --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/release", displayCommand: "/release evidence --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/release", displayCommand: "/release package --json", turnEffect: "command-only" })
        ])
      }),
      expect.objectContaining({
        title: "Actions",
        commands: expect.arrayContaining([
          expect.objectContaining({ name: "/actions", displayCommand: "/actions --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/context", displayCommand: "/context next --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/test", displayCommand: "/test [command]", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/diff", displayCommand: "/diff --json", turnEffect: "command-only" })
        ])
      }),
      expect.objectContaining({
        title: "Command Search",
        commands: expect.arrayContaining([
          expect.objectContaining({ name: "/quickstart", displayCommand: "/quickstart", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/help", displayCommand: "/commands --json", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/help", displayCommand: "/help <query>", turnEffect: "command-only" }),
          expect.objectContaining({ name: "/help", displayCommand: "/commands --all", turnEffect: "command-only" })
        ])
      })
    ]));

    const setup = requiredPayload(records, "setup");
    expect(setup).toMatchObject({
      protocol: "omega-chat-setup-status/v0",
      command: "/setup status --json",
      safety: commandOnlySafety(),
      commands: {
        next: "/setup next --json",
        bootstrap: "/setup bootstrap --json",
        verify: "/setup verify --json",
        smoke: "/setup smoke --json",
        wizard: "/setup wizard"
      },
      next: expect.any(String)
    });

    const setupNext = requiredPayload(records, "setupNext");
    expect(setupNext).toMatchObject({
      protocol: "omega-chat-setup-next/v0",
      command: "/setup next --json",
      safeNextCommands: expect.arrayContaining([
        "/now --json",
        "/setup bootstrap --json",
        "/setup verify --json",
        "/setup smoke --json"
      ]),
      nextActions: {
        provider: expect.objectContaining({ command: "/setup bootstrap --write --yes --json" }),
        auth: expect.objectContaining({ command: "/setup smoke --json" }),
        sandbox: expect.objectContaining({ command: "/setup verify --json" }),
        apps: expect.objectContaining({ command: "/apps --json" }),
        connect: expect.objectContaining({ command: "/copy-context --json" })
      },
      setupRequiredGuidance: {
        protocol: "omega-chat-setup-required-guidance/v0",
        safety: {
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      safety: expect.objectContaining(commandOnlySafety())
    });

    const setupBootstrap = requiredPayload(records, "setupBootstrap");
    expect(setupBootstrap).toMatchObject({
      protocol: "omega-chat-setup-bootstrap/v0",
      commands: {
        inspect: "/setup questions --json",
        dryRun: "/setup plan --answers .omega/setup.answers.json --json",
        apply: "/setup apply --answers .omega/setup.answers.json --yes --json",
        check: "/setup check --json",
        verify: ["/setup progress --json", "/setup verify --json", "/setup smoke --json"],
        handoff: CHAT_MANUAL_HANDOFF_COMMANDS
      },
      releasePackageSequence: expect.objectContaining({
        protocol: "omega-chat-m1-release-package-sequence/v0",
        commands: expect.arrayContaining(["/release package --json", "/handoff --json", "/sessions --json"])
      }),
      next: "/setup plan --answers .omega/setup.answers.json --json",
      safety: commandOnlySafety()
    });

    const copy = requiredPayload(records, "copy");
    expect(copy).toMatchObject({
      protocol: "omega-chat-copy/v0",
      command: "/copy-context --json",
      target: "context",
      copiedToClipboard: false,
      next: ["/handoff --json", "/readiness --json", "/release --json"],
      messagingHandoff: expect.objectContaining({
        protocol: "omega-chat-messaging-handoff-path/v0",
        delivery: "manual-paste",
        liveDelivery: "external-setup-required",
        path: CHAT_MANUAL_HANDOFF_COMMANDS
      })
    });

    const verify = requiredPayload(records, "verify");
    expect(verify).toMatchObject({
      protocol: "omega-chat-verification-plan/v0",
      command: "/verify",
      target: {
        normalized: "m1 release",
        inferredKind: "m1-release"
      },
      plan: {
        commandQueue: expect.arrayContaining([
          "/readiness --json",
          "/release --json",
          "/release run --json",
          "/release package --json",
          "/handoff --json",
          "/sessions --json"
        ])
      },
      next: expect.arrayContaining(["/commands verify --json"]),
      safety: {
        receiptOnly: true,
        runsCommands: false,
        runsShell: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });

    const model = requiredPayload(records, "model");
    expect(model).toMatchObject({
      protocol: "omega-chat-model/v0",
      picker: {
        title: "Model picker"
      },
      safety: {
        modelTurn: false,
        networkCall: false,
        mutatesCredentials: false,
        printsSecrets: false
      },
      commands: {
        current: "/model --json",
        list: "/models --json",
        auth: "/login --json"
      },
      next: expect.arrayContaining(["/login --json"])
    });

    const sessions = requiredRecord(records, "sessions");
    expect(sessions).toMatchObject({
      protocol: "omega-chat-sessions/v0",
      project: "first-release-chat-ux",
      currentSessionId: "first-release-chat-ux",
      picker: {
        title: "Session picker",
        safety: {
          modelTurn: false,
          writes: false,
          readsSecrets: false,
          shell: false
        },
        actions: {
          resume: "/resume <session-id> --json",
          fork: "/fork <new-session-id> --json",
          export: "/export --json",
          handoff: "/handoff --json"
        }
      },
      next: {
        terminalResume: "omega chat --session <id>",
        inspect: "/sessions",
        fork: "/fork <new-session-id> --json",
        export: "/export --json",
        handoff: "/handoff --json"
      }
    });
    expect(sessions.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "first-release-chat-ux", current: true })
    ]));
  });

  it("drives a configured setup-to-handoff chat path and proves release readiness is receipt-only preflight", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-ready-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-m1-home-ready-"));
    const provider = new NoModelTurnProvider();
    const out = capture();
    const copied: string[] = [];
    let fetchCalls = 0;
    let mcpClientCalls = 0;

    writeNoSecretSetupFixture(workspace, provider.id);
    // The operator trusted this workspace: an undecided directory runs reduced and withholds its setup note.
    recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env: { OMEGA_HOME: home } });

    await withBlankedProcessEnv(async () => {
      try {
        const code = await chatCommand([
          "--json",
          "--model",
          provider.id,
          "--session",
          "m1-release-ready-acceptance",
          "--project",
          "m1-release"
        ], {
          stdout: out.stdout,
          isTty: false,
          provider,
          workspace,
          env: {
            OMEGA_HOME: home,
            NO_COLOR: "1"
          } as NodeJS.ProcessEnv,
          fetch: async () => {
            fetchCalls += 1;
            throw new Error("network disabled in M-1 release ready acceptance");
          },
          mcpClientFactory: () => {
            mcpClientCalls += 1;
            throw new Error("MCP live probing disabled in M-1 release ready acceptance");
          },
          copyText: async (text) => {
            copied.push(text);
          },
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          stdin: scriptedLines(SETUP_TO_HANDOFF_COMMANDS)
        });

        expect(code).toBe(0);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    });

    expect(provider.calls).toBe(0);
    expect(fetchCalls).toBe(0);
    expect(mcpClientCalls).toBe(0);
    expect(copied).toHaveLength(1);
    expect(copied[0]).toContain("context:");
    expect(copied[0]).toContain("README.md");

    const text = out.text();
    expect(text).not.toContain("M-1 release ready acceptance");
    expect(text).not.toContain("PRIVATE");
    expect(text).not.toContain("API_KEY");
    expect(text).not.toContain("SECRET");
    expect(text).not.toContain("session m1-release-ready-acceptance ended");

    const records = parseJsonLines(text);
    expect(records).toHaveLength(SETUP_TO_HANDOFF_COMMANDS.length - 1);
    expect(records.some((record) => Object.prototype.hasOwnProperty.call(record, "turn"))).toBe(false);
    expect(records.some((record) => Object.prototype.hasOwnProperty.call(record, "error"))).toBe(false);

    const setupVerify = requiredPayload(records, "setupVerify");
    expect(setupVerify).toMatchObject({
      protocol: "omega-chat-setup-verify/v0",
      ok: true,
      project: "m1-release",
      backend: "echo",
      model: provider.id
    });

    const setupSmoke = requiredPayload(records, "setupSmoke");
    expect(setupSmoke).toMatchObject({
      protocol: "omega-chat-setup-smoke/v0",
      ok: true,
      project: "m1-release",
      backend: "echo",
      model: provider.id
    });

    const pin = requiredPayload(records, "pin");
    expect(pin).toMatchObject({
      added: [{ path: "README.md", mode: "editable" }],
      failed: [],
      total: 1
    });

    const context = requiredPayload(records, "context");
    expect(context).toMatchObject({
      protocol: "omega-chat-context/v0",
      pinnedContexts: [expect.objectContaining({ path: "README.md", mode: "editable", source: "/add" })],
      budget: { pinnedContexts: 1 }
    });

    const readiness = requiredPayload(records, "readiness");
    expect(readiness).toMatchObject({
      protocol: "omega-chat-m1-readiness/v0",
      ok: true,
      requiredReady: 10,
      requiredTotal: 10,
      completion: {
        requiredChecks: { ready: 10, total: 10, remaining: 0, percent: 100 },
        acceptance: { readyOrAvailable: 6, total: 6, remaining: 0, percent: 100 },
        blockers: { checks: [], acceptanceSteps: [] }
      },
      acceptanceRun: {
        protocol: "omega-chat-m1-acceptance-run/v0",
        receiptOnly: true,
        preflight: { status: "ready", needsAction: 0, total: 6 },
        commandQueue: { mode: "runbook" },
        completionCommand: "/handoff --json"
      }
    });
    const acceptanceRun = readiness.acceptanceRun as {
      readonly steps: ReadonlyArray<{ readonly status: string; readonly preflightStatus: string }>;
      readonly commandQueue: { readonly commands: readonly string[]; readonly note: string; readonly placeholderResolution?: { readonly runnable: boolean; readonly deduped: boolean } };
    };
    expect(acceptanceRun.steps).toHaveLength(6);
    expect(acceptanceRun.steps.every((step) => step.status === "not-run")).toBe(true);
    expect(acceptanceRun.steps.map((step) => step.preflightStatus)).toEqual([
      "ready",
      "ready",
      "ready",
      "ready",
      "available",
      "ready"
    ]);
    expect(acceptanceRun.commandQueue).toMatchObject({
      note: "Run these literal commands in order to perform the M-1 acceptance runbook; this receipt does not run them.",
      placeholderResolution: { runnable: true, deduped: true }
    });
    expect(acceptanceRun.commandQueue.commands).toEqual(expect.arrayContaining([
      "/setup bootstrap --json",
      "/setup plan --answers .omega/setup.answers.json --json",
      "/setup apply --answers .omega/setup.answers.json --yes --json",
      "/setup check --json",
      "/add packages/cli/src/chat/readiness-surface.ts",
      "/read-only packages/cli/src/chat",
      "/release --json",
      "/recap --json",
      "/summary --json",
      "/handoff --json",
      "/sessions --json"
    ]));

    const release = requiredPayload(records, "release");
    expect(release).toMatchObject({
      protocol: "omega-chat-m1-release/v0",
      command: "/release --json",
      status: "ready",
      gates: {
        readiness: { status: "ready", ok: true, requiredReady: 10, requiredTotal: 10 },
        components: { status: "ready", manifestStatus: "ready", ready: 8, available: 1, needsAction: 0 },
        acceptance: { status: "ready", preflightStatus: "ready", readyOrAvailable: 6, total: 6, remaining: 0, commandQueueMode: "runbook" }
      },
      blockers: { checks: [], acceptanceSteps: [] },
      commandQueue: { mode: "runbook" },
      verification: {
        protocol: "omega-chat-m1-release-verification/v0",
        commandQueue: { mode: "runbook" },
        safety: {
          receiptOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      },
      acceptanceExecution: {
        protocol: "omega-chat-m1-release-acceptance-execution/v0",
        status: "not-run",
        proofMode: "receipt-only-preflight",
        preflightStatus: "ready",
        preflightReadyOrAvailable: 6,
        executedSteps: 0,
        notRunSteps: 6,
        totalSteps: 6,
        commandQueue: {
          mode: "runbook",
          placeholderResolution: { runnable: true, deduped: true }
        },
        summary: "Acceptance preflight is ready, but this receipt has not executed the runbook; run the command queue before claiming executed acceptance.",
        safety: {
          receiptOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      },
      handoffPackage: {
        protocol: "omega-chat-m1-release-handoff-package/v0",
        status: "ready",
        gates: { readiness: "ready", components: "ready", acceptance: "ready" },
        packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        next: RELEASE_HANDOFF_PACKAGE_COMMANDS
      },
      safety: {
        auditOnly: true,
        runsCommands: false,
        ...commandOnlySafety()
      },
      next: expect.arrayContaining(["/release run --json", "/release evidence --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS]),
      summary: "M-1.R0 release preflight is ready; acceptance runbook evidence is missing or incomplete. Run the acceptance queue and package handoff evidence."
    });

    const releaseRun = requiredPayload(records, "releaseRun");
    const releaseRunPersistence = expectedPersistedReleaseRun(
      "m1-release",
      "m1-release-ready-acceptance",
      workspace
    );
    expect(releaseRun).toMatchObject({
      protocol: "omega-chat-m1-release-run/v0",
      command: "/release run --json",
      status: "partial",
      proofMode: "command-only-dispatch",
      executionStatus: "partial",
      preflightStatus: "ready",
      commandQueue: {
        mode: "runbook",
        placeholderResolution: { runnable: true, deduped: true }
      },
      counts: {
        eligibleCommands: 62,
        skippedCommands: 9,
        executedCommands: 62
      },
      eligibleCommands: expect.arrayContaining([
        expect.objectContaining({
          command: "/sandbox --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/setup status --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/platforms --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/platforms --parity --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/setup plan --answers .omega/setup.answers.json --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/setup check --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/memory conflicts --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/memory conflict policy --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/readiness --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/release --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/society plan --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/society form --goal verify chat release --json",
          kind: "chat-command-only",
          execution: "executed"
        }),
        expect.objectContaining({
          command: "/pr-comments --json",
          kind: "chat-command-only",
          execution: "executed"
        })
      ]),
      childReceipts: expect.arrayContaining([
        expect.objectContaining({
          command: "/release --json",
          handled: true,
          outputKind: "json-lines",
          outputSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          recordCount: 1,
          records: expect.arrayContaining([
            expect.objectContaining({
              key: "release",
              protocol: "omega-chat-m1-release/v0"
            })
          ])
        })
      ]),
      evidence: {
        protocol: "omega-chat-m1-release-run-evidence/v0",
        source: "releaseRun.childReceipts + releaseRun.skippedCommands",
        childReceiptCount: 62,
        childRecordCount: 62,
        handledCommandCount: 62,
        modelTurnRequestedCount: 0,
        outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        outputContentIncluded: false,
        compactedRecords: true,
        protocols: expect.arrayContaining([
          "omega-chat-external-platform-inventory/v0",
          "omega-chat-external-platform-command-parity/v0",
          "omega-chat-m1-release/v0",
          "omega-chat-m1-readiness/v0",
          "omega-chat-pr-comments/v0",
          "omega-chat-society-inspection/v0",
          "omega-chat-recap/v0",
          "omega-chat-handoff/v0"
        ]),
        nestedProtocols: expect.arrayContaining([
          "omega-chat-live-terminal-ux/v0",
          "omega-chat-active-turn-queue/v0",
          "omega-chat-now-terminal-receipt/v0",
          "omega-chat-setup-remediation-bridge/v0",
          "omega-chat-context-remediation-bridge/v0",
          "omega-chat-handoff-remediation-bridge/v0",
          "omega-chat-external-platform-terminal-ux-parity/v0",
          "omega-chat-external-platform-native-command-proof/v0",
          "omega-chat-external-platform-native-alias-proof/v0",
          "omega-chat-pr-comments-bridge/v0",
          "omega-chat-society-preview-bridge/v0"
        ]),
        recordKeys: expect.arrayContaining(["release", "readiness", "recap", "handoff", "externalPlatformParity", "prComments", "societyForm"]),
        skippedByKind: expect.arrayContaining([
          { kind: "chat-interactive", count: 2 },
          { kind: "chat-stateful", count: 3 },
          { kind: "chat-command-runner", count: 1 },
          { kind: "background-task", count: 1 },
          { kind: "clipboard-side-effect", count: 1 },
          { kind: "after-run-proof", count: 1 }
        ]),
        manualCommandCount: 9,
        summary: "62 command-only receipt(s) captured; 9 manual/skipped command(s); 48 protocol(s)."
      },
      skippedCommands: expect.arrayContaining([
        expect.objectContaining({
          command: "/setup apply --answers .omega/setup.answers.json --yes --json",
          kind: "chat-stateful",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/add packages/cli/src/chat/readiness-surface.ts",
          kind: "chat-stateful",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/background researcher inspect local acceptance routing",
          kind: "background-task",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/copy-context --json",
          kind: "clipboard-side-effect",
          execution: "not-run"
        }),
        expect.objectContaining({
          command: "/release package --json",
          kind: "after-run-proof",
          execution: "not-run"
        })
      ]),
      persistence: releaseRunPersistence,
      safety: {
        receiptOnly: true,
        runsCommands: true,
        dispatchesSlashCommands: true,
        writes: true,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false
      }
    });

    const releasePackage = requiredPayload(records, "releasePackage");
    expect(releasePackage).toMatchObject({
      protocol: "omega-chat-m1-release-package/v0",
      command: "/release package --json",
      status: "ready",
      release: expect.objectContaining({
        bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE)
      }),
      releaseRunArtifact: expect.objectContaining({
        command: "/release evidence --json",
        status: "found",
        childReceiptCount: 62,
        handledCommandCount: 62,
        manualCommandCount: 9
      }),
      manualWork: {
        protocol: "omega-chat-m1-release-manual-work/v0",
        source: "releaseRun.commandQueue + releaseRun.evidence.skippedByKind",
        command: "/release package --json",
        count: 9,
        skippedByKind: expect.arrayContaining([
          { kind: "chat-interactive", count: 2 },
          { kind: "chat-stateful", count: 3 },
          { kind: "chat-command-runner", count: 1 },
          { kind: "background-task", count: 1 },
          { kind: "clipboard-side-effect", count: 1 },
          { kind: "after-run-proof", count: 1 }
        ]),
        commands: expect.arrayContaining([
          expect.objectContaining({
            command: "/setup apply --answers .omega/setup.answers.json --yes --json",
            kind: "chat-stateful"
          }),
          expect.objectContaining({
            command: "/background researcher inspect local acceptance routing",
            kind: "background-task"
          }),
          expect.objectContaining({
            command: "/copy-context --json",
            kind: "clipboard-side-effect"
          }),
          expect.objectContaining({
            command: "/release package --json",
            kind: "after-run-proof"
          })
        ]),
        summary: "9 manual/skipped command(s) are classified and intentionally excluded from the automated release runner.",
        safety: {
          executedInReceipt: false,
          runsCommands: false,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false
        }
      },
      packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
      proofCommands: RELEASE_HANDOFF_PACKAGE_SOURCE_COMMANDS,
      finalSequence: {
        protocol: "omega-chat-m1-release-package-sequence/v0",
        mode: "release-proof-to-handoff",
        status: "ready",
        commands: RELEASE_PACKAGE_FINAL_SEQUENCE_COMMANDS,
        proofCommands: ["/release run --json", "/release evidence --json", "/release package --json"],
        packageCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
        afterRunProofCommand: "/release package --json",
        runnerDisposition: "after-run-proof",
        guidance: "Run /release package-proof --json, inspect /release package-evidence --json, then run the final handoff package commands."
      },
      next: ["/release package-proof --json", "/release package-evidence --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS],
      safety: {
        readOnly: true,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        outputContentIncluded: false
      }
    });

    const copy = requiredPayload(records, "copy");
    expect(copy).toMatchObject({
      protocol: "omega-chat-copy/v0",
      ok: true,
      command: "/copy-context --json",
      copiedToClipboard: true,
      modelTurn: false
    });

    const handoff = requiredPayload(records, "handoff");
    expect(handoff).toMatchObject({
      protocol: "omega-chat-handoff/v0",
      session: {
        id: "m1-release-ready-acceptance",
        project: "m1-release"
      },
      runtime: {
        turns: 0,
        historyMessages: 0
      },
      context: {
        pinnedContexts: 1,
        command: "/context --json"
      },
      acceptance: {
        protocol: "omega-chat-handoff-acceptance/v0",
        readinessCommand: "/readiness --json",
        releaseCommand: "/release --json",
        completionCommand: "/handoff --json"
      }
    });

    const sessions = requiredPayload(records, "sessions");
    expect(sessions).toEqual(expect.any(Object));
  });

  it("withholds the setup note of an undecided directory on the setup-to-handoff chat path and says so in one config warning", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-undecided-"));
    const home = mkdtempSync(path.join(tmpdir(), "omega-m1-home-undecided-"));
    const provider = new NoModelTurnProvider();
    const out = capture();
    let fetchCalls = 0;

    writeNoSecretSetupFixture(workspace, provider.id);

    await withBlankedProcessEnv(async () => {
      try {
        const code = await chatCommand([
          "--json",
          "--model",
          provider.id,
          "--session",
          "m1-release-undecided-acceptance",
          "--project",
          "m1-release"
        ], {
          stdout: out.stdout,
          isTty: false,
          provider,
          workspace,
          env: {
            OMEGA_HOME: home,
            NO_COLOR: "1"
          } as NodeJS.ProcessEnv,
          fetch: async () => {
            fetchCalls += 1;
            throw new Error("network disabled in M-1 release undecided acceptance");
          },
          mcpClientFactory: () => {
            throw new Error("MCP live probing disabled in M-1 release undecided acceptance");
          },
          copyText: async () => undefined,
          memory: new InMemoryMemoryStore(),
          sessionStore: new InMemoryDurableRunStore(),
          stdin: scriptedLines(SETUP_TO_HANDOFF_COMMANDS)
        });

        expect(code).toBe(0);
      } finally {
        rmSync(workspace, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
      }
    });

    expect(provider.calls).toBe(0);
    expect(fetchCalls).toBe(0);
    const records = parseJsonLines(out.text());
    // One more record than the trusted path: the config warning that leads the stream.
    expect(records).toHaveLength(SETUP_TO_HANDOFF_COMMANDS.length);
    expect(Object.keys(records[0] ?? {})).toEqual(["configWarnings"]);
    const configWarnings = requiredPayload(records, "configWarnings");
    expect(configWarnings).toMatchObject({
      protocol: "omega-chat-config-warnings/v0",
      warnings: [expect.objectContaining({ code: "trust-withheld", source: "project", path: "setup" })]
    });
    const [warning] = configWarnings.warnings as ReadonlyArray<{ readonly message: string }>;
    expect(warning?.message).toContain("setup.projectInstructions");
    expect(warning?.message).toContain("this directory is not trusted");

    expect(requiredPayload(records, "setupVerify")).toMatchObject({ ok: true, status: "needs-attention" });
    expect(requiredPayload(records, "handoff")).toMatchObject({
      instructions: {
        status: "none",
        appliedChars: 0,
        sources: [{ title: "setup.projectInstructions", kind: "setup-config", included: false }]
      }
    });
  });

  it("persists a deterministic JSON release-run artifact file", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-artifact-"));
    try {
      const receipt = releaseRunReceiptFixture();

      const first = await persistChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a",
        receipt
      });
      const second = await persistChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a",
        receipt
      });

      expect(first).toEqual(second);
      expect(first).toMatchObject({
        protocol: "omega-chat-m1-release-run-persistence/v0",
        status: "persisted",
        attemptedWrite: true,
        writes: true,
        deterministic: true,
        jsonFriendly: true,
        contentIncluded: false,
        artifact: {
          protocol: "omega-chat-m1-release-run-artifact-ref/v0",
          kind: "workspace-json-file",
          path: chatM1ReleaseRunArtifactRelativePath("m1-release", "session/a"),
          absolutePath: path.join(workspace, ".omega", "chat-release-runs", "m1-r0", "m1-release--session-a.json"),
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          bytes: expect.any(Number),
          receiptSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
        }
      });
      expect(first.status).toBe("persisted");
      if (first.status !== "persisted") {
        throw new Error("expected persisted release-run artifact");
      }

      const artifactText = readFileSync(first.artifact.absolutePath, "utf8");
      expect(Buffer.byteLength(artifactText, "utf8")).toBe(first.artifact.bytes);
      const artifact = JSON.parse(artifactText) as JsonRecord;
      expect(artifact).toMatchObject({
        protocol: "omega-chat-m1-release-run-artifact/v0",
        command: "/release run --json",
        project: "m1-release",
        session: "session/a",
        receiptSha256: first.artifact.receiptSha256,
        receipt: {
          protocol: "omega-chat-m1-release-run/v0",
          command: "/release run --json",
          evidence: {
            outputContentIncluded: false,
            compactedRecords: true
          }
        }
      });
      expect(artifactText).not.toContain("raw child output");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("inspects a persisted release-run artifact without including full receipt content", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-artifact-inspect-"));
    try {
      const fixture = releaseRunReceiptFixture();
      const receipt: ChatM1ReleaseRunReceipt = {
        ...fixture,
        evidence: {
          ...fixture.evidence,
          childReceiptCount: 1,
          childRecordCount: 1,
          handledCommandCount: 1,
          protocols: ["omega-chat-m1-release/v0"],
          nestedProtocols: ["omega-chat-m1-release-candidate/v0"],
          recordKeys: ["release"],
          skippedByKind: [{ kind: "shell-command", count: 1 }],
          manualCommandCount: 1,
          summary: "1 command-only receipt captured for inspection coverage."
        },
        next: ["/handoff --json", "/sessions --json"]
      };

      const persisted = await persistChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a",
        receipt
      });
      expect(persisted.status).toBe("persisted");
      if (persisted.status !== "persisted") {
        throw new Error("expected persisted release-run artifact");
      }

      const inspection = await inspectChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a"
      });

      expect(inspection).toMatchObject({
        protocol: "omega-chat-m1-release-run-artifact-inspection/v0",
        command: "/release evidence --json",
        aliases: ["/release artifact --json", "/release proof --json", "/release last-run --json"],
        sourceCommand: "/release run --json",
        status: "found",
        path: persisted.artifact.path,
        absolutePath: persisted.artifact.absolutePath,
        bytes: persisted.artifact.bytes,
        sha256: persisted.artifact.sha256,
        receiptSha256: persisted.artifact.receiptSha256,
        artifact: {
          protocol: "omega-chat-m1-release-run-artifact-ref/v0",
          kind: "workspace-json-file",
          path: persisted.artifact.path,
          absolutePath: persisted.artifact.absolutePath,
          bytes: persisted.artifact.bytes,
          sha256: persisted.artifact.sha256,
          receiptSha256: persisted.artifact.receiptSha256
        },
        contentIncluded: false,
        releaseRun: {
          protocol: "omega-chat-m1-release-run/v0",
          command: "/release run --json",
          status: "planned",
          proofMode: "safe-default-dry-run",
          executionStatus: "not-run",
          preflightStatus: "ready",
          commandQueue: {
            mode: "runbook",
            commands: ["/readiness --json", "/release --json"]
          },
          counts: receipt.counts,
          evidence: {
            protocol: "omega-chat-m1-release-run-evidence/v0",
            childReceiptCount: 1,
            childRecordCount: 1,
            handledCommandCount: 1,
            modelTurnRequestedCount: 0,
            outputDigest: receipt.evidence.outputDigest,
            outputContentIncluded: false,
            manualCommandCount: 1,
            protocols: ["omega-chat-m1-release/v0"],
            nestedProtocols: ["omega-chat-m1-release-candidate/v0"],
            recordKeys: ["release"],
            skippedByKind: [{ kind: "shell-command", count: 1 }],
            summary: "1 command-only receipt captured for inspection coverage."
          },
          next: ["/handoff --json", "/sessions --json"],
          summary: receipt.summary
        },
        next: ["/handoff --json", "/sessions --json"],
        safety: {
          readOnly: true,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          outputContentIncluded: false
        }
      });
      expect(inspection.status).toBe("found");
      if (inspection.status !== "found") {
        throw new Error("expected found release-run artifact inspection");
      }
      expect(inspection.releaseRun).not.toHaveProperty("childReceipts");
      expect(inspection.releaseRun).not.toHaveProperty("eligibleCommands");
      expect(JSON.stringify(inspection)).not.toContain("raw child output");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("persists a deterministic JSON package-proof artifact file", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-package-proof-artifact-"));
    try {
      const receipt = packageProofReceiptFixture();

      const first = await persistChatM1ReleasePackageProofArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a",
        receipt
      });
      const second = await persistChatM1ReleasePackageProofArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a",
        receipt
      });

      expect(first).toEqual(second);
      expect(first).toMatchObject({
        protocol: "omega-chat-m1-release-package-proof-persistence/v0",
        status: "persisted",
        attemptedWrite: true,
        writes: true,
        deterministic: true,
        jsonFriendly: true,
        contentIncluded: false,
        artifact: {
          protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
          kind: "workspace-json-file",
          path: chatM1ReleasePackageProofArtifactRelativePath("m1-release", "session/a"),
          absolutePath: path.join(workspace, ".omega", "chat-release-package-proofs", "m1-r0", "m1-release--session-a.json"),
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          bytes: expect.any(Number),
          receiptSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
        }
      });
      expect(first.status).toBe("persisted");
      if (first.status !== "persisted") {
        throw new Error("expected persisted package-proof artifact");
      }

      const artifactText = readFileSync(first.artifact.absolutePath, "utf8");
      expect(Buffer.byteLength(artifactText, "utf8")).toBe(first.artifact.bytes);
      const artifact = JSON.parse(artifactText) as JsonRecord;
      expect(artifact).toMatchObject({
        protocol: "omega-chat-m1-release-package-proof-artifact/v0",
        command: "/release package-proof --json",
        project: "m1-release",
        session: "session/a",
        receiptSha256: first.artifact.receiptSha256,
        receipt: {
          protocol: "omega-chat-m1-release-package-proof/v0",
          command: "/release package-proof --json",
          status: "executed",
          evidence: {
            outputContentIncluded: false,
            compactedRecords: true
          },
          manualWork: {
            protocol: "omega-chat-m1-release-manual-work-ref/v0",
            count: 2,
            skippedByKind: [
              { kind: "chat-stateful", count: 1 },
              { kind: "clipboard-side-effect", count: 1 }
            ],
            commandCount: 2,
            releaseRunArtifact: {
              command: "/release evidence --json",
              status: "found",
              path: ".omega/chat-release-runs/m1-r0/m1-release--session-a.json"
            },
            safety: {
              outputContentIncluded: false
            }
          }
        }
      });
      expect(artifactText).not.toContain("raw child output");
      expect(artifactText).not.toContain("fallbackText");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("inspects a persisted package-proof artifact without including child output", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-package-proof-artifact-inspect-"));
    try {
      const receipt = packageProofReceiptFixture();
      const persisted = await persistChatM1ReleasePackageProofArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a",
        receipt
      });
      expect(persisted.status).toBe("persisted");
      if (persisted.status !== "persisted") {
        throw new Error("expected persisted package-proof artifact");
      }

      const inspection = await inspectChatM1ReleasePackageProofArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "session/a"
      });

      expect(inspection).toMatchObject({
        protocol: "omega-chat-m1-release-package-proof-artifact-inspection/v0",
        command: "/release package-evidence --json",
        aliases: ["/release handoff-evidence --json", "/release package-artifact --json"],
        sourceCommand: "/release package-proof --json",
        status: "found",
        path: persisted.artifact.path,
        absolutePath: persisted.artifact.absolutePath,
        bytes: persisted.artifact.bytes,
        sha256: persisted.artifact.sha256,
        receiptSha256: persisted.artifact.receiptSha256,
        artifact: {
          protocol: "omega-chat-m1-release-package-proof-artifact-ref/v0",
          kind: "workspace-json-file",
          path: persisted.artifact.path,
          absolutePath: persisted.artifact.absolutePath,
          bytes: persisted.artifact.bytes,
          sha256: persisted.artifact.sha256,
          receiptSha256: persisted.artifact.receiptSha256
        },
        contentIncluded: false,
        packageProof: {
          protocol: "omega-chat-m1-release-package-proof/v0",
          command: "/release package-proof --json",
          status: "executed",
          proofMode: "handoff-package-dispatch",
          releasePackageStatus: "ready",
          releaseRunArtifactStatus: "found",
          commandQueue: {
            mode: "handoff-package",
            commands: RELEASE_PACKAGE_HANDOFF_PROOF_COMMANDS
          },
          counts: {
            totalCommands: 6,
            executedCommands: 6,
            blockedCommands: 0
          },
          evidence: {
            protocol: "omega-chat-m1-release-package-proof-evidence/v0",
            source: "releasePackageProof.childReceipts",
            childReceiptCount: 6,
            childRecordCount: 6,
            handledCommandCount: 6,
            modelTurnRequestedCount: 0,
            outputDigest: receipt.evidence.outputDigest,
            outputContentIncluded: false,
            compactedRecords: true,
            protocols: ["omega-chat-m1-release-package/v0", "omega-chat-copy/v0", "omega-chat-handoff/v0", "omega-chat-sessions/v0", "omega-chat-channels/v0", "omega-chat-notifications/v0"],
            nestedProtocols: ["omega-chat-m1-release-package-sequence/v0"],
            recordKeys: RELEASE_HANDOFF_PACKAGE_RECORD_KEYS,
            summary: "6 package proof command(s) captured; 6 protocol(s)."
          },
          manualWork: {
            protocol: "omega-chat-m1-release-manual-work-ref/v0",
            source: "releasePackage.manualWork",
            command: "/release package-proof --json",
            sourceCommand: "/release package --json",
            evidenceCommand: "/release evidence --json",
            releaseRunArtifact: {
              command: "/release evidence --json",
              status: "found",
              path: ".omega/chat-release-runs/m1-r0/m1-release--session-a.json",
              receiptSha256: "release-run-receipt-sha",
              outputDigest: "release-run-output-sha"
            },
            count: 2,
            skippedByKind: [
              { kind: "chat-stateful", count: 1 },
              { kind: "clipboard-side-effect", count: 1 }
            ],
            commandCount: 2,
            summary: "2 manual/skipped command(s) are classified and intentionally excluded from the automated release runner.",
            safety: {
              executedInReceipt: false,
              runsCommands: false,
              writes: false,
              startsServer: false,
              readsSecrets: false,
              liveNetwork: false,
              modelTurn: false,
              outputContentIncluded: false
            }
          },
          next: ["/release package-evidence --json", "/release notes --json"],
          summary: receipt.summary
        },
        next: ["/release package-evidence --json", "/release notes --json"],
        safety: {
          readOnly: true,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          outputContentIncluded: false
        }
      });
      expect(inspection.status).toBe("found");
      if (inspection.status !== "found") {
        throw new Error("expected found package-proof artifact inspection");
      }
      expect(inspection.packageProof).not.toHaveProperty("childReceipts");
      expect(inspection.packageProof).not.toHaveProperty("persistence");
      expect(JSON.stringify(inspection)).not.toContain("outputSha256");
      expect(JSON.stringify(inspection)).not.toContain("raw child output");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("reports a missing release-run artifact without throwing", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-artifact-missing-"));
    try {
      const inspection = await inspectChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "missing/session"
      });

      expect(inspection).toEqual({
        protocol: "omega-chat-m1-release-run-artifact-inspection/v0",
        command: "/release evidence --json",
        aliases: ["/release artifact --json", "/release proof --json", "/release last-run --json"],
        sourceCommand: "/release run --json",
        status: "missing",
        path: chatM1ReleaseRunArtifactRelativePath("m1-release", "missing/session"),
        absolutePath: path.join(workspace, ".omega", "chat-release-runs", "m1-r0", "m1-release--missing-session.json"),
        artifact: {
          kind: "workspace-json-file",
          path: chatM1ReleaseRunArtifactRelativePath("m1-release", "missing/session"),
          absolutePath: path.join(workspace, ".omega", "chat-release-runs", "m1-r0", "m1-release--missing-session.json")
        },
        contentIncluded: false,
        next: ["/release run --json"],
        safety: {
          readOnly: true,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          outputContentIncluded: false
        }
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("marks /release --json proof gate missing when ready preflight has no persisted run artifact", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-proof-missing-"));
    try {
      const readiness = readyReadinessFixture(workspace, "missing/session");
      const inspection = await inspectChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "missing/session"
      });

      const release = requiredPayload(parseJsonLines(formatM1Release(readiness, true, inspection)), "release");

      expect(release).toMatchObject({
        protocol: "omega-chat-m1-release/v0",
        command: "/release --json",
        status: "ready",
        bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE),
        releaseCandidate: {
          protocol: "omega-chat-m1-release-candidate/v0",
          status: "needs-run",
          releasePreflight: "ready",
          artifactStatus: "missing",
          expectedProtocols: RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
          observedProtocols: [],
          missingProtocols: RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
          expectedNestedProtocols: RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
          observedNestedProtocols: [],
          missingNestedProtocols: RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
          expectedRecordKeys: RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
          observedRecordKeys: [],
          missingRecordKeys: RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
          checks: {
            releasePreflightReady: true,
            artifactFound: false,
            allEligibleCommandReceiptsExecuted: false,
            noModelTurnRequested: false,
            outputContentOmitted: false,
            expectedProtocolsPresent: false,
            expectedNestedProtocolsPresent: false,
            expectedRecordKeysPresent: false,
            skippedCommandsClassified: false,
            allSkippedCommandsClassified: false
          },
          proofGate: {
            protocol: "omega-chat-m1-release-candidate-proof-gate/v0",
            status: "missing",
            preflightStatus: "ready",
            artifactStatus: "missing",
            runCommand: "/release run --json",
            evidenceCommand: "/release evidence --json",
            packageCommand: "/release package --json",
            handoffCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
            requiredProtocols: RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
            observedProtocols: [],
            missingProtocols: RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
            requiredNestedProtocols: RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
            observedNestedProtocols: [],
            missingNestedProtocols: RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
            requiredRecordKeys: RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
            observedRecordKeys: [],
            missingRecordKeys: RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
            next: [
              "/release run --json",
              "/release evidence --json",
              "/release package --json",
              "/release package-proof --json",
              "/release package-evidence --json"
            ]
          },
          next: [
            "/release run --json",
            "/release evidence --json",
            "/release package --json",
            "/release package-proof --json",
            "/release package-evidence --json"
          ]
        },
        next: ["/release run --json", "/release evidence --json", "/release package --json", "/release package-proof --json", "/release package-evidence --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS],
        safety: {
          auditOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      });
      expect(JSON.stringify(release)).not.toContain('"turn"');
      expect(JSON.stringify(release)).not.toContain("childReceipts");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("marks /release --json proof gate ready when persisted run artifact covers required proof", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-proof-ready-"));
    try {
      const readiness = readyReadinessFixture(workspace, "ready/session");
      const receipt = releaseRunReadyReceiptFixture();
      const persisted = await persistChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "ready/session",
        receipt
      });
      expect(persisted.status).toBe("persisted");

      const inspection = await inspectChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "ready/session"
      });

      const release = requiredPayload(parseJsonLines(formatM1Release(readiness, true, inspection)), "release");

      expect(release).toMatchObject({
        protocol: "omega-chat-m1-release/v0",
        command: "/release --json",
        status: "ready",
        bridgeCoverage: expect.objectContaining(RELEASE_BRIDGE_COVERAGE),
        releaseCandidate: {
          protocol: "omega-chat-m1-release-candidate/v0",
          status: "ready",
          releasePreflight: "ready",
          artifactStatus: "found",
          expectedProtocols: RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
          observedProtocols: expect.arrayContaining([...RELEASE_CANDIDATE_EXPECTED_PROTOCOLS]),
          missingProtocols: [],
          expectedNestedProtocols: RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
          observedNestedProtocols: expect.arrayContaining([...RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS]),
          missingNestedProtocols: [],
          expectedRecordKeys: RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
          observedRecordKeys: expect.arrayContaining([...RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS]),
          missingRecordKeys: [],
          checks: {
            releasePreflightReady: true,
            artifactFound: true,
            allEligibleCommandReceiptsExecuted: true,
            noModelTurnRequested: true,
            outputContentOmitted: true,
            expectedProtocolsPresent: true,
            expectedNestedProtocolsPresent: true,
            expectedRecordKeysPresent: true,
            skippedCommandsClassified: true,
            allSkippedCommandsClassified: true
          },
          proofGate: {
            protocol: "omega-chat-m1-release-candidate-proof-gate/v0",
            status: "ready",
            preflightStatus: "ready",
            artifactStatus: "found",
            runCommand: "/release run --json",
            evidenceCommand: "/release evidence --json",
            packageCommand: "/release package --json",
            handoffCommands: RELEASE_HANDOFF_PACKAGE_COMMANDS,
            requiredProtocols: RELEASE_CANDIDATE_EXPECTED_PROTOCOLS,
            observedProtocols: expect.arrayContaining([...RELEASE_CANDIDATE_EXPECTED_PROTOCOLS]),
            missingProtocols: [],
            requiredNestedProtocols: RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS,
            observedNestedProtocols: expect.arrayContaining([...RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS]),
            missingNestedProtocols: [],
            requiredRecordKeys: RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS,
            observedRecordKeys: expect.arrayContaining([...RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS]),
            missingRecordKeys: [],
            next: [
              "/release package --json",
              "/release package-proof --json",
              "/release package-evidence --json",
              ...RELEASE_HANDOFF_PACKAGE_COMMANDS
            ]
          },
          artifact: {
            releaseRunStatus: "executed",
            executionStatus: "executed",
            preflightStatus: "ready",
            childReceiptCount: 5,
            handledCommandCount: 5,
            eligibleCommands: 5,
            executedCommands: 5,
            skippedCommands: 0,
            manualCommandCount: 0,
            modelTurnRequestedCount: 0,
            outputContentIncluded: false,
            outputDigest: expect.stringMatching(/^[a-f0-9]{64}$/)
          },
          next: [
            "/release package --json",
            "/release package-proof --json",
            "/release package-evidence --json",
            ...RELEASE_HANDOFF_PACKAGE_COMMANDS
          ]
        },
        next: ["/release package --json", "/release package-proof --json", "/release package-evidence --json", ...RELEASE_HANDOFF_PACKAGE_COMMANDS],
        summary: "M-1.R0 release candidate evidence is ready; package handoff evidence.",
        safety: {
          auditOnly: true,
          runsCommands: false,
          ...commandOnlySafety()
        }
      });
      expect(JSON.stringify(release)).not.toContain('"turn"');
      expect(JSON.stringify(release)).not.toContain("childReceipts");
      expect(JSON.stringify(release)).not.toContain("outputSha256");
      expect(JSON.stringify(release)).not.toContain("outputLineCount");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("reports invalid release-run artifacts without throwing", async () => {
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-m1-release-artifact-invalid-"));
    try {
      const relativePath = chatM1ReleaseRunArtifactRelativePath("m1-release", "bad/session");
      const absolutePath = path.join(workspace, ...relativePath.split("/"));
      mkdirSync(path.dirname(absolutePath), { recursive: true });

      writeFileSync(absolutePath, "{ bad json", "utf8");
      const invalidJson = await inspectChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "bad/session"
      });
      expect(invalidJson).toMatchObject({
        protocol: "omega-chat-m1-release-run-artifact-inspection/v0",
        command: "/release evidence --json",
        aliases: ["/release artifact --json", "/release proof --json", "/release last-run --json"],
        sourceCommand: "/release run --json",
        status: "invalid",
        path: relativePath,
        absolutePath,
        artifact: {
          kind: "workspace-json-file",
          path: relativePath,
          absolutePath
        },
        contentIncluded: false,
        next: ["/release run --json"],
        error: expect.stringContaining("Invalid JSON"),
        safety: {
          readOnly: true,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          outputContentIncluded: false
        }
      });

      writeFileSync(absolutePath, JSON.stringify({ protocol: "not-release-run-artifact" }, null, 2), "utf8");
      const invalidProtocol = await inspectChatM1ReleaseRunArtifact({
        workspaceRoot: workspace,
        projectId: "m1-release",
        sessionId: "bad/session"
      });
      expect(invalidProtocol).toMatchObject({
        protocol: "omega-chat-m1-release-run-artifact-inspection/v0",
        command: "/release evidence --json",
        aliases: ["/release artifact --json", "/release proof --json", "/release last-run --json"],
        sourceCommand: "/release run --json",
        status: "invalid",
        path: relativePath,
        absolutePath,
        artifact: {
          kind: "workspace-json-file",
          path: relativePath,
          absolutePath
        },
        contentIncluded: false,
        next: ["/release run --json"],
        error: expect.stringContaining("Invalid artifact protocol"),
        safety: {
          readOnly: true,
          writes: false,
          startsServer: false,
          readsSecrets: false,
          liveNetwork: false,
          modelTurn: false,
          outputContentIncluded: false
        }
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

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

async function* scriptedLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) {
    yield line;
  }
}

function parseJsonLines(text: string): JsonRecord[] {
  return text.split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => {
      expect(line, "chat --json output must be JSON lines only").toMatch(/^\{/);
      return JSON.parse(line) as JsonRecord;
    });
}

function requiredRecord(records: readonly JsonRecord[], key: string): JsonRecord {
  const record = records.find((candidate) => Object.prototype.hasOwnProperty.call(candidate, key));
  expect(record, `expected ${key} receipt`).toBeDefined();
  return record as JsonRecord;
}

function requiredPayload(records: readonly JsonRecord[], key: string): JsonRecord {
  const record = requiredRecord(records, key);
  const payload = record[key];
  expect(payload, `expected object payload for ${key}`).toEqual(expect.any(Object));
  return payload as JsonRecord;
}

function commandOnlySafety(): {
  readonly writes: false;
  readonly startsServer: false;
  readonly readsSecrets: false;
  readonly liveNetwork: false;
  readonly modelTurn: false;
} {
  return {
    writes: false,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false
  };
}

function expectedPersistedReleaseRun(
  projectId: string,
  sessionId: string,
  workspace: string
): JsonRecord {
  const relativePath = chatM1ReleaseRunArtifactRelativePath(projectId, sessionId);
  return {
    protocol: "omega-chat-m1-release-run-persistence/v0",
    status: "persisted",
    attemptedWrite: true,
    writes: true,
    deterministic: true,
    jsonFriendly: true,
    contentIncluded: false,
    artifact: {
      protocol: "omega-chat-m1-release-run-artifact-ref/v0",
      kind: "workspace-json-file",
      path: relativePath,
      absolutePath: path.join(workspace, ...relativePath.split("/")),
      sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      bytes: expect.any(Number),
      receiptSha256: expect.stringMatching(/^[a-f0-9]{64}$/)
    }
  };
}

function readyReadinessFixture(workspace: string, sessionId: string) {
  return buildM1Readiness({
    workspaceRoot: workspace,
    projectId: "m1-release",
    sessionId,
    model: "fixture-no-model-turn",
    providerId: "fixture-no-model-turn",
    setupConfigured: true,
    toolCount: 4,
    mcpToolCount: 0,
    mcpConfigured: 0,
    pinnedContextCount: 1,
    historyMessages: 1,
    userTurns: 1,
    backgroundTasks: {
      running: 0,
      done: 1,
      failed: 0,
      stale: 0
    },
    healthStatus: "ok",
    learningEnabled: true,
    preactionDeny: false,
    setupPolicy: {
      completedAt: "2026-06-20T00:00:00.000Z",
      mcpPolicy: "none-yet",
      subagentPolicy: "manual-researcher-coder",
      realtimePolicy: "terminal-streaming-passive",
      notificationPolicy: "permissions-watch-on-demand",
      smokePreference: "local-no-secret",
      sandboxRoots: [workspace],
      verification: ["config-parse", "chat-config-load", "sandbox-policy-present"]
    }
  });
}

function releaseRunReadyReceiptFixture(): ChatM1ReleaseRunReceipt {
  const fixture = releaseRunReceiptFixture();
  return {
    ...fixture,
    status: "executed",
    proofMode: "command-only-dispatch",
    executionStatus: "executed",
    counts: {
      totalCommands: 5,
      eligibleCommands: 5,
      skippedCommands: 0,
      executedCommands: 5
    },
    eligibleCommands: [
      {
        position: 1,
        command: "/readiness --json",
        disposition: "eligible",
        kind: "chat-command-only",
        reason: "structured command-only receipt candidate dispatchable through the slash registry",
        execution: "executed"
      },
      {
        position: 2,
        command: "/release --json",
        disposition: "eligible",
        kind: "chat-command-only",
        reason: "structured command-only receipt candidate dispatchable through the slash registry",
        execution: "executed"
      },
      {
        position: 3,
        command: "/handoff --json",
        disposition: "eligible",
        kind: "chat-command-only",
        reason: "structured command-only receipt candidate dispatchable through the slash registry",
        execution: "executed"
      },
      {
        position: 4,
        command: "/platforms --json",
        disposition: "eligible",
        kind: "chat-command-only",
        reason: "structured command-only receipt candidate dispatchable through the slash registry",
        execution: "executed"
      },
      {
        position: 5,
        command: "/platforms --parity --json",
        disposition: "eligible",
        kind: "chat-command-only",
        reason: "structured command-only receipt candidate dispatchable through the slash registry",
        execution: "executed"
      }
    ],
    childReceipts: [],
    evidence: {
      ...fixture.evidence,
      childReceiptCount: 5,
      childRecordCount: 5,
      handledCommandCount: 5,
      protocols: [...RELEASE_CANDIDATE_EXPECTED_PROTOCOLS],
      nestedProtocols: [...RELEASE_CANDIDATE_EXPECTED_NESTED_PROTOCOLS],
      recordKeys: [...RELEASE_CANDIDATE_EXPECTED_RECORD_KEYS],
      skippedByKind: [],
      manualCommandCount: 0,
      summary: "5 command-only receipt(s) captured; 0 manual/skipped command(s); 5 protocol(s)."
    },
    next: [
      "/release package --json",
      "/release package-proof --json",
      "/release package-evidence --json",
      ...RELEASE_HANDOFF_PACKAGE_COMMANDS
    ],
    summary: "Dispatched 5/5 eligible command-only release receipt command(s); 0 command(s) still require manual handling.",
    safety: {
      ...fixture.safety,
      runsCommands: true,
      dispatchesSlashCommands: true,
      writes: true
    }
  };
}

function releaseRunReceiptFixture(): ChatM1ReleaseRunReceipt {
  return {
    protocol: "omega-chat-m1-release-run/v0",
    command: "/release run --json",
    aliases: ["/ship run --json", "/m1-release run --json", "/release-status run --json"],
    sourceCommand: "/readiness --json",
    releaseCommand: "/release --json",
    status: "planned",
    proofMode: "safe-default-dry-run",
    executionStatus: "not-run",
    preflightStatus: "ready",
    commandQueue: {
      command: "/readiness --json",
      path: "readiness.acceptanceRun.commandQueue",
      mode: "runbook",
      commands: ["/readiness --json", "/release --json"]
    },
    counts: {
      totalCommands: 2,
      eligibleCommands: 2,
      skippedCommands: 0,
      executedCommands: 0
    },
    eligibleCommands: [
      {
        position: 1,
        command: "/readiness --json",
        disposition: "eligible",
        kind: "chat-command-only",
        reason: "structured command-only receipt candidate dispatchable through the slash registry",
        execution: "not-run"
      },
      {
        position: 2,
        command: "/release --json",
        disposition: "eligible",
        kind: "chat-command-only",
        reason: "structured command-only receipt candidate dispatchable through the slash registry",
        execution: "not-run"
      }
    ],
    skippedCommands: [],
    childReceipts: [],
    evidence: {
      protocol: "omega-chat-m1-release-run-evidence/v0",
      source: "releaseRun.childReceipts + releaseRun.skippedCommands",
      childReceiptCount: 0,
      childRecordCount: 0,
      handledCommandCount: 0,
      modelTurnRequestedCount: 0,
      outputDigest: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      outputContentIncluded: false,
      compactedRecords: true,
      protocols: [],
      nestedProtocols: [],
      recordKeys: [],
      skippedByKind: [],
      manualCommandCount: 0,
      summary: "0 command-only receipt(s) captured; 0 manual/skipped command(s); 0 protocol(s)."
    },
    next: ["/handoff --json", "/release --json"],
    summary: "Acceptance preflight is ready; /release run --json classified the runbook but no runtime dispatcher was available for this invocation.",
    safety: {
      receiptOnly: true,
      runsCommands: false,
      dispatchesSlashCommands: false,
      writes: true,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false
    }
  };
}

function packageProofReceiptFixture(): ChatM1ReleasePackageProofReceipt {
  return {
    protocol: "omega-chat-m1-release-package-proof/v0",
    command: "/release package-proof --json",
    aliases: ["/release handoff-proof --json", "/release package-run --json"],
    sourceCommand: "/release package --json",
    releaseCommand: "/release --json",
    packageEvidenceCommand: "/release package-evidence --json",
    status: "executed",
    proofMode: "handoff-package-dispatch",
    releasePackageStatus: "ready",
    releaseRunArtifactStatus: "found",
    commandQueue: {
      mode: "handoff-package",
      commands: ["/release package --json", ...CHAT_MANUAL_HANDOFF_COMMANDS]
    },
    counts: {
      totalCommands: 6,
      executedCommands: 6,
      blockedCommands: 0
    },
    childReceipts: [
      {
        position: 1,
        command: "/release package --json",
        handled: true,
        outputKind: "json-lines",
        outputSha256: "1111111111111111111111111111111111111111111111111111111111111111",
        outputLineCount: 1,
        recordCount: 1,
        records: [{ key: "releasePackage", protocol: "omega-chat-m1-release-package/v0", status: "ready" }],
        modelTurnRequested: false
      },
      {
        position: 2,
        command: "/copy-context --json",
        handled: true,
        outputKind: "json-lines",
        outputSha256: "2222222222222222222222222222222222222222222222222222222222222222",
        outputLineCount: 1,
        recordCount: 1,
        records: [{ key: "copy", protocol: "omega-chat-copy/v0", status: "fallback-ready", ok: false }],
        modelTurnRequested: false
      },
      {
        position: 3,
        command: "/handoff --json",
        handled: true,
        outputKind: "json-lines",
        outputSha256: "3333333333333333333333333333333333333333333333333333333333333333",
        outputLineCount: 1,
        recordCount: 1,
        records: [{ key: "handoff", protocol: "omega-chat-handoff/v0", status: "ready" }],
        modelTurnRequested: false
      },
      {
        position: 4,
        command: "/sessions --json",
        handled: true,
        outputKind: "json-lines",
        outputSha256: "4444444444444444444444444444444444444444444444444444444444444444",
        outputLineCount: 1,
        recordCount: 1,
        records: [{ key: "sessions", protocol: "omega-chat-sessions/v0" }],
        modelTurnRequested: false
      },
      {
        position: 5,
        command: "/channels --json",
        handled: true,
        outputKind: "json-lines",
        outputSha256: "5555555555555555555555555555555555555555555555555555555555555555",
        outputLineCount: 1,
        recordCount: 1,
        records: [{ key: "channels", protocol: "omega-chat-channels/v0", status: "ready" }],
        modelTurnRequested: false
      },
      {
        position: 6,
        command: "/notifications --json",
        handled: true,
        outputKind: "json-lines",
        outputSha256: "6666666666666666666666666666666666666666666666666666666666666666",
        outputLineCount: 1,
        recordCount: 1,
        records: [{ key: "notifications", protocol: "omega-chat-notifications/v0", status: "ready" }],
        modelTurnRequested: false
      }
    ],
    evidence: {
      protocol: "omega-chat-m1-release-package-proof-evidence/v0",
      source: "releasePackageProof.childReceipts",
      childReceiptCount: 6,
      childRecordCount: 6,
      handledCommandCount: 6,
      modelTurnRequestedCount: 0,
      outputDigest: "7777777777777777777777777777777777777777777777777777777777777777",
      outputContentIncluded: false,
      compactedRecords: true,
      protocols: ["omega-chat-m1-release-package/v0", "omega-chat-copy/v0", "omega-chat-handoff/v0", "omega-chat-sessions/v0", "omega-chat-channels/v0", "omega-chat-notifications/v0"],
      nestedProtocols: ["omega-chat-m1-release-package-sequence/v0"],
      recordKeys: RELEASE_HANDOFF_PACKAGE_RECORD_KEYS,
      summary: "6 package proof command(s) captured; 6 protocol(s)."
    },
    manualWork: {
      protocol: "omega-chat-m1-release-manual-work-ref/v0",
      source: "releasePackage.manualWork",
      command: "/release package-proof --json",
      sourceCommand: "/release package --json",
      evidenceCommand: "/release evidence --json",
      releaseRunArtifact: {
        command: "/release evidence --json",
        status: "found",
        path: ".omega/chat-release-runs/m1-r0/m1-release--session-a.json",
        receiptSha256: "release-run-receipt-sha",
        outputDigest: "release-run-output-sha"
      },
      count: 2,
      skippedByKind: [
        { kind: "chat-stateful", count: 1 },
        { kind: "clipboard-side-effect", count: 1 }
      ],
      commandCount: 2,
      summary: "2 manual/skipped command(s) are classified and intentionally excluded from the automated release runner.",
      safety: {
        executedInReceipt: false,
        runsCommands: false,
        writes: false,
        startsServer: false,
        readsSecrets: false,
        liveNetwork: false,
        modelTurn: false,
        outputContentIncluded: false
      }
    },
    next: ["/release package-evidence --json", "/release notes --json"],
    summary: "Captured final package proof commands and persisted compact handoff evidence.",
    safety: {
      receiptOnly: true,
      runsCommands: true,
      dispatchesSlashCommands: true,
      writes: true,
      clipboardSideEffect: true,
      startsServer: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      outputContentIncluded: false
    }
  };
}

async function withBlankedProcessEnv(run: () => Promise<void>): Promise<void> {
  const saved = new Map<string, string | undefined>();
  for (const key of SECRET_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    await run();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

function writeNoSecretSetupFixture(workspace: string, model: string): void {
  mkdirSync(path.join(workspace, ".omega"), { recursive: true });
  writeFileSync(
    path.join(workspace, "README.md"),
    "# M-1 acceptance fixture\n\nThis no-secret file is pinned as setup-to-handoff context.\n",
    "utf8"
  );
  writeFileSync(
    path.join(workspace, "package.json"),
    JSON.stringify({
      private: true,
      scripts: {
        test: "echo no-secret acceptance fixture"
      }
    }, null, 2),
    "utf8"
  );
  writeFileSync(
    path.join(workspace, ".omega", "chat.config.json"),
    JSON.stringify({
      backend: "echo",
      model,
      maxRetries: 0,
      plain: true,
      learning: true,
      setup: {
        completedAt: "2026-06-20T00:00:00.000Z",
        projectId: "m1-release",
        projectInstructions: "Use this no-secret fixture to prove M-1 setup-to-handoff acceptance receipts.",
        commands: {
          test: "echo no-secret acceptance fixture"
        },
        mcpPolicy: "none-yet",
        subagentPolicy: "manual-researcher-coder",
        realtimePolicy: "terminal-streaming-passive",
        notificationPolicy: "permissions-watch-on-demand",
        smokePreference: "local-no-secret",
        sandboxRoots: [workspace],
        verification: ["config-parse", "chat-config-load", "sandbox-policy-present"]
      }
    }, null, 2),
    "utf8"
  );
}

describe("m1 release artifact paths", () => {
  it("names a segment with a long run of separators in linear time, trimmed and bounded as before", () => {
    // The old `/^-+|-+$/g` restarted its scan at every one of these hyphens: quadratic, seconds at this length.
    const started = performance.now();
    const relative = chatM1ReleaseRunArtifactRelativePath(`--p${"-".repeat(200_000)}q--`, " !!session/a!! ");
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(path.basename(relative)).toBe(`p${"-".repeat(79)}--session-a.json`);
  });
});
