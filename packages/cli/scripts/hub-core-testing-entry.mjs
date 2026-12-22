/**
 * Build-time esbuild entry for `dist-bundle/hub-runtime/core-testing.mjs`.
 *
 * Re-exports the public `@omega/core/testing` runtime doubles used by Hub entries
 * and runner preloads (`installNetworkGuard`, `scriptedModel`, `liveOrScripted`,
 * `withReplay`, `startFakeOpenAIServer`, etc.) without pulling in the internal
 * custody-conformance dynamic-import test harness.
 */
export { functionModel, scriptedModel } from "../../core/dist/testing/scripted-model.js";
export { lastToolOutputs, toolOutputs } from "../../core/dist/testing/tool-outputs.js";
export { withCallBudget } from "../../core/dist/testing/call-budget.js";
export {
  LIVE_ENV_VARS,
  createLiveModel,
  isLive,
  liveModelName,
  liveModelSpec,
  liveOrScripted,
} from "../../core/dist/testing/live-model.js";
export {
  liveMatrixSummary,
  liveModelMatrix,
  probeLiveModelMatrix,
} from "../../core/dist/testing/live-matrix.js";
export { LIVE_MATRIX_VENDORS } from "../../core/dist/testing/live-matrix-vendors.js";
export {
  NetworkBlockedError,
  installNetworkGuard,
  isLoopbackHost,
  networkGuardInstalled,
} from "../../core/dist/testing/network-guard.js";
export { markTestFetch } from "../../core/dist/test-fetch-mark.js";
export {
  createReplayFetch,
  expectationProblems,
  installReplayFetch,
  loadReplayFixture,
  viewRequest,
  withReplay,
} from "../../core/dist/testing/replay-fetch.js";
export { lastUserText, withRoutedReplay } from "../../core/dist/testing/routed-replay.js";
export {
  replyExchange,
  vendorEndpoint,
  vendorReply,
} from "../../core/dist/testing/wire-replies.js";
export { startFakeOpenAIServer } from "../../core/dist/testing/fake-openai-server.js";
export { echoModel } from "../../core/dist/framework.js";
export { EchoModelProvider } from "../../core/dist/models.js";
export { createMockDecompositionProvider } from "../../core/dist/society-runtime.js";
export { createMockEmergenceProvider } from "../../core/dist/testing/mock-emergence.js";
export { createFakeBiddingModel } from "../../core/dist/society-llm-emergence.js";
export { createRelevanceJudgeMock } from "../../core/dist/relevance-judge-port.js";
export { createChunkerMock } from "../../core/dist/chunker-port.js";
export { createSemanticDistillerMock } from "../../core/dist/semantic-distiller-port.js";
export { createBriefSynthesizerMock } from "../../core/dist/brief-synthesizer-port.js";
export { createMetacognitionMock } from "../../core/dist/metacognition-port.js";
export { createForgeEmbedder } from "../../core/dist/runtime-tool-forge.js";
export { createVertexVectorSearchFakeService } from "../../core/dist/memory-vertex-vector-search-fake.js";
export { InMemoryBrowserSessionProvider } from "../../core/dist/harness-os/agent-browser/in-memory-provider.js";
export { resetToolJournalDefaultsForTests } from "../../core/dist/tool-journal-default.js";
