// McpToolBridgeActivationEvidence, McpToolBridgeTrustProviderEvidence,
// McpToolBridgeActivationReceiptOptions and the receipt filter: what passes each activation gate,
// what the receipt records, and how a stored receipt is found again.
import { fileURLToPath } from "node:url";
import {
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  InMemoryMcpToolBridgeActivationReceiptStore,
  InMemoryMcpToolBridgeIntakeStore,
  McpStdioClient,
  planMcpToolBridge,
  type McpToolBridgeActivationEvidence
} from "@omega/core";

const NOTES_SERVER = fileURLToPath(
  new URL("../../../../../../../cookbook/16-mcp-notes-agent/notes-server.mjs", import.meta.url)
);

export async function main() {
  const client = new McpStdioClient({ command: process.execPath, args: [NOTES_SERVER] });
  try {
    const plan = await planMcpToolBridge(client, { source: "notes", namePrefix: "notes_" });
    const store = new InMemoryMcpToolBridgeIntakeStore();
    const intake = await store.save({ plan, status: "accepted" }); // (1)

    const evidence: McpToolBridgeActivationEvidence = {
      permissionSurfaceReviewed: true, // (2)
      trustProviders: [
        { providerId: "package-signature", status: "failed", findings: ["unsigned package"] },
        {
          providerId: "security-review",
          status: "verified", // (3)
          verifiedAt: "2026-09-20T10:00:00.000Z",
          expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(), // 90 days from now: never stale
          trustRoot: "acme-security",
          evidenceRefs: ["reviews/notes-server.md"]
        }
      ],
      bridgeAdapterId: "notes-stdio",
      releaseId: "2026.09.2", // (4)
      rollbackRef: "notes-bridge@2026.09.1",
      activatedBy: "release-bot",
      metadata: { change: "enable-notes" }
    };
    const activation = createMcpToolBridgeActivationPlan(intake, evidence);
    for (const gate of activation.gates) {
      const required = gate.required ? "required" : "optional";
      const passed = gate.passed ? "passed" : "failed";
      console.log(`${gate.name.padEnd(28)} ${required.padEnd(8)} ${passed}`);
    }

    const receipt = createMcpToolBridgeActivationReceipt(activation, {
      activatedBy: "ana", // (5)
      evidenceRefs: ["change/enable-notes"],
      metadata: { window: "tuesday" }
    });
    console.log(`receipt ${receipt.status} by ${receipt.activatedBy}, ` +
      `metadata ${JSON.stringify(receipt.metadata)}`);
    console.log(`last refs: ${receipt.evidenceRefs.slice(-5).join(", ")}`);

    const receipts = new InMemoryMcpToolBridgeActivationReceiptStore();
    await receipts.save(receipt);
    const found = await receipts.latest({ intakeId: intake.id, status: "activated" }); // (6)
    console.log(`stored receipt found: ${found?.id === receipt.id}`);
    return { intake, activation, receipt };
  } finally {
    await client.close();
  }
}

if (process.argv[1] === import.meta.filename) await main();
