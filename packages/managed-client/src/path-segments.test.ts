import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  OmegaWorkspaceApprovalCallbackError,
  workspaceApprovalCallbackPath,
} from "./approval-callback.js";
import { OmegaClient } from "./client.js";

// A URL parser drops a "." or ".." path segment, so an id with that value would send the request to a parent route.
// Every id a method puts in its path is refused when it is "", blank, "." or "..", and no request is sent.

/** A resource method, a call of it whose ids are `id-1`, `id-2`, ..., and the request that call sends. */
type Row = readonly [method: string, args: readonly unknown[], request: string];

const rows: readonly Row[] = [
  ["runs.get", ["id-1"], "GET /workspace/conversations/id-1"],
  ["runs.stream", ["id-1"], "GET /workspace/conversations/id-1/events"],
  ["runs.steer", ["id-1"], "POST /workspace/conversations/id-1/messages"],
  ["runs.controlStatus", ["id-1"], "GET /workspace/conversations/id-1/control-status"],
  ["runs.cancel", ["id-1"], "POST /workspace/conversations/id-1/cancel"],
  ["runs.interrupt", ["id-1"], "POST /workspace/conversations/id-1/interrupt"],
  ["runs.continueRun", ["id-1"], "POST /workspace/conversations/id-1/continue"],
  ["runs.pause", ["id-1"], "POST /workspace/conversations/id-1/pause"],
  ["runs.resume", ["id-1"], "POST /workspace/conversations/id-1/resume"],
  ["runs.stop", ["id-1"], "POST /workspace/conversations/id-1/stop"],
  ["runs.kill", ["id-1"], "POST /workspace/conversations/id-1/kill"],
  ["runs.retry", ["id-1"], "POST /workspace/conversations/id-1/retry"],
  ["runs.taskTree", ["id-1"], "GET /workspace/conversations/id-1/tree"],
  ["runs.proofPack", ["id-1"], "GET /workspace/conversations/id-1/proof-pack"],
  ["runs.evidence", ["id-1"], "GET /workspace/conversations/id-1/evidence"],
  ["runs.browserSession", ["id-1"], "GET /workspace/conversations/id-1/browser/session"],
  ["runs.browserActions", ["id-1"], "GET /workspace/conversations/id-1/browser/actions"],
  [
    "runs.browserCapture",
    ["id-1", "id-2"],
    "GET /workspace/conversations/id-1/browser/captures/id-2",
  ],
  [
    "runs.nativeBrowserEvidence",
    ["id-1"],
    "GET /workspace/conversations/id-1/browser/native-evidence",
  ],
  [
    "runs.mintBrowserStreamToken",
    ["id-1"],
    "POST /workspace/conversations/id-1/browser/stream-token",
  ],
  ["agents.get", ["id-1"], "GET /os/agents/id-1"],
  ["agents.save", ["id-1"], "PUT /os/agents/id-1"],
  ["agents.deploy", ["id-1"], "POST /os/agents/id-1/deploy"],
  ["agents.deployments", ["id-1"], "GET /os/agents/id-1/deployments"],
  ["agents.deploymentRollbacks", ["id-1"], "GET /os/agents/id-1/deployment-rollbacks"],
  ["agents.deploymentRollback", ["id-1", "id-2"], "GET /os/agents/id-1/deployment-rollbacks/id-2"],
  ["agents.rollbackDeployment", ["id-1", "id-2"], "POST /os/agents/id-1/deployments/id-2/rollback"],
  ["agents.undeploy", ["id-1"], "POST /os/agents/id-1/undeploy"],
  ["agents.pause", ["id-1"], "POST /os/agents/id-1/pause"],
  ["agents.resume", ["id-1"], "POST /os/agents/id-1/resume"],
  ["agents.remove", ["id-1"], "DELETE /os/agents/id-1"],
  ["agents.capabilities", ["id-1"], "GET /os/agents/id-1/capabilities"],
  ["agents.updateCapabilities", ["id-1"], "PUT /os/agents/id-1/capabilities"],
  ["agents.clearCapabilities", ["id-1"], "DELETE /os/agents/id-1/capabilities"],
  ["agents.revisions", ["id-1"], "GET /os/agents/id-1/revisions"],
  ["agents.exportBundle", ["id-1"], "GET /os/agents/id-1/export"],
  ["agents.rollback", ["id-1", "id-2"], "POST /os/agents/id-1/revisions/id-2/rollback"],
  ["agents.createRun", ["id-1"], "POST /os/agents/id-1/runs"],
  ["agents.listRuns", ["id-1"], "GET /os/agents/id-1/runs"],
  ["agents.getRun", ["id-1", "id-2"], "GET /os/agents/id-1/runs/id-2"],
  ["agents.getRunTaskTree", ["id-1", "id-2"], "GET /os/agents/id-1/runs/id-2/tree"],
  ["agents.getRunProofPack", ["id-1", "id-2"], "GET /os/agents/id-1/runs/id-2/proof-pack"],
  ["agents.getRunEvidence", ["id-1", "id-2"], "GET /os/agents/id-1/runs/id-2/evidence"],
  ["agents.streamRun", ["id-1", "id-2"], "GET /os/agents/id-1/runs/id-2/events"],
  ["keys.remove", ["id-1"], "DELETE /auth/keys/id-1"],
  ["keys.rotate", ["id-1"], "POST /auth/keys/id-1/rotate"],
  ["credentials.get", ["id-1"], "GET /workspace/credentials/id-1"],
  ["credentials.remove", ["id-1"], "DELETE /workspace/credentials/id-1"],
  ["credentials.rotate", ["id-1"], "POST /workspace/credentials/id-1/rotate"],
  ["credentials.listBindings", ["id-1"], "GET /workspace/credentials/id-1/bindings"],
  ["credentials.createBinding", ["id-1"], "POST /workspace/credentials/id-1/bindings"],
  [
    "credentials.removeBinding",
    ["id-1", "id-2"],
    "DELETE /workspace/credentials/id-1/bindings/id-2",
  ],
  ["usage.list", ["id-1"], "GET /billing/accounts/id-1/usage"],
  ["usage.get", ["id-1"], "GET /billing/accounts/id-1/usage"],
  ["usage.subscription", ["id-1"], "GET /billing/accounts/id-1/subscription"],
  ["memory.get", ["id-1"], "GET /os/memory/events/id-1"],
  ["memory.lineage", ["id-1"], "GET /os/memory/events/id-1/lineage"],
  ["memory.rollbackDream", ["id-1"], "POST /os/memory/dream/id-1/rollback"],
  ["connectors.get", ["id-1"], "GET /os/connectors/id-1"],
  ["connectors.tools", ["id-1"], "GET /os/connectors/id-1/tools"],
  ["connectors.oauthStatus", ["id-1"], "GET /os/connectors/id-1/oauth"],
  ["connectors.apiKeyStatus", ["id-1"], "GET /os/connectors/id-1/api-key"],
  ["connectors.connect", ["id-1"], "POST /os/connectors/id-1/connect"],
  ["connectors.test", ["id-1"], "POST /os/connectors/id-1/test"],
  ["connectors.remove", ["id-1"], "DELETE /os/connectors/id-1"],
  ["connectors.data", ["id-1"], "GET /os/connectors/id-1/data"],
  ["connectors.listRecordWebhooks", ["id-1", {}], "GET /os/connectors/id-1/data/webhooks"],
  ["connectors.createRecordWebhook", ["id-1", {}], "POST /os/connectors/id-1/data/webhooks"],
  [
    "connectors.getRecordWebhook",
    ["id-1", "id-2", {}],
    "GET /os/connectors/id-1/data/webhooks/id-2",
  ],
  [
    "connectors.deleteRecordWebhook",
    ["id-1", "id-2", {}],
    "DELETE /os/connectors/id-1/data/webhooks/id-2",
  ],
  [
    "connectors.rotateRecordWebhookSecret",
    ["id-1", "id-2", {}],
    "POST /os/connectors/id-1/data/webhooks/id-2/signing-secret",
  ],
  [
    "connectors.testRecordWebhook",
    ["id-1", "id-2", {}],
    "POST /os/connectors/id-1/data/webhooks/id-2/test",
  ],
  ["connectors.sources", ["id-1"], "GET /os/connectors/id-1/sources"],
  ["connectors.listSources", ["id-1"], "GET /os/connectors/id-1/sources"],
  ["connectors.createSource", ["id-1"], "POST /os/connectors/id-1/sources"],
  ["connectors.getSource", ["id-1", "id-2"], "GET /os/connectors/id-1/sources/id-2"],
  ["connectors.removeSource", ["id-1", "id-2"], "DELETE /os/connectors/id-1/sources/id-2"],
  ["connectors.syncs", ["id-1"], "GET /os/connectors/id-1/syncs"],
  ["connectors.listSyncs", ["id-1"], "GET /os/connectors/id-1/syncs"],
  ["connectors.startSync", ["id-1"], "POST /os/connectors/id-1/syncs"],
  ["connectors.getSync", ["id-1", "id-2"], "GET /os/connectors/id-1/syncs/id-2"],
  ["connectors.claimSync", ["id-1", "id-2", {}, {}], "POST /os/connectors/id-1/syncs/id-2/claim"],
  [
    "connectors.heartbeatSync",
    ["id-1", "id-2", {}, {}],
    "POST /os/connectors/id-1/syncs/id-2/heartbeat",
  ],
  ["connectors.commitSync", ["id-1", "id-2", {}, {}], "POST /os/connectors/id-1/syncs/id-2/commit"],
  ["connectors.failSync", ["id-1", "id-2", {}, {}], "POST /os/connectors/id-1/syncs/id-2/fail"],
  ["connectors.listSyncSchedules", ["id-1"], "GET /os/connectors/id-1/sync-schedules"],
  ["connectors.createSyncSchedule", ["id-1"], "POST /os/connectors/id-1/sync-schedules"],
  ["connectors.getSyncSchedule", ["id-1", "id-2"], "GET /os/connectors/id-1/sync-schedules/id-2"],
  [
    "connectors.updateSyncSchedule",
    ["id-1", "id-2"],
    "PATCH /os/connectors/id-1/sync-schedules/id-2",
  ],
  [
    "connectors.deleteSyncSchedule",
    ["id-1", "id-2"],
    "DELETE /os/connectors/id-1/sync-schedules/id-2",
  ],
  [
    "connectors.runSyncSchedule",
    ["id-1", "id-2"],
    "POST /os/connectors/id-1/sync-schedules/id-2/run",
  ],
  [
    "connectors.listSyncScheduleRuns",
    ["id-1", "id-2"],
    "GET /os/connectors/id-1/sync-schedules/id-2/runs",
  ],
  ["connectors.records", ["id-1"], "GET /os/connectors/id-1/records"],
  ["connectors.listRecords", ["id-1"], "GET /os/connectors/id-1/records"],
  ["connectors.ingestRecords", ["id-1", {}, {}], "POST /os/connectors/id-1/records"],
  ["connectors.getRecord", ["id-1", "id-2"], "GET /os/connectors/id-1/records/id-2"],
  ["connectors.removeRecord", ["id-1", "id-2"], "DELETE /os/connectors/id-1/records/id-2"],
  ["connectors.emitRecord", ["id-1", "id-2", {}], "POST /os/connectors/id-1/records/id-2/emit"],
  [
    "connectors.listRecordEmissions",
    ["id-1", "id-2"],
    "GET /os/connectors/id-1/records/id-2/emissions",
  ],
  [
    "connectors.getRecordEmission",
    ["id-1", "id-2", "id-3"],
    "GET /os/connectors/id-1/records/id-2/emissions/id-3",
  ],
  [
    "connectors.redriveRecordEmission",
    ["id-1", "id-2", "id-3"],
    "POST /os/connectors/id-1/records/id-2/emissions/id-3/redrive",
  ],
  ["connectors.documents", ["id-1"], "GET /os/connectors/id-1/documents"],
  ["connectors.listDocuments", ["id-1"], "GET /os/connectors/id-1/documents"],
  ["connectors.getDocument", ["id-1", "id-2"], "GET /os/connectors/id-1/documents/id-2"],
  ["connectors.search", ["id-1"], "GET /os/connectors/id-1/search"],
  ["connectors.exportData", ["id-1"], "GET /os/connectors/id-1/export"],
  ["connectors.queryData", ["id-1"], "POST /os/connectors/id-1/query"],
  ["connectors.replay", ["id-1"], "POST /os/connectors/id-1/replay"],
  ["connectors.replays", ["id-1"], "GET /os/connectors/id-1/replays"],
  ["connectors.listReplays", ["id-1"], "GET /os/connectors/id-1/replays"],
  ["connectors.getReplay", ["id-1", "id-2"], "GET /os/connectors/id-1/replays/id-2"],
  ["channels.submitEvent", ["id-1"], "POST /os/channels/id-1/events"],
  ["channels.listEvents", ["id-1"], "GET /os/channels/id-1/events"],
  ["channels.exportEvents", ["id-1"], "GET /os/channels/id-1/event-export"],
  ["channels.getEvent", ["id-1", "id-2"], "GET /os/channels/id-1/events/id-2"],
  ["channels.listEventSchemas", ["id-1"], "GET /os/channels/id-1/schemas"],
  ["channels.createEventSchema", ["id-1"], "POST /os/channels/id-1/schemas"],
  ["channels.getEventSchema", ["id-1", "id-2", "id-3"], "GET /os/channels/id-1/schemas/id-2/id-3"],
  ["channels.recordEvent", ["id-1"], "POST /os/channels/id-1/events/record"],
  ["channels.listReplays", ["id-1"], "GET /os/channels/id-1/replays"],
  ["channels.createReplay", ["id-1", {}], "POST /os/channels/id-1/replays"],
  ["channels.getReplay", ["id-1", "id-2"], "GET /os/channels/id-1/replays/id-2"],
  ["channels.emitEvent", ["id-1", "id-2"], "POST /os/channels/id-1/events/id-2/emit"],
  ["channels.reemitEvent", ["id-1", "id-2"], "POST /os/channels/id-1/events/id-2/re-emit"],
  ["channels.deliveries", ["id-1", "id-2"], "GET /os/channels/id-1/events/id-2/deliveries"],
  ["channels.listDeliveries", ["id-1", "id-2"], "GET /os/channels/id-1/events/id-2/deliveries"],
  [
    "channels.redriveDelivery",
    ["id-1", "id-2", "id-3"],
    "POST /os/channels/id-1/events/id-2/deliveries/id-3/redrive",
  ],
  ["channels.getDeliverySlo", ["id-1"], "GET /os/channels/id-1/delivery-slo"],
  ["channels.listAlertPolicies", ["id-1"], "GET /os/channels/id-1/alert-policies"],
  ["channels.getAlertPolicy", ["id-1", "id-2"], "GET /os/channels/id-1/alert-policies/id-2"],
  ["channels.disableAlertPolicy", ["id-1", "id-2"], "DELETE /os/channels/id-1/alert-policies/id-2"],
  ["channels.listIncidents", ["id-1"], "GET /os/channels/id-1/incidents"],
  ["channels.getIncident", ["id-1", "id-2"], "GET /os/channels/id-1/incidents/id-2"],
  [
    "channels.acknowledgeIncident",
    ["id-1", "id-2", {}],
    "POST /os/channels/id-1/incidents/id-2/acknowledge",
  ],
  [
    "channels.listIncidentNotifications",
    ["id-1", "id-2"],
    "GET /os/channels/id-1/incidents/id-2/notifications",
  ],
  ["channels.listSubscriptions", ["id-1"], "GET /os/channels/id-1/subscriptions"],
  [
    "channels.createSubscription",
    ["id-1", { idempotencyKey: "k" }],
    "POST /os/channels/id-1/subscriptions",
  ],
  ["channels.getSubscription", ["id-1", "id-2"], "GET /os/channels/id-1/subscriptions/id-2"],
  ["channels.testSubscription", ["id-1", "id-2"], "POST /os/channels/id-1/subscriptions/id-2/test"],
  [
    "channels.rotateSubscriptionSecret",
    ["id-1", "id-2"],
    "POST /os/channels/id-1/subscriptions/id-2/signing-secret",
  ],
  ["channels.deleteSubscription", ["id-1", "id-2"], "DELETE /os/channels/id-1/subscriptions/id-2"],
  ["channels.getManagedRunEvent", ["id-1"], "GET /os/channels/managed-runs/events/id-1"],
  ["channels.emitManagedRunEvent", ["id-1"], "POST /os/channels/managed-runs/events/id-1/emit"],
  [
    "channels.managedRunDeliveries",
    ["id-1"],
    "GET /os/channels/managed-runs/events/id-1/deliveries",
  ],
  [
    "channels.redriveManagedRunDelivery",
    ["id-1", "id-2"],
    "POST /os/channels/managed-runs/events/id-1/deliveries/id-2/redrive",
  ],
  [
    "channels.reemitManagedTaskEvent",
    ["id-1"],
    "POST /os/channels/managed-task-events/events/id-1/re-emit",
  ],
  ["sandboxes.get", ["id-1"], "GET /os/sandboxes/id-1"],
  ["artifacts.get", ["id-1"], "GET /workspace/artifacts/id-1"],
  ["artifacts.versions", ["id-1"], "GET /workspace/artifacts/id-1/versions"],
  ["artifacts.view", ["id-1"], "GET /workspace/artifacts/id-1/html"],
  ["artifacts.export", ["id-1"], "GET /workspace/artifacts/id-1/export"],
  ["artifacts.share", ["id-1"], "POST /workspace/artifacts/id-1/share"],
  ["artifacts.listShares", ["id-1"], "GET /workspace/artifacts/id-1/shares"],
  ["artifacts.revokeShare", ["id-1", "id-2"], "DELETE /workspace/artifacts/id-1/shares/id-2"],
  ["artifacts.shared", ["id-1"], "GET /workspace/artifacts/shared/id-1"],
  ["schedules.get", ["id-1"], "GET /workspace/schedules/id-1"],
  ["schedules.update", ["id-1"], "PATCH /workspace/schedules/id-1"],
  ["schedules.remove", ["id-1"], "DELETE /workspace/schedules/id-1"],
  ["schedules.run", ["id-1"], "POST /workspace/schedules/id-1/run"],
  ["projects.get", ["id-1"], "GET /workspace/projects/id-1"],
  ["projects.update", ["id-1"], "PATCH /workspace/projects/id-1"],
  ["projects.remove", ["id-1"], "DELETE /workspace/projects/id-1"],
  ["projects.startTask", ["id-1"], "POST /workspace/projects/id-1/tasks"],
  ["library.get", ["id-1"], "GET /workspace/library/id-1"],
  ["library.remove", ["id-1"], "DELETE /workspace/library/id-1"],
  ["billing.startCheckout", ["id-1"], "POST /billing/accounts/id-1/checkout"],
  ["billing.chargeTool", ["id-1", {}], "POST /billing/accounts/id-1/tool-charge"],
  ["billing.recordUsage", ["id-1"], "POST /billing/accounts/id-1/usage"],
  ["billing.getUsage", ["id-1", {}], "GET /billing/accounts/id-1/usage"],
  ["billing.checkEntitlement", ["id-1", {}], "POST /billing/accounts/id-1/entitlement"],
  ["billing.enforceEntitlement", ["id-1", {}], "POST /billing/accounts/id-1/enforce"],
  ["billing.getSubscription", ["id-1"], "GET /billing/accounts/id-1/subscription"],
  ["billing.getInvoice", ["id-1", {}], "GET /billing/accounts/id-1/invoice"],
  ["billing.verifyIntegrity", ["id-1"], "GET /billing/accounts/id-1/integrity"],
  ["billing.getCredits", ["id-1"], "GET /billing/accounts/id-1/credits"],
  ["billing.startCreditCheckout", ["id-1"], "POST /billing/accounts/id-1/credits/checkout"],
  ["workspaceAdmin.resolveApproval", ["id-1", {}], "POST /workspace/approvals/id-1"],
  ["workspaceAdmin.getConversationRatings", ["id-1"], "GET /workspace/conversations/id-1/rating"],
  [
    "workspaceAdmin.recordConversationRating",
    ["id-1"],
    "POST /workspace/conversations/id-1/rating",
  ],
  ["workspaceAdmin.forkConversation", ["id-1"], "POST /workspace/conversations/id-1/fork"],
  ["processes.get", ["id-1"], "GET /os/processes/id-1"],
  ["processes.events", ["id-1"], "GET /os/processes/id-1/events"],
  ["processes.pause", ["id-1"], "POST /os/processes/id-1/pause"],
  ["processes.resume", ["id-1"], "POST /os/processes/id-1/resume"],
  ["processes.stop", ["id-1"], "POST /os/processes/id-1/stop"],
  ["processes.kill", ["id-1"], "POST /os/processes/id-1/kill"],
  ["processes.retry", ["id-1"], "POST /os/processes/id-1/retry"],
  ["browser.get", ["id-1"], "GET /os/browser/sessions/id-1"],
  ["browser.actions", ["id-1"], "GET /os/browser/sessions/id-1/actions"],
  ["browser.capture", ["id-1", "id-2"], "GET /os/browser/sessions/id-1/captures/id-2"],
  ["browser.mintStreamToken", ["id-1"], "POST /os/browser/sessions/id-1/stream-token"],
  ["browser.stream", ["id-1"], "GET /os/browser/sessions/id-1/stream"],
  ["browser.input", ["id-1"], "POST /os/browser/sessions/id-1/input"],
  ["browser.tabs", ["id-1"], "POST /os/browser/sessions/id-1/tabs"],
  ["browser.vnc", ["id-1"], "GET /os/browser/sessions/id-1/vnc"],
  ["sandboxAdmin.files", ["id-1"], "GET /os/sandboxes/id-1/files"],
  ["sandboxAdmin.readFile", ["id-1", {}], "GET /os/sandboxes/id-1/file"],
  ["sandboxAdmin.writeFile", ["id-1"], "PUT /os/sandboxes/id-1/file"],
  ["sandboxAdmin.hibernate", ["id-1"], "POST /os/sandboxes/id-1/hibernate"],
  ["sandboxAdmin.resume", ["id-1"], "POST /os/sandboxes/id-1/resume"],
  ["sandboxAdmin.destroy", ["id-1"], "POST /os/sandboxes/id-1/destroy"],
  ["sandboxAdmin.services", ["id-1"], "GET /os/sandboxes/id-1/services"],
  ["sandboxAdmin.startService", ["id-1"], "POST /os/sandboxes/id-1/services"],
  ["sandboxAdmin.stopService", ["id-1", "id-2"], "POST /os/sandboxes/id-1/services/id-2/stop"],
  ["sandboxAdmin.serviceLogs", ["id-1", "id-2"], "GET /os/sandboxes/id-1/services/id-2/logs"],
  [
    "sandboxAdmin.mintPreviewToken",
    ["id-1", "id-2"],
    "POST /os/sandboxes/id-1/services/id-2/preview-token",
  ],
  ["memoryAdmin.deleteEvent", ["id-1"], "POST /os/memory/events/id-1/delete"],
  ["memoryAdmin.redactEvent", ["id-1"], "POST /os/memory/events/id-1/redact"],
  ["repoAdmin.getSelfImprove", ["id-1"], "GET /os/repos/id-1/self-improve"],
  ["repoAdmin.runSelfImprove", ["id-1"], "POST /os/repos/id-1/self-improve"],
  ["codeWorktrees.get", ["id-1"], "GET /os/code-worktrees/id-1"],
  ["codeWorktrees.refresh", ["id-1"], "POST /os/code-worktrees/id-1/refresh"],
  ["codeFleets.get", ["id-1"], "GET /os/code-fleets/id-1"],
  ["codeFleets.refresh", ["id-1"], "POST /os/code-fleets/id-1/refresh"],
  ["codeFleets.listIntegrations", ["id-1"], "GET /os/code-fleets/id-1/integrations"],
  ["codeFleets.createIntegration", ["id-1"], "POST /os/code-fleets/id-1/integrations"],
  ["codeIntegrations.get", ["id-1"], "GET /os/code-integrations/id-1"],
  ["codeIntegrations.listReviews", ["id-1"], "GET /os/code-integrations/id-1/reviews"],
  ["codeIntegrations.createReview", ["id-1"], "POST /os/code-integrations/id-1/reviews"],
  ["codeIntegrations.listPromotions", ["id-1"], "GET /os/code-integrations/id-1/promotions"],
  ["codeIntegrations.createPromotion", ["id-1"], "POST /os/code-integrations/id-1/promotions"],
  ["codeIntegrations.listPublishes", ["id-1"], "GET /os/code-integrations/id-1/publishes"],
  ["codeIntegrations.createPublish", ["id-1"], "POST /os/code-integrations/id-1/publishes"],
  ["codeIntegrations.listCleanups", ["id-1"], "GET /os/code-integrations/id-1/cleanups"],
  ["codeIntegrations.createCleanup", ["id-1"], "POST /os/code-integrations/id-1/cleanups"],
  ["codeReviews.get", ["id-1"], "GET /os/code-reviews/id-1"],
  ["codeReviews.decide", ["id-1"], "POST /os/code-reviews/id-1/decisions"],
  ["codePromotions.get", ["id-1"], "GET /os/code-promotions/id-1"],
  ["codePublishes.get", ["id-1"], "GET /os/code-publishes/id-1"],
  ["codeCleanups.get", ["id-1"], "GET /os/code-cleanups/id-1"],
  ["realtimeSessions.get", ["id-1"], "GET /os/realtime/sessions/id-1"],
  ["realtimeSessions.listEvents", ["id-1"], "GET /os/realtime/sessions/id-1/events"],
  ["realtimeSessions.listReceipts", ["id-1"], "GET /os/realtime/sessions/id-1/receipts"],
  ["societies.listLedger", ["id-1"], "GET /os/society/id-1/ledger"],
  ["societies.getRoster", ["id-1"], "GET /os/society/id-1/roster"],
  ["societies.listCommitments", ["id-1"], "GET /os/society/id-1/commitments"],
  ["promotions.get", ["id-1"], "GET /os/promotions/id-1"],
  ["promotions.rollback", ["id-1"], "POST /os/promotions/id-1/rollback"],
  ["teams.stopReply", ["id-1", "id-2"], "POST /workspace/agent-teams/id-1/messages/id-2/stop"],
  ["connectors.startOAuth", ["id-1", { agentId: "a" }], "POST /os/connectors/id-1/oauth/start"],
  ["connectors.remountOAuth", ["id-1", { agentId: "a" }], "POST /os/connectors/id-1/oauth/remount"],
  ["connectors.disconnectOAuth", ["id-1", { agentId: "a" }], "DELETE /os/connectors/id-1/oauth"],
  [
    "connectors.connectApiKey",
    ["id-1", { agentId: "a", apiKey: "k" }],
    "POST /os/connectors/id-1/api-key/connect",
  ],
  [
    "connectors.rotateApiKey",
    ["id-1", { agentId: "a", apiKey: "k" }],
    "POST /os/connectors/id-1/api-key/rotate",
  ],
  [
    "connectors.remountApiKey",
    ["id-1", { agentId: "a" }],
    "POST /os/connectors/id-1/api-key/remount",
  ],
  ["connectors.disconnectApiKey", ["id-1", { agentId: "a" }], "DELETE /os/connectors/id-1/api-key"],
  [
    "channels.recordEvents",
    [
      "id-1",
      { events: [{ idempotencyKey: "k", eventType: "a.b", schemaVersion: 1, payload: {} }] },
    ],
    "POST /os/channels/id-1/events/batch",
  ],
  [
    "channels.createAlertPolicy",
    [
      "id-1",
      {
        name: "n",
        notificationSubscriptionId: "s",
        severities: ["critical"],
        repeatIntervalMs: 3600000,
      },
    ],
    "POST /os/channels/id-1/alert-policies",
  ],
  [
    "channels.resolveIncident",
    ["id-1", "id-2", { resolution: "done" }],
    "POST /os/channels/id-1/incidents/id-2/resolve",
  ],
];

const isId = (value: unknown): value is string =>
  typeof value === "string" && /^id-\d$/.test(value);

async function call(
  method: string,
  args: readonly unknown[],
): Promise<{ readonly sent: readonly string[]; readonly error: unknown }> {
  const sent: string[] = [];
  const client = new OmegaClient({
    baseUrl: "https://api.example.test",
    apiKey: "test-key",
    maxRetries: 0,
    fetch: (async (url: string, init?: RequestInit) => {
      sent.push(`${init?.method ?? "GET"} ${new URL(url).pathname}`);
      return Response.json({}, { status: 404 });
    }) as typeof fetch,
  });
  const [resource, name] = method.split(".") as [string, string];
  const target = (
    client as unknown as Record<string, Record<string, (...input: readonly unknown[]) => unknown>>
  )[resource]!;
  try {
    const result = target[name]!(...args) as PromiseLike<unknown> & Partial<AsyncIterable<unknown>>;
    if (typeof result.then === "function") await result;
    else for await (const _event of result as AsyncIterable<unknown>) break;
  } catch (error) {
    return { sent, error };
  }
  return { sent, error: undefined };
}

describe("ids in request paths", () => {
  it.each(rows)("%s %j sends %s", async (method, args, request) => {
    expect((await call(method, args)).sent).toEqual([request]);
  });

  it.each(rows)('%s refuses an id that is empty, blank, "." or ".."', async (method, args) => {
    for (const [index, value] of args.entries()) {
      if (!isId(value)) continue;
      for (const bad of ["", " ", ".", "..", " .. "]) {
        const { sent, error } = await call(method, args.with(index, bad));
        const message =
          bad.trim() === "" && method.startsWith("schedules.")
            ? "A schedule id must be a non-empty string."
            : `Invalid path segment: ${JSON.stringify(bad)}.`;
        expect(error, `argument ${index + 1} = ${JSON.stringify(bad)}`).toMatchObject({ message });
        expect(sent).toEqual([]);
      }
    }
  });

  it.each(rows)(
    "%s encodes an id that is already percent-encoded again",
    async (method, args, request) => {
      const { sent } = await call(
        method,
        args.map((value) => (isId(value) ? "%2e%2e" : value)),
      );
      expect(sent).toEqual([request.replace(/id-\d/g, "%252e%252e")]);
    },
  );

  it("refuses an approval callback id", () => {
    expect(workspaceApprovalCallbackPath("id-1")).toBe("/workspace/approvals/id-1/callback");
    for (const bad of ["", ".", ".."])
      expect(() => workspaceApprovalCallbackPath(bad)).toThrow(OmegaWorkspaceApprovalCallbackError);
  });
});

describe("request paths in the source", () => {
  /** Lines that may call `encodeURIComponent`. A new request path uses `seg` from path-segment.ts instead. */
  const ENCODERS: Readonly<Record<string, string>> = {
    "path-segment.ts": "return encodeURIComponent(value);",
    "client.ts": "parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);", // query string
    "governance.ts": "return encodeURIComponent(value);", // its own `seg`
    "auth.ts": "return `${this.t.apiBaseUrl()}/auth/oauth/${encodeURIComponent(provider)}/start`;", // a link, not a request
  };
  /** Names that may follow a "/" in a template without `seg`: route words the callers pass as literals, and a `seg` result. */
  const PLAIN: Readonly<Record<string, readonly string[]>> = {
    "billing.ts": ["action"],
    "client.ts": ["suffix", "verb"],
    "deployment-rollout.ts": ["encoded"],
    "governance.ts": ["suffix"],
    "runtime-admin.ts": ["suffix", "verb"],
    "workspace-admin.ts": ["action"],
  };

  function unguarded(file: string, source: string): string[] {
    const found: string[] = [];
    for (const line of source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .split("\n")
      .map((text) => text.trim())) {
      if (line.startsWith("//")) continue;
      if (line.includes("encodeURIComponent") && line !== ENCODERS[file])
        found.push(`${file}: ${line}`);
      for (const [, value] of line.matchAll(/\/\$\{([^}]*)\}/g)) {
        if (/^seg\(/.test(value!) || PLAIN[file]?.includes(value!) || line === ENCODERS[file])
          continue;
        found.push(`${file}: ${line}`);
      }
      if (/["'`]\/[^"'`]*\/["'`]\s*\+/.test(line)) found.push(`${file}: ${line}`);
    }
    return found;
  }

  it("puts every value in a path through `seg`", () => {
    const directory = fileURLToPath(new URL(".", import.meta.url));
    const files = readdirSync(directory).filter(
      (file) => file.endsWith(".ts") && !file.endsWith(".test.ts"),
    );
    expect(files).toContain("client.ts");
    expect(
      files.flatMap((file) => unguarded(file, readFileSync(`${directory}/${file}`, "utf8"))),
    ).toEqual([]);
  });

  it("reports a path built without `seg`", () => {
    for (const line of [
      "path: `/things/${encodeURIComponent(id)}`,",
      "path: `/things/${id}/members`,",
      'path: "/things/" + id,',
    ]) {
      expect(unguarded("new-resource.ts", line).length, line).toBeGreaterThan(0);
    }
    expect(unguarded("new-resource.ts", "path: `/things/${seg(id)}/members`,")).toEqual([]);
  });
});
