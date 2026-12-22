import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createAgentEndpointFromRuntimeAdapter,
  createAgentMessagesFromRuntimeAdapterInvocation,
  createDeploymentAdapterReadinessFromRuntimeAdapter,
  dispatchOmegaRuntimeAdapterBridge,
  createInteractionTraceFromRuntimeAdapterInvocation,
  createOmegaRuntimeAdapterManifest,
  createOmegaRuntimeAdapterInvocationStatusUpdate,
  createOmegaRuntimeAdapterLifecycle,
  createOmegaRuntimeAdapterReadiness,
  createCallbackOmegaSecretProvider,
  createStaticOmegaSecretProvider,
  FileOmegaRuntimeAdapterRegistry,
  omegaRuntimeAdapterInvocationRecordToJson,
  omegaRuntimeAdapterLifecycleRecordToJson,
  omegaRuntimeAdapterReadinessToJson,
  pollOmegaRuntimeAdapterInvocationStatus,
  runtimeAdapterToConnectorDefinition,
  validateOmegaRuntimeAdapterDocument,
  type AgentDeploymentTarget
} from "./index.js";

describe("Omega runtime adapter bridge", () => {
  it("normalizes external runtime manifests into Omega endpoints and connector definitions", () => {
    const manifest = createOmegaRuntimeAdapterManifest({
      id: "external_builder_runtime",
      name: "External Builder Runtime",
      kind: "hybrid_runtime",
      runtimeProtocols: ["a2a", "mcp", "ag_ui"],
      capabilities: ["agent_run", "workflow_run", "tool_call", "streaming", "multimodal_input", "multimodal_output", "trace_export", "eval_export", "secret_binding"],
      requiredCredentialRefs: ["credential:external-runtime"],
      requiredSecretRefs: ["secret:external-runtime-api-key"],
      policyRefs: ["policy:runtime-bridge"],
      tags: ["builder"]
    });

    const endpoint = createAgentEndpointFromRuntimeAdapter(manifest, {
      trustDomain: "workspace-runtime",
      metadata: { reviewMode: "evidence-gated" }
    });
    const connector = runtimeAdapterToConnectorDefinition(manifest);

    expect(manifest).toMatchObject({
      protocol: "omega-runtime-adapter-bridge/v0",
      id: "external_builder_runtime",
      runtimeProtocols: ["a2a", "mcp", "ag_ui"],
      modalities: expect.arrayContaining(["text", "image", "audio", "video", "file", "event"])
    });
    expect(endpoint).toMatchObject({
      id: "runtime:external_builder_runtime",
      kind: "remote_agent",
      agentId: "external_builder_runtime",
      trustDomain: "workspace-runtime",
      transports: ["a2a", "mcp", "ag_ui"],
      metadata: expect.objectContaining({
        protocol: "omega-runtime-adapter-bridge/v0",
        adapterKind: "hybrid_runtime",
        reviewMode: "evidence-gated"
      })
    });
    expect(connector).toMatchObject({
      id: "automation.runtime.external_builder_runtime",
      kind: "automation",
      category: "runtime-bridge",
      sources: expect.arrayContaining(["runtime-adapter-reference", "verification-reference", "omega"]),
      // No runtime_bridge_* executor ships, so without your own tools the bridge is a planned declaration.
      status: "planned",
      plannedTools: expect.arrayContaining(["runtime_bridge_invoke", "runtime_bridge_trace"]),
      skills: expect.arrayContaining(["adapter-bridge-governance", "protocol-normalization"])
    });
    expect(connector.tools).toBeUndefined();
    // Tools you pass are tools you register, so the connector is available with them.
    expect(runtimeAdapterToConnectorDefinition(manifest, { tools: ["my_bridge_call"] })).toMatchObject({
      status: "available",
      tools: ["my_bridge_call"]
    });
  });

  it("blocks readiness when required runtime capabilities, protocols, credentials, secrets, or rollback proof are missing", () => {
    const manifest = createOmegaRuntimeAdapterManifest({
      id: "thin_runtime",
      kind: "agent_runtime",
      runtimeProtocols: ["custom"],
      capabilities: ["agent_run"],
      requiredCredentialRefs: ["credential:thin-runtime"],
      requiredSecretRefs: ["secret:thin-runtime-token"]
    });

    const readiness = createOmegaRuntimeAdapterReadiness(manifest, {
      checkedAt: "2026-05-31T00:00:00.000Z",
      requiredCapabilities: ["agent_run", "workflow_run", "trace_export", "rollback"],
      requiredProtocols: ["a2a", "mcp"],
      requiredEvidenceRefs: ["trace:smoke", "eval:smoke"],
      resolvedCredentialRefs: [],
      resolvedSecretRefs: [],
      resolvedEvidenceRefs: ["trace:smoke"]
    });

    expect(readiness).toMatchObject({
      status: "blocked",
      ready: false,
      missingCapabilities: ["workflow_run", "trace_export", "rollback"],
      missingProtocols: ["a2a", "mcp"],
      missingCredentialRefs: ["credential:thin-runtime"],
      missingSecretRefs: ["secret:thin-runtime-token"],
      missingEvidenceRefs: ["eval:smoke"]
    });
    expect(readiness.findings.map((finding) => finding.kind)).toEqual(expect.arrayContaining([
      "missing_capability",
      "missing_protocol",
      "missing_credential",
      "missing_secret",
      "missing_evidence",
      "missing_rollback"
    ]));
    expect(JSON.stringify(omegaRuntimeAdapterReadinessToJson(readiness))).not.toContain("actual-secret-value");
  });

  it("maps runtime invocations into Omega task, message, and interaction trace evidence", () => {
    const local = { id: "omega:operator", kind: "agent" as const, agentId: "operator", name: "Operator" };
    const remote = createAgentEndpointFromRuntimeAdapter(createOmegaRuntimeAdapterManifest({
      id: "runtime_peer",
      kind: "workflow_runtime",
      runtimeProtocols: ["a2a", "mcp"],
      capabilities: ["agent_run", "workflow_run", "workflow_resume", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding"]
    }));
    const invocation = {
      id: "invoke_1",
      adapterId: "runtime_peer",
      operation: "workflow_run" as const,
      objective: "Run the reviewed workflow and return trace evidence.",
      status: "succeeded" as const,
      conversationId: "conv_1",
      input: "start workflow",
      output: "workflow finished",
      traceRefs: ["trace_1"],
      artifactRefs: ["artifact_1"],
      startedAt: "2026-05-31T00:00:00.000Z",
      completedAt: "2026-05-31T00:00:03.000Z"
    };

    const messages = createAgentMessagesFromRuntimeAdapterInvocation(invocation, { local, remote, traceId: "trace_omega" });
    const trace = createInteractionTraceFromRuntimeAdapterInvocation(invocation, { local, remote, traceId: "trace_omega" });

    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ intent: "delegation", content: "start workflow", traceRefs: ["trace_1", "trace_omega"] });
    expect(messages[1]).toMatchObject({ intent: "response", content: "workflow finished", artifactRefs: ["artifact_1"] });
    expect(trace).toMatchObject({
      id: "trace_omega",
      conversationId: "conv_1",
      taskId: "invoke_1",
      endedAt: "2026-05-31T00:00:03.000Z",
      metadata: expect.objectContaining({
        protocol: "omega-runtime-adapter-bridge/v0",
        adapterId: "runtime_peer",
        operation: "workflow_run"
      })
    });
    expect(trace.events.map((event) => event.kind)).toEqual([
      "agent.task.delegated",
      "agent.message.sent",
      "agent.message.sent",
      "agent.task.completed"
    ]);
  });

  it("projects runtime bridge readiness into deployment adapter readiness", () => {
    const target: AgentDeploymentTarget = {
      id: "prod-runtime",
      kind: "custom",
      status: "planned",
      adapter: "runtime_peer"
    };
    const manifest = createOmegaRuntimeAdapterManifest({
      id: "runtime_peer",
      kind: "workflow_runtime",
      runtimeProtocols: ["a2a", "mcp"],
      capabilities: ["agent_run", "workflow_run", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding", "rollback"],
      requiredCredentialRefs: ["credential:runtime-peer"],
      requiredSecretRefs: ["secret:runtime-peer-token"]
    });
    const readiness = createOmegaRuntimeAdapterReadiness(manifest, {
      checkedAt: "2026-05-31T00:00:00.000Z",
      resolvedCredentialRefs: ["credential:runtime-peer"],
      resolvedSecretRefs: ["secret:runtime-peer-token"],
      rollbackRef: "rollback:runtime-peer"
    });
    const deploymentReadiness = createDeploymentAdapterReadinessFromRuntimeAdapter(target, manifest, readiness);

    expect(deploymentReadiness).toMatchObject({
      adapter: "runtime_peer",
      status: "ready",
      ready: true,
      requiredCapabilities: expect.arrayContaining(["workflow_invocation", "logs", "online_eval", "secrets"]),
      observedCapabilities: expect.arrayContaining(["workflow_invocation", "logs", "online_eval", "secrets", "rollback"]),
      metadata: {
        runtimeAdapterBridge: expect.objectContaining({
          protocol: "omega-runtime-adapter-bridge/v0",
          ready: true
        })
      }
    });
  });

  it("persists runtime adapter manifests and readiness records without secret values", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-registry-"));
    const registryPath = path.join(tmp, "runtime-adapters.json");
    try {
      const manifest = createOmegaRuntimeAdapterManifest({
        id: "runtime_peer",
        kind: "workflow_runtime",
        runtimeProtocols: ["a2a", "mcp"],
        capabilities: ["agent_run", "workflow_run", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding"],
        requiredCredentialRefs: ["credential:runtime-peer"],
        requiredSecretRefs: ["secret:runtime-peer-token"],
        metadata: {
          operatorToken: "actual-secret-value",
          apiKeyRef: "secret:runtime-peer-token",
          nested: {
            password: "nested-secret-value"
          }
        }
      });
      const ready = createOmegaRuntimeAdapterReadiness(manifest, {
        checkedAt: "2026-05-31T00:00:00.000Z",
        resolvedCredentialRefs: ["credential:runtime-peer"],
        resolvedSecretRefs: ["secret:runtime-peer-token"],
        metadata: {
          secretProbe: "actual-secret-value"
        }
      });
      const blocked = createOmegaRuntimeAdapterReadiness(manifest, {
        checkedAt: "2026-05-31T00:01:00.000Z",
        requiredCapabilities: ["workflow_run", "rollback"],
        resolvedCredentialRefs: ["credential:runtime-peer"],
        resolvedSecretRefs: ["secret:runtime-peer-token"]
      });
      const store = new FileOmegaRuntimeAdapterRegistry(registryPath);

      const manifestRecord = await store.saveManifest({
        manifest,
        source: "operator",
        tags: ["team-runtime"],
        createdAt: "2026-05-31T00:00:01.000Z"
      });
      const readyRecord = await store.saveReadiness({
        readiness: ready,
        source: "operator",
        tags: ["smoke"],
        createdAt: "2026-05-31T00:00:02.000Z",
        metadata: { credentialValue: "actual-secret-value" }
      });
      await store.saveReadiness({ readiness: blocked, source: "operator", createdAt: "2026-05-31T00:01:02.000Z" });

      expect(await store.getManifest("runtime_peer")).toMatchObject({
        id: manifestRecord.id,
        adapterId: "runtime_peer",
        adapterKind: "workflow_runtime",
        source: "operator"
      });
      expect(await store.getReadiness(readyRecord.id)).toMatchObject({
        adapterId: "runtime_peer",
        status: "ready",
        ready: true
      });

      const reloaded = new FileOmegaRuntimeAdapterRegistry(registryPath);
      expect(await reloaded.listManifests({ capability: "workflow_run", runtimeProtocol: "a2a", tag: "team-runtime" })).toHaveLength(1);
      expect(await reloaded.listReadiness({ adapterId: "runtime_peer", status: "ready" })).toHaveLength(1);
      expect(await reloaded.listReadiness({ adapterId: "runtime_peer", ready: false })).toHaveLength(1);
      expect(await reloaded.latestReadiness("runtime_peer")).toMatchObject({
        status: "blocked",
        readiness: {
          missingCapabilities: ["rollback"]
        }
      });

      const payload = await readFile(registryPath, "utf8");
      expect(payload).toContain("\"version\": 1");
      expect(payload).toContain("secret:runtime-peer-token");
      expect(payload).toContain("[redacted]");
      expect(payload).not.toContain("actual-secret-value");
      expect(payload).not.toContain("nested-secret-value");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("persists append-only runtime adapter lifecycle review records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-lifecycle-"));
    const registryPath = path.join(tmp, "runtime-adapters.json");
    try {
      const store = new FileOmegaRuntimeAdapterRegistry(registryPath);
      await store.saveManifest({
        manifest: createOmegaRuntimeAdapterManifest({
          id: "runtime_peer",
          kind: "workflow_runtime",
          runtimeProtocols: ["a2a"],
          capabilities: ["workflow_run", "trace_export", "rollback"]
        }),
        source: "operator"
      });
      const proposed = createOmegaRuntimeAdapterLifecycle({
        adapterId: "runtime_peer",
        status: "proposed",
        reviewedAt: "2026-05-31T00:00:00.000Z",
        reviewerId: "runtime-reviewer",
        reason: "Initial adapter intake.",
        evidenceRefs: ["evidence:intake"],
        metadata: { apiToken: "lifecycle-secret-value" }
      });
      const promoted = createOmegaRuntimeAdapterLifecycle({
        adapterId: "runtime_peer",
        status: "promoted",
        reviewedAt: "2026-05-31T00:10:00.000Z",
        reviewerId: "runtime-reviewer",
        readinessRef: "runtime_adapter_runtime_peer_ready",
        invocationRefs: ["invoke:smoke"],
        evidenceRefs: ["trace:smoke", "eval:smoke"],
        policyRefs: ["policy:runtime-adapter-promotion"],
        rollbackRef: "rollback:runtime-peer",
        metadata: { credentialValue: "lifecycle-secret-value" }
      });
      const retired = createOmegaRuntimeAdapterLifecycle({
        adapterId: "runtime_peer",
        status: "retired",
        reviewedAt: "2026-05-31T00:20:00.000Z",
        reviewerId: "runtime-reviewer",
        reason: "Superseded by a newer adapter package.",
        rollbackRef: "rollback:runtime-peer"
      });

      const proposedRecord = await store.saveLifecycle({
        lifecycle: proposed,
        source: "operator",
        tags: ["intake"],
        metadata: { token: "lifecycle-secret-value" }
      });
      const promotedRecord = await store.saveLifecycle({ lifecycle: promoted, source: "operator", tags: ["promotion"] });
      const retiredRecord = await store.saveLifecycle({ lifecycle: retired, source: "operator", tags: ["retirement"] });

      expect(proposedRecord).toMatchObject({
        adapterId: "runtime_peer",
        status: "proposed",
        lifecycle: {
          evidenceRefs: ["evidence:intake"],
          metadata: {
            apiToken: "[redacted]"
          }
        },
        metadata: {
          token: "[redacted]"
        }
      });
      expect(omegaRuntimeAdapterLifecycleRecordToJson(promotedRecord)).toMatchObject({
        adapterId: "runtime_peer",
        status: "promoted",
        lifecycle: {
          readinessRef: "runtime_adapter_runtime_peer_ready",
          invocationRefs: ["invoke:smoke"],
          rollbackRef: "rollback:runtime-peer",
          metadata: {
            credentialValue: "[redacted]"
          }
        }
      });

      const reloaded = new FileOmegaRuntimeAdapterRegistry(registryPath);
      expect(await reloaded.listLifecycle({ adapterId: "runtime_peer" })).toHaveLength(3);
      expect(await reloaded.listLifecycle({ adapterId: "runtime_peer", status: "promoted", tag: "promotion" })).toHaveLength(1);
      expect(await reloaded.latestLifecycle("runtime_peer")).toMatchObject({
        id: retiredRecord.id,
        status: "retired"
      });

      const payload = await readFile(registryPath, "utf8");
      expect(payload).toContain("\"lifecycle\"");
      expect(payload).toContain(promotedRecord.id);
      expect(payload).not.toContain("lifecycle-secret-value");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("dispatches runtime adapter invocations and persists redacted invocation records", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-invocation-"));
    const registryPath = path.join(tmp, "runtime-adapters.json");
    try {
      const manifest = createOmegaRuntimeAdapterManifest({
        id: "runtime_peer",
        kind: "workflow_runtime",
        endpoint: "https://runtime.example.invalid/invoke",
        runtimeProtocols: ["a2a", "mcp"],
        capabilities: ["agent_run", "workflow_run", "tool_call", "checkpoint", "trace_export", "eval_export", "secret_binding"]
      });
      const dispatch = await dispatchOmegaRuntimeAdapterBridge(manifest, {
        id: "invoke_runtime_peer_1",
        operation: "workflow_run",
        objective: "Run the governed workflow and return trace evidence.",
        parentInvocationId: "invoke_parent_runtime_peer",
        rootInvocationId: "invoke_root_runtime_peer",
        childInvocationRefs: ["invoke_child_runtime_peer_a"],
        input: "start",
        expectedEvidence: ["trace:runtime-peer"],
        metadata: {
          apiToken: "actual-secret-value",
          credentialRef: "credential:runtime-peer"
        }
      }, {
        now: () => "2026-05-31T00:00:00.000Z",
        fetch: async (_url, init) => {
          const request = JSON.parse(String(init?.body)) as {
            readonly protocol: string;
            readonly invocation: {
              readonly objective: string;
              readonly parentInvocationId?: string;
              readonly rootInvocationId?: string;
              readonly childInvocationRefs?: readonly string[];
            };
          };
          expect(request.protocol).toBe("omega-runtime-adapter-bridge/v0");
          expect(request.invocation.objective).toContain("governed workflow");
          expect(request.invocation.parentInvocationId).toBe("invoke_parent_runtime_peer");
          expect(request.invocation.rootInvocationId).toBe("invoke_root_runtime_peer");
          expect(request.invocation.childInvocationRefs).toEqual(["invoke_child_runtime_peer_a"]);
          return new Response(JSON.stringify({
            status: "succeeded",
            output: "workflow complete",
            traceRefs: ["trace:runtime-peer"],
            artifactRefs: ["artifact:runtime-peer"],
            childInvocationRefs: ["invoke_child_runtime_peer_b"],
            metadata: {
              apiToken: "actual-secret-value",
              receiptRef: "receipt:runtime-peer"
            }
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
      });

      expect(dispatch.invocation).toMatchObject({
        id: "invoke_runtime_peer_1",
        adapterId: "runtime_peer",
        operation: "workflow_run",
        status: "succeeded",
        parentInvocationId: "invoke_parent_runtime_peer",
        rootInvocationId: "invoke_root_runtime_peer",
        childInvocationRefs: ["invoke_child_runtime_peer_a", "invoke_child_runtime_peer_b"],
        output: "workflow complete",
        traceRefs: ["trace:runtime-peer"],
        artifactRefs: ["artifact:runtime-peer"],
        metadata: expect.objectContaining({
          apiToken: "actual-secret-value",
          responseMetadata: expect.objectContaining({
            apiToken: "actual-secret-value",
            receiptRef: "receipt:runtime-peer"
          })
        })
      });
      expect(dispatch.request).toMatchObject({
        invocation: {
          metadata: {
            apiToken: "[redacted]",
            credentialRef: "credential:runtime-peer"
          }
        }
      });
      expect(dispatch.response).toMatchObject({
        body: {
          metadata: {
            apiToken: "[redacted]",
            receiptRef: "receipt:runtime-peer"
          }
        }
      });

      const store = new FileOmegaRuntimeAdapterRegistry(registryPath);
      const record = await store.saveInvocation({
        invocation: dispatch.invocation,
        source: "core-test",
        tags: ["dispatch"],
        metadata: { credentialValue: "actual-secret-value" }
      });
      const updatedInvocation = createOmegaRuntimeAdapterInvocationStatusUpdate(record.invocation, {
        status: "succeeded",
        output: "workflow final result",
        childInvocationRefs: ["invoke_child_runtime_peer_c"],
        traceRefs: ["trace:runtime-peer-final"],
        artifactRefs: ["artifact:runtime-peer-final"],
        updatedAt: "2026-05-31T00:00:05.000Z",
        metadata: {
          apiToken: "updated-secret-value",
          updateReceiptRef: "receipt:runtime-peer-final"
        }
      });
      const updated = await store.saveInvocation({
        invocation: updatedInvocation,
        source: "core-test",
        createdAt: "2026-05-31T00:00:05.000Z",
        tags: ["dispatch", "status-update"]
      });

      expect(updated.id).not.toBe(record.id);
      expect(await store.getInvocation(dispatch.invocation.id)).toMatchObject({
        id: updated.id,
        status: "succeeded",
        invocation: {
          output: "workflow final result",
          parentInvocationId: "invoke_parent_runtime_peer",
          rootInvocationId: "invoke_root_runtime_peer",
          childInvocationRefs: ["invoke_child_runtime_peer_a", "invoke_child_runtime_peer_b", "invoke_child_runtime_peer_c"],
          traceRefs: ["trace:runtime-peer", "trace:runtime-peer-final"],
          artifactRefs: ["artifact:runtime-peer", "artifact:runtime-peer-final"]
        }
      });
      expect(omegaRuntimeAdapterInvocationRecordToJson(record)).toMatchObject({
        adapterId: "runtime_peer",
        operation: "workflow_run",
        status: "succeeded",
        invocation: {
          metadata: expect.objectContaining({
            apiToken: "[redacted]",
            credentialRef: "credential:runtime-peer",
            responseMetadata: expect.objectContaining({
              apiToken: "[redacted]",
              receiptRef: "receipt:runtime-peer"
            })
          })
        },
        metadata: {
          credentialValue: "[redacted]"
        }
      });
      expect(omegaRuntimeAdapterInvocationRecordToJson(updated)).toMatchObject({
        status: "succeeded",
        invocation: {
          metadata: expect.objectContaining({
            apiToken: "[redacted]",
            updateReceiptRef: "receipt:runtime-peer-final",
            statusUpdate: expect.objectContaining({
              previousStatus: "succeeded",
              status: "succeeded",
              updatedAt: "2026-05-31T00:00:05.000Z"
            })
          })
        }
      });
      expect(await store.latestInvocation("runtime_peer")).toMatchObject({ id: updated.id, status: "succeeded" });
      expect(await store.listInvocations({ adapterId: "runtime_peer", operation: "workflow_run", tag: "dispatch" })).toHaveLength(2);
      expect(await store.listInvocations({ invocationId: dispatch.invocation.id })).toHaveLength(2);
      expect(await store.listInvocations({ parentInvocationId: "invoke_parent_runtime_peer" })).toHaveLength(2);
      expect(await store.listInvocations({ rootInvocationId: "invoke_root_runtime_peer" })).toHaveLength(2);
      expect(await store.listInvocations({ childInvocationRef: "invoke_child_runtime_peer_c" })).toHaveLength(1);
      expect(validateOmegaRuntimeAdapterDocument(omegaRuntimeAdapterInvocationRecordToJson(updated)).ok).toBe(true);
      expect(await readFile(registryPath, "utf8")).not.toContain("actual-secret-value");
      expect(await readFile(registryPath, "utf8")).not.toContain("updated-secret-value");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("resolves runtime adapter credentials into outbound headers without persisting secret values", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-credentials-"));
    const registryPath = path.join(tmp, "runtime-adapters.json");
    try {
      const manifest = createOmegaRuntimeAdapterManifest({
        id: "credentialed_runtime_peer",
        kind: "workflow_runtime",
        endpoint: "https://runtime.example.invalid/invoke",
        statusEndpoint: "https://runtime.example.invalid/status/{invocationId}",
        runtimeProtocols: ["a2a"],
        capabilities: ["workflow_run", "trace_export", "secret_binding"],
        credentialBindings: [{
          ref: "credential:runtime-peer",
          kind: "bearer",
          secretRef: { name: "RUNTIME_PEER_TOKEN" },
          metadata: { team: "billing", token: "runtime-secret-value" }
        }]
      });
      const credentialProvider = createStaticOmegaSecretProvider({
        values: { RUNTIME_PEER_TOKEN: "runtime-secret-value" }
      });
      const dispatch = await dispatchOmegaRuntimeAdapterBridge(manifest, {
        id: "invoke_credentialed_runtime_peer_1",
        operation: "workflow_run",
        objective: "Run with resolved runtime credentials.",
        input: "start"
      }, {
        credentialProvider,
        now: () => "2026-05-31T02:00:00.000Z",
        fetch: async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          expect(headers.authorization).toBe("Bearer runtime-secret-value");
          const request = JSON.parse(String(init?.body)) as {
            readonly credentials: readonly { readonly status: string; readonly headerName: string }[];
          };
          expect(request.credentials[0]).toMatchObject({
            status: "resolved",
            headerName: "authorization"
          });
          expect(JSON.stringify(request)).not.toContain("runtime-secret-value");
          return new Response(JSON.stringify({
            status: "accepted",
            output: "accepted",
            traceRefs: ["trace:credentialed-runtime"]
          }), { status: 202, headers: { "content-type": "application/json" } });
        }
      });

      expect(dispatch.invocation).toMatchObject({
        status: "accepted",
        metadata: {
          credentialResolution: [expect.objectContaining({
            ref: "credential:runtime-peer",
            status: "resolved",
            headerName: "authorization",
            secretResolution: expect.objectContaining({
              providerId: "static",
              providerKind: "static",
              name: "RUNTIME_PEER_TOKEN",
              status: "resolved"
            })
          })]
        }
      });
      expect(JSON.stringify(dispatch)).not.toContain("runtime-secret-value");
      // The kept request holds the whole evidence: its fields describe a credential, they are not values below a secret name.
      expect(dispatch.request.credentials).toEqual(dispatch.invocation.metadata?.credentialResolution);
      expect(dispatch.request.credentials).toEqual([expect.objectContaining({
        id: expect.stringContaining("runtime_credential"),
        kind: "bearer",
        secretRef: { name: "RUNTIME_PEER_TOKEN" },
        headerName: "authorization",
        resolvedAt: "2026-05-31T02:00:00.000Z",
        summary: expect.stringContaining("credential:runtime-peer"),
        metadata: { team: "billing", token: "[redacted]" }
      })]);

      const poll = await pollOmegaRuntimeAdapterInvocationStatus(manifest, dispatch.invocation, {
        credentialProvider,
        now: () => "2026-05-31T02:00:05.000Z",
        fetch: async (_url, init) => {
          const headers = init?.headers as Record<string, string>;
          expect(headers.authorization).toBe("Bearer runtime-secret-value");
          return new Response(JSON.stringify({
            status: "succeeded",
            output: "complete",
            traceRefs: ["trace:credentialed-runtime-complete"]
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
      });
      expect(poll.invocation).toMatchObject({
        status: "succeeded",
        metadata: {
          credentialResolution: [expect.objectContaining({
            ref: "credential:runtime-peer",
            status: "resolved",
            headerName: "authorization"
          })]
        }
      });
      expect(JSON.stringify(poll)).not.toContain("runtime-secret-value");
      expect(poll.request.credentials).toEqual(poll.invocation.metadata?.credentialResolution);

      const store = new FileOmegaRuntimeAdapterRegistry(registryPath);
      await store.saveManifest({ manifest, source: "core-test" });
      await store.saveInvocation({ invocation: poll.invocation, source: "core-test", tags: ["credentialed"] });
      const payload = await readFile(registryPath, "utf8");
      expect(payload).toContain("credential:runtime-peer");
      expect(payload).toContain("RUNTIME_PEER_TOKEN");
      expect(payload).not.toContain("runtime-secret-value");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed for unresolved required credentials without leaking provider details", async () => {
    const manifest = createOmegaRuntimeAdapterManifest({
      id: "required_credential_runtime_peer",
      kind: "workflow_runtime",
      endpoint: "https://runtime.example.invalid/invoke",
      statusEndpoint: "https://runtime.example.invalid/status/{invocationId}",
      runtimeProtocols: ["a2a"],
      capabilities: ["workflow_run", "trace_export", "secret_binding"],
      credentialBindings: [{
        ref: "credential:required-runtime-peer",
        kind: "bearer",
        required: true,
        secretRef: { name: "REQUIRED_RUNTIME_PEER_TOKEN" }
      }]
    });
    let resolvedOutboundRequests = 0;
    const resolved = await dispatchOmegaRuntimeAdapterBridge(manifest, {
      id: "resolved_required_credential",
      operation: "workflow_run",
      objective: "Exercise resolved required credential injection."
    }, {
      credentialProvider: createCallbackOmegaSecretProvider({
        id: "credential-provider",
        resolve: () => ({ value: "resolved-runtime-secret-value", status: "resolved" })
      }),
      fetch: async (_url, init) => {
        resolvedOutboundRequests += 1;
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer resolved-runtime-secret-value");
        return new Response(JSON.stringify({ status: "accepted" }), { status: 202 });
      },
      now: () => "2026-05-31T02:00:00.000Z"
    });
    expect(resolvedOutboundRequests).toBe(1);
    expect(resolved.invocation.status).toBe("accepted");
    expect(JSON.stringify(resolved)).not.toContain("resolved-runtime-secret-value");

    const cases = [
      { name: "missing", credentialStatus: "missing", secretStatus: "missing" },
      { name: "expired", credentialStatus: "invalid", secretStatus: "resolved" },
      { name: "denied", credentialStatus: "invalid", secretStatus: "denied" }
    ] as const;

    for (const scenario of cases) {
      const credentialProvider = createCallbackOmegaSecretProvider({
        id: "credential-provider",
        resolve: () => {
          if (scenario.name === "missing") {
            return { status: "missing", summary: "provider-private-missing-detail" };
          }
          if (scenario.name === "expired") {
            return {
              value: "expired-runtime-secret-value",
              status: "resolved",
              expiresAt: "2026-05-30T02:00:00.000Z",
              summary: "provider-private-expiry-detail",
              metadata: { diagnostic: "provider-private-expiry-metadata" }
            };
          }
          return {
            status: "denied",
            summary: "provider-private-denial-detail",
            metadata: { diagnostic: "provider-private-denial-metadata" }
          };
        }
      });
      let outboundRequests = 0;
      const fetch = async () => {
        outboundRequests += 1;
        return new Response(JSON.stringify({ status: "accepted" }), { status: 202 });
      };
      const dispatch = await dispatchOmegaRuntimeAdapterBridge(manifest, {
        id: `required_credential_${scenario.name}`,
        operation: "workflow_run",
        objective: "Exercise required credential safety."
      }, {
        credentialProvider,
        fetch,
        now: () => "2026-05-31T02:00:00.000Z"
      });

      expect(outboundRequests).toBe(0);
      expect(dispatch.invocation).toMatchObject({
        status: "failed",
        metadata: {
          dispatch: {
            blocked: true,
            reason: "required_credential_unresolved"
          },
          credentialResolution: [expect.objectContaining({
            status: scenario.credentialStatus,
            secretResolution: expect.objectContaining({
              status: scenario.secretStatus
            })
          })]
        }
      });
      expect(JSON.stringify(dispatch)).not.toContain("provider-private");
      expect(JSON.stringify(dispatch)).not.toContain("expired-runtime-secret-value");

      const poll = await pollOmegaRuntimeAdapterInvocationStatus(manifest, dispatch.invocation, {
        credentialProvider,
        fetch,
        now: () => "2026-05-31T02:00:00.000Z"
      });
      expect(outboundRequests).toBe(0);
      // A blocked poll never reached the runtime: the invocation comes back unchanged, marked blocked.
      expect(poll.blocked).toBe(true);
      expect(poll.invocation).toEqual(dispatch.invocation);
      expect(poll.response).toMatchObject({ ok: false, blocked: true, reason: "required_credential_unresolved" });
      expect(JSON.stringify(poll)).not.toContain("provider-private");
      expect(JSON.stringify(poll)).not.toContain("expired-runtime-secret-value");
    }
  });

  it("keeps long-running invocation status history append-only without terminal completion drift", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-status-history-"));
    const registryPath = path.join(tmp, "runtime-adapters.json");
    try {
      const manifest = createOmegaRuntimeAdapterManifest({
        id: "async_runtime_peer",
        kind: "workflow_runtime",
        endpoint: "https://runtime.example.invalid/invoke",
        statusEndpoint: "https://runtime.example.invalid/status/{invocationId}",
        runtimeProtocols: ["a2a"],
        capabilities: ["workflow_run", "trace_export"]
      });
      const dispatch = await dispatchOmegaRuntimeAdapterBridge(manifest, {
        id: "invoke_async_runtime_peer_1",
        operation: "workflow_run",
        objective: "Start asynchronous workflow.",
        metadata: {
          apiToken: "actual-secret-value"
        }
      }, {
        now: () => "2026-05-31T01:00:00.000Z",
        fetch: async () => new Response(JSON.stringify({
          status: "accepted",
          output: "accepted",
          traceRefs: ["trace:accepted"],
          metadata: {
            apiToken: "actual-secret-value"
          }
        }), { status: 202, headers: { "content-type": "application/json" } })
      });

      expect(dispatch.invocation).toMatchObject({
        status: "accepted"
      });
      expect(dispatch.invocation.completedAt).toBeUndefined();
      expect(dispatch.response).toMatchObject({
        body: {
          metadata: {
            apiToken: "[redacted]"
          }
        }
      });

      const store = new FileOmegaRuntimeAdapterRegistry(registryPath);
      const accepted = await store.saveInvocation({
        invocation: dispatch.invocation,
        source: "core-test",
        createdAt: "2026-05-31T01:00:00.000Z",
        tags: ["async"]
      });
      const poll = await pollOmegaRuntimeAdapterInvocationStatus(manifest, accepted.invocation, {
        now: () => "2026-05-31T01:00:05.000Z",
        fetch: async (url) => {
          expect(String(url)).toBe("https://runtime.example.invalid/status/invoke_async_runtime_peer_1");
          return new Response(JSON.stringify({
            status: "running",
            output: "running",
            traceRefs: ["trace:running"],
            metadata: {
              apiToken: "poll-secret-value",
              receiptRef: "receipt:poll-running"
            }
          }), { status: 200, headers: { "content-type": "application/json" } });
        }
      });
      expect(poll).toMatchObject({
        request: {
          invocationId: "invoke_async_runtime_peer_1"
        },
        response: {
          body: {
            metadata: {
              apiToken: "[redacted]",
              receiptRef: "receipt:poll-running"
            }
          }
        },
        invocation: {
          status: "running",
          traceRefs: ["trace:accepted", "trace:running"]
        }
      });
      expect(poll.invocation.completedAt).toBeUndefined();
      const running = await store.saveInvocation({
        invocation: poll.invocation,
        source: "core-test",
        createdAt: "2026-05-31T01:00:05.000Z",
        tags: ["async", "status-poll"]
      });
      const succeeded = await store.saveInvocation({
        invocation: createOmegaRuntimeAdapterInvocationStatusUpdate(running.invocation, {
          status: "succeeded",
          output: "done",
          traceRefs: ["trace:succeeded"],
          updatedAt: "2026-05-31T01:00:10.000Z"
        }),
        source: "core-test",
        createdAt: "2026-05-31T01:00:10.000Z",
        tags: ["async", "status-update"]
      });

      expect(accepted.completedAt).toBeUndefined();
      expect(running.completedAt).toBeUndefined();
      expect(succeeded.completedAt).toBe("2026-05-31T01:00:10.000Z");
      expect(await store.latestInvocation("async_runtime_peer")).toMatchObject({
        id: succeeded.id,
        invocation: {
          traceRefs: ["trace:accepted", "trace:running", "trace:succeeded"]
        }
      });
      expect(await store.listInvocations({ invocationId: dispatch.invocation.id })).toHaveLength(3);
      expect(await readFile(registryPath, "utf8")).not.toContain("actual-secret-value");
      expect(await readFile(registryPath, "utf8")).not.toContain("poll-secret-value");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
