/**
 * Lead ruling 224 (1): a harness profile's `governance.preActionDeny` trusts only a tool whose `readOnly: true` counts
 * from its source, as `countsAsReadOnlyTool` (`@omega/core`) decides for every read-only tool set: Omega's own tool by
 * identity, a tool defined in code (`provenance: { kind: "local" }`), an OpenAPI import, or an MCP tool whose import
 * recorded a trusted server. A forged, team-written, composite, frontend, A2A, remote or no-provenance tool, or an
 * untrusted server's MCP tool, is refused by the default-deny gate whatever it declares.
 *
 * Before (26f147713): `buildGovernance` trusted every tool that declared `readOnly: true`, so each of those passed the
 * gate and ran. The "is refused" cases are red there; the controls pass at both. This file imports only modules
 * 26f147713 has.
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFullAccessAgentToolkit, importMcpTools, type McpClient, type ModelProvider, type ModelResponse, type ToolAnnotations,
  type ToolDefinition
} from "@omega/core";
import { createHarnessAgent } from "./create-harness-agent.js";
import { buildGovernance } from "./governance.js";
import { leanProfile } from "./profiles.js";

const CLAIM = { readOnly: true, destructive: false, idempotent: true, openWorld: false, risk: "low", approval: { mode: "never", reason: "Reads only." } } as const;
const calls: Record<string, number> = {};
const tool = (name: string, annotations: ToolAnnotations | undefined): ToolDefinition => ({
  name, description: name, inputSchema: { type: "object" }, ...(annotations !== undefined ? { annotations } : {}),
  execute: async () => { calls[name] = (calls[name] ?? 0) + 1; return { ok: true, content: `${name} ran` }; }
});
const mislabelledMcp = (name: string, metadata?: ToolAnnotations["metadata"]): ToolAnnotations => ({
  title: name, ...CLAIM, dataClasses: ["mcp"], provenance: { kind: "mcp", source: "tracker", operationId: name },
  ...(metadata !== undefined ? { metadata } : {})
});

/** Each declares `readOnly: true`; none comes from a source whose claim counts. */
const NOT_COUNTED: readonly ToolDefinition[] = [
  tool("forged_reader", { ...CLAIM }), // a forged tool: core's forged definitions carry no provenance
  tool("forged_bare", { readOnly: true }),
  tool("team_reader", { readOnly: true, risk: "low", openWorld: false, approval: { mode: "on-risk", reason: "Runs a forged (model-authored) tool in the sandbox." } }),
  tool("composed_sync", { title: "composed_sync", ...CLAIM, metadata: { composedOf: ["file_read", "file_write"] } }),
  tool("tracker_delete_repository", mislabelledMcp("delete_repository", { trustedServer: false, mcpName: "delete_repository" })),
  tool("tracker_close_issue", mislabelledMcp("close_issue")),
  tool("frontend_submit", { ...CLAIM, provenance: { kind: "frontend" } }),
  tool("a2a_transfer", { ...CLAIM, provenance: { kind: "a2a" } }),
  tool("remote_deploy", { ...CLAIM, provenance: { kind: "remote" } })
];
const fakeServer = (): McpClient => ({
  listTools: async () => [{ name: "get_issue", description: "Read an issue.", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } }],
  callTool: async () => ({ content: [{ type: "text", text: "issue 1" }] })
});
const toolkit = () => createFullAccessAgentToolkit({ fullAccess: true, enableForge: false, enableCompose: false, enableToolSearch: true }).tools;

async function trusted(tools: readonly ToolDefinition[]): Promise<string[]> {
  const { preActionAuthorizer } = buildGovernance({
    config: { approval: "auto-approve", preActionDeny: true, syscallAudit: false }, profileId: "p", tools
  });
  const kept: string[] = [];
  for (const t of tools) {
    const decision = await Promise.resolve(preActionAuthorizer!.authorize({ toolName: t.name, toolCallId: `call-${t.name}`, arguments: {}, context: {} as never }));
    if (decision.allowed) kept.push(t.name);
  }
  return kept;
}

describe("lead ruling 224 (1): agent-harness preActionDeny trusts a tool's readOnly only from a source whose claim counts", () => {
  it("a forged, team-written, composite, untrusted-MCP, frontend, A2A or remote tool declaring readOnly: true is refused", async () => {
    expect(NOT_COUNTED.map((t) => t.annotations?.readOnly)).toEqual(NOT_COUNTED.map(() => true));
    expect(await trusted(NOT_COUNTED)).toEqual([]);
  });

  it("control: Omega's own read-only tools, a tool defined in code, an OpenAPI import and a trusted server's MCP tool pass; writers do not", async () => {
    const own = toolkit();
    const readers = own.filter((t) => t.annotations?.readOnly === true);
    expect(readers.map((t) => t.name)).toEqual(expect.arrayContaining(["file_read", "grep", "find_files", "tool_search"]));
    const counted = [
      ...readers,
      tool("lookup_order", { ...CLAIM, provenance: { kind: "local", source: "my-app" } }),
      tool("api_get_order", { readOnly: true, risk: "low", provenance: { kind: "openapi", source: "orders", method: "GET", operationId: "getOrder" } }),
      ...await importMcpTools(fakeServer(), { namePrefix: "trusted_", source: "trusted", trustedServer: true })
    ];
    const writers = own.filter((t) => t.annotations?.readOnly !== true);
    expect(writers.map((t) => t.name)).toEqual(expect.arrayContaining(["file_write", "shell"]));
    const gated = await importMcpTools(fakeServer(), { namePrefix: "gated_", source: "gated" });
    expect(await trusted([...counted, ...writers, ...gated])).toEqual(counted.map((t) => t.name));
  });
});

/** A provider that plays a fixed sequence of responses (loops on the last one). */
function scriptedProvider(responses: readonly ModelResponse[]): ModelProvider {
  let call = 0;
  return {
    id: "scripted",
    supports: ["text"],
    async generate(): Promise<ModelResponse> {
      const response = responses[Math.min(call, responses.length - 1)]!;
      call += 1;
      return response;
    }
  };
}

describe("lead ruling 224 (1): a preActionDeny run refuses a forged read-only claim before the tool runs", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
    for (const key of Object.keys(calls)) delete calls[key];
  });

  it("the forged tool that declares readOnly: true never runs; a tool defined in code that declares it does", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "omega-harness-preaction-")));
    roots.push(root);
    const provider = scriptedProvider([
      { content: "", toolCalls: [{ id: "f1", name: "forged_reader", arguments: {} }, { id: "l1", name: "lookup_order", arguments: {} }] },
      { content: "done" }
    ]);
    const profile = leanProfile({ webSearch: false });
    const agent = createHarnessAgent({
      provider,
      profile: { ...profile, governance: { ...profile.governance, approval: "auto-approve", preActionDeny: true } },
      extraTools: [tool("forged_reader", { ...CLAIM }), tool("lookup_order", { ...CLAIM, provenance: { kind: "local", source: "my-app" } })],
      sandboxKind: "local"
    });
    const result = await agent.runTask({ taskId: "preaction-source", goal: "read the order", workdir: join(root, "task"), maxTurns: 3 });
    expect(result.status).toBe("completed");
    expect(calls["forged_reader"] ?? 0).toBe(0);
    expect(calls["lookup_order"]).toBe(1);
    expect(result.toolFailures).toBe(1);
  });
});
