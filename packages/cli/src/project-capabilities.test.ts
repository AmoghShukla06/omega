import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EchoModelProvider, OMEGA_AGENT_CONTRACT_POLICIES, ToolRegistry, defineTool, type AgentSpec } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  PROJECT_CAPABILITIES_FILENAME,
  PROJECT_CAPABILITIES_PROTOCOL,
  findProjectCapabilitiesFile,
  loadProjectCapabilities,
  parseProjectCapabilities,
  projectCapabilityToolDefinition,
  registerProjectCapabilities
} from "./project-capabilities.js";
import { evaluateSpecContractReadiness, projectRuntimeCapabilities } from "./contract-registries.js";

const MANIFEST = {
  protocol: PROJECT_CAPABILITIES_PROTOCOL,
  tools: [{ name: "search_docs", description: "Search reviewed documentation." }],
  skills: [{ name: "support-triage", version: "0.0.0", description: "Triage", instructions: "Plan first." }]
};

describe("project capability manifest (OMEGA-QA-006)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "omega-project-caps-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const writeManifest = (value: unknown, into = dir): string => {
    const file = path.join(into, PROJECT_CAPABILITIES_FILENAME);
    writeFileSync(file, JSON.stringify(value, null, 2));
    return file;
  };

  it("is found beside the spec, not only in the working directory", () => {
    const file = writeManifest(MANIFEST);
    const specPath = path.join(dir, "omega.agent.json");
    expect(findProjectCapabilitiesFile({ specPath, cwd: tmpdir() })).toBe(file);
  });

  it("returns undefined when the project declares nothing", () => {
    expect(findProjectCapabilitiesFile({ cwd: dir })).toBeUndefined();
  });

  it("rejects a manifest from a protocol this build does not understand", () => {
    expect(() => parseProjectCapabilities({ protocol: "something-else/v9", tools: [] }, "m.json")).toThrow(
      /something-else\/v9/
    );
  });

  it("rejects a tool entry with no name instead of half-registering it", () => {
    expect(() => parseProjectCapabilities({ tools: [{ description: "no name" }] }, "m.json")).toThrow(/missing "name"/);
  });

  it("registers declared tools and skills so a declared spec can run", async () => {
    writeManifest(MANIFEST);
    const source = await loadProjectCapabilities({ cwd: dir });
    const registration = registerProjectCapabilities(new ToolRegistry(), source);
    expect(registration.registeredTools).toEqual(["search_docs"]);
    expect(registration.registeredSkills).toEqual(["support-triage"]);
    expect(registration.tools.get("search_docs")).toBeDefined();
    expect(registration.skills?.get("support-triage")?.instructions).toBe("Plan first.");
  });

  it("never lets a declared STUB shadow a real built-in tool", async () => {
    writeManifest(MANIFEST);
    const base = new ToolRegistry().register(
      defineTool({
        name: "search_docs",
        description: "the real one",
        inputSchema: { type: "object" },
        execute: () => ({ real: true })
      })
    );
    const source = await loadProjectCapabilities({ cwd: dir });
    const registration = registerProjectCapabilities(base, source);
    expect(registration.registeredTools).toEqual([]);
    expect(registration.tools.get("search_docs")?.description).toBe("the real one");
  });

  it("reads a manifest saved with a UTF-8 byte order mark and CRLF line ends (Windows Notepad, PowerShell)", async () => {
    // Prod crash 5430f6eeec9042f2 (win32): JSON.parse threw `Unexpected token '\uFEFF'` from loadProjectCapabilities.
    const file = path.join(dir, PROJECT_CAPABILITIES_FILENAME);
    writeFileSync(file, `\uFEFF${JSON.stringify(MANIFEST, null, 4).replace(/\n/g, "\r\n")}\r\n`);
    const source = await loadProjectCapabilities({ cwd: dir });
    expect(source?.file).toBe(file);
    expect(source?.capabilities.tools.map((tool) => tool.name)).toEqual(["search_docs"]);
  });

  it("names a manifest that is not JSON without echoing its content", async () => {
    const file = path.join(dir, PROJECT_CAPABILITIES_FILENAME);
    writeFileSync(file, "\uFEFF{ private-note: do not echo me");
    const failure = await loadProjectCapabilities({ cwd: dir }).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error))
    );
    expect(failure).toMatch(/^the project capability manifest .+omega\.capabilities\.json is not valid JSON: invalid JSON syntax/);
    expect(failure).toContain(file);
    expect(failure).not.toContain("private-note");
  });

  it("a capability the manifest does NOT declare stays unresolved — this cannot fake a runnable spec", async () => {
    writeManifest(MANIFEST);
    const source = await loadProjectCapabilities({ cwd: dir });
    const registration = registerProjectCapabilities(new ToolRegistry(), source);
    expect(registration.tools.get("create_ticket")).toBeUndefined();
    expect(registration.skills?.get("customer-escalation")).toBeUndefined();
  });

  it("a declared tool's result announces that it is a stub, never real work", async () => {
    const definition = projectCapabilityToolDefinition({ name: "create_ticket" }, "/p/omega.capabilities.json");
    const result = (await definition.execute({ subject: "x" }, {} as never)) as Record<string, unknown>;
    expect(result.status).toBe("stubbed");
    expect((result.evidence as Record<string, unknown>).replaceBeforeProduction).toBe(true);
    expect(String(result.next)).toContain("No implementation is attached");
    expect(definition.annotations?.metadata?.projectCapabilityStub).toBe(true);
  });

  it("keeps the approval annotations a project declares, so governance still applies to a stub", () => {
    const definition = projectCapabilityToolDefinition(
      { name: "approval_request", annotations: { risk: "high", approval: { mode: "always", reason: "review" } } },
      "/p/omega.capabilities.json"
    );
    expect(definition.annotations?.risk).toBe("high");
    expect(definition.annotations?.approval?.mode).toBe("always");
  });

  it("marks declared stubs as preview tools, so the release policy refuses them while development still runs (W-018)", async () => {
    writeManifest({ protocol: PROJECT_CAPABILITIES_PROTOCOL, tools: [{ name: "search_docs" }, { name: "create_ticket" }] });
    const specPath = path.join(dir, "omega.agent.json");
    const spec: AgentSpec = {
      id: "support-desk",
      name: "Support desk",
      instructions: "Answer from the docs.",
      model: "echo",
      tools: ["search_docs", "create_ticket"],
      sandbox: { mode: "local", root: ".omega/workspace", network: "none", inheritEnv: false }
    };
    writeFileSync(specPath, JSON.stringify(spec, null, 2));

    const capabilities = await projectRuntimeCapabilities({ specPath });
    const release = evaluateSpecContractReadiness(spec, {
      ...capabilities,
      provider: new EchoModelProvider(),
      contractPolicy: OMEGA_AGENT_CONTRACT_POLICIES.release
    });
    // Before: the release policy reported `passed` for a spec whose every tool is a stub.
    expect(release.contractPolicy?.status).toBe("failed");
    expect(capabilities.tools.get("search_docs")?.annotations?.metadata).toMatchObject({ projectCapabilityStub: true, preview: true });
    expect(release.runnable).toBe(false);
    expect(release.contractPolicy?.effectiveIssues.filter((issue) => issue.code === "policy.tool_preview_stub").map((issue) => issue.path))
      .toEqual(["$.tools[0]", "$.tools[1]"]);

    // No policy (plain `omega run`) and the development policy still accept the stubs.
    for (const contractPolicy of [undefined, OMEGA_AGENT_CONTRACT_POLICIES.development]) {
      const readiness = evaluateSpecContractReadiness(spec, {
        ...capabilities,
        provider: new EchoModelProvider(),
        ...(contractPolicy !== undefined ? { contractPolicy } : {})
      });
      expect(readiness.runnable).toBe(true);
      expect(readiness.contractPolicy?.effectiveIssues.some((issue) => issue.code === "policy.tool_preview_stub") ?? false).toBe(false);
    }
  });
});
