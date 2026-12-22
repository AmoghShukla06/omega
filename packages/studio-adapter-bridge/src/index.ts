// An agent that is not Omega's own, in a process of its own speaking omega-bridge/1 (ANY-HARNESS B.1): the protocol's
// types and validator, the process Studio starts, its client, the run mapping, thread state and the `bridge` entry kind.
export {
  BRIDGE_DATA_VARIABLE, BRIDGE_DESCRIBE_ROUTE, BRIDGE_ENTRIES_MAX, BRIDGE_HEALTH_ROUTE, BRIDGE_LINE_MAX, BRIDGE_PORT_VARIABLE, BRIDGE_PROTOCOL,
  BRIDGE_PROTOCOL_VARIABLE, BRIDGE_RUNS_ROUTE, BRIDGE_STATE_TIERS, BRIDGE_TOKEN_VARIABLE, BridgeProtocolError, boundedLine, bridgeCancelRoute,
  bridgeThreadCancelRoute, bridgeThreadRoute, bridgeHistoryRoute, bridgeSubgraphsRoute, BRIDGE_SUBGRAPH_DEPTH_MAX, parseSubgraphState, BRIDGE_PENDING_INTERRUPTS_ROUTE, parsePendingInterrupts, bridgeReplayRoute, bridgeSeedRoute, BRIDGE_SEED_SUPERSTEPS_MAX, BRIDGE_SEED_UPDATES_MAX, bridgeTopology, isEntryName, isVariableName, lastBoundedLine, parseChildren, parseDescription, parseFrame, parseHistory,
  type BridgeCheckpoint, type BridgeChildNamespace, type BridgeChildrenResult, type BridgeHistoryResult, type BridgePendingInterruptsResult, type BridgeSubgraphState, type BridgeSubgraphStateResult, type BridgeReplayRequest, type BridgeSeedResult, type BridgeSeedSuperstep, type BridgeSeedUpdate, type BridgeStateEditContinueRequest, type BridgeTopology, type BridgeTopologyGroup,
  parseThreadStates, isBridgeCheckpointId, BRIDGE_THREAD_STATE_METADATA_KEYS, type BridgeNativeThreadState, type BridgeThreadStateCheckpoint,
  type BridgeThreadStateInterrupt, type BridgeThreadStateMetadata, type BridgeThreadStateTask, type BridgeThreadStatesOptions, type BridgeThreadStatesResult,
  BRIDGE_STORE_SEARCH_ROUTE, isStoreSearchRequest, parseStoreSearch,
  type BridgeStoreSearchRequest, type BridgeStoreSearchResult, type BridgeStoreItem,
  BRIDGE_STORE_NAMESPACES_ROUTE, BRIDGE_STORE_ITEM_ROUTE, isStoreNamespacesRequest, isStoreItemRequest, parseStoreNamespaces, parseStoreItem,
  type BridgeStoreNamespacesRequest, type BridgeStoreNamespacesResult, type BridgeStoreItemRequest, type BridgeStoreItemResult,
  BRIDGE_STORE_OP_ROUTE, isStoreOpRequest, parseStoreOp, type BridgeStoreOpRequest, type BridgeStoreOpResult, type BridgeStoreOpReply, type BridgeStoreOpItem,
  type BridgeDescribedEntry, type BridgeDescription, type BridgeForgetRequest, type BridgeFrame, type BridgeInterruptEntry, type BridgePause, type BridgeLoadError, type BridgeRunRequest, type BridgeServerAuthUser, type BridgeStateTier,
  type BridgeStreamKind, type BridgeTurn
} from "./protocol.js";
export { BRIDGE_GROUP_SCHEMA_NAMES, BRIDGE_GROUP_SCHEMAS_BYTES_MAX, BRIDGE_SCHEMA_BYTES_MAX, BRIDGE_SCHEMA_NAMES, bridgeGroupSchemas, bridgeSchemas, type BridgeEntrySchemas, type BridgeGroupSchemaName, type BridgeGroupSchemas, type BridgeSchemaName } from "./schemas.js";
export { BridgeClient, eventStream, waitUntilReady, type BridgeConnection, type BridgeFetch, type BridgeRollbackOutcome, type BridgeStreamEvent, type BridgeThreadCopyApp, type BridgeThreadCopyResult, type BridgeThreadHistoryApp, type BridgeThreadSubgraphsApp, type BridgePendingInterruptsApp, type BridgeThreadSeedApp, type BridgeStoreApp } from "./client.js";
export {
  BRIDGE_MAX_ARGUMENTS, BRIDGE_MAX_VARIABLES, BRIDGE_PASSED_VARIABLES, BRIDGE_PROXY_VARIABLES, BRIDGE_PROXY_VALUE_MAX_BYTES, BRIDGE_REFUSED_PREFIXES, BridgeCommandError, bridgeCommandProblem, bridgePlatformProxy, bridgeProxyUserinfoSecrets,
  allowBridgeStarts, bridgeAuthDataDir, bridgeEnvironment, BRIDGE_DEPLOY_DECLARED_ENV_VARIABLE, bridgeDeployDeclaredEnv, BRIDGE_ENV_PASSTHROUGH_VARIABLE, bridgeEnvPassthrough, projectChildEnvironment, type ProjectChildEnvironmentInput, handOffPreflight, spawnHandOff, startHandOffProcess, type HandOffProcess, type BridgeProcessSeams, bridgeVariableProblem, ensureOwnerOnlyDataDirs, startBridgeProcess, stopAllBridgeProcesses, type BridgeCommand, type BridgeDebug, type BridgeExit, type BridgeProcess
} from "./process.js";
export { BridgeDataRootEraseError, eraseBridgeDataRoot, type BridgeDataRootEraseReport, type BridgeDataRootScope } from "./data-root-erase.js";
export {
  BRIDGE_DEPLOYED_DATA_ROOT, BRIDGE_HISTORY_MAX, BridgeThreadConflict, BridgeThreadStateError, BridgeThreadStore, bridgeDataRoot, bridgeProcessDataDir, forgetBridgeThread,
  threadFileOf, type BridgeThreadState
} from "./thread-state.js";
export { BRIDGE_ROLLBACK_REASON, bridgeApp, bridgeBreakpointFields, bridgeBreakpointNodes, bridgeEditCheckpoint, bridgeReplayCheckpointId, executeBridgeRun, traceparentOf, type BridgeRunContext, type BridgeRunOptions } from "./events.js";
export {
  BRIDGE_ENTRY_KIND, BRIDGE_START_TIMEOUT_MS, bridgeEntryKind, bridgeLoadError, bridgeWorkflow, isBridgeEntryValue, isBridgeRollbackWorkflow, isBridgeWorkflow, startBridge,
  type BridgeEntryValue, type BridgeSource, type BridgeStart
} from "./kind.js";
export { ASGI_LAUNCHER_MISSING_MESSAGE, resolveAsgiLauncher, startAsgiApplication } from "./asgi.js";
export { readSubgraphCheckpoints, type BridgeSubgraphCheckpoint, type BridgeSubgraphCheckpointsResult } from "./subgraph-checkpoints.js";
export {
  BRIDGE_PLATFORM_PROVISIONED_VARIABLE, BRIDGE_POSTGRES_ADMIN_PATH_VARIABLE, BRIDGE_POSTGRES_CHILD_FILE_VARIABLE, BRIDGE_POSTGRES_KEY_PATH_VARIABLE, BRIDGE_POSTGRES_PYTHON_VARIABLE,
  BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, bridgeChildOwner, bridgeHostConfiguration, bridgeHostEnvironment, checkBridgeSecretPath, eraseBridgePostgres, handUriToChild, provisionBridgePostgres,
  type BridgeChildOwner, type BridgePostgresChild, type BridgePostgresInput
} from "./postgres-host.js";

export { ambientBridgeConfigurable, withBridgeConfigurable, withoutBridgeConfigurable } from "./ambient-configurable.js";
export { BRIDGE_HOST_RESERVED_ENV_NAMES, isBridgeHostReservedEnvName } from "./host-reserved-env.js";
