import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  buildChatNotificationsStatusReceipt,
  buildNotificationsDeliverySnapshot,
  createNotificationsSlashCommand,
  type ChatNotificationBackgroundTask,
  type ChatNotificationsSettingsReceipt
} from "./notifications-surface.js";
import { memoryNotifySettingsStore } from "./notify-sinks.js";
import { CHAT_MANUAL_HANDOFF_COMMANDS } from "./handoff-command-paths.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

function task(
  id: string,
  status: ChatNotificationBackgroundTask["status"]
): ChatNotificationBackgroundTask {
  return {
    id,
    target: "researcher",
    task: `task ${id}`,
    status
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "notification delivery integration work",
      signalCount: 3,
      signals: ["notifications", "channels", "realtime"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-notifications",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /notifications --json before claiming notification delivery integration."]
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

describe("notifications surface", () => {
  it("emits a deterministic notification and presence JSON receipt without side effects", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      sessionId: "session-fixture",
      projectId: "project-fixture",
      isTty: true,
      usingReadline: true,
      getBackgroundTasks: () => [
        task("bg-1", "running"),
        task("bg-2", "stale")
      ]
    }));

    await expect(registry.dispatch("/presence --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      notifications: {
        protocol: string;
        command: string;
        aliases: string[];
        invokedAs: string;
        status: string;
        summary: {
          surfaces: number;
          available: number;
          setupRequired: number;
          attention: number;
          checksRun: boolean;
          localOnly: boolean;
          backgroundTasks: {
            total: number;
            running: number;
            done: number;
            failed: number;
            stale: number;
            cancelled: number;
            attention: number;
          };
          terminal: {
            sessionId: string;
            projectId: string;
            tty: boolean;
            readline: boolean;
          };
          connectionStates: {
            connected: number;
            disconnected: number;
            nextAction: number;
          };
        };
        rows: Array<{
          id: string;
          label: string;
          status: string;
          connectionState: string;
          available: boolean;
          attention: boolean;
          commands: string[];
          nextSafeCommand: string;
          nextSafeReason: string;
          executesInReceipt: boolean;
          counts?: { attention: number; running: number; stale: number };
        }>;
        checks: Array<{
          id: string;
          status: string;
          connectionState: string;
          available: boolean;
          attention: boolean;
          check: string;
          nextSafeCommand: string;
          executesInReceipt: boolean;
        }>;
        nextActions: Array<{ id: string; command: string; executesInReceipt: boolean }>;
        messagingHandoff: {
          protocol: string;
          path: string[];
          localNextCommands: string[];
          liveDelivery: string;
          liveDeliveryBoundary: {
            defaultDelivery: string;
            liveDeliverySetup: string;
            providerSpecificSetup: string;
            backendIntegration: string;
            backendDelivery: string;
            cloudDelivery: string;
            visibleProviderSetupCommands: boolean;
          };
          safety: { commandsNotExecuted: boolean; startsOAuth: boolean; opensBrowser: boolean; liveNetwork: boolean; modelTurn: boolean };
        };
        next: string[];
        safety: {
          receiptOnly: boolean;
          commandOnly: boolean;
          runsCommands: boolean;
          runsShell: boolean;
          writes: boolean;
          startsServer: boolean;
          opensBrowser: boolean;
          startsOAuth: boolean;
          readsSecrets: boolean;
          liveNetwork: boolean;
          modelTurn: boolean;
          noModelTurn: boolean;
          noNetwork: boolean;
          noShell: boolean;
          noWrites: boolean;
          deliversNotifications: boolean;
          probesExternalMessaging: boolean;
        };
      };
    };

    expect(parsed.notifications).toEqual(expect.objectContaining({
      protocol: "omega-chat-notifications-status/v0",
      command: "/notifications",
      aliases: ["/notify-status", "/presence"],
      invokedAs: "/presence",
      status: "attention",
      summary: {
        surfaces: 5,
        available: 5,
        setupRequired: 0,
        attention: 1,
        checksRun: false,
        localOnly: true,
        backgroundTasks: {
          total: 2,
          running: 1,
          done: 0,
          failed: 0,
          stale: 1,
          cancelled: 0,
          attention: 1
        },
        terminal: {
          sessionId: "session-fixture",
          projectId: "project-fixture",
          tty: true,
          readline: true
        },
        connectionStates: {
          connected: 2,
          disconnected: 0,
          nextAction: 3
        }
      }
    }));
    expect(parsed.notifications.rows.map((row) => ({
      id: row.id,
      status: row.status,
      connectionState: row.connectionState,
      available: row.available,
      attention: row.attention,
      nextSafeCommand: row.nextSafeCommand,
      executesInReceipt: row.executesInReceipt
    }))).toEqual([
      {
        id: "local-terminal-presence",
        status: "active",
        connectionState: "connected",
        available: true,
        attention: false,
        nextSafeCommand: "/status --json",
        executesInReceipt: false
      },
      {
        id: "background-task-notifications",
        status: "attention",
        connectionState: "next-action",
        available: true,
        attention: true,
        nextSafeCommand: "/tasks --json",
        executesInReceipt: false
      },
      {
        id: "realtime-notification-receipt",
        status: "next-action",
        connectionState: "next-action",
        available: true,
        attention: false,
        nextSafeCommand: "/realtime notifications --once --json",
        executesInReceipt: false
      },
      {
        id: "external-messaging-notifications",
        status: "next-action",
        connectionState: "next-action",
        available: true,
        attention: false,
        nextSafeCommand: "/copy-context --json",
        executesInReceipt: false
      },
      {
        id: "release-handoff-notifications",
        status: "available",
        connectionState: "connected",
        available: true,
        attention: false,
        nextSafeCommand: "/handoff --json",
        executesInReceipt: false
      }
    ]);
    expect(parsed.notifications.rows.find((row) => row.id === "background-task-notifications")?.counts).toEqual(expect.objectContaining({
      running: 1,
      stale: 1,
      attention: 1
    }));
    expect(parsed.notifications.rows.find((row) => row.id === "external-messaging-notifications")?.commands).toEqual(CHAT_MANUAL_HANDOFF_COMMANDS);
    expect(parsed.notifications.rows.find((row) => row.id === "realtime-notification-receipt")?.commands).toEqual([
      "/realtime notifications --once --json",
      "/realtime --json",
      "/notifications --json"
    ]);
    expect(parsed.notifications.rows.find((row) => row.id === "realtime-notification-receipt")?.nextSafeReason).toBe("Run the one-shot notification receipt explicitly when you want to check notification routing.");
    expect(parsed.notifications.rows.find((row) => row.id === "external-messaging-notifications")?.nextSafeReason).toBe("Package the current chat context for manual paste into an external conversation without delivering notifications or probing external messaging.");
    expect(JSON.stringify(parsed.notifications)).not.toContain("Slack");
    expect(JSON.stringify(parsed.notifications)).not.toMatch(/install/i);
    expect(parsed.notifications.rows.find((row) => row.id === "release-handoff-notifications")?.commands).toEqual([
      "/release --json",
      "/release-notes --json",
      "/handoff --json",
      "/sessions --json"
    ]);
    expect(parsed.notifications.checks).toEqual(parsed.notifications.rows.map((row) => expect.objectContaining({
      id: row.id,
      status: row.status,
      connectionState: row.connectionState,
      available: row.available,
      attention: row.attention,
      nextSafeCommand: row.nextSafeCommand,
      executesInReceipt: false
    })));
    expect(parsed.notifications.checks.find((check) => check.id === "background-task-notifications")?.check).toBe("in-memory-background-snapshot");
    expect(parsed.notifications.nextActions.every((action) => action.executesInReceipt === false)).toBe(true);
    expect(parsed.notifications.messagingHandoff).toMatchObject({
      protocol: "omega-chat-messaging-handoff-path/v0",
      path: CHAT_MANUAL_HANDOFF_COMMANDS,
      localNextCommands: CHAT_MANUAL_HANDOFF_COMMANDS,
      liveDelivery: "external-setup-required",
      liveDeliveryBoundary: {
        defaultDelivery: "manual-paste-only",
        liveDeliverySetup: "external-only",
        providerSpecificSetup: "hidden-from-default-human-output",
        backendIntegration: "receipt-only",
        backendDelivery: "unavailable-in-chat",
        cloudDelivery: "hidden-from-default-human-output",
        visibleProviderSetupCommands: false
      },
      backendBoundaryAudit: {
        protocol: "omega-chat-hidden-backend-boundary-audit/v0",
        status: "release-safe",
        hiddenByDefault: true,
        backendRequiredDelivery: "hidden-until-explicit-receipt-or-provider-setup",
        safeLocalAlternatives: expect.arrayContaining(["/copy-context --json", "/handoff --json", "/channels --json", "/notifications --json", "/connect --json"]),
        explicitReceiptCommands: expect.arrayContaining(["/connect --json", "/channels --json", "/notifications --json", "/realtime --json", "/realtime notifications --once --json"]),
        hiddenHumanCommands: ["/cloud", "/advisor", "/messaging-setup", "/remote-env"],
        blockedEffects: expect.objectContaining({
          startsOAuth: false,
          opensBrowser: false,
          backendDelivery: false,
          liveNetworkByDefault: false,
          readsSecrets: false,
          modelTurn: false
        }),
        features: expect.arrayContaining([
          expect.objectContaining({ id: "live-messaging-delivery", releaseDisposition: "manual-handoff", visibleInDefaultHumanOutput: false }),
          expect.objectContaining({ id: "provider-webhook", releaseDisposition: "hidden-until-explicit-receipt", visibleInDefaultHumanOutput: false }),
          expect.objectContaining({ id: "realtime-live-probe", releaseDisposition: "explicit-live-only", visibleInDefaultHumanOutput: false })
        ])
      },
      safety: {
        commandsNotExecuted: true,
        startsOAuth: false,
        opensBrowser: false,
        liveNetwork: false,
        modelTurn: false
      }
    });
    expect(parsed.notifications.next).toEqual([
      "/status --json",
      "/tasks --json",
      "/realtime notifications --once --json",
      ...CHAT_MANUAL_HANDOFF_COMMANDS,
      "/release --json"
    ]);
    expect(parsed.notifications.safety).toEqual({
      receiptOnly: true,
      commandOnly: true,
      runsCommands: false,
      runsShell: false,
      writes: false,
      startsServer: false,
      opensBrowser: false,
      startsOAuth: false,
      readsSecrets: false,
      liveNetwork: false,
      modelTurn: false,
      noModelTurn: true,
      noNetwork: true,
      noShell: true,
      noWrites: true,
      deliversNotifications: false,
      probesExternalMessaging: false
    });
  });

  it("formats a compact terminal notification surface for humans", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({
      io: { stdout: out.stdout, env: {} },
      json: false,
      sessionId: "session-fixture",
      projectId: "project-fixture",
      getBackgroundTasks: () => [],
      notifySettingsStore: memoryNotifySettingsStore()
    }));

    await expect(registry.dispatch("/notifications", undefined)).resolves.toBe(true);

    const text = out.text();
    expect(text).toContain("  Notifications");
    expect(text).toContain("This terminal: on — updates appear right here in the chat");
    expect(text).toContain("Background tasks: none yet — updates will appear here when Omega works in the background");
    // W2-15 — the delivery posture: per-event toggles + hook + Telegram sink, defaults all-on/off.
    expect(text).toContain("Events: turn-complete on · turn-failed on · approval on · lane-settled on · lane-stalled on · schedule-fired on · merge-pending on");
    expect(text).toContain("Hook: none — /notifications command <program …> runs one per delivered notification");
    expect(text).toContain("Telegram: off — /notifications telegram <chat-id> (needs TELEGRAM_BOT_TOKEN to send)");
    expect(text).toContain("Phone / email / other apps: not set up. Omega can prepare a message for you to paste yourself (/copy-context).");
    expect(text).toContain("Nothing was sent by this command. Details: /notifications --json");
    // release-audit vocabulary never reaches the human card
    expect(text).not.toMatch(/install/i);
    expect(text).not.toContain("boundary");
    expect(text).not.toContain("audit");
    expect(text).not.toContain("receipt");
    expect(text).not.toContain("checks run=");
    // short: at most 8 content lines
    expect(text.split("\n").filter((line) => line.trim().length > 0).length).toBeLessThanOrEqual(8);
  });

  it("surfaces failed/stalled background work with the /tasks fix in the human view", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getBackgroundTasks: () => [
        { id: "bg-1", target: "researcher", task: "scan docs", status: "failed", error: "boom" },
        { id: "bg-2", target: "researcher", task: "index", status: "stale" }
      ]
    }));

    await expect(registry.dispatch("/notifications", undefined)).resolves.toBe(true);

    expect(out.text()).toContain("Background tasks: 1 failed, 1 stalled — review them with /tasks");
  });

  it("threads latest workflow cockpit evidence into json and human notification status", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      getLastWorkflowReceipt: workflowReceipt
    }));

    await expect(registry.dispatch("/notifications --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      notifications: {
        workflow: {
          summary: string;
          blocker?: string;
          inspect: string;
          control: string;
          last: {
            available: boolean;
            summary: readonly string[];
          };
        };
      };
    };
    expect(parsed.notifications.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /notifications --json before claiming notification delivery integration.",
      blocker: "needs setup: next action Inspect /notifications --json before claiming notification delivery integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });
    expect(parsed.notifications.workflow.last.summary).toEqual(expect.arrayContaining([
      "organism-status: called yes; ok no; full capability no; status organs yes; three lanes yes; next action Inspect /notifications --json before claiming notification delivery integration.",
      "organs: external research 1; runtime organs 1; capability map 1; covered 3; full-stack organs yes"
    ]));

    const human = capture();
    const humanRegistry = new ChatSlashRegistry<undefined>();
    humanRegistry.register(createNotificationsSlashCommand({
      io: { stdout: human.stdout },
      json: false,
      getLastWorkflowReceipt: workflowReceipt
    }));

    await expect(humanRegistry.dispatch("/notifications", undefined)).resolves.toBe(true);

    // Human view stays plain-words: workflow evidence lives in --json only, never on the human card.
    expect(human.text()).not.toContain("preflight blocker");
    expect(human.text()).not.toContain("organism");
    expect(human.text()).toContain("Nothing was sent by this command. Details: /notifications --json");
  });

  it("includes a local notification snapshot when chat runtime supplies one", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      sessionId: "session-a",
      projectId: "project-a",
      isTty: true,
      usingReadline: true,
      localSnapshot: {
        protocol: "omega-chat-notifications-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: { id: "session-a", projectId: "project-a" },
        terminal: { isTty: true, usingReadline: true },
        realtime: { attached: true, sessionId: "rt-1", serverUrl: "http://localhost:8787" },
        backgroundTasks: { total: 3, running: 1, done: 0, failed: 1, stale: 1, cancelled: 0, attention: 2 },
        setup: {
          configured: true,
          completed: true,
          realtimePolicy: "attach-on-demand",
          notificationPolicy: "permissions-watch-notify",
          smokePreference: "local-no-secret"
        },
        commands: {
          status: "/status --json",
          tasks: "/tasks --json",
          copyContext: "/copy-context --json",
          channels: "/channels --json",
          release: "/release --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtimeNotifications: "/realtime notifications --once --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          deliversNotifications: false,
          probesExternalMessaging: false,
          modelTurn: false
        }
      },
      getBackgroundTasks: () => [
        task("bg-1", "running"),
        task("bg-2", "failed"),
        task("bg-3", "stale")
      ]
    }));

    await expect(registry.dispatch("/presence --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      notifications: {
        summary: {
          setupPolicy?: { configured: boolean; completed: boolean; realtimePolicy: string; notificationPolicy: string; smokePreference: string };
        };
        rows: Array<{ id: string; status: string; nextSafeCommand: string; detail: string; nextSafeReason: string; commands: string[] }>;
        localSnapshot: {
          protocol: string;
          status: string;
          checksRun: boolean;
          session: { id: string; projectId: string };
          terminal: { isTty: boolean; usingReadline: boolean };
          realtime: { attached: boolean; sessionId: string; serverUrl: string };
          backgroundTasks: { total: number; running: number; done: number; failed: number; stale: number; cancelled: number; attention: number };
          setup: { configured: boolean; completed: boolean; realtimePolicy: string; notificationPolicy: string; smokePreference: string };
          commands: {
            status: string;
            tasks: string;
            copyContext: string;
            channels: string;
            release: string;
            handoff: string;
            sessions: string;
            realtimeNotifications: string;
          };
          safety: {
            commandOnly: boolean;
            runsCommands: boolean;
            runsShell: boolean;
            liveNetwork: boolean;
            writes: boolean;
            deliversNotifications: boolean;
            probesExternalMessaging: boolean;
            modelTurn: boolean;
          };
        };
      };
    };
    expect(parsed.notifications.summary.setupPolicy).toEqual({
      configured: true,
      completed: true,
      realtimePolicy: "attach-on-demand",
      notificationPolicy: "permissions-watch-notify",
      smokePreference: "local-no-secret"
    });
    expect(parsed.notifications.rows.find((row) => row.id === "external-messaging-notifications")).toEqual(expect.objectContaining({
      status: "available",
      nextSafeCommand: "/realtime notifications --once --json",
      nextSafeReason: "Run a one-shot local notification receipt before any persistent watcher or external messaging setup.",
      commands: [...CHAT_MANUAL_HANDOFF_COMMANDS, "/realtime notifications --once --json"]
    }));
    expect(parsed.notifications.rows.find((row) => row.id === "realtime-notification-receipt")).toEqual(expect.objectContaining({
      status: "available",
      nextSafeCommand: "/realtime notifications --once --json",
      nextSafeReason: "Run the one-shot notification receipt explicitly when you want to check notification routing."
    }));
    expect(parsed.notifications.rows.find((row) => row.id === "external-messaging-notifications")?.detail).toContain("setup policy configured: realtime=attach-on-demand; notifications=permissions-watch-notify");
    expect(parsed.notifications.rows.find((row) => row.id === "realtime-notification-receipt")?.detail).toContain("one-shot notification receipt is configured by setup policy");
    expect(parsed.notifications.localSnapshot).toEqual({
      protocol: "omega-chat-notifications-local-snapshot/v0",
      status: "local-only",
      checksRun: false,
      session: { id: "session-a", projectId: "project-a" },
      terminal: { isTty: true, usingReadline: true },
      realtime: { attached: true, sessionId: "rt-1", serverUrl: "http://localhost:8787" },
      backgroundTasks: { total: 3, running: 1, done: 0, failed: 1, stale: 1, cancelled: 0, attention: 2 },
      setup: {
        configured: true,
        completed: true,
        realtimePolicy: "attach-on-demand",
        notificationPolicy: "permissions-watch-notify",
        smokePreference: "local-no-secret"
      },
      commands: {
        status: "/status --json",
        tasks: "/tasks --json",
        copyContext: "/copy-context --json",
        channels: "/channels --json",
        release: "/release --json",
        handoff: "/handoff --json",
        sessions: "/sessions --json",
        realtimeNotifications: "/realtime notifications --once --json"
      },
      safety: {
        commandOnly: true,
        runsCommands: false,
        runsShell: false,
        opensBrowser: false,
        startsOAuth: false,
        readsSecrets: false,
        liveNetwork: false,
        writes: false,
        deliversNotifications: false,
        probesExternalMessaging: false,
        modelTurn: false
      }
    });
  });

  it("keeps the local notification snapshot in --json only (human card stays plain)", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({
      io: { stdout: out.stdout },
      json: false,
      sessionId: "session-human",
      projectId: "project-human",
      localSnapshot: {
        protocol: "omega-chat-notifications-local-snapshot/v0",
        status: "local-only",
        checksRun: false,
        session: { id: "session-human", projectId: "project-human" },
        terminal: { isTty: false, usingReadline: false },
        realtime: { attached: false },
        backgroundTasks: { total: 2, running: 0, done: 1, failed: 1, stale: 0, cancelled: 0, attention: 1 },
        setup: {
          configured: true,
          completed: true,
          realtimePolicy: "terminal-streaming-passive",
          notificationPolicy: "permissions-watch-on-demand",
          smokePreference: "skip"
        },
        commands: {
          status: "/status --json",
          tasks: "/tasks --json",
          copyContext: "/copy-context --json",
          channels: "/channels --json",
          release: "/release --json",
          handoff: "/handoff --json",
          sessions: "/sessions --json",
          realtimeNotifications: "/realtime notifications --once --json"
        },
        safety: {
          commandOnly: true,
          runsCommands: false,
          runsShell: false,
          opensBrowser: false,
          startsOAuth: false,
          readsSecrets: false,
          liveNetwork: false,
          writes: false,
          deliversNotifications: false,
          probesExternalMessaging: false,
          modelTurn: false
        }
      },
      getBackgroundTasks: () => [task("bg-1", "done"), task("bg-2", "failed")]
    }));

    await expect(registry.dispatch("/notifications", undefined)).resolves.toBe(true);

    expect(out.text()).not.toContain("session=session-human");
    expect(out.text()).not.toContain("setup policy");
    // the failed task still surfaces as the one attention line with its fix
    expect(out.text()).toContain("Background tasks: 1 failed, 0 stalled — review them with /tasks");
  });

  it("keeps notification rows stable for palette and handoff receipts", () => {
    const receipt = buildChatNotificationsStatusReceipt();

    expect(receipt.rows.map((row) => row.id)).toEqual([
      "local-terminal-presence",
      "background-task-notifications",
      "realtime-notification-receipt",
      "external-messaging-notifications",
      "release-handoff-notifications"
    ]);
    expect(receipt.summary.backgroundTasks).toEqual({
      total: 0,
      running: 0,
      done: 0,
      failed: 0,
      stale: 0,
      cancelled: 0,
      attention: 0
    });
    expect(receipt.summary.connectionStates).toEqual({
      connected: 3,
      disconnected: 0,
      nextAction: 2
    });
    expect(receipt.nextActions.every((action) => action.executesInReceipt === false)).toBe(true);
    expect(receipt.messagingHandoff.protocol).toBe("omega-chat-messaging-handoff-path/v0");
    expect(receipt.messagingHandoff.safety.liveNetwork).toBe(false);
    expect(receipt.safety.modelTurn).toBe(false);
    expect(receipt.safety.liveNetwork).toBe(false);
    expect(receipt.safety.writes).toBe(false);
  });

  it("rejects unexpected arguments with a command-only error receipt", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({ io: { stdout: out.stdout }, json: false }));

    await expect(registry.dispatch("/notify-status now --json", undefined)).resolves.toBe(true);

    const parsed = JSON.parse(out.text()) as {
      commandError: {
        protocol: string;
        token: string;
        reason: string;
        args: string;
        valid: string[];
        next: { help: string; commandsJson: string };
      };
    };
    expect(parsed.commandError).toEqual(expect.objectContaining({
      protocol: "omega-chat-command-error/v0",
      token: "/notify-status",
      reason: "unexpected-arguments",
      args: "now --json",
      valid: ["--json", "on <event>|all", "off <event>|all", "command <program …>|off", "telegram <chat-id>|off"],
      next: {
        help: "/help notifications",
        commandsJson: "/commands notifications --json"
      }
    }));
  });

  it("rejects a toggle for an unknown event kind", async () => {
    const out = capture();
    const registry = new ChatSlashRegistry<undefined>();
    registry.register(createNotificationsSlashCommand({
      io: { stdout: out.stdout, env: {} },
      json: false,
      notifySettingsStore: memoryNotifySettingsStore()
    }));

    await expect(registry.dispatch("/notifications off made-up-event", undefined)).resolves.toBe(true);

    expect(out.text()).toContain("didn't understand");
    expect(out.text()).toContain("Events: turn-complete, turn-failed, approval, lane-settled, lane-stalled, schedule-fired, merge-pending");
  });

  describe("W2-15 settings verbs", () => {
    function settingsDispatch(line: string, store = memoryNotifySettingsStore(), env: NodeJS.ProcessEnv = {}) {
      const out = capture();
      const registry = new ChatSlashRegistry<undefined>();
      registry.register(createNotificationsSlashCommand({
        io: { stdout: out.stdout, env },
        json: true,
        notifySettingsStore: store
      }));
      return { out, store, dispatch: () => registry.dispatch(line, undefined) };
    }

    it("persists a per-event toggle and reflects it in the settings and status paths", async () => {
      const store = memoryNotifySettingsStore();
      const first = settingsDispatch("/notifications off lane-settled", store);
      await expect(first.dispatch()).resolves.toBe(true);
      const receipt = (JSON.parse(first.out.text()) as { notificationsSettings: ChatNotificationsSettingsReceipt }).notificationsSettings;
      expect(receipt.protocol).toBe("omega-chat-notifications-settings/v1");
      expect(receipt.action).toBe("toggle");
      expect(receipt.change).toEqual({ kind: "toggle", enabled: false, events: ["lane-settled"] });
      expect(receipt.applied).toBe(true);
      // memory store: durable=false, so persisted must be false (receipts never over-promise)
      expect(receipt.persisted).toBe(false);
      expect(receipt.delivery.events["lane-settled"]).toBe(false);
      expect(receipt.delivery.events["turn-complete"]).toBe(true);
      expect(receipt.safety.deliversNotifications).toBe(false);
      expect(store.load().events["lane-settled"]).toBe(false);

      const status = settingsDispatch("/notifications --json", store);
      await expect(status.dispatch()).resolves.toBe(true);
      const parsedStatus = JSON.parse(status.out.text()) as {
        notifications: { delivery: { events: Record<string, boolean>; store: { persistent: boolean } } };
      };
      expect(parsedStatus.notifications.delivery.events["lane-settled"]).toBe(false);
      expect(parsedStatus.notifications.delivery.store.persistent).toBe(false);
    });

    it("toggles all events at once", async () => {
      const store = memoryNotifySettingsStore();
      const run = settingsDispatch("/notifications off all", store);
      await expect(run.dispatch()).resolves.toBe(true);
      const events = store.load().events;
      expect(Object.values(events)).toEqual([false, false, false, false, false, false, false]);
    });

    it("sets and clears the notifyCommand argv hook verbatim (a hook's own flags survive)", async () => {
      const store = memoryNotifySettingsStore();
      const set = settingsDispatch("/notifications command notify-send --app=omega --json", store);
      await expect(set.dispatch()).resolves.toBe(true);
      expect(store.load().notifyCommand).toEqual(["notify-send", "--app=omega", "--json"]);

      const clear = settingsDispatch("/notifications command off", store);
      await expect(clear.dispatch()).resolves.toBe(true);
      expect(store.load().notifyCommand).toBeUndefined();
    });

    it("sets the Telegram chat id and reports token presence truthfully", async () => {
      const store = memoryNotifySettingsStore();
      const withoutToken = settingsDispatch("/notifications telegram 123456789", store, {});
      await expect(withoutToken.dispatch()).resolves.toBe(true);
      const parsed = (JSON.parse(withoutToken.out.text()) as { notificationsSettings: ChatNotificationsSettingsReceipt }).notificationsSettings;
      expect(parsed.change).toEqual({ kind: "set-telegram", chatId: "123456789" });
      expect(parsed.delivery.telegram).toEqual({ configured: true, chatId: "123456789", tokenPresent: false });
      expect(store.load().telegramChatId).toBe("123456789");

      const off = settingsDispatch("/notifications telegram off", store, { TELEGRAM_BOT_TOKEN: "tok" });
      await expect(off.dispatch()).resolves.toBe(true);
      const parsedOff = (JSON.parse(off.out.text()) as { notificationsSettings: ChatNotificationsSettingsReceipt }).notificationsSettings;
      expect(parsedOff.delivery.telegram.configured).toBe(false);
      expect(parsedOff.delivery.telegram.tokenPresent).toBe(true);
      expect(store.load().telegramChatId).toBeUndefined();
    });

    it("human toggle copy is honest about durability (session-only store never says saved)", async () => {
      const out = capture();
      const registry = new ChatSlashRegistry<undefined>();
      registry.register(createNotificationsSlashCommand({
        io: { stdout: out.stdout, env: {} },
        json: false,
        notifySettingsStore: memoryNotifySettingsStore()
      }));
      await expect(registry.dispatch("/notifications off schedule-fired", undefined)).resolves.toBe(true);
      expect(out.text()).toContain("✓ notifications: schedule-fired → off (this session only)");
      expect(out.text()).not.toContain("(saved)");
      expect(out.text()).toContain("schedule-fired off");
    });

    it("a failed durable write says nothing changed (never a false saved)", async () => {
      const failing = {
        persistent: true,
        load: () => ({ events: {} }),
        save: () => false
      };
      const out = capture();
      const registry = new ChatSlashRegistry<undefined>();
      registry.register(createNotificationsSlashCommand({
        io: { stdout: out.stdout, env: {} },
        json: false,
        notifySettingsStore: failing
      }));
      await expect(registry.dispatch("/notifications off approval", undefined)).resolves.toBe(true);
      expect(out.text()).toContain("Nothing changed — the notification settings file could not be written.");
      expect(out.text()).not.toContain("(saved)");
    });
  });

  it("buildNotificationsDeliverySnapshot expands defaults so every event kind is present", () => {
    const snapshot = buildNotificationsDeliverySnapshot(
      { events: { approval: false }, telegramChatId: "9" },
      { persistent: true, tokenPresent: true }
    );
    expect(snapshot.events).toEqual({
      "turn-complete": true,
      "turn-failed": true,
      approval: false,
      "lane-settled": true,
      "lane-stalled": true,
      "schedule-fired": true,
      "merge-pending": true
    });
    expect(snapshot.notifyCommand).toBeUndefined();
    expect(snapshot.telegram).toEqual({ configured: true, chatId: "9", tokenPresent: true });
    expect(snapshot.store).toEqual({ persistent: true });
  });
});
