// The route table (seam): one registration line per route module. Order matters only where two templates
// could match the same path; none do.

import { chatRoutes } from "../chat/routes.js";
import { datasetRoutes } from "../datasets/routes.js";
import { evaluatorRoutes } from "../evaluators/routes.js";
import { runEvaluationRoutes } from "../runs/evaluations.js";
import { runFeedbackRoutes } from "../runs/feedback.js";
import { scriptRunRoutes } from "../script-runs/routes.js";
import { scriptApprovalRoutes } from "../approvals/script-approval-routes.js";
import { projectRoutes } from "../projects/routes.js";
import { annotationQueueRoutes } from "../annotation-queues/routes.js";
import { runShareRoutes } from "../shares/routes.js";
import { promptRoutes } from "../prompts/routes.js";
import { breakpointRoutes } from "../breakpoints/routes.js";
import { callRoutes } from "../calls/routes.js";
import { callTryRoutes } from "../call-try/routes.js";
import { driftRoutes } from "../drift/routes.js";
import { experimentRoutes } from "../experiments/routes.js";
import { presetRoutes } from "../presets/routes.js";
import { teamRoutes } from "../team/routes.js";
import { forkRoutes } from "../fork/routes.js";
import { interruptRoutes } from "../interrupts/routes.js";
import { approvalRoutes } from "../approvals/routes.js";
import { keyRoutes } from "../keys/routes.js";
import { sampleRoutes } from "../start-sample/routes.js";
import { sourceEditRoutes } from "../source-edit/routes.js";
import { priceRoutes } from "../prices/routes.js";
import { receiptRoutes } from "../receipts/routes.js";
import { totalsRoutes } from "../summary/routes.js";
import { threadTotalsRoutes } from "../summary/thread-totals.js";
import { devRoutes } from "../worker/dev-routes.js";
import { deployRoutes } from "./deploy.js";
import { deploymentEraseRoutes } from "./deployment-erase.js";
import { deploymentStopRoutes } from "./deployment-stop.js";
import { docsRoutes } from "./docs.js";
import { entriesRoutes } from "./entries.js";
import { entryUiRoutes } from "./entry-ui.js";
import { graphRoutes } from "./graph.js";
import { handoffRoutes } from "../handoffs/routes.js";
import { historyRoutes } from "./history.js";
import { subgraphCheckpointRoutes } from "./subgraph-checkpoints.js";
import { memoryRoutes } from "./memory.js";
import { memoryWriteRoutes } from "./memory-write.js";
import { projectMemoryRoutes } from "./memory-project.js";
import { memoryStoreReadRoutes, memoryStoreWriteRoutes } from "./memory-store-read.js";
import { infoRoutes } from "./info.js";
import type { StudioRoute } from "./route.js";
import { runActionRoutes } from "./run-actions.js";
import { rerunRoutes } from "../runs/retry.js";
import { runsRoutes, runSteerRoutes } from "./runs.js";
import { withChatSessionRuns, chatSessionTranscriptRoute } from "../runs/chat-session-runs.js";
import { schemasRoutes } from "./schemas.js";
import { stateRoutes } from "./state.js";
import { subgraphsRoutes } from "./subgraphs.js";
import { streamRoutes } from "./stream.js";
import { threadsRoutes } from "./threads.js";
import { uiAssetRoutes } from "./ui-assets.js";
import { societyControlRoutes } from "../society/control.js";

export const STUDIO_ROUTES: readonly StudioRoute[] = [
  ...infoRoutes,
  ...entriesRoutes,
  ...entryUiRoutes,
  ...graphRoutes,
  ...subgraphsRoutes,
  ...handoffRoutes,
  ...schemasRoutes,
  ...threadsRoutes,
  // The run list also lists the saved omega chat sessions when asked (include=chat); runs/chat-session-runs.ts.
  ...runsRoutes.map(withChatSessionRuns),
  ...runSteerRoutes,
  ...societyControlRoutes,
  ...runEvaluationRoutes,
  ...runFeedbackRoutes,
  ...scriptRunRoutes,
  ...projectRoutes,
  ...annotationQueueRoutes,
  ...runShareRoutes,
  ...runActionRoutes,
  ...rerunRoutes,
  ...forkRoutes,
  ...stateRoutes,
  ...memoryRoutes,
  ...memoryWriteRoutes,
  ...projectMemoryRoutes,
  ...memoryStoreReadRoutes,
  ...memoryStoreWriteRoutes,
  ...historyRoutes,
  ...subgraphCheckpointRoutes,
  ...streamRoutes,
  ...driftRoutes,
  ...chatRoutes,
  ...presetRoutes,
  ...teamRoutes,
  ...datasetRoutes,
  ...promptRoutes,
  ...evaluatorRoutes,
  ...experimentRoutes,
  ...interruptRoutes,
  ...approvalRoutes,
  ...scriptApprovalRoutes,
  ...receiptRoutes,
  ...breakpointRoutes,
  ...callRoutes,
  ...callTryRoutes,
  ...totalsRoutes,
  ...threadTotalsRoutes,
  ...priceRoutes,
  ...keyRoutes,
  ...sampleRoutes,
  ...sourceEditRoutes,
  ...devRoutes,
  ...deployRoutes,
  ...deploymentStopRoutes,
  ...deploymentEraseRoutes,
  ...docsRoutes,
  ...uiAssetRoutes,
  chatSessionTranscriptRoute
];
