/**
 * where a `run_orchestration_script` call ran, carried on the tool result the model reads.
 *
 * The host reports a sandbox receipt when it opens a run (backend, image, network, probe outcome; no paths, output
 * or environment). The run journal records it for `/scripts`, and this module puts the same receipt on the tool
 * result as `sandboxReceipt`, so the answer can say "ran in docker with the network off" from evidence instead of
 * a guess. A host that reports no receipt (the inline test host) adds nothing.
 */
import type { JsonObject } from "@omega/core";
import type { OrchestrationInterpreterHost } from "./orchestration-script-host.js";
import type { OrchestrationSandboxReceipt } from "./orchestration-script-journal.js";

const receipts = new WeakMap<OrchestrationInterpreterHost, { receipt?: OrchestrationSandboxReceipt }>();

/** `host` for one call in `workspaceRoot`, keeping the receipt its open reports. Every other behaviour is the host's own. */
export function tapOrchestrationSandboxReceipt(host: OrchestrationInterpreterHost, workspaceRoot?: string): OrchestrationInterpreterHost {
  const slot: { receipt?: OrchestrationSandboxReceipt } = {};
  const tapped: OrchestrationInterpreterHost = {
    kind: host.kind,
    open: (input, options) => host.open(input, {
      ...options,
      ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
      onSandboxReceipt: (receipt) => {
        slot.receipt = { ...receipt };
        options?.onSandboxReceipt?.(receipt);
      }
    })
  };
  receipts.set(tapped, slot);
  return tapped;
}

/** `result` with the receipt the tapped `host` recorded, as `sandboxReceipt`; `result` itself when there is none. */
export function withOrchestrationSandboxReceipt(result: JsonObject, host: OrchestrationInterpreterHost): JsonObject {
  const receipt = receipts.get(host)?.receipt;
  return receipt === undefined ? result : { ...result, sandboxReceipt: { ...receipt } };
}
