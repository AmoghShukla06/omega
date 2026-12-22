import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  createOmegaLocalWorkflowRuntimeAdapterConfig,
  createOmegaLocalWorkflowRuntimeManifest,
  runOmegaLocalWorkflowRuntimeProviderKit,
  runOmegaLocalWorkflowRuntimeSmoke,
  startOmegaLocalWorkflowRuntimeProvider
} from "./index.js";
import {
  dispatchOmegaRuntimeAdapterBridge,
  pollOmegaRuntimeAdapterInvocationStatus,
  validateOmegaRuntimeAdapterDocument
} from "@omega/core";

describe("@omega/workflow-local-provider", () => {
  it("creates a concrete provider manifest without adding provider names to core primitives", () => {
    const config = createOmegaLocalWorkflowRuntimeAdapterConfig({
      id: "local_workflow_runtime",
      evidenceRefs: ["eval:local-workflow-runtime"],
      rollbackRef: "rollback:local-workflow-runtime"
    }, "http://127.0.0.1:8789");
    const manifest = createOmegaLocalWorkflowRuntimeManifest({
      id: "local_workflow_runtime",
      evidenceRefs: ["eval:local-workflow-runtime"],
      rollbackRef: "rollback:local-workflow-runtime"
    }, "http://127.0.0.1:8789");

    const localProviderPkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    expect(config.provider).toBe("workflow-local-provider");
    expect(config.version).toBe(localProviderPkg.version);
    expect(manifest.version).toBe(localProviderPkg.version);
    expect(config.version).not.toBe("0.0.1");
    expect(config.version).not.toBe("0.1.0");
    expect(manifest).toMatchObject({
      protocol: "omega-runtime-adapter-bridge/v0",
      id: "local_workflow_runtime",
      kind: "workflow_runtime",
      endpoint: "http://127.0.0.1:8789/invoke",
      statusEndpoint: "http://127.0.0.1:8789/status/{invocationId}",
      metadata: expect.objectContaining({
        concreteProviderPackage: "@omega/workflow-local-provider"
      })
    });
    expect(validateOmegaRuntimeAdapterDocument(manifest).ok).toBe(true);
  });

  it("dispatches and polls workflow invocations through the concrete package", async () => {
    const provider = await startOmegaLocalWorkflowRuntimeProvider({
      id: "local_workflow_runtime",
      handler(request) {
        expect(request).toMatchObject({
          parentInvocationId: "invoke_parent_local_runtime",
          rootInvocationId: "invoke_root_local_runtime",
          childInvocationRefs: ["invoke_child_local_runtime_a"]
        });
        return {
          status: "succeeded",
          childInvocationRefs: ["invoke_child_local_runtime_b"],
          output: `handled ${request.objective}`,
          artifactRefs: [`artifact:${request.id}:custom`],
          traceRefs: [`trace:${request.id}:custom`],
          metadata: {
            handler: "custom",
            resolvedValuesPersisted: false
          }
        };
      }
    });
    try {
      const readiness = provider.createReadiness({
        requiredEvidenceRefs: ["eval:omega-local-workflow-provider-smoke"],
        resolvedEvidenceRefs: ["eval:omega-local-workflow-provider-smoke"],
        rollbackRef: "rollback:omega-local-workflow-provider"
      });
      const dispatch = await dispatchOmegaRuntimeAdapterBridge(provider.manifest, {
        operation: "workflow_run",
        objective: "prove concrete package dispatch",
        parentInvocationId: "invoke_parent_local_runtime",
        rootInvocationId: "invoke_root_local_runtime",
        childInvocationRefs: ["invoke_child_local_runtime_a"]
      }, { headers: provider.headers });
      const poll = await pollOmegaRuntimeAdapterInvocationStatus(provider.manifest, dispatch.invocation, { headers: provider.headers });

      expect(readiness).toMatchObject({ status: "ready", ready: true });
      expect(dispatch.invocation).toMatchObject({
        status: "succeeded",
        parentInvocationId: "invoke_parent_local_runtime",
        rootInvocationId: "invoke_root_local_runtime",
        childInvocationRefs: ["invoke_child_local_runtime_a", "invoke_child_local_runtime_b"],
        output: "handled prove concrete package dispatch",
        artifactRefs: [expect.stringContaining(":custom")]
      });
      expect(poll.invocation).toMatchObject({
        status: "succeeded",
        parentInvocationId: "invoke_parent_local_runtime",
        rootInvocationId: "invoke_root_local_runtime",
        childInvocationRefs: ["invoke_child_local_runtime_a", "invoke_child_local_runtime_b"],
        traceRefs: [expect.stringContaining(":custom")]
      });
      expect(JSON.stringify(poll.invocation)).not.toContain("actual-secret-value");
    } finally {
      await provider.close();
    }
  });

  it("keeps concurrent id-less invocations distinct", async () => {
    const provider = await startOmegaLocalWorkflowRuntimeProvider({ id: "local_workflow_runtime" });
    try {
      const responses = await Promise.all(
        Array.from({ length: 128 }, () => fetch(provider.url, {
          method: "POST",
          headers: { ...provider.headers, "content-type": "application/json" },
          body: JSON.stringify({
            protocol: "omega-runtime-adapter-bridge/v0",
            adapterId: "local_workflow_runtime",
            invocation: { operation: "workflow_run", objective: "concurrent id test" }
          }),
          signal: AbortSignal.timeout(10_000)
        }))
      );
      const records = await Promise.all(responses.map((response) => response.json() as Promise<{ id?: string }>));
      expect(responses.every((response) => response.status === 200)).toBe(true);
      expect(records.every((record) => typeof record.id === "string")).toBe(true);
      expect(new Set(records.map((record) => record.id)).size).toBe(records.length);
    } finally {
      await provider.close();
    }
  }, 30_000);

  it("runs a package-level registry smoke that validates the portable runtime-adapter document", async () => {
    const result = await runOmegaLocalWorkflowRuntimeSmoke({
      id: "local_workflow_runtime"
    });

    expect(result.registryPayloadValidated).toBe(true);
    expect(result.readiness).toMatchObject({
      adapterId: "local_workflow_runtime",
      status: "ready",
      ready: true
    });
    expect(result.invocation).toMatchObject({
      adapterId: "local_workflow_runtime",
      operation: "workflow_run",
      status: "succeeded"
    });
    expect(result.poll).toMatchObject({
      status: "succeeded"
    });
  });

  it("packages local provider admission as release evidence and proof receipt", async () => {
    const kit = await runOmegaLocalWorkflowRuntimeProviderKit({
      id: "local_workflow_runtime_kit",
      input: "admit local workflow runtime",
      releaseEvidence: {
        metadata: { releaseLane: "workflow-local-provider-ci" }
      },
      proofReceipt: {
        surface: "workflow-local-provider-kit"
      },
      forbiddenSubstrings: ["actual-secret-value"]
    });

    expect(kit).toMatchObject({
      protocol: "omega-workflow-runtime-provider-conformance-kit/v0",
      adapterId: "local_workflow_runtime_kit",
      providerId: "workflow-local-provider",
      status: "passed",
      ready: true,
      releaseEvidence: expect.objectContaining({
        kind: "workflow_runtime_provider_conformance",
        status: "passed",
        passed: true,
        metadata: expect.objectContaining({
          package: "@omega/workflow-local-provider",
          adapterFamily: "workflow-local-provider",
          releaseLane: "workflow-local-provider-ci",
          registryPayloadValidated: true,
          invocationRecords: 2,
          invocationStatus: "succeeded",
          pollStatus: "succeeded"
        })
      }),
      proofReceipt: expect.objectContaining({
        protocol: "omega-evidence-proof/v0",
        surface: "workflow-local-provider-kit",
        subject: expect.objectContaining({
          kind: "workflow_runtime_provider_conformance",
          id: "local_workflow_runtime_kit"
        })
      }),
      summary: expect.objectContaining({
        ready: true,
        registryPayloadValidated: true,
        invocationRecords: 2,
        noSecretGate: "passed"
      })
    });
    expect(JSON.stringify(kit)).not.toContain("actual-secret-value");
  });

  it("answers 500 failed when the handler throws, and keeps serving", async () => {
    let calls = 0;
    const provider = await startOmegaLocalWorkflowRuntimeProvider({
      id: "local_workflow_runtime",
      handler(request) {
        calls += 1;
        if (calls === 1) throw new Error("handler exploded");
        return { status: "succeeded", output: `handled ${request.objective}` };
      }
    });
    try {
      const invoke = (id: string) => fetch(provider.url, {
        method: "POST",
        headers: { ...provider.headers, "content-type": "application/json" },
        body: JSON.stringify({
          protocol: "omega-runtime-adapter-bridge/v0",
          adapterId: "local_workflow_runtime",
          invocation: { id, operation: "workflow_run", objective: "throwing handler" }
        }),
        signal: AbortSignal.timeout(3_000)
      });
      const failed = await invoke("inv_throw");
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({ id: "inv_throw", status: "failed", output: expect.stringContaining("handler exploded") });

      const polled = await fetch(provider.statusUrl.replace("{invocationId}", "inv_throw"), { headers: provider.headers, signal: AbortSignal.timeout(3_000) });
      expect(await polled.json()).toMatchObject({ id: "inv_throw", status: "failed" });

      const next = await invoke("inv_ok");
      expect(next.status).toBe(200);
      expect(await next.json()).toMatchObject({ status: "succeeded", output: "handled throwing handler" });
    } finally {
      await provider.close();
    }
  });

  it("serves the configured manifest on GET /manifest", async () => {
    const provider = await startOmegaLocalWorkflowRuntimeProvider({
      id: "local_workflow_runtime",
      name: "Invoice workflows",
      version: "2.3.4",
      tags: ["billing"]
    });
    try {
      const response = await fetch(provider.manifestUrl, { signal: AbortSignal.timeout(3_000) });
      const manifest = await response.json() as Record<string, unknown>;
      expect(manifest).toMatchObject({
        id: "local_workflow_runtime",
        name: "Invoice workflows",
        version: "2.3.4",
        endpoint: provider.url
      });
      expect(manifest.tags).toEqual(expect.arrayContaining(["billing"]));
      expect(manifest).toEqual(JSON.parse(JSON.stringify(provider.manifest)));
    } finally {
      await provider.close();
    }
  });
});
