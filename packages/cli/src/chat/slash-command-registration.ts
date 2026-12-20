import type {
  ChatSlashCommand,
  ChatSlashRegistry
} from "../chat-slash-registry.js";
import {
  createProjectInitSlashCommand,
  type ProjectInitSlashCommandInput
} from "./project-init-surface.js";
import {
  createHelpSlashCommand,
  createQuickstartSlashCommand,
  type ChatHelpSlashCommandInput
} from "./help-surface.js";
import {
  createHomeSlashCommand,
  type HomeSlashCommandInput
} from "./home-surface.js";
import {
  createNowSlashCommand,
  type NowSlashCommandInput
} from "./now-surface.js";
import { createActivitySlashCommand, type ActivitySlashCommandInput } from "./activity-surface.js";
import { createQueueSlashCommand, type QueueSlashCommandInput } from "./queue-surface.js";
import { createTurnActionsSlashCommand, type TurnActionsSlashCommandInput } from "./turn-actions-surface.js";
import {
  createProjectInstructionSlashCommand,
  type ProjectInstructionSlashCommandInput
} from "./project-instructions.js";
import {
  createHandoffSlashCommand,
  createRecapSlashCommand,
  type HandoffSlashCommandInput
} from "./handoff-surface.js";
import {
  createTerminalSetupSlashCommand,
  type TerminalSetupSlashCommandInput
} from "./terminal-setup-surface.js";
import {
  createConnectionSlashCommand,
  type ConnectionSlashCommandInput
} from "./connection-surface.js";
import {
  createChannelsSlashCommand,
  type ChannelsSlashCommandInput
} from "./channels-surface.js";
import {
  createNotificationsSlashCommand,
  type NotificationsSlashCommandInput
} from "./notifications-surface.js";
import {
  createBugSlashCommand,
  type BugSlashCommandInput
} from "./bug-surface.js";
import { createChangelogSlashCommand } from "./changelog-surface.js";
import { createRemoteManagedSlashCommands } from "./remote-managed-surface.js";
import { createRetryStartSlashCommand } from "./retry-start-surface.js";
import { createScheduleSlashCommand } from "./schedule-surface.js";
import type { ScheduledTaskOwner } from "./scheduler.js";
import { createProfilesSlashCommand } from "./profile-surface.js";
import {
  createPrCommentsSlashCommand,
  type PrCommentsSlashCommandInput
} from "./pr-comments-surface.js";
import {
  createVerificationSlashCommand,
  type VerificationSlashCommandInput
} from "./verification-surface.js";
import {
  createDogfoodSlashCommand,
  type DogfoodSlashCommandInput
} from "./dogfood-surface.js";
import type { ChatExternalPlatformSlashCommands } from "./external-platform-surface.js";
import {
  createCompactSlashCommand,
  type CompactSlashCommandInput
} from "./compact-surface.js";
import {
  createStatusSlashCommand,
  type StatusSlashCommandInput
} from "./status-surface.js";
import {
  createSetupSlashCommand,
  type ChatSetupSlashCommandInput
} from "./setup-surface.js";
import {
  createWorkflowGuideSlashCommand,
  createWorkflowsSlashCommand,
  type WorkflowGuideSlashCommandInput
} from "./workflow-guide-surface.js";
import {
  createComponentRoutesSlashCommand,
  createM1BlockersSlashCommand,
  createM1ProgressSlashCommand,
  createM1ReleaseNotesSlashCommand,
  createM1ReleaseSlashCommand,
  createReadinessSlashCommand,
  createTodosSlashCommand,
  type ReadinessSlashCommandInput
} from "./readiness-surface.js";
import type { ChatCapabilitySlashCommands } from "./capability-surface.js";
import type { ChatHealthSlashCommands } from "./health-surface.js";
import { createComputerUseSlashCommand, type ComputerUseSlashCommandInput } from "./computer-use-surface.js";
import { createUpdateSlashCommand, type UpdateSlashCommandInput } from "./update-surface.js";

export interface ChatModelSlashCommands<Ctx> {
  readonly model: ChatSlashCommand<Ctx>;
  readonly models: ChatSlashCommand<Ctx>;
}

export interface ChatAuthSlashCommands<Ctx> {
  readonly login: ChatSlashCommand<Ctx>;
  readonly logout: ChatSlashCommand<Ctx>;
}

export interface ChatBuiltinSlashCommandRegistrationInput<Ctx> {
  readonly projectInit: ProjectInitSlashCommandInput;
  readonly home: HomeSlashCommandInput;
  readonly now: NowSlashCommandInput;
  readonly activity: ActivitySlashCommandInput;
  readonly queue: QueueSlashCommandInput;
  readonly turnActions: TurnActionsSlashCommandInput;
  readonly help: Omit<ChatHelpSlashCommandInput, "getPalette">;
  /** Line-mode `/schedule` writes real tasks under this workspace root (the store the tick drains). */
  readonly scheduleWorkspaceRoot?: string;
  /** Owner and permission posture captured by line-mode schedules. */
  readonly scheduleOwner?: ScheduledTaskOwner;
  readonly schedulePermissionState?: string;
  readonly projectInstructions: ProjectInstructionSlashCommandInput;
  readonly handoff: HandoffSlashCommandInput;
  readonly terminalSetup: TerminalSetupSlashCommandInput;
  readonly connection: ConnectionSlashCommandInput;
  readonly channels: ChannelsSlashCommandInput;
  readonly notifications: NotificationsSlashCommandInput;
  readonly update: UpdateSlashCommandInput;
  readonly auth: ChatAuthSlashCommands<Ctx>;
  readonly bug: BugSlashCommandInput;
  readonly prComments: PrCommentsSlashCommandInput;
  readonly verification: VerificationSlashCommandInput;
  readonly dogfood: DogfoodSlashCommandInput;
  readonly externalPlatform: ChatExternalPlatformSlashCommands<Ctx>;
  readonly cost: ChatSlashCommand<Ctx>;
  readonly health: ChatHealthSlashCommands<Ctx>;
  readonly capability: ChatCapabilitySlashCommands<Ctx>;
  readonly realtime: ChatSlashCommand<Ctx>;
  readonly team: {
    readonly roster: readonly ChatSlashCommand<Ctx>[];
    readonly delegate: ChatSlashCommand<Ctx>;
  };
  readonly model: ChatModelSlashCommands<Ctx>;
  readonly compact: CompactSlashCommandInput<Ctx>;
  readonly workflowRoute: ChatSlashCommand<Ctx>;
  readonly workflowModes: readonly ChatSlashCommand<Ctx>[];
  readonly plan: ChatSlashCommand<Ctx>;
  readonly status: StatusSlashCommandInput;
  readonly sessions: ChatSlashCommand<Ctx>;
  readonly sessionGroups?: ChatSlashCommand<Ctx>;
  readonly broadcast?: ChatSlashCommand<Ctx>;
  readonly configSafety: readonly ChatSlashCommand<Ctx>[];
  readonly setup: ChatSetupSlashCommandInput;
  readonly readiness: ReadinessSlashCommandInput<Ctx>;
  readonly workflowGuide: WorkflowGuideSlashCommandInput;
  readonly context: readonly ChatSlashCommand<Ctx>[];
  readonly localWorkflow: readonly ChatSlashCommand<Ctx>[];
  readonly promptWorkflow: readonly ChatSlashCommand<Ctx>[];
  readonly diff: ChatSlashCommand<Ctx>;
  readonly copy: ChatSlashCommand<Ctx>;
  readonly paste: ChatSlashCommand<Ctx>;
  readonly lastResponse: ChatSlashCommand<Ctx>;
  readonly newChat: ChatSlashCommand<Ctx>;
  readonly rewind: ChatSlashCommand<Ctx>;
  readonly retry: ChatSlashCommand<Ctx>;
  readonly backgroundLane: readonly ChatSlashCommand<Ctx>[];
  readonly taskTree: ChatSlashCommand<Ctx>;
  readonly process: ChatSlashCommand<Ctx>;
  readonly feedback: ChatSlashCommand<Ctx>;
  readonly privacy: ChatSlashCommand<Ctx>;
  readonly operatorControls: readonly ChatSlashCommand<Ctx>[];
  readonly sessionLifecycle: readonly ChatSlashCommand<Ctx>[];
  readonly terminalPreferences: readonly ChatSlashCommand<Ctx>[];
  readonly agentControl: ChatSlashCommand<Ctx>;
  readonly safetyControls: readonly ChatSlashCommand<Ctx>[];
  readonly clear: ChatSlashCommand<Ctx>;
  readonly editHistory: readonly ChatSlashCommand<Ctx>[];
  readonly memoryTransparency: ChatSlashCommand<Ctx>;
  readonly memoryDream?: ChatSlashCommand<Ctx>;
  readonly memoryEvolve?: ChatSlashCommand<Ctx>;
  readonly trajectdb?: ChatSlashCommand<Ctx>;
  readonly why: ChatSlashCommand<Ctx>;
  readonly evals: readonly ChatSlashCommand<Ctx>[];
  readonly forge: readonly ChatSlashCommand<Ctx>[];
  readonly tour: readonly ChatSlashCommand<Ctx>[];
  readonly getstarted: readonly ChatSlashCommand<Ctx>[];
  readonly browser: readonly ChatSlashCommand<Ctx>[];
  readonly computerUse?: ComputerUseSlashCommandInput;
}

export function registerBuiltinSlashCommands<Ctx>(
  registry: ChatSlashRegistry<Ctx>,
  input: ChatBuiltinSlashCommandRegistrationInput<Ctx>
): void {
  registry.registerAll(createBuiltinSlashCommands(registry, input));
}

export function createBuiltinSlashCommands<Ctx>(
  registry: ChatSlashRegistry<Ctx>,
  input: ChatBuiltinSlashCommandRegistrationInput<Ctx>
): readonly ChatSlashCommand<Ctx>[] {
  // Registration order is observable: built-ins reserve their tokens before extensions load, and the
  // palette follows this order. Keep this list aligned with the original in-loop registration order.
  const readinessInput = input.readiness.captureCommandOutput === undefined
    ? input.readiness
    : {
        ...input.readiness,
        runReleaseCommand: async (command: string, ctx: Ctx) => {
          const runtimeCtx = ctx as { pendingTurnInput: string | undefined };
          const captured = await input.readiness.captureCommandOutput!(async () => {
            runtimeCtx.pendingTurnInput = undefined;
            const handled = await registry.dispatch(command, ctx);
            const modelTurnRequested = runtimeCtx.pendingTurnInput !== undefined;
            runtimeCtx.pendingTurnInput = undefined;
            return { handled, modelTurnRequested };
          });
          return {
            ...captured.result,
            output: captured.output
          };
        }
      };
  return [
    createProjectInitSlashCommand<Ctx>(input.projectInit),
    createHomeSlashCommand<Ctx>(input.home),
    createNowSlashCommand<Ctx>(input.now),
    createActivitySlashCommand<Ctx>(input.activity),
    createQueueSlashCommand<Ctx>(input.queue),
    createTurnActionsSlashCommand<Ctx>(input.turnActions),
    createHelpSlashCommand<Ctx>({
      io: input.help.io,
      json: input.help.json,
      ...(input.help.getLastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt: input.help.getLastWorkflowReceipt } : {}),
      ...(input.help.getSurfaceCommands !== undefined ? { getSurfaceCommands: input.help.getSurfaceCommands } : {}),
      getPalette: () => registry.palette()
    }),
    createQuickstartSlashCommand<Ctx>({
      io: input.help.io,
      json: input.help.json,
      ...(input.help.getLastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt: input.help.getLastWorkflowReceipt } : {})
    }),
    createChangelogSlashCommand<Ctx>({ io: input.help.io, json: input.help.json }),
    // OMEGA-QA-041 / OMEGA-QA-048 — names the catalog advertises must resolve to something honest
    // everywhere, not just in the mode that implements them.
    ...createRemoteManagedSlashCommands<Ctx>({ io: input.help.io, json: input.help.json }),
    createRetryStartSlashCommand<Ctx>({ io: input.help.io, json: input.help.json }),
    // OMEGA-QA-012 — the TUI resolves /schedule to its own scheduler before this registry is
    // reached; line mode gets an honest answer rather than an advertised name that cannot run.
    createScheduleSlashCommand<Ctx>({
      io: input.help.io,
      json: input.help.json,
      ...(input.scheduleWorkspaceRoot !== undefined ? { workspaceRoot: input.scheduleWorkspaceRoot } : {}),
      ...(input.scheduleOwner !== undefined ? { owner: input.scheduleOwner } : {}),
      ...(input.schedulePermissionState !== undefined ? { permissionState: input.schedulePermissionState } : {})
    }),
    createProfilesSlashCommand<Ctx>({ io: input.help.io, json: input.help.json }),
    createProjectInstructionSlashCommand<Ctx>(input.projectInstructions),
    createHandoffSlashCommand<Ctx>(input.handoff),
    createRecapSlashCommand<Ctx>(input.handoff),
    createTerminalSetupSlashCommand<Ctx>(input.terminalSetup),
    createConnectionSlashCommand<Ctx>(input.connection),
    createChannelsSlashCommand<Ctx>(input.channels),
    createNotificationsSlashCommand<Ctx>(input.notifications),
    createUpdateSlashCommand<Ctx>(input.update),
    input.auth.login,
    createBugSlashCommand<Ctx>(input.bug),
    createPrCommentsSlashCommand<Ctx>(input.prComments),
    createVerificationSlashCommand<Ctx>(input.verification),
    createDogfoodSlashCommand<Ctx>(input.dogfood),
    ...input.externalPlatform,
    input.cost,
    ...input.health.usage,
    ...input.capability.early,
    input.health.framework,
    input.realtime,
    ...input.team.roster,
    ...input.capability.mcp,
    input.model.model,
    input.model.models,
    createCompactSlashCommand<Ctx>(input.compact),
    input.team.delegate,
    input.workflowRoute,
    ...input.workflowModes,
    input.plan,
    createStatusSlashCommand<Ctx>(input.status),
    ...(input.sessionGroups !== undefined ? [input.sessionGroups] : []),
    ...(input.broadcast !== undefined ? [input.broadcast] : []),
    input.sessions,
    input.health.doctor,
    input.health.debug,
    input.capability.skills,
    ...input.configSafety,
    createSetupSlashCommand<Ctx>(input.setup),
    createM1ReleaseSlashCommand<Ctx>(readinessInput),
    createM1ReleaseNotesSlashCommand<Ctx>(readinessInput),
    createComponentRoutesSlashCommand<Ctx>(readinessInput),
    createM1ProgressSlashCommand<Ctx>(readinessInput),
    createTodosSlashCommand<Ctx>(readinessInput),
    createM1BlockersSlashCommand<Ctx>(readinessInput),
    createReadinessSlashCommand<Ctx>(readinessInput),
    createWorkflowsSlashCommand<Ctx>(input.workflowGuide),
    createWorkflowGuideSlashCommand<Ctx>(input.workflowGuide),
    ...input.context,
    ...input.localWorkflow,
    ...input.promptWorkflow,
    input.diff,
    input.copy,
    input.paste,
    input.lastResponse,
    input.newChat,
    input.rewind,
    input.retry,
    ...input.backgroundLane,
    input.taskTree,
    input.process,
    input.feedback,
    input.privacy,
    ...input.operatorControls,
    ...input.sessionLifecycle,
    ...input.terminalPreferences,
    input.agentControl,
    ...input.capability.integrations,
    ...input.safetyControls,
    input.auth.logout,
    input.clear,
    ...input.editHistory,
    input.memoryTransparency,
    ...(input.memoryDream !== undefined ? [input.memoryDream] : []),
    ...(input.memoryEvolve !== undefined ? [input.memoryEvolve] : []),
    ...(input.trajectdb !== undefined ? [input.trajectdb] : []),
    input.why,
    ...input.evals,
    ...input.forge,
    ...input.tour,
    ...input.getstarted,
    ...input.browser,
    ...(input.computerUse !== undefined ? [createComputerUseSlashCommand<Ctx>(input.computerUse)] : [])
  ];
}
