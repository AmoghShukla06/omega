import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  A2AHttpClient,
  InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore,
  InMemoryTraceSink,
  a2aAgentCardUrl,
  createA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  createA2AAgentCardJwsSigningInput,
  createA2AAgentCardTrustProviderRotationHistory,
  createA2AAgentCardTrustProviderRotationSnapshot,
  createAgentEndpoint,
  dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  FileA2ADeliveryLedger,
  evaluateA2AAuthPolicy,
  formatA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  summarizeA2AAgentCardTrustProviderRotationAlertDispatchResult,
  summarizeA2AAgentCardTrustProviderRotationAlertDeliveryPlan,
  verifyA2APushNotification,
  verifyA2APushNotificationWithLedger,
  verifyA2AAgentCardSignatures,
  verifyA2AAgentCardSignaturesWithTrustProviders,
  type JsonObject
} from "./index.js";

describe("A2AHttpClient", () => {
  it("discovers an agent card, sends JSON-RPC messages, and records Omega interaction traces", async () => {
    const trace = new InMemoryTraceSink();
    const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const card = {
      name: "Remote Researcher",
      url: "https://research.example/a2a",
      protocolVersion: "0.2.6",
      capabilities: { streaming: true },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"]
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      if (init?.method === "GET") {
        return jsonResponse(card);
      }
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          id: "task_research",
          contextId: "ctx_research",
          status: { state: "completed" },
          history: [
            {
              messageId: "msg_remote_done",
              role: "agent",
              parts: [{ kind: "text", text: "Evidence is attached." }]
            }
          ],
          artifacts: [{ id: "artifact_sources" }]
        }
      });
    };
    const local = createAgentEndpoint({
      id: "agent:planner",
      kind: "agent",
      agentId: "planner",
      name: "Planner"
    });

    const result = await new A2AHttpClient({
      agentCardUrl: "https://research.example/.well-known/agent.json",
      local,
      fetch: fetchImpl,
      trace,
      headers: { Authorization: "Bearer test-token" }
    }).sendMessage({
      content: "Find cited evidence.",
      contextId: "ctx_research",
      metadata: { dataClass: "launch-plan" }
    }, {
      rpcId: "rpc_1",
      traceId: "trace_a2a_client",
      runId: "run_a2a_client"
    });

    const postBody = JSON.parse(String(requests[1]?.init?.body ?? "{}")) as JsonObject;
    expect(a2aAgentCardUrl("https://research.example/a2a")).toBe("https://research.example/.well-known/agent-card.json");
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ url: "https://research.example/.well-known/agent.json" });
    expect(requests[1]).toMatchObject({ url: "https://research.example/a2a" });
    expect((requests[1]?.init?.headers as Record<string, string>).Authorization).toBe("Bearer test-token");
    expect(postBody).toMatchObject({
      jsonrpc: "2.0",
      id: "rpc_1",
      method: "message/send",
      params: {
        message: {
          role: "user",
          contextId: "ctx_research",
          parts: [{ kind: "text", text: "Find cited evidence." }]
        }
      }
    });
    expect(result.endpoint).toMatchObject({
      id: "a2a:remote-researcher",
      kind: "remote_agent",
      name: "Remote Researcher"
    });
    expect(result.interactionTrace).toMatchObject({
      id: "trace_a2a_client",
      conversationId: "ctx_research",
      taskId: "task_research"
    });
    expect(trace.events.map((event) => event.kind)).toEqual([
      "agent.task.delegated",
      "agent.message.sent",
      "agent.task.completed"
    ]);
    expect(trace.events[1]?.data.message).toMatchObject({
      id: "msg_remote_done",
      from: { agentId: "remote-researcher" },
      to: { agentId: "planner" }
    });
  });

  it("fetches authenticated extended Agent Cards over JSON-RPC and can replace the cached public card", async () => {
    const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const publicCard = {
      name: "Public Analyst",
      url: "https://analyst.example/a2a",
      protocolVersion: "1.0",
      capabilities: { extendedAgentCard: true },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"]
    };
    const extendedCard = {
      name: "Extended Analyst",
      url: "https://analyst.example/a2a",
      protocolVersion: "1.0",
      capabilities: { extendedAgentCard: true, streaming: true },
      skills: [{ id: "private-research", name: "Private Research", inputModes: ["text/plain"], outputModes: ["application/json"] }],
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      security: [{ bearer: [] }]
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: extendedCard
      });
    };
    const client = new A2AHttpClient({
      agentCard: publicCard,
      fetch: fetchImpl
    });

    const result = await client.fetchExtendedAgentCard({
      tenant: "acme"
    }, {
      rpcId: "rpc_extended",
      headers: { Authorization: "Bearer extended-token" }
    });
    const cached = await client.fetchAgentCard();

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "https://analyst.example/a2a" });
    expect((requests[0]?.init?.headers as Record<string, string>).Authorization).toBe("Bearer extended-token");
    expect(JSON.parse(String(requests[0]?.init?.body ?? "{}"))).toMatchObject({
      jsonrpc: "2.0",
      id: "rpc_extended",
      method: "GetExtendedAgentCard",
      params: { tenant: "acme" }
    });
    expect(result).toMatchObject({
      mode: "json-rpc",
      replacedCachedCard: true,
      endpoint: {
        id: "a2a:extended-analyst",
        name: "Extended Analyst",
        capabilities: expect.arrayContaining(["extendedAgentCard", "streaming"])
      }
    });
    expect(cached.card).toMatchObject({ name: "Extended Analyst" });
  });

  it("fetches extended Agent Cards over HTTP without replacing the cached public card when requested", async () => {
    const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const publicCard = {
      name: "Public Reviewer",
      url: "https://reviewer.example/a2a",
      protocolVersion: "1.0",
      capabilities: { extendedAgentCard: true }
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      return jsonResponse({
        name: "Private Reviewer",
        url: "https://reviewer.example/a2a",
        protocolVersion: "1.0",
        capabilities: { extendedAgentCard: true, streaming: true }
      });
    };
    const client = new A2AHttpClient({
      agentCard: publicCard,
      fetch: fetchImpl
    });

    const result = await client.fetchExtendedAgentCard({
      mode: "http",
      tenant: "acme",
      replaceCachedCard: false
    }, {
      headers: { Authorization: "Bearer private-token" }
    });
    const cached = await client.fetchAgentCard();

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "https://reviewer.example/a2a/extendedAgentCard?tenant=acme" });
    expect(requests[0]?.init).toMatchObject({ method: "GET" });
    expect((requests[0]?.init?.headers as Record<string, string>).Authorization).toBe("Bearer private-token");
    expect(result).toMatchObject({
      mode: "http",
      replacedCachedCard: false,
      endpoint: {
        id: "a2a:private-reviewer",
        name: "Private Reviewer"
      }
    });
    expect(cached.card).toMatchObject({ name: "Public Reviewer" });
  });

  it("evaluates A2A Agent Card auth profiles against outgoing credentials", () => {
    const card = {
      name: "Secure Peer",
      url: "https://secure.example/a2a",
      securitySchemes: {
        bearer: { type: "http", scheme: "bearer" },
        gatewayKey: { type: "apiKey", in: "header", name: "x-omega-gateway-key" }
      },
      security: [
        { bearer: [] },
        { gatewayKey: [] }
      ]
    };

    const bearerReport = evaluateA2AAuthPolicy(card, {
      operation: "message/send",
      policy: "inspect",
      headers: { Authorization: "Bearer secret" }
    });
    const keyReport = evaluateA2AAuthPolicy(card, {
      operation: "message/send",
      policy: "inspect",
      headers: { "X-Omega-Gateway-Key": "secret" }
    });
    const deniedReport = evaluateA2AAuthPolicy(card, {
      operation: "message/send",
      policy: "enforce"
    });

    expect(bearerReport).toMatchObject({
      ok: true,
      authenticated: true,
      required: true,
      satisfiedSchemeIds: ["bearer"],
      profile: { requiresAuthentication: true }
    });
    expect(keyReport).toMatchObject({
      ok: true,
      authenticated: true,
      satisfiedSchemeIds: ["gatewayKey"]
    });
    expect(deniedReport).toMatchObject({
      ok: false,
      authenticated: false,
      missingSchemeIds: ["bearer"],
      issues: [expect.objectContaining({ code: "declared_auth_not_satisfied" })]
    });
  });

  it("enforces A2A Agent Card auth policy before dispatch", async () => {
    const requests: JsonObject[] = [];
    const card = {
      name: "Secure Remote",
      url: "https://secure.example/a2a",
      protocolVersion: "1.0",
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
      security: [{ bearer: [] }]
    };
    const fetchImpl: typeof fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
      const request = requests.at(-1)!;
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          id: "task_secure",
          contextId: "ctx_secure",
          status: { state: "completed" }
        }
      });
    };
    const client = new A2AHttpClient({
      agentCard: card,
      fetch: fetchImpl
    });

    const allowed = await client.sendMessage({
      content: "Run secure task.",
      contextId: "ctx_secure"
    }, {
      authPolicy: "enforce",
      headers: { Authorization: "Bearer task-token" }
    });
    await expect(client.sendMessage({
      content: "Run without auth.",
      contextId: "ctx_secure"
    }, {
      authPolicy: "enforce"
    })).rejects.toThrow(/credentials do not satisfy/);

    expect(requests).toHaveLength(1);
    expect(allowed.authPolicy).toMatchObject({
      ok: true,
      authenticated: true,
      matchedRequirement: { schemes: [{ schemeId: "bearer" }] }
    });
  });

  it("refuses strict extended Agent Card fetches when the public card declares no auth requirement", async () => {
    const requests: JsonObject[] = [];
    const client = new A2AHttpClient({
      agentCard: {
        name: "Public Only",
        url: "https://public.example/a2a",
        protocolVersion: "1.0",
        capabilities: { extendedAgentCard: true }
      },
      fetch: async (_input, init) => {
        requests.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
        return jsonResponse({
          jsonrpc: "2.0",
          id: "rpc_extended",
          result: { name: "Should Not Fetch", url: "https://public.example/a2a" }
        });
      }
    });

    await expect(client.fetchExtendedAgentCard({}, {
      authPolicy: "enforce",
      headers: { Authorization: "Bearer token" }
    })).rejects.toThrow(/declares no non-anonymous security requirement/);
    expect(requests).toHaveLength(0);
  });

  it("verifies signed A2A Agent Cards with trusted keys and catches tampering", () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = {
      name: "Signed Remote",
      url: "https://signed.example/a2a",
      protocolVersion: "1.0",
      capabilities: { streaming: true }
    };
    const signedCard = signA2AAgentCard(card, {
      kid: "signed-key",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    });
    const trustedKeys = {
      "signed-key": publicKey.export({ type: "spki", format: "pem" }).toString()
    };

    const verified = verifyA2AAgentCardSignatures(signedCard, {
      trustedKeys,
      requireSignature: true,
      allowedAlgorithms: ["RS256"]
    });
    const tampered = verifyA2AAgentCardSignatures({
      ...signedCard,
      name: "Tampered Remote"
    }, {
      trustedKeys,
      requireSignature: true,
      allowedAlgorithms: ["RS256"]
    });
    const missingKey = verifyA2AAgentCardSignatures(signedCard, {
      requireSignature: true,
      allowedAlgorithms: ["RS256"]
    });

    expect(verified).toMatchObject({
      ok: true,
      verifiedSignatureCount: 1,
      verifiedKid: "signed-key",
      verifiedAlg: "RS256"
    });
    expect(tampered).toMatchObject({
      ok: false,
      statuses: [expect.objectContaining({
        issues: [expect.objectContaining({ code: "signature_mismatch" })]
      })]
    });
    expect(missingKey).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: "key_missing" })]
    });
  });

  it("enforces signed A2A Agent Card discovery before dispatch", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = signA2AAgentCard({
      name: "Signed Dispatch Remote",
      url: "https://signed-dispatch.example/a2a",
      protocolVersion: "1.0"
    }, {
      kid: "dispatch-key",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    });
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input).endsWith("/.well-known/agent.json")) {
        return jsonResponse(card);
      }
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          id: "task_signed",
          contextId: "ctx_signed",
          status: { state: "completed" }
        }
      });
    };

    const allowed = await new A2AHttpClient({
      agentCardUrl: "https://signed-dispatch.example/.well-known/agent.json",
      fetch: fetchImpl
    }).sendMessage({
      content: "Use signed card.",
      contextId: "ctx_signed"
    }, {
      signaturePolicy: {
        mode: "enforce",
        trustedKeys: {
          "dispatch-key": publicKey.export({ type: "spki", format: "pem" }).toString()
        },
        allowedAlgorithms: ["RS256"]
      }
    });

    await expect(new A2AHttpClient({
      agentCardUrl: "https://signed-dispatch.example/.well-known/agent.json",
      fetch: fetchImpl
    }).sendMessage({
      content: "Use untrusted signed card.",
      contextId: "ctx_signed"
    }, {
      signaturePolicy: "enforce"
    })).rejects.toThrow(/No trusted Agent Card signature key/);

    expect(allowed.agentCardSignature).toMatchObject({
      ok: true,
      verifiedKid: "dispatch-key"
    });
  });

  it("resolves remote trust-provider JWKS for signed A2A Agent Cards before dispatch", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwksUrl = "https://trust.example/a2a-jwks.json";
    const card = signA2AAgentCard({
      name: "Trust Provider Remote",
      url: "https://trust-provider-remote.example/a2a",
      protocolVersion: "1.0"
    }, {
      kid: "remote-trust-key",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      jku: jwksUrl
    });
    const jwk = publicKey.export({ format: "jwk" }) as unknown as JsonObject;
    const requests: Array<{ readonly url: string; readonly method: string | undefined }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), method: init?.method });
      if (String(input) === "https://trust-provider-remote.example/.well-known/agent.json") {
        return jsonResponse(card);
      }
      if (String(input) === jwksUrl) {
        return jsonResponse({
          keys: [{
            ...jwk,
            kid: "remote-trust-key",
            alg: "RS256",
            use: "sig"
          }]
        });
      }
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          id: "task_trust_provider",
          contextId: "ctx_trust_provider",
          status: { state: "completed" }
        }
      });
    };

    const result = await new A2AHttpClient({
      agentCardUrl: "https://trust-provider-remote.example/.well-known/agent.json",
      fetch: fetchImpl
    }).sendMessage({
      content: "Use remote trust provider.",
      contextId: "ctx_trust_provider"
    }, {
      signaturePolicy: {
        mode: "enforce",
        trustProviders: [{ id: "primary-trust", url: jwksUrl }],
        trustProviderRotationPolicy: {
          minActiveKeys: 1,
          minProviderCount: 1,
          requireAlgorithmPins: true
        },
        allowedAlgorithms: ["RS256"]
      }
    });

    expect(requests.map((request) => request.url)).toContain(jwksUrl);
    expect(result.agentCardSignature).toMatchObject({
      ok: true,
      verifiedKid: "remote-trust-key",
      trustProvider: {
        ok: true,
        providerCount: 1,
        resolvedKeyCount: 1,
        requestedKids: ["remote-trust-key"],
        keys: [expect.objectContaining({
          kid: "remote-trust-key",
          alg: "RS256",
          trustProviderId: "primary-trust",
          trustProviderUrl: jwksUrl
        })]
      },
      trustProviderRotation: {
        ok: true,
        activeKeyCount: 1,
        keyCount: 1,
        policy: expect.objectContaining({
          minActiveKeys: 1,
          minProviderCount: 1,
          requireAlgorithmPins: true
        })
      }
    });
  });

  it("fails signed A2A Agent Card verification when trust-provider rotation policy is not ready", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = signA2AAgentCard({
      name: "Expiring Trust Provider Remote",
      url: "https://expiring-trust.example/a2a",
      protocolVersion: "1.0"
    }, {
      kid: "expiring-remote-key",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    });
    const jwk = publicKey.export({ format: "jwk" }) as unknown as JsonObject;
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      mode: "enforce",
      requireSignature: true,
      trustProviders: [{
        id: "expiring-trust",
        jwks: {
          keys: [{
            ...jwk,
            kid: "expiring-remote-key",
            alg: "RS256",
            expiresAt: "2026-01-02T00:00:00.000Z"
          }]
        }
      }],
      trustProviderRotationPolicy: {
        minActiveKeys: 1,
        minProviderCount: 1,
        requireAlgorithmPins: true,
        renewalWindowMs: 3 * 24 * 60 * 60 * 1000,
        now: "2026-01-01T00:00:00.000Z"
      },
      now: "2026-01-01T00:00:00.000Z",
      allowedAlgorithms: ["RS256"]
    });

    expect(report).toMatchObject({
      ok: false,
      verifiedKid: "expiring-remote-key",
      trustProviderRotation: {
        ok: false,
        activeKeyCount: 1,
        expiringKeyCount: 1,
        issues: [expect.objectContaining({
          code: "key_expires_soon",
          kid: "expiring-remote-key",
          trustProviderId: "expiring-trust"
        })]
      }
    });
  });

  it("turns A2A trust-provider rotation observations into history alerts", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const baseCard = {
      name: "Trust History Remote",
      url: "https://trust-history.example/a2a",
      protocolVersion: "1.0"
    };
    const firstCard = signA2AAgentCard(baseCard, {
      kid: "history-key-a",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    });
    const secondCard = signA2AAgentCard(baseCard, {
      kid: "history-key-b",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    });
    const jwk = publicKey.export({ format: "jwk" }) as unknown as JsonObject;
    const ready = await verifyA2AAgentCardSignaturesWithTrustProviders(firstCard, {
      mode: "enforce",
      requireSignature: true,
      trustProviders: [{
        id: "history-trust",
        jwks: {
          keys: [{
            ...jwk,
            kid: "history-key-a",
            alg: "RS256",
            expiresAt: "2026-02-01T00:00:00.000Z"
          }]
        }
      }],
      trustProviderRotationPolicy: {
        minActiveKeys: 1,
        minProviderCount: 1,
        requireAlgorithmPins: true,
        renewalWindowMs: 24 * 60 * 60 * 1000,
        now: "2026-01-01T00:00:00.000Z"
      },
      now: "2026-01-01T00:00:00.000Z",
      allowedAlgorithms: ["RS256"]
    });
    const regressed = await verifyA2AAgentCardSignaturesWithTrustProviders(secondCard, {
      mode: "enforce",
      requireSignature: true,
      trustProviders: [{
        id: "history-trust",
        jwks: {
          keys: [{
            ...jwk,
            kid: "history-key-b",
            alg: "RS256",
            expiresAt: "2026-01-02T00:00:00.000Z"
          }]
        }
      }],
      trustProviderRotationPolicy: {
        minActiveKeys: 2,
        minProviderCount: 1,
        requireAlgorithmPins: true,
        renewalWindowMs: 3 * 24 * 60 * 60 * 1000,
        now: "2026-01-01T12:00:00.000Z"
      },
      now: "2026-01-01T12:00:00.000Z",
      allowedAlgorithms: ["RS256"]
    });
    const history = createA2AAgentCardTrustProviderRotationHistory([
      createA2AAgentCardTrustProviderRotationSnapshot({
        report: ready,
        observedAt: "2026-01-01T00:00:00.000Z",
        peerId: "trust-history",
        cardUrl: "https://trust-history.example/.well-known/agent.json"
      }),
      createA2AAgentCardTrustProviderRotationSnapshot({
        report: regressed,
        observedAt: "2026-01-01T12:00:00.000Z",
        peerId: "trust-history",
        cardUrl: "https://trust-history.example/.well-known/agent.json"
      })
    ], {
      persistentFailureThreshold: 2
    });

    expect(history).toMatchObject({
      status: "not_ready",
      consecutiveFailureCount: 1,
      latest: expect.objectContaining({
        ok: false,
        verifiedKid: "history-key-b",
        activeKeyCount: 1,
        expiringKeyCount: 1,
        issueCodes: expect.arrayContaining(["active_key_count_low", "key_expires_soon"])
      }),
      alerts: expect.arrayContaining([
        expect.objectContaining({ code: "rotation_not_ready", severity: "critical" }),
        expect.objectContaining({ code: "rotation_regressed", severity: "critical" }),
        expect.objectContaining({ code: "keys_expiring" }),
        expect.objectContaining({ code: "verification_key_changed", severity: "info" })
      ])
    });

    const deliveryPlan = createA2AAgentCardTrustProviderRotationAlertDeliveryPlan(history, {
      generatedAt: "2026-01-01T12:00:05.000Z",
      cadence: "hourly",
      releaseId: "release-a2a-trust",
      agentId: "agent-trust-history",
      environment: "production",
      sinks: [
        { id: "console", kind: "console", minSeverity: "warning" },
        { id: "trust-webhook", kind: "webhook", target: "https://ops.example/a2a-trust", minSeverity: "critical" }
      ]
    });

    expect(deliveryPlan.deliveries).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sinkId: "trust-webhook",
        sinkKind: "webhook",
        alertCode: "rotation_not_ready",
        severity: "critical",
        peerId: "trust-history",
        releaseId: "release-a2a-trust",
        agentId: "agent-trust-history",
        environment: "production",
        cadence: "hourly"
      }),
      expect.objectContaining({
        sinkId: "console",
        alertCode: "keys_expiring",
        severity: "critical",
        releaseId: "release-a2a-trust"
      })
    ]));
    expect(deliveryPlan.suppressions).toEqual(expect.arrayContaining([
      expect.objectContaining({ sinkId: "trust-webhook", reason: "below_min_severity", alertCode: "verification_key_changed" })
    ]));
    expect(summarizeA2AAgentCardTrustProviderRotationAlertDeliveryPlan(deliveryPlan)).toMatchObject({
      deliveries: deliveryPlan.deliveries.length,
      summary: expect.objectContaining({
        criticalDeliveries: expect.any(Number),
        releases: 1
      })
    });
    expect(formatA2AAgentCardTrustProviderRotationAlertDeliveryPlan(deliveryPlan)).toContain("A2A trust rotation alert delivery plan");

    const dispatch = await dispatchA2AAgentCardTrustProviderRotationAlertDeliveryPlan(deliveryPlan, {
      dispatchedAt: "2026-01-01T12:00:06.000Z"
    });

    expect(dispatch.dryRun).toBe(true);
    expect(dispatch.records).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sinkKind: "webhook",
        status: "dry_run",
        alertCode: "rotation_not_ready",
        peerId: "trust-history",
        releaseId: "release-a2a-trust"
      })
    ]));
    expect(summarizeA2AAgentCardTrustProviderRotationAlertDispatchResult(dispatch)).toMatchObject({
      records: dispatch.records.length,
      summary: expect.objectContaining({ dryRun: dispatch.records.length, releases: 1 })
    });

    const store = new InMemoryA2AAgentCardTrustProviderRotationAlertDispatchStore();
    await store.recordDispatch(dispatch);
    await store.recordDispatch({
      ...dispatch,
      id: "a2a_trust_dispatch_other",
      records: dispatch.records.map((record) => ({
        ...record,
        id: `${record.id}_other`,
        releaseId: "other-release",
        agentId: "other-agent",
        peerId: "other-peer",
        environment: "staging"
      }))
    });
    await expect(store.listDispatches({
      releaseId: "release-a2a-trust",
      agentId: "agent-trust-history",
      peerId: "trust-history",
      environment: "production",
      alertCode: "rotation_not_ready",
      severity: "critical",
      status: "dry_run"
    })).resolves.toEqual([expect.objectContaining({ id: dispatch.id })]);
    await expect(store.listDispatches({
      releaseId: "release-a2a-trust",
      peerId: "other-peer"
    })).resolves.toEqual([]);
  });

  it("fails closed when signed A2A Agent Card trust providers cannot resolve keys", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const card = signA2AAgentCard({
      name: "Unavailable Trust Provider Remote",
      url: "https://unavailable-trust.example/a2a",
      protocolVersion: "1.0"
    }, {
      kid: "missing-remote-key",
      privateKey: privateKey.export({ type: "pkcs8", format: "pem" }).toString()
    });
    const report = await verifyA2AAgentCardSignaturesWithTrustProviders(card, {
      mode: "enforce",
      requireSignature: true,
      trustProviders: [{ id: "offline-trust", url: "https://trust.example/offline-jwks.json" }],
      trustProviderFetch: async () => new Response("offline", { status: 503 }),
      allowedAlgorithms: ["RS256"]
    });

    expect(report).toMatchObject({
      ok: false,
      issues: [expect.objectContaining({ code: "key_missing", kid: "missing-remote-key" })],
      trustProvider: {
        ok: false,
        providerCount: 1,
        resolvedKeyCount: 0,
        issues: [expect.objectContaining({ code: "trust_provider_fetch_failed", providerId: "offline-trust" })]
      }
    });
  });

  it("can send directly to an endpoint URL without Agent Card discovery", async () => {
    const requests: Array<{ readonly url: string; readonly init: RequestInit | undefined }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), init });
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          id: "task_direct",
          contextId: "ctx_direct",
          status: { state: "completed" },
          history: [
            {
              messageId: "msg_direct",
              role: "agent",
              parts: [{ kind: "text", text: "Direct endpoint response." }]
            }
          ]
        }
      });
    };

    const result = await new A2AHttpClient({
      endpointUrl: "https://direct.example/a2a",
      fetch: fetchImpl
    }).sendMessage({
      content: "Use direct endpoint.",
      contextId: "ctx_direct"
    }, {
      rpcId: "rpc_direct"
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ url: "https://direct.example/a2a" });
    expect(JSON.parse(String(requests[0]?.init?.body ?? "{}"))).toMatchObject({
      id: "rpc_direct",
      method: "message/send"
    });
    expect(result.endpoint).toMatchObject({
      id: "a2a:remote-agent",
      kind: "remote_agent",
      name: "A2A Remote Agent"
    });
    expect(result.interactionTrace).toMatchObject({
      conversationId: "ctx_direct",
      taskId: "task_direct"
    });
  });

  it("sends to the A2A 0.3 JSON-RPC interface of an A2A 1.0 card that has no top-level url", async () => {
    const requests: string[] = [];
    const card = {
      name: "Version One Agent",
      version: "1.0.0",
      supportedInterfaces: [
        { url: "https://v1.example/a2a/rest", protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
        { url: "https://v1.example/a2a/jsonrpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" },
        { url: "https://v1.example/a2a/legacy", protocolBinding: "JSONRPC", protocolVersion: "0.3" }
      ]
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      if (init?.method === "GET") return jsonResponse(card);
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      return jsonResponse({ jsonrpc: "2.0", id: request.id, result: { kind: "task", id: "t1", status: { state: "completed" } } });
    };
    await new A2AHttpClient({ agentCardUrl: "https://v1.example/.well-known/agent-card.json", fetch: fetchImpl })
      .sendMessage({ content: "hello" });
    expect(requests).toEqual([
      "GET https://v1.example/.well-known/agent-card.json",
      "POST https://v1.example/a2a/legacy"
    ]);
  });

  it("refuses, before sending, a card whose only JSON-RPC interfaces are A2A 1.0", async () => {
    const requests: string[] = [];
    const card = {
      name: "Version One Only",
      version: "1.0.0",
      supportedInterfaces: [{ url: "https://v1.example/a2a/jsonrpc", protocolBinding: "JSONRPC", protocolVersion: "1.0" }]
    };
    const fetchImpl: typeof fetch = async (input, init) => {
      requests.push(`${init?.method ?? "GET"} ${String(input)}`);
      return jsonResponse(card);
    };
    await expect(
      new A2AHttpClient({ agentCardUrl: "https://v1.example/.well-known/agent-card.json", fetch: fetchImpl }).sendMessage({ content: "hello" })
    ).rejects.toThrow(/lists no A2A 0\.3 JSON-RPC interface \(it lists JSONRPC 1\.0\)\. This client speaks A2A 0\.3/);
    expect(requests).toEqual(["GET https://v1.example/.well-known/agent-card.json"]);
  });

  it("consumes A2A message streams over SSE and normalizes final task evidence", async () => {
    const requests: JsonObject[] = [];
    const card = {
      name: "Remote Reviewer",
      url: "https://review.example/a2a",
      protocolVersion: "0.2.6",
      capabilities: { streaming: true },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"]
    };
    const fetchImpl: typeof fetch = async (_input, init) => {
      requests.push(JSON.parse(String(init?.body ?? "{}")) as JsonObject);
      return new Response(sse([
        {
          jsonrpc: "2.0",
          id: "rpc_stream",
          result: {
            kind: "status-update",
            taskId: "task_stream",
            contextId: "ctx_stream",
            status: {
              state: "working",
              message: {
                messageId: "msg_working",
                role: "agent",
                parts: [{ kind: "text", text: "Review started." }]
              }
            }
          }
        },
        {
          jsonrpc: "2.0",
          id: "rpc_stream",
          result: {
            id: "task_stream",
            contextId: "ctx_stream",
            status: { state: "completed" },
            history: [
              {
                messageId: "msg_done",
                role: "agent",
                parts: [{ kind: "text", text: "Review passed." }]
              }
            ]
          }
        }
      ]), {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    };

    const result = await new A2AHttpClient({
      agentCard: card,
      fetch: fetchImpl
    }).streamMessage({
      content: "Review the launch plan.",
      contextId: "ctx_stream"
    }, {
      rpcId: "rpc_stream",
      traceId: "trace_stream"
    });

    expect(requests[0]).toMatchObject({
      method: "message/stream",
      params: {
        message: {
          contextId: "ctx_stream",
          parts: [{ kind: "text", text: "Review the launch plan." }]
        }
      }
    });
    expect(result.responses).toHaveLength(2);
    expect(result.interactionTrace).toMatchObject({
      id: "trace_stream",
      conversationId: "ctx_stream",
      taskId: "task_stream"
    });
    expect(result.interactionTrace.events.map((event) => event.kind)).toEqual([
      "agent.task.delegated",
      "agent.message.sent",
      "agent.task.completed"
    ]);
    expect(result.interactionTrace.events[1]?.message).toMatchObject({
      id: "msg_done",
      content: [expect.objectContaining({ type: "text", text: "Review passed." })]
    });
  });

  it("supports task resubscribe and push notification lifecycle RPCs", async () => {
    const requests: JsonObject[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const request = JSON.parse(String(init?.body ?? "{}")) as JsonObject;
      requests.push(request);
      if (request.method === "tasks/resubscribe") {
        return new Response(sse([
          {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              taskId: "task_push",
              contextId: "ctx_push",
              status: { state: "working" }
            }
          },
          {
            jsonrpc: "2.0",
            id: request.id,
            result: {
              id: "task_push",
              contextId: "ctx_push",
              status: { state: "completed" },
              history: [
                {
                  messageId: "msg_push_done",
                  role: "agent",
                  parts: [{ kind: "text", text: "Push task completed." }]
                }
              ]
            }
          }
        ]), {
          status: 200,
          headers: { "content-type": "text/event-stream" }
        });
      }
      if (request.method === "tasks/pushNotificationConfig/delete") {
        return jsonResponse({ jsonrpc: "2.0", id: request.id, result: null });
      }
      if (request.method === "tasks/pushNotificationConfig/list") {
        return jsonResponse({
          jsonrpc: "2.0",
          id: request.id,
          result: [
            {
              taskId: "task_push",
              pushNotificationConfig: { id: "push_primary", url: "https://hooks.example/a2a" }
            }
          ]
        });
      }
      return jsonResponse({
        jsonrpc: "2.0",
        id: request.id,
        result: {
          taskId: "task_push",
          pushNotificationConfig: {
            id: "push_primary",
            url: "https://hooks.example/a2a",
            token: "opaque-task-token"
          }
        }
      });
    };
    const client = new A2AHttpClient({
      endpointUrl: "https://push.example/a2a",
      fetch: fetchImpl
    });

    const setResult = await client.setPushNotificationConfig({
      taskId: "task_push",
      pushNotificationConfig: {
        id: "push_primary",
        url: "https://hooks.example/a2a",
        token: "opaque-task-token"
      }
    }, { rpcId: "rpc_push_set" });
    const getResult = await client.getPushNotificationConfig({
      taskId: "task_push",
      pushNotificationConfigId: "push_primary"
    }, { rpcId: "rpc_push_get" });
    const listResult = await client.listPushNotificationConfigs({
      taskId: "task_push"
    }, { rpcId: "rpc_push_list" });
    const deleteResult = await client.deletePushNotificationConfig({
      taskId: "task_push",
      pushNotificationConfigId: "push_primary"
    }, { rpcId: "rpc_push_delete" });
    const resubscribeResult = await client.resubscribeTask({
      taskId: "task_push"
    }, { rpcId: "rpc_resubscribe" });

    expect(requests.map((request) => request.method)).toEqual([
      "tasks/pushNotificationConfig/set",
      "tasks/pushNotificationConfig/get",
      "tasks/pushNotificationConfig/list",
      "tasks/pushNotificationConfig/delete",
      "tasks/resubscribe"
    ]);
    expect(requests[0]).toMatchObject({
      id: "rpc_push_set",
      params: {
        taskId: "task_push",
        pushNotificationConfig: {
          url: "https://hooks.example/a2a"
        }
      }
    });
    expect(requests[1]).toMatchObject({
      params: {
        id: "task_push",
        pushNotificationConfigId: "push_primary"
      }
    });
    expect(setResult.interactionTrace.taskId).toBe("task_push");
    expect(getResult.interactionTrace.taskId).toBe("task_push");
    expect(listResult.interactionTrace.taskId).toBe("task_push");
    expect(deleteResult.interactionTrace.taskId).toBe("task_push");
    expect(resubscribeResult.responses).toHaveLength(2);
    expect(resubscribeResult.interactionTrace).toMatchObject({
      conversationId: "ctx_push",
      taskId: "task_push"
    });
  });

  it("verifies incoming A2A push notifications and normalizes them into interaction traces", () => {
    const report = verifyA2APushNotification({
      headers: {
        Authorization: "Bearer receiver-secret",
        "x-a2a-delivery-id": "delivery-1"
      },
      configs: [{
        id: "push_primary",
        taskId: "task_push",
        authentication: {
          scheme: "Bearer",
          credentials: "receiver-secret"
        }
      }],
      payload: {
        statusUpdate: {
          taskId: "task_push",
          contextId: "ctx_push",
          status: {
            state: "completed",
            message: {
              messageId: "msg_push_done",
              role: "agent",
              parts: [{ kind: "text", text: "Push task completed." }]
            }
          },
          final: true
        }
      },
      traceId: "trace_push_receiver"
    });

    expect(report).toMatchObject({
      ok: true,
      acknowledged: true,
      recommendedStatus: 202,
      payloadKind: "statusUpdate",
      taskId: "task_push",
      contextId: "ctx_push",
      matchedConfigId: "push_primary",
      deliveryId: "delivery-1",
      duplicate: false,
      issues: []
    });
    expect(report.interactionTrace).toMatchObject({
      id: "trace_push_receiver",
      conversationId: "ctx_push",
      taskId: "task_push"
    });
    expect(report.interactionTrace?.events.map((event) => event.kind)).toEqual([
      "agent.task.delegated",
      "agent.message.sent",
      "agent.task.completed"
    ]);
  });

  it("rejects A2A push notifications with missing auth, unexpected tasks, or duplicate delivery ids", () => {
    const missingAuth = verifyA2APushNotification({
      configs: [{
        id: "push_primary",
        taskId: "task_push",
        authentication: { scheme: "Bearer", credentials: "receiver-secret" }
      }],
      payload: {
        task: {
          id: "task_push",
          contextId: "ctx_push",
          status: { state: "working" }
        }
      }
    });
    const unexpectedTask = verifyA2APushNotification({
      expectedTaskIds: ["task_expected"],
      payload: {
        artifactUpdate: {
          taskId: "task_other",
          contextId: "ctx_push",
          artifact: { id: "artifact_1" }
        }
      }
    });
    const duplicate = verifyA2APushNotification({
      headers: {
        Authorization: "Bearer receiver-secret",
        "x-a2a-delivery-id": "delivery-seen"
      },
      seenDeliveryIds: new Set(["delivery-seen"]),
      configs: [{
        id: "push_primary",
        taskId: "task_push",
        authentication: { scheme: "Bearer", credentials: "receiver-secret" }
      }],
      payload: {
        message: {
          taskId: "task_push",
          contextId: "ctx_push",
          messageId: "msg_duplicate",
          role: "agent",
          parts: [{ kind: "text", text: "Duplicate delivery." }]
        }
      }
    });

    expect(missingAuth).toMatchObject({
      ok: false,
      acknowledged: false,
      recommendedStatus: 401,
      issues: [expect.objectContaining({ code: "authentication_missing" })]
    });
    // No config holds a credential for it either, and authentication is required by default.
    expect(unexpectedTask).toMatchObject({
      ok: false,
      acknowledged: false,
      issues: [expect.objectContaining({ code: "unexpected_task_id" }), expect.objectContaining({ code: "authentication_required" })]
    });
    expect(duplicate).toMatchObject({
      ok: false,
      acknowledged: true,
      recommendedStatus: 202,
      duplicate: true,
      issues: [expect.objectContaining({ code: "duplicate_delivery" })]
    });
  });

  it("claims valid push deliveries durably and does not let rejected copies poison the ledger", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "omega-a2a-delivery-ledger-"));
    const ledgerPath = path.join(directory, "deliveries.json");
    const payload = { task: { kind: "task", id: "task-ledger", contextId: "ctx-ledger", status: { state: "completed" } } };
    const configs = [{ id: "push_primary", taskId: "task-ledger", authentication: { scheme: "Bearer", credentials: "receiver-secret" } }];
    const headers = { Authorization: "Bearer receiver-secret", "x-a2a-delivery-id": "delivery-ledger" };
    try {
      const rejected = await verifyA2APushNotificationWithLedger({
        payload,
        headers: { ...headers, Authorization: "Bearer wrong-secret" },
        configs,
        deliveryLedger: new FileA2ADeliveryLedger(ledgerPath)
      });
      const first = await verifyA2APushNotificationWithLedger({ payload, headers, configs, deliveryLedger: new FileA2ADeliveryLedger(ledgerPath) });
      const second = await verifyA2APushNotificationWithLedger({ payload, headers, configs, deliveryLedger: new FileA2ADeliveryLedger(ledgerPath) });
      expect(rejected).toMatchObject({ ok: false, duplicate: false, recommendedStatus: 401 });
      expect(first).toMatchObject({ ok: true, duplicate: false, acknowledged: true });
      expect(second).toMatchObject({ ok: false, duplicate: true, acknowledged: true, recommendedStatus: 202 });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
}

function sse(values: readonly unknown[]): string {
  return values.map((value) => `event: message\ndata: ${JSON.stringify(value)}\n\n`).join("");
}

function signA2AAgentCard(card: JsonObject, input: { readonly kid: string; readonly privateKey: string; readonly jku?: string }): JsonObject {
  const protectedHeader = {
    alg: "RS256",
    kid: input.kid,
    ...(input.jku !== undefined ? { jku: input.jku } : {})
  };
  const signingInput = createA2AAgentCardJwsSigningInput(card, protectedHeader);
  const signature = createSign("RSA-SHA256")
    .update(signingInput)
    .sign(input.privateKey)
    .toString("base64url");
  return {
    ...card,
    signatures: [{
      protected: Buffer.from(JSON.stringify(protectedHeader), "utf8").toString("base64url"),
      signature
    }]
  };
}
