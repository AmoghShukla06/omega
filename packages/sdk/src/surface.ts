// @omega/sdk - the AUTHORITATIVE, drift-checked enumeration of the public API surface (8G).
//
// This file is compiled as part of the build (it is NOT a test), so it is the enforcement point: it
// imports every public value and every public type by name from the same @omega/core subpaths the
// facade re-exports, and from ./remote/ for the client for a deployed agent, which this package
// implements itself, plus the project deployment client in ./deployments.js.
// If a re-exported symbol is renamed or removed upstream, THIS FILE FAILS TO
// COMPILE - drift breaks the build, loudly. `surface.test.ts` adds the runtime cross-check that the
// facade's actual exports match `PUBLIC_SDK_VALUE_EXPORTS` (so adding/removing an export without
// updating the manifest also fails). The OSS-BOUNDARY doc mirrors this list for human review.

import {
  defineHarness,
  toManagedAgentSpec,
  HarnessSdkError,
  isHarnessSdkError
} from "@omega/core/harness-os-sdk";
import { SandboxError } from "@omega/core/harness-os-sandbox";
import { RealtimeRoomError, isRealtimeRoomError } from "@omega/core/harness-os-realtime-rooms";
// The LLM agent-authoring idiom (prompt + tools + reasoning loop) — BYO-model via an injected provider.
import { createOmega, agent, tool, runAgent } from "@omega/core/framework";
// The client for a deployed agent: implemented in this package (./remote/), not re-exported from core.
import { evaluate } from "./evaluate.js";
import { asTool, Client, compilePrompt, connect, createRunStreamStore, PromptCompileError, RemoteAgentError, RemoteDefaultSetError, isRemoteAgentError, remoteGraph } from "./remote/index.js";
import { DeploymentClient, DeploymentClientError, regionalBaseUrl } from "./deployments.js";
import { FleetClient, FleetClientError, createFleetClient, isFleetClientError } from "./fleet.js";
import { setTraceSink, traced, withTraceSink, wrapOpenAI } from "./tracing/traced.js";
import type * as Deployments from "./deployments.js";
import type * as Fleet from "./fleet.js";
import type {
  RemoteAgentClient,
  RemoteConnectOptions,
  RemoteEventStream,
  RemoteModel,
  RemoteModelList,
  RemoteRun,
  RemoteRunRequest,
  RemoteStreamPart,
  RemoteToolOptions,
  RunStreamSnapshot,
  RunStreamStore,
  RunStreamStoreOptions
} from "./remote/index.js";

import type {
  HarnessConfig,
  HarnessDefinition,
  HarnessHandle,
  HarnessBudgetDefaults,
  HarnessPromotionPolicy,
  HarnessSandboxKind,
  ContainerSandboxOptions,
  GovernedCommandSpec,
  GovernedCommandResult,
  AgentProcessDefinition,
  AgentProcessHandle,
  AgentProcessContext,
  AgentProcessMain,
  AgentProcessResult,
  AgentVerifyInput,
  SdkAgentMemoryContext,
  SocietyDefinition,
  SocietyHandle,
  SocietyMemberDefinition,
  MemoryView,
  MemoryViewConfig,
  ToolHandle,
  ToolCallContext,
  ToolProbeEnv,
  SdkToolDefinition,
  SkillDefinition,
  SkillHandle,
  SkillAdmissionResult,
  GraduationOptions,
  HarnessSdkErrorCode
} from "@omega/core/harness-os-sdk";
import type { ManagedAgentSpecInput, ManagedApprovalPolicy } from "@omega/core/harness-os-managed-agents";
import type {
  SandboxProvider,
  SandboxWorkspace,
  SandboxWorkspaceSpec,
  SandboxExecInput,
  SandboxExecResult,
  SandboxProviderConfig,
  SandboxErrorCode
} from "@omega/core/harness-os-sandbox";
import type {
  RealtimeRoomProvider,
  RealtimeRoomSession,
  RealtimeRoomEvent,
  RealtimeRoomParticipant,
  RealtimeRoomTurn,
  RealtimeRoomErrorCode
} from "@omega/core/harness-os-realtime-rooms";

/**
 * The public VALUE exports of @omega/sdk (functions + error classes), in stable sorted order. This is
 * the supported runtime surface per 8G; `surface.test.ts` asserts the facade exports exactly these.
 */
export const PUBLIC_SDK_VALUE_EXPORTS = [
  "Client",
  "DeploymentClient",
  "DeploymentClientError",
  "FleetClient",
  "FleetClientError",
  "HarnessSdkError",
  "RealtimeRoomError",
  "RemoteAgentError",
  "RemoteDefaultSetError",
  "SandboxError",
  "agent",
  "asTool",
  "connect",
  "compilePrompt",
  "createFleetClient",
  "createOmega",
  "createRunStreamStore",
  "defineHarness",
  "evaluate",
  "isFleetClientError",
  "isHarnessSdkError",
  "isRealtimeRoomError",
  "isRemoteAgentError",
  "PromptCompileError",
  "regionalBaseUrl",
  "remoteGraph",
  "runAgent",
  "setTraceSink",
  "tool",
  "toManagedAgentSpec",
  "traced",
  "withTraceSink",
  "wrapOpenAI"
] as const;

/** Compile-time binding check: every name in the manifest is bound to the real imported value (no drift). */
const _valueBindings: Record<(typeof PUBLIC_SDK_VALUE_EXPORTS)[number], unknown> = {
  Client,
  DeploymentClient,
  DeploymentClientError,
  FleetClient,
  FleetClientError,
  HarnessSdkError,
  RealtimeRoomError,
  RemoteAgentError,
  RemoteDefaultSetError,
  SandboxError,
  agent,
  asTool,
  connect,
  compilePrompt,
  createFleetClient,
  createOmega,
  createRunStreamStore,
  defineHarness,
  evaluate,
  isFleetClientError,
  isHarnessSdkError,
  isRealtimeRoomError,
  isRemoteAgentError,
  PromptCompileError,
  regionalBaseUrl,
  remoteGraph,
  runAgent,
  setTraceSink,
  tool,
  toManagedAgentSpec,
  traced,
  withTraceSink,
  wrapOpenAI
};
void _valueBindings;

/**
 * Compile-time reference to every public TYPE (generics instantiated with `unknown`). A removed/renamed
 * upstream type breaks this declaration, so the type surface cannot silently drift either.
 */
interface _PublicTypeSurface {
  deploymentClientOptions: Deployments.DeploymentClientOptions;
  deploymentCreateInput: Deployments.DeploymentCreateInput;
  deploymentControlPlane: Deployments.DeploymentControlPlane;
  deploymentSummary: Deployments.DeploymentSummary;
  deploymentDetail: Deployments.DeploymentDetail;
  deploymentRevision: Deployments.DeploymentRevision;
  deploymentRevisionStatus: Deployments.DeploymentRevisionStatus;
  deploymentRevisions: Deployments.DeploymentRevisions;
  deploymentOperation: Deployments.DeploymentOperation;
  deploymentHealth: Deployments.DeploymentHealth;
  deploymentHealthReport: Deployments.DeploymentHealthReport;
  deploymentDeleteReceipt: Deployments.DeploymentDeleteReceipt;
  deploymentTokenRotation: Deployments.DeploymentTokenRotation;
  deploymentLogSource: Deployments.DeploymentLogSource;
  deploymentLogOptions: Deployments.DeploymentLogOptions;
  deploymentLogLine: Deployments.DeploymentLogLine;
  deploymentLogEnd: Deployments.DeploymentLogEnd;
  deploymentLogEvent: Deployments.DeploymentLogEvent;
  deploymentChangeOptions: Deployments.DeploymentChangeOptions;
  deploymentRollbackOptions: Deployments.DeploymentRollbackOptions;
  deploymentRotateTokenOptions: Deployments.DeploymentRotateTokenOptions;
  deploymentClientErrorCode: Deployments.DeploymentClientErrorCode;
  deploymentClientErrorDetails: Deployments.DeploymentClientErrorDetails;
  harnessConfig: HarnessConfig;
  harnessDefinition: HarnessDefinition;
  harnessHandle: HarnessHandle;
  harnessBudgetDefaults: HarnessBudgetDefaults;
  harnessPromotionPolicy: HarnessPromotionPolicy;
  harnessSandboxKind: HarnessSandboxKind;
  containerSandboxOptions: ContainerSandboxOptions;
  governedCommandSpec: GovernedCommandSpec;
  governedCommandResult: GovernedCommandResult;
  agentProcessDefinition: AgentProcessDefinition<unknown>;
  agentProcessHandle: AgentProcessHandle<unknown>;
  agentProcessContext: AgentProcessContext;
  agentProcessMain: AgentProcessMain<unknown>;
  agentProcessResult: AgentProcessResult<unknown>;
  agentVerifyInput: AgentVerifyInput;
  sdkAgentMemoryContext: SdkAgentMemoryContext;
  societyDefinition: SocietyDefinition;
  societyHandle: SocietyHandle;
  societyMemberDefinition: SocietyMemberDefinition;
  memoryView: MemoryView;
  memoryViewConfig: MemoryViewConfig;
  toolHandle: ToolHandle<unknown, unknown>;
  toolCallContext: ToolCallContext;
  toolProbeEnv: ToolProbeEnv;
  sdkToolDefinition: SdkToolDefinition<unknown, unknown>;
  skillDefinition: SkillDefinition;
  skillHandle: SkillHandle;
  skillAdmissionResult: SkillAdmissionResult;
  graduationOptions: GraduationOptions;
  harnessSdkErrorCode: HarnessSdkErrorCode;
  managedAgentSpecInput: ManagedAgentSpecInput;
  managedApprovalPolicy: ManagedApprovalPolicy;
  sandboxProvider: SandboxProvider;
  sandboxWorkspace: SandboxWorkspace;
  sandboxWorkspaceSpec: SandboxWorkspaceSpec;
  sandboxExecInput: SandboxExecInput;
  sandboxExecResult: SandboxExecResult;
  sandboxProviderConfig: SandboxProviderConfig;
  sandboxErrorCode: SandboxErrorCode;
  realtimeRoomProvider: RealtimeRoomProvider;
  realtimeRoomSession: RealtimeRoomSession;
  realtimeRoomEvent: RealtimeRoomEvent;
  realtimeRoomParticipant: RealtimeRoomParticipant;
  realtimeRoomTurn: RealtimeRoomTurn;
  realtimeRoomErrorCode: RealtimeRoomErrorCode;
  remoteAgentClient: RemoteAgentClient;
  remoteConnectOptions: RemoteConnectOptions;
  remoteEventStream: RemoteEventStream;
  remoteModel: RemoteModel;
  remoteModelList: RemoteModelList;
  remoteRun: RemoteRun;
  remoteRunRequest: RemoteRunRequest;
  remoteStreamPart: RemoteStreamPart;
  remoteToolOptions: RemoteToolOptions;
  runStreamSnapshot: RunStreamSnapshot;
  runStreamStore: RunStreamStore;
  runStreamStoreOptions: RunStreamStoreOptions;
  fleetMode: Fleet.FleetMode;
  fleetSurface: Fleet.FleetSurface;
  fleetControlTargetKind: Fleet.FleetControlTargetKind;
  fleetClientErrorCode: Fleet.FleetClientErrorCode;
  fleetClientOptions: Fleet.FleetClientOptions;
  fleetRequestOptions: Fleet.FleetRequestOptions;
  fleetAgent: Fleet.FleetAgent;
  fleetAgentListOptions: Fleet.FleetAgentListOptions;
  fleetAgentCreateInput: Fleet.FleetAgentCreateInput;
  fleetRun: Fleet.FleetRun;
  fleetRunMessage: Fleet.FleetRunMessage;
  fleetInvokeOptions: Fleet.FleetInvokeOptions;
  fleetStreamOptions: Fleet.FleetStreamOptions;
  fleetStreamEvent: Fleet.FleetStreamEvent;
  fleetStream: Fleet.FleetStream;
  fleetRunListQuery: Fleet.FleetRunListQuery;
  fleetLogEntry: Fleet.FleetLogEntry;
  fleetLogsOptions: Fleet.FleetLogsOptions;
  fleetRewindOptions: Fleet.FleetRewindOptions;
  fleetForkOptions: Fleet.FleetForkOptions;
  fleetForkResult: Fleet.FleetForkResult;
  fleetApproval: Fleet.FleetApproval;
  fleetApprovalQuery: Fleet.FleetApprovalQuery;
  fleetApproveOptions: Fleet.FleetApproveOptions;
  fleetRejectOptions: Fleet.FleetRejectOptions;
  fleetApprovalDecision: Fleet.FleetApprovalDecision;
  fleetControlOptions: Fleet.FleetControlOptions;
  fleetControlResult: Fleet.FleetControlResult;
  fleetTrigger: Fleet.FleetTrigger;
  fleetTriggerCreateInput: Fleet.FleetTriggerCreateInput;
  fleetTriggerFireOptions: Fleet.FleetTriggerFireOptions;
  fleetTriggerReceipt: Fleet.FleetTriggerReceipt;
  fleetTriggerRotateOptions: Fleet.FleetTriggerRotateOptions;
  fleetTriggerRotateResult: Fleet.FleetTriggerRotateResult;
  fleetTriggersClient: Fleet.FleetTriggersClient;
  fleetScheduleCadence: Fleet.FleetScheduleCadence;
  fleetSchedule: Fleet.FleetSchedule;
  fleetScheduleCreateInput: Fleet.FleetScheduleCreateInput;
  fleetScheduleUpdatePatch: Fleet.FleetScheduleUpdatePatch;
  fleetScheduleRun: Fleet.FleetScheduleRun;
  fleetScheduleRunResult: Fleet.FleetScheduleRunResult;
  fleetSchedulesClient: Fleet.FleetSchedulesClient;
  fleetBudgetCap: Fleet.FleetBudgetCap;
  fleetBudgetCapChange: Fleet.FleetBudgetCapChange;
  fleetBudgetQuery: Fleet.FleetBudgetQuery;
  fleetBudget: Fleet.FleetBudget;
  fleetBudgetPatch: Fleet.FleetBudgetPatch;
  fleetBudgetsClient: Fleet.FleetBudgetsClient;
  fleetDeleteResult: Fleet.FleetDeleteResult;
}
export type { _PublicTypeSurface };
