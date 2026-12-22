import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EchoModelProvider,
  FileAgentMailboxStore,
  FileAgentReleaseA2ATrustRepairQualityPolicyStore,
  FileAgentReleaseRegistry,
  FileCapabilityPackInstallStore,
  FileMcpToolBridgeActivationReceiptStore,
  FileMcpToolBridgeIntakeStore,
  FileOmegaNegativeLearningStore,
  FilePermissionStore,
  InMemoryMcpToolBridgeIntakeStore,
  OMEGA_AGENT_CONTRACT_POLICIES,
  PermissionController,
  ProviderRegistry,
  ToolRegistry,
  createAgentContract,
  createAgentContractVersion,
  createAgentEndpoint,
  createAgentMailboxSession,
  createAgentReleaseRecord,
  createCapabilityPackInstallPlan,
  createCapabilityPackInstallRecord,
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createPromptVersion,
  createPromptVersionFromAgentSpec,
  defineTool,
  evaluateAgentContractPolicy,
  planMcpToolBridge,
  readCapabilityPackFromDirectory,
  type AgentSpec,
  type McpClient,
  type RuntimeContext,
  type ToolApprovalRequest,
  type ToolPermissionRequirement
} from "./index.js";
import type { AgentDeploymentTarget, AgentReleaseRecord } from "./releases.js";
import type { EvalSuiteResult } from "./evals.js";
import { raceProcesses } from "./process-race.child.js";

/**
 * Known issue 55: a file-backed store could return from a save without its record staying in the file.
 * Two causes are pinned here. A read replaced the state a save was about to write (one await wide, so the
 * cases below hold the read at its file read and let it finish between the save's change and its write), and
 * a store that never took a lock, or kept a copy it had read once, wrote over what another store saved.
 */

const fsHooks = vi.hoisted(() => ({
  readFile: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
  mkdir: undefined as undefined | ((...args: unknown[]) => Promise<unknown>)
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const readFile = (...args: unknown[]) => (fsHooks.readFile ?? (actual.readFile as (...a: unknown[]) => Promise<unknown>))(...args);
  const mkdir = (...args: unknown[]) => (fsHooks.mkdir ?? (actual.mkdir as (...a: unknown[]) => Promise<unknown>))(...args);
  return { ...actual, readFile, mkdir, default: { ...actual, readFile, mkdir } };
});

let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(path.join(tmpdir(), "omega-ki55-")); });
afterEach(async () => {
  fsHooks.readFile = undefined;
  fsHooks.mkdir = undefined;
  await rm(tmp, { recursive: true, force: true });
});

/**
 * Starts `startRead`, holds it just after it read `file`, then runs `startSave`. The read is let go when the
 * save has read the file and is about to make its directory for the write: the read finishes between the
 * save's change and its write.
 */
async function readFinishesDuringSave<T>(file: string, startRead: () => Promise<unknown>, startSave: () => Promise<T>): Promise<T> {
  const { readFile: realRead, mkdir: realMkdir } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let reads = 0;
  let saveHasRead = false;
  let released = false;
  let heldResolve: () => void = () => undefined;
  let releaseResolve: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { heldResolve = resolve; });
  const gate = new Promise<void>((resolve) => { releaseResolve = resolve; });
  let reader: Promise<unknown> = Promise.resolve();
  fsHooks.readFile = async (...args: unknown[]) => {
    const content = await (realRead as (...a: unknown[]) => Promise<unknown>)(...args);
    if (args[0] === file) {
      reads += 1;
      if (reads === 1) {
        heldResolve();
        await gate;
      } else if (reads === 2) {
        saveHasRead = true;
      }
    }
    return content;
  };
  fsHooks.mkdir = async (...args: unknown[]) => {
    if (saveHasRead && !released) {
      released = true;
      releaseResolve();
      await reader;
    }
    return (realMkdir as (...a: unknown[]) => Promise<unknown>)(...args);
  };
  reader = startRead();
  await held;
  const saved = await startSave();
  await reader;
  return saved;
}

describe("a read that finishes while a save is changing its state", () => {
  const agent: AgentSpec = { id: "permissioned-agent", name: "Permissioned Agent", instructions: "Use tools only after permission.", model: "permission-test", tools: ["terminal_exec"], sandbox: { mode: "local", root: "." } };
  const context: RuntimeContext = { runId: "run_1", traceId: "trace_1", agent, sessionId: "session_1", userId: "user_1", workspaceId: "workspace_1" };
  const sessionPermission: ToolPermissionRequirement = { id: "notification.send", label: "Send notification", surface: "notification", grants: ["send"], scope: "os-user", reason: "Notify the user.", risk: "medium", duration: "session" };
  const approval = (callId: string): ToolApprovalRequest => ({
    id: `approval_${callId}`, toolName: "notification_send", callId, arguments: { title: callId, body: "Need attention" }, reason: "Notification send requires permission.", risk: "medium",
    annotations: { title: "Send notification", risk: "medium", permissions: [sessionPermission], evidence: { required: true, kinds: ["argument_keys", "permission_decision"] }, approval: { mode: "always" } }
  });

  it("FilePermissionStore keeps the request that was being saved", async () => {
    const file = path.join(tmp, "permissions.json");
    const seed = await new PermissionController(new FilePermissionStore(file)).requestFromToolApproval(approval("call_1"), context);
    const second = await new PermissionController(new FilePermissionStore(path.join(tmp, "scratch.json"))).requestFromToolApproval(approval("call_2"), context);
    const store = new FilePermissionStore(file);
    await readFinishesDuringSave(file, () => store.listRequests(), () => store.createRequest(second));
    const ids = (await new FilePermissionStore(file).listRequests()).map((request) => request.id).sort();
    expect(ids).toEqual([seed.id, second.id].sort());
  });

  it("FileAgentMailboxStore keeps the session that was being saved", async () => {
    const file = path.join(tmp, "mailbox.json");
    const lead = createAgentEndpoint({ id: "agent:lead", kind: "agent", agentId: "lead", name: "Lead" });
    const worker = createAgentEndpoint({ id: "agent:w0", kind: "subagent", agentId: "w0", name: "W0" });
    const session = (id: string) => createAgentMailboxSession({ id, objective: "Fan out work.", createdAt: "2026-06-01T10:00:00.000Z", participants: [{ endpoint: lead, role: "main" }, { endpoint: worker, role: "worker" }] });
    // Seed via a separate path so the target file starts with a cold WAL stat cache (the read must read from disk).
    const seedFile = path.join(tmp, "mailbox-seed.json");
    await new FileAgentMailboxStore(seedFile).saveSession(session("s1"));
    await writeFile(file, await readFile(seedFile, "utf8"), "utf8");
    const store = new FileAgentMailboxStore(file);
    await readFinishesDuringSave(file, () => store.getSession("s1"), () => store.saveSession(session("s2")));
    expect((await new FileAgentMailboxStore(file).listSessions()).map((entry) => entry.id).sort()).toEqual(["s1", "s2"]);
  });

  describe("release stores", () => {
    const T0 = "2026-05-23T00:00:00.000Z";
    const at = (n: number): string => new Date(Date.parse(T0) + n * 1000).toISOString();
    const agentNamed = (id: string): AgentSpec => ({
      id, name: `Agent ${id}`, instructions: "Answer {{tenant}} with evidence.", model: "echo", version: "2026.05.23", tools: ["lookup_policy"],
      memory: { enabled: true, scopes: ["workspace", "agent"] }, learning: { mode: "candidate", reviewRequiredFor: ["safety"] },
      sandbox: { mode: "local", root: "/workspace", network: "none" }
    });
    const tools = () => new ToolRegistry().register(defineTool({ name: "lookup_policy", description: "d", inputSchema: { type: "object", additionalProperties: false }, execute: async () => ({ ok: true }) }));
    const target: AgentDeploymentTarget = { id: "t1", name: "T", kind: "local_server", status: "ready", environment: "production", endpoint: "http://127.0.0.1:1", healthUrl: "http://127.0.0.1:1/health", adapter: "omega-server" };
    const passingEval: EvalSuiteResult = { id: "smoke", passed: true, score: 1, passedCases: 1, failedCases: 0, caseResults: [] };
    const releaseOf = (agentId: string, n: number): AgentReleaseRecord => {
      const spec = agentNamed(agentId);
      const prompt = createPromptVersion(createPromptVersionFromAgentSpec(spec, { tags: ["release"] }), undefined, { createdAt: at(n) });
      const contract = createAgentContract(spec, { providers: new ProviderRegistry().register(new EchoModelProvider()), tools: tools(), generatedAt: at(n) });
      return createAgentReleaseRecord({
        agent: spec, environment: "production", policy: "release", label: `r${String(n)}`, promptVersions: [prompt],
        contractVersion: createAgentContractVersion(contract, { capturedAt: at(n), label: "release" }),
        contractPolicy: evaluateAgentContractPolicy(contract, OMEGA_AGENT_CONTRACT_POLICIES.release, { checkedAt: at(n) }),
        frameworkCheckResult: { passed: true, files: 1, errors: 0, warnings: 0, counts: { manifest: 1 }, issues: [], manifest: { id: "m", name: "M", version: "1", files: [], releaseArtifacts: [], metadata: {} } } as never,
        deploymentTargets: [target], evalResults: [passingEval]
      }, { createdAt: at(n) });
    };

    it("FileAgentReleaseRegistry keeps the release that was being saved", async () => {
      const file = path.join(tmp, "releases.json");
      const seed = releaseOf("agent-a", 1);
      const second = releaseOf("agent-b", 2);
      await new FileAgentReleaseRegistry(file).saveRelease(seed);
      const store = new FileAgentReleaseRegistry(file);
      await readFinishesDuringSave(file, () => store.getRelease(seed.id), () => store.saveRelease(second));
      expect((await new FileAgentReleaseRegistry(file).listReleases()).map((release) => release.id).sort()).toEqual([seed.id, second.id].sort());
    });

    it("FileAgentReleaseA2ATrustRepairQualityPolicyStore keeps the application that was being saved", async () => {
      const file = path.join(tmp, "policy.json");
      const base = { planId: "p", trendId: "t", mode: "apply", status: "applied", approved: true, passed: true, fingerprint: "f", approval: {}, summary: "s", basePolicyId: "release", previousPolicy: {}, recommendedPolicy: {}, policyPatch: {}, recommendationIds: [] };
      const application = (id: string, n: number) => ({ ...base, id, generatedAt: at(n) }) as never;
      await new FileAgentReleaseA2ATrustRepairQualityPolicyStore(file).recordApplication(application("app-0", 0));
      const store = new FileAgentReleaseA2ATrustRepairQualityPolicyStore(file);
      await readFinishesDuringSave(file, () => store.getApplication("app-0"), () => store.recordApplication(application("app-1", 1)));
      expect((await new FileAgentReleaseA2ATrustRepairQualityPolicyStore(file).listApplications()).map((entry) => entry.id).sort()).toEqual(["app-0", "app-1"]);
    });
  });

  it("FileCapabilityPackInstallStore keeps the install that was being saved", async () => {
    const root = path.join(tmp, "pack");
    await mkdir(path.join(root, "skills/expert-guidelines"), { recursive: true });
    await writeFile(path.join(root, "skills/expert-guidelines/SKILL.md"), "---\nname: expert-guidelines\nversion: 1.0.0\ndescription: Surgical coding guidelines.\n---\n\n# Expert Guidelines\n\nThink before coding.\n", "utf8");
    const pack = await readCapabilityPackFromDirectory({ root, source: "expert-guidelines-pack", sourceVersion: "git:expert001", provenance: { repository: "source://expert-guidelines-reference", revision: "expert001" } });
    const plan = createCapabilityPackInstallPlan(pack, { provenanceVerified: true, permissionDiffReviewed: true, memorySeedDiffReviewed: true, doctorPassed: true, evalPassed: true, rollbackRef: "rollback-expert-001" });
    const file = path.join(tmp, "installations.json");
    const seed = await new FileCapabilityPackInstallStore(file).save(createCapabilityPackInstallRecord({ pack, plan }));
    const store = new FileCapabilityPackInstallStore(file);
    const second = await readFinishesDuringSave(file, () => store.get(seed.id), () => store.save(createCapabilityPackInstallRecord({ pack, plan })));
    expect((await new FileCapabilityPackInstallStore(file).list()).map((record) => record.id).sort()).toEqual([seed.id, second.id].sort());
  });
});

describe("a store object that read the file before another store saved", () => {
  const client = (name: string): McpClient => ({
    listTools: async () => [{ name, description: "Search documentation.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false }, annotations: { readOnlyHint: true, destructiveHint: false } }],
    callTool: async () => ({ content: [] })
  });
  const planFor = (source: string) => planMcpToolBridge(client(`${source}.search`), { bridgeTarget: "server", source, trustedServer: true });

  it("FileMcpToolBridgeIntakeStore keeps both intakes when the second store saves after the first", async () => {
    const file = path.join(tmp, "intakes.json");
    const a = new FileMcpToolBridgeIntakeStore(file);
    const b = new FileMcpToolBridgeIntakeStore(file);
    expect(await a.list()).toEqual([]);
    expect(await b.list()).toEqual([]);
    const first = await a.save({ plan: await planFor("docs-a") });
    const second = await b.save({ plan: await planFor("docs-b") });
    expect((await new FileMcpToolBridgeIntakeStore(file).list()).map((record) => record.id).sort()).toEqual([first.id, second.id].sort());
  });

  it("FileMcpToolBridgeIntakeStore reviews an intake another store saved after this one first read", async () => {
    const file = path.join(tmp, "intakes.json");
    const a = new FileMcpToolBridgeIntakeStore(file);
    const b = new FileMcpToolBridgeIntakeStore(file);
    expect(await b.list()).toEqual([]);
    const saved = await a.save({ plan: await planFor("docs-a") });
    expect((await b.accept(saved.id, { reviewerId: "platform" })).status).toBe("accepted");
    expect((await new FileMcpToolBridgeIntakeStore(file).get(saved.id))?.status).toBe("accepted");
  });

  it("FileMcpToolBridgeActivationReceiptStore keeps both receipts when the second store saves after the first", async () => {
    const intakes = new InMemoryMcpToolBridgeIntakeStore();
    const receiptFor = async (source: string) => {
      const pending = await intakes.save({ plan: await planFor(source) });
      const accepted = await intakes.accept(pending.id, { reviewerId: "platform", reviewNotes: "Read-only source reviewed." });
      const activation = createMcpToolBridgeActivationPlan(accepted, {
        bridgeAdapterId: "omega-server-mcp-bridge", permissionSurfaceReviewed: true, trustProviderReviewed: true,
        trustProviders: [{ providerId: "docs-source-review", status: "verified", evidenceRefs: [`source-review:${source}`] }]
      });
      return createMcpToolBridgeActivationReceipt(activation, { activatedBy: "platform" });
    };
    const file = path.join(tmp, "receipts.json");
    const a = new FileMcpToolBridgeActivationReceiptStore(file);
    const b = new FileMcpToolBridgeActivationReceiptStore(file);
    expect(await a.list()).toEqual([]);
    expect(await b.list()).toEqual([]);
    const first = await a.save(await receiptFor("docs-a"));
    const second = await b.save(await receiptFor("docs-b"));
    expect((await new FileMcpToolBridgeActivationReceiptStore(file).list()).map((receipt) => receipt.id).sort()).toEqual([first.id, second.id].sort());
  });

  it("FileOmegaNegativeLearningStore keeps both entries when the second store records after the first", async () => {
    const file = path.join(tmp, "negative-learning.json");
    const input = (cohortFingerprint: string) => ({ cohortFingerprint, baseModel: "omega-base-1", gateDecision: "reject" as const, regressionReasons: ["regression"] });
    const a = new FileOmegaNegativeLearningStore(file);
    const b = new FileOmegaNegativeLearningStore(file);
    expect(await a.list()).toEqual([]);
    expect(await b.list()).toEqual([]);
    await a.record(input("cohort-a"));
    await b.record(input("cohort-b"));
    expect((await new FileOmegaNegativeLearningStore(file).list()).map((entry) => entry.cohortFingerprint).sort()).toEqual(["cohort-a", "cohort-b"]);
    expect(await a.shouldSkip({ cohortFingerprint: "cohort-b", baseModel: "omega-base-1" })).toBe(true);
  });
});

describe("the versioned forged-tool store under separate processes", () => {
  it("keeps every tool six processes save to one file", async () => {
    const race = await raceProcesses({
      count: 6,
      env: {},
      body: `
        import path from "node:path";
        import { pathToFileURL } from "node:url";
        const src = (name) => pathToFileURL(path.join(process.env.OMEGA_RACE_SRC, name)).href;
        const { VersionedFileForgedToolStore } = await import(src("forged-tool-versioning.ts"));
        const { makeForgedToolRecord } = await import(src("forged-tool-persistence.ts"));
        const i = process.env.OMEGA_RACE_INDEX;
        const store = new VersionedFileForgedToolStore(path.join(process.env.OMEGA_RACE_DIR, "forged.json"));
        await gate();
        for (let k = 0; k < 12; k++) {
          const name = "tool_" + i + "_" + k;
          store.saveRecord(makeForgedToolRecord({ name, description: name, code: "const " + name + " = () => ({ n: " + k + " });" }));
        }
      `
    });
    try {
      const { VersionedFileForgedToolStore } = await import("./forged-tool-versioning.js");
      const names = new VersionedFileForgedToolStore(path.join(race.dir, "forged.json")).loadCurrent().map((record) => record.name);
      expect(names).toHaveLength(72);
      expect(JSON.parse(await readFile(path.join(race.dir, "forged.json"), "utf8"))).toBeTruthy();
    } finally {
      await race.cleanup();
    }
  }, 120_000);
});
