import { afterEach, describe, expect, it, vi } from "vitest";
import {
  proposeAgentSpecModification,
  type AgentSpecAvailableTool,
  type AgentSpecModificationSignals
} from "./agent-self-modification.js";
import {
  ModelStreamStalledError,
  notifyModelStreamStallRetry,
  onModelStreamStallRetry,
  type ModelStreamStallRetryNotice
} from "./model-stream-stall.js";
import type { AgentSpec } from "./types.js";

// two Core cuts of free text (the display-cut census, display-cut-census-rule.test.ts) must mask registered
// values WHOLE before they cut, so neither a registered value nor the start of one is ever shown or persisted.

// A synthetic value, registered as a credential-named environment value for each test (never a real credential).
const SYNTHETIC = ["Zq7W", "v3Kx", "9Jm2", "Pt5R", "b8Nc"].join("");
const SYNTHETIC_ENV = "OME589_SYNTHETIC_API_KEY";

function expectNoValueBytes(text: string, value: string = SYNTHETIC): void {
  expect(text).not.toContain(value);
  expect(text).not.toContain(value.slice(0, 8));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("agent-self-modification quoteError masks registered values before its cut", () => {
  const registry: readonly AgentSpecAvailableTool[] = [
    {
      name: "search",
      description: "Search the web for pages matching a query.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      annotations: { readOnly: true }
    },
    {
      name: "web_search",
      description: "Search the public web index for a query and return ranked pages.",
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      annotations: { readOnly: true }
    }
  ];
  const spec: AgentSpec = { id: "agent_x", name: "Agent X", instructions: "You are careful.", model: "openai:gpt-4o-mini", tools: ["search"] };

  function reasonFor(error: string): string {
    const signals: AgentSpecModificationSignals = {
      toolFailures: { search: 4 },
      toolFailureEvidence: [0, 1, 2, 3].map(() => ({ tool: "search", error, argumentKeys: ["query"] }))
    };
    const proposal = proposeAgentSpecModification(spec, signals, { toolFailureThreshold: 3, fallbackSelection: "live" },
      { proposedAt: "2026-06-14T00:00:00.000Z", availableTools: registry });
    const change = proposal.changes.find((c) => c.kind === "add_fallback_tool");
    expect(change).toBeDefined();
    expectNoValueBytes(JSON.stringify(proposal));
    return change!.reason;
  }

  it("a registered value the 200-character cut ends inside is neither persisted whole nor as its start", () => {
    vi.stubEnv(SYNTHETIC_ENV, SYNTHETIC);
    const reason = reasonFor(`${"x".repeat(190)}${SYNTHETIC} upstream refused the call`);
    expectNoValueBytes(reason);
    expect(reason).toContain(`error "${"x".repeat(190)}`);
  });

  it("a registered value inside a short error is masked whole", () => {
    vi.stubEnv(SYNTHETIC_ENV, SYNTHETIC);
    const reason = reasonFor(`upstream refused credential ${SYNTHETIC} for search`);
    expectNoValueBytes(reason);
    expect(reason).toContain(`error "upstream refused credential [redacted] for search"`);
  });
});

describe("model-stream-stall safeProviderId masks registered values before its cut", () => {
  function stall(providerId: string): ModelStreamStalledError {
    return new ModelStreamStalledError({ phase: "idle", afterMs: 45_000, providerId });
  }

  function notices(providerId: string): ModelStreamStallRetryNotice[] {
    const seen: ModelStreamStallRetryNotice[] = [];
    const off = onModelStreamStallRetry((notice) => seen.push(notice));
    try {
      notifyModelStreamStallRetry({ providerId, phase: "idle", afterMs: 45_000 });
    } finally {
      off();
    }
    return seen;
  }

  it("a registered value the 200-character cut ends inside reaches no error field and no retry listener", () => {
    vi.stubEnv(SYNTHETIC_ENV, SYNTHETIC);
    const providerId = `${"p".repeat(190)}${SYNTHETIC}`;
    const error = stall(providerId);
    for (const text of [error.message, error.cause, error.next, error.providerId ?? "", JSON.stringify(error)]) expectNoValueBytes(text);
    const [notice, ...rest] = notices(providerId);
    expect(rest).toEqual([]);
    expectNoValueBytes(JSON.stringify(notice));
    expect(notice!.providerId.startsWith("p".repeat(190))).toBe(true);
  });

  it("a registered value inside a short provider id is masked whole on every path", () => {
    vi.stubEnv(SYNTHETIC_ENV, SYNTHETIC);
    const providerId = `gateway-${SYNTHETIC}`;
    const error = stall(providerId);
    expect(error.providerId).toBe("gateway-[redacted]");
    expectNoValueBytes(error.message);
    expect(notices(providerId).map((notice) => notice.providerId)).toEqual(["gateway-[redacted]"]);
  });

  it("when the mask refuses (a registered value collides with the placeholder), the raw provider id is never echoed", () => {
    const colliding = "redacted";
    vi.stubEnv("OME589_SYNTHETIC_TOKEN", colliding);
    const providerId = `${colliding}-gateway`;
    const error = stall(providerId);
    expect(error.providerId).toBe("unknown");
    for (const text of [error.message, error.cause, JSON.stringify(error)]) expect(text).not.toContain(providerId);
    expect(notices(providerId).map((notice) => notice.providerId)).toEqual(["unknown"]);
  });
});
