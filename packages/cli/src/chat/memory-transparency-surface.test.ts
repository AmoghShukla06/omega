import { createHash } from "node:crypto";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/core";
import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import type { ChatMemoryPolicy } from "./config.js";
import { createMemoryTransparencySlashCommand } from "./memory-transparency-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const PROJECT_ID = "project-alpha";
const SESSION_ID = "session-1";
const AGENT_ID = "agent-chat";
const MEMORY_TRANSPARENCY_PROTOCOL = "omega-chat-memory-transparency/v0";

class CountingMemoryStore implements MemoryStore {
  readonly inner = new InMemoryMemoryStore();
  lists = 0;
  searches = 0;
  deletes = 0;

  async put(record: Parameters<MemoryStore["put"]>[0], opts?: Parameters<MemoryStore["put"]>[1]): ReturnType<MemoryStore["put"]> {
    return this.inner.put(record, opts);
  }

  async search(query: Parameters<MemoryStore["search"]>[0]): ReturnType<MemoryStore["search"]> {
    this.searches += 1;
    return this.inner.search(query);
  }

  async list(scope?: Parameters<MemoryStore["list"]>[0]): ReturnType<MemoryStore["list"]> {
    this.lists += 1;
    return this.inner.list(scope);
  }

  async delete(id: string, opts?: Parameters<MemoryStore["delete"]>[1]): ReturnType<MemoryStore["delete"]> {
    this.deletes += 1;
    return this.inner.delete(id, opts);
  }

  async redactMemoryOperations(memoryId: string, options?: { readonly includeLinks?: boolean }): Promise<number> {
    return this.inner.redactMemoryOperations(memoryId, options);
  }
}

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const buffer: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        buffer.push(value);
        return true;
      }
    },
    text: () => buffer.join("")
  };
}

function memorySurface(input: {
  readonly memory?: MemoryStore;
  readonly json?: boolean;
  readonly color?: boolean;
  readonly memoryPolicy?: ChatMemoryPolicy;
  readonly lastWorkflowReceipt?: ChatWorkflowTurnReceipt;
} = {}) {
  const out = capture();
  const memory = input.memory ?? new InMemoryMemoryStore();
  const env = input.color === true ? { FORCE_COLOR: "1" } : {};
  const registry = new ChatSlashRegistry<void>().register(
    createMemoryTransparencySlashCommand<void>({
      memory,
      projectId: PROJECT_ID,
      sessionId: SESSION_ID,
      agentId: AGENT_ID,
      ...(input.memoryPolicy !== undefined ? { memoryPolicy: input.memoryPolicy } : {}),
      json: input.json ?? false,
      io: { stdout: out.stdout, env, ...(input.color !== undefined ? { color: input.color } : {}) },
      ...(input.lastWorkflowReceipt !== undefined ? { getLastWorkflowReceipt: () => input.lastWorkflowReceipt } : {})
    })
  );
  return { memory, out, registry };
}

function parseJsonOutput(out: { readonly text: () => string }): unknown {
  const line = out.text().split("\n").find((item) => item.trim().length > 0);
  expect(line).toBeDefined();
  return JSON.parse(line!);
}

function expectedSafety(writes: boolean) {
  return expect.objectContaining({
    writes,
    startsServer: false,
    readsSecrets: false,
    liveNetwork: false,
    modelTurn: false
  });
}

function expectedScope() {
  return expect.objectContaining({
    projectId: PROJECT_ID,
    sessionId: SESSION_ID,
    agentId: AGENT_ID,
    isolation: "fail-closed"
  });
}

function expectedSource(input: string) {
  return expect.objectContaining({
    surface: "memory-transparency-surface",
    input,
    data: "governed-memory-store",
    metadata: "allowlisted"
  });
}

function expectedReceipt(command: string, input: string, writes: boolean) {
  return expect.objectContaining({
    protocol: MEMORY_TRANSPARENCY_PROTOCOL,
    command,
    project: PROJECT_ID,
    projectId: PROJECT_ID,
    sessionId: SESSION_ID,
    agentId: AGENT_ID,
    modelTurn: false,
    scope: expectedScope(),
    source: expectedSource(input),
    safety: expectedSafety(writes)
  });
}

function expectedCommandErrorMetadata(input: string) {
  return {
    projectId: PROJECT_ID,
    sessionId: SESSION_ID,
    agentId: AGENT_ID,
    modelTurn: false,
    scope: expectedScope(),
    source: expectedSource(input),
    safety: expectedSafety(false)
  };
}

function workflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "memory integration work",
      signalCount: 2,
      signals: ["memory", "organism"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-memory",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /memory --json before claiming memory integration."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked",
        laneMix: {
          nodeCount: 3,
          lanes: ["coder", "direct", "society"],
          researcherLaneCount: 0,
          coderLaneCount: 1,
          societyLaneCount: 1,
          directLaneCount: 1,
          backgroundLaneCount: 1,
          fullOrganismLaneMix: false
        }
      }
    }
  };
}

describe("memory transparency chat surface", () => {
  it("exposes /memory as a non-hidden command with transparency aliases", () => {
    const surface = memorySurface();

    expect(surface.registry.palette()).toEqual([
      expect.objectContaining({
        name: "/memory",
        aliases: ["/memories", "/learned", "/audit", "/rollback", "/remember", "/recall", "/forget"],
        summary: expect.stringContaining("what I remember"),
        acceptsArgs: true,
        source: "builtin"
      })
    ]);
    expect(surface.registry.completionNames()).toEqual(expect.arrayContaining([
      "/memory",
      "/memories",
      "/learned",
      "/audit",
      "/rollback",
      "/remember",
      "/recall",
      "/forget"
    ]));
  });

  it("shows the active recall policy through /memory policy", async () => {
    const surface = memorySurface({
      json: true,
      memoryPolicy: { scopes: ["workspace"], kinds: ["semantic", "preference"] }
    });

    expect(await surface.registry.dispatch("/memory policy --json", undefined)).toBe(true);
    const json = parseJsonOutput(surface.out) as { command: string; policy: { scopes: string[]; kinds: string[] }; configured: boolean };
    expect(json).toMatchObject({
      command: "memory-policy",
      configured: true,
      policy: { scopes: ["workspace"], kinds: ["semantic", "preference"] }
    });
  });

  it("adds release status metadata to /memory --json without probing optional memory APIs", async () => {
    const store = new CountingMemoryStore();
    const learned = await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer release-quality memory receipts",
      tags: ["convention", "learned"],
      importance: 0.7,
      metadata: { learned: true }
    });
    const session = await store.put({
      scope: "session",
      sessionId: SESSION_ID,
      content: "memory status belongs to the active session",
      tags: ["note"],
      importance: 0.4
    });
    await store.put({
      scope: "workspace",
      workspaceId: "project-beta",
      agentId: AGENT_ID,
      content: "other project status should not count",
      tags: ["note"],
      importance: 0.9
    });

    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/memory --json", undefined)).toBe(true);

    const json = parseJsonOutput(surface.out);
    expect(json).toEqual(expectedReceipt("memory", "/memory --json", false));
    expect(json).toEqual(expect.objectContaining({
      command: "memory",
      recordCount: 2,
      learnedCount: 1,
      summary: "2 records (1 convention) \u00b7 scopes project 1 / session 1 \u00b7 search yes \u00b7 ops no \u00b7 rollback yes \u00b7 no secret reads \u00b7 no model turn \u00b7 no network",
      scopes: {
        visible: ["workspace", "session"],
        labels: {
          workspace: "project",
          session: "session"
        },
        counts: {
          workspace: 1,
          session: 1
        },
        projectId: PROJECT_ID,
        sessionId: SESSION_ID,
        isolation: "fail-closed"
      },
      capabilities: {
        searchSupported: true,
        opsSupported: false,
        rollbackSupported: true,
        rollbackMode: "learned-conventions-only",
        safety: {
          noSecretReads: true,
          noModelTurn: true,
          noNetwork: true,
          noServerStart: true,
          contentBehavior: "existing-memory-content-only"
        }
      },
      records: expect.arrayContaining([
        expect.objectContaining({ id: learned.id, learned: true, projectId: PROJECT_ID }),
        expect.objectContaining({ id: session.id, sessionId: SESSION_ID })
      ])
    }));
    expect(JSON.stringify(json)).not.toContain("other project status");
    expect(store.lists).toBe(1);
    expect(store.searches).toBe(0);
    expect(store.deletes).toBe(0);
  });

  it("renders a lightweight human /memory status summary before scoped records", async () => {
    const store = new CountingMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "human status rows stay readable",
      tags: ["convention", "learned"],
      importance: 0.7,
      metadata: { learned: true }
    });
    await store.put({
      scope: "session",
      sessionId: SESSION_ID,
      content: "active session memory row",
      tags: ["note"],
      importance: 0.4
    });

    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/memory", undefined)).toBe(true);

    const text = surface.out.text();
    expect(text).toContain("\u2500\u2500 memory \u00b7 2 ");
    expect(text).toContain("status : 2 records (1 convention) \u00b7 scopes project 1 / session 1");
    expect(text).toContain("support: search yes \u00b7 ops no \u00b7 rollback yes \u00b7 no secret reads \u00b7 no model turn \u00b7 no network");
    expect(text).toContain("human status rows stay readable");
    expect(text).toContain("active session memory row");
    expect(text).toContain("/memory search <q>  \u00b7  /audit <id>  \u00b7  /learned");
    expect(store.lists).toBe(1);
    expect(store.searches).toBe(0);
    expect(store.deletes).toBe(0);
  });

  it("threads latest workflow receipt into /memory transparency status", async () => {
    const store = new CountingMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "memory cockpit rows stay aligned with organism evidence",
      tags: ["convention", "learned"],
      importance: 0.7,
      metadata: { learned: true }
    });

    const json = memorySurface({ memory: store, lastWorkflowReceipt: workflowReceipt() });
    expect(await json.registry.dispatch("/memory --json", undefined)).toBe(true);
    const parsed = parseJsonOutput(json.out) as {
      workflow: {
        summary: string;
        blocker?: string;
        inspect: string;
        control: string;
        last: { available: boolean };
      };
    };
    expect(parsed.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /memory --json before claiming memory integration.",
      blocker: "needs setup: next action Inspect /memory --json before claiming memory integration.",
      inspect: "/route last --json",
      control: "/route elastic|auto|direct|organism|society",
      last: { available: true }
    });

    const human = memorySurface({ memory: store, lastWorkflowReceipt: workflowReceipt() });
    expect(await human.registry.dispatch("/memory", undefined)).toBe(true);
    expect(human.out.text()).toContain("workflow: needs setup: next action Inspect /memory --json before claiming memory integration.");
    expect(human.out.text()).toContain("inspect=/route last --json");
  });

  it("renders the human /learned list with a count header, scoped rows, and a next-actions footer", async () => {
    const store = new CountingMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "always run pnpm typecheck",
      tags: ["convention", "learned"],
      importance: 0.7,
      metadata: { learned: true, via: "command" }
    });

    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/learned", undefined)).toBe(true);

    const text = surface.out.text();
    expect(text).toContain("\u2500\u2500 conventions \u00b7 1 ");
    expect(text).toContain("always run pnpm typecheck");
    expect(text).toContain("/audit <id>  \u00b7  /rollback <id>  \u00b7  /correct <text>");
    expect(store.lists).toBe(1);
    expect(store.deletes).toBe(0);
  });

  it("emits ANSI color for human transparency lists only when color is enabled", async () => {
    const seed = async (store: MemoryStore) => {
      await store.put({
        scope: "workspace",
        workspaceId: PROJECT_ID,
        agentId: AGENT_ID,
        content: "color is a no-op when disabled",
        tags: ["convention", "learned"],
        importance: 0.7,
        metadata: { learned: true }
      });
    };

    const colored = memorySurface({ color: true });
    await seed(colored.memory);
    expect(await colored.registry.dispatch("/memory", undefined)).toBe(true);
    expect(colored.out.text()).toContain("[");

    const plain = memorySurface({ color: false });
    await seed(plain.memory);
    expect(await plain.registry.dispatch("/memory", undefined)).toBe(true);
    expect(plain.out.text()).not.toContain("[");
    expect(plain.out.text()).toContain("\u2500\u2500 memory \u00b7 1 ");
  });

  it("exposes memory conflict review and strict policy receipts without writes or model turns", async () => {
    const store = new InMemoryMemoryStore();
    const source = await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer pnpm for CLI verification",
      tags: ["policy"],
      importance: 0.8
    });
    const target = await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer npm for CLI verification",
      tags: ["policy"],
      importance: 0.8
    });
    await store.put({
      scope: "workspace",
      workspaceId: "project-beta",
      agentId: AGENT_ID,
      content: "other project conflict should stay out of chat scope",
      tags: ["policy"],
      importance: 0.9
    });
    const link = await store.createLink({ sourceId: source.id, targetId: target.id, kind: "contradicts" });

    const conflicts = memorySurface({ memory: store });
    expect(await conflicts.registry.dispatch("/memory conflicts --json", undefined)).toBe(true);

    const conflictJson = parseJsonOutput(conflicts.out);
    expect(conflictJson).toEqual(expectedReceipt("memory-conflicts", "/memory conflicts --json", false));
    expect(conflictJson).toEqual(expect.objectContaining({
      command: "memory-conflicts",
      conflictReviewSupported: true,
      includeResolved: false,
      contentBehavior: "existing-memory-content-previews-only",
      counts: {
        records: 2,
        blocks: 0,
        links: 1,
        conflicts: 1,
        clusters: 1
      },
      topLevelCommand: `omega memory conflicts --workspace-id ${PROJECT_ID} --json`,
      policyCommand: "/memory conflict policy --json",
      review: expect.objectContaining({
        stats: expect.objectContaining({
          total: 1,
          contradictions: 1,
          clusters: 1
        }),
        conflicts: [
          expect.objectContaining({
            linkId: link.id,
            kind: "contradiction",
            severity: "error",
            suggestedActions: expect.arrayContaining(["accept_source", "accept_target", "dismiss"])
          })
        ]
      }),
      next: expect.objectContaining({
        policy: "/memory conflict policy --json",
        strictPolicy: "/memory conflict policy --strict --json"
      })
    }));
    expect(JSON.stringify(conflictJson)).not.toContain("other project conflict");

    const policy = memorySurface({ memory: store });
    expect(await policy.registry.dispatch("/memory conflict policy --strict --json", undefined)).toBe(true);
    const policyJson = parseJsonOutput(policy.out);
    expect(policyJson).toEqual(expectedReceipt("memory-conflict-policy", "/memory conflict policy --strict --json", false));
    expect(policyJson).toEqual(expect.objectContaining({
      command: "memory-conflict-policy",
      conflictReviewSupported: true,
      includeResolved: false,
      topLevelCommand: `omega memory conflict policy --workspace-id ${PROJECT_ID} --strict --json`,
      review: expect.objectContaining({
        stats: expect.objectContaining({ total: 1, contradictions: 1 })
      }),
      policy: expect.objectContaining({
        status: "blocked",
        risk: expect.stringMatching(/high|critical/),
        mode: "strict",
        summary: expect.objectContaining({
          conflicts: 1,
          contradictions: 1
        })
      }),
      next: expect.objectContaining({
        conflicts: "/memory conflicts --json",
        strictPolicy: "/memory conflict policy --strict --json"
      })
    }));
  });

  it("returns memory conflict guidance without probing records when connector APIs are unavailable", async () => {
    const store = new CountingMemoryStore();
    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/memory conflicts --json", undefined)).toBe(true);

    const json = parseJsonOutput(surface.out);
    expect(json).toEqual(expectedReceipt("memory-conflicts", "/memory conflicts --json", false));
    expect(json).toEqual(expect.objectContaining({
      conflictReviewSupported: false,
      reason: "current chat memory store does not expose MemoryConnector.listBlocks/listLinks",
      topLevelCommand: `omega memory conflicts --workspace-id ${PROJECT_ID} --json`,
      next: {
        topLevel: `omega memory conflicts --workspace-id ${PROJECT_ID} --json`,
        memory: "/memory --json"
      }
    }));
    expect(store.lists).toBe(0);
    expect(store.searches).toBe(0);
    expect(store.deletes).toBe(0);
  });

  it("rejects unexpected memory and learned args before listing records", async () => {
    const memoryStore = new CountingMemoryStore();
    const memory = memorySurface({ memory: memoryStore });

    expect(await memory.registry.dispatch("/memory extra --json", undefined)).toBe(true);
    expect(parseJsonOutput(memory.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/memory extra --json",
        token: "/memory",
        reason: "unexpected-arguments",
        args: "extra --json",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/memory extra --json")
      })
    });

    const learnedStore = new CountingMemoryStore();
    const learned = memorySurface({ memory: learnedStore });
    expect(await learned.registry.dispatch("/learned extra --json", undefined)).toBe(true);
    expect(parseJsonOutput(learned.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/learned extra --json",
        token: "/learned",
        reason: "unexpected-arguments",
        args: "extra --json",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/learned extra --json")
      })
    });

    expect(memoryStore.lists).toBe(0);
    expect(learnedStore.lists).toBe(0);
  });

  it("rejects unexpected args in global JSON and human modes before side effects", async () => {
    const jsonStore = new CountingMemoryStore();
    const jsonSurface = memorySurface({ memory: jsonStore, json: true });
    expect(await jsonSurface.registry.dispatch("/memory extra", undefined)).toBe(true);
    expect(parseJsonOutput(jsonSurface.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/memory extra",
        token: "/memory",
        reason: "unexpected-arguments",
        args: "extra",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/memory extra")
      })
    });

    const humanStore = new CountingMemoryStore();
    const humanSurface = memorySurface({ memory: humanStore });
    expect(await humanSurface.registry.dispatch("/rollback mem_123 extra", undefined)).toBe(true);
    expect(humanSurface.out.text()).toContain("Command not run: /rollback accepts one record id plus optional --dry-run and --json.");
    expect(humanSurface.out.text()).toContain("Extra arguments: mem_123 extra");

    expect(jsonStore.lists).toBe(0);
    expect(jsonStore.deletes).toBe(0);
    expect(humanStore.lists).toBe(0);
    expect(humanStore.deletes).toBe(0);
  });

  it("rejects multi-token audit and rollback ids before lookup or delete", async () => {
    const auditStore = new CountingMemoryStore();
    const audit = memorySurface({ memory: auditStore });
    expect(await audit.registry.dispatch("/audit mem_123 extra --json", undefined)).toBe(true);
    expect(parseJsonOutput(audit.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/audit mem_123 extra --json",
        token: "/audit",
        reason: "unexpected-arguments",
        args: "mem_123 extra --json",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/audit mem_123 extra --json")
      })
    });

    const rollbackStore = new CountingMemoryStore();
    const learned = await rollbackStore.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer typed command errors",
      tags: ["convention"],
      importance: 0.7,
      metadata: { learned: true }
    });
    const rollback = memorySurface({ memory: rollbackStore });
    expect(await rollback.registry.dispatch(`/rollback ${learned.id} extra --json`, undefined)).toBe(true);
    expect(parseJsonOutput(rollback.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: `/rollback ${learned.id} extra --json`,
        token: "/rollback",
        reason: "unexpected-arguments",
        args: `${learned.id} extra --json`,
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata(`/rollback ${learned.id} extra --json`)
      })
    });

    expect(auditStore.lists).toBe(0);
    expect(auditStore.deletes).toBe(0);
    expect(rollbackStore.lists).toBe(0);
    expect(rollbackStore.deletes).toBe(0);
    await expect(rollbackStore.inner.list()).resolves.toEqual([expect.objectContaining({ id: learned.id })]);
  });

  it("emits typed missing-argument command errors for missing audit and rollback ids", async () => {
    const auditStore = new CountingMemoryStore();
    const audit = memorySurface({ memory: auditStore });
    expect(await audit.registry.dispatch("/audit --json", undefined)).toBe(true);
    expect(parseJsonOutput(audit.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/audit --json",
        token: "/audit",
        reason: "missing-arguments",
        args: "--json",
        detail: "missing memory record id",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/audit --json"),
        valid: ["/audit <id>", "/audit <id> --json"],
        examples: ["/audit mem_123 --json"],
        next: expect.objectContaining({
          help: "/help audit",
          commandsJson: "/commands audit --json",
          memoryJson: "/memory --json",
          learnedJson: "/learned --json"
        })
      })
    });
    expect(audit.out.text()).not.toContain("\"audit\"");
    expect(auditStore.lists).toBe(0);

    const rollbackStore = new CountingMemoryStore();
    const rollback = memorySurface({ memory: rollbackStore });
    expect(await rollback.registry.dispatch("/rollback --json", undefined)).toBe(true);
    expect(parseJsonOutput(rollback.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/rollback --json",
        token: "/rollback",
        reason: "missing-arguments",
        args: "--json",
        detail: "missing stored-convention id",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/rollback --json"),
        valid: ["/rollback <learned-id>", "/rollback <learned-id> --dry-run --json", "/rollback <learned-id> --json"],
        examples: ["/rollback mem_123 --dry-run --json"]
      })
    });
    expect(rollback.out.text()).not.toContain("\"rollback\"");
    expect(rollbackStore.lists).toBe(0);
    expect(rollbackStore.deletes).toBe(0);
  });

  it("uses global JSON mode and human guidance for missing audit and rollback ids", async () => {
    const global = memorySurface({ memory: new CountingMemoryStore(), json: true });
    expect(await global.registry.dispatch("/audit", undefined)).toBe(true);
    expect(parseJsonOutput(global.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/audit",
        token: "/audit",
        reason: "missing-arguments",
        detail: "missing memory record id",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/audit")
      })
    });

    const humanStore = new CountingMemoryStore();
    const human = memorySurface({ memory: humanStore });
    expect(await human.registry.dispatch("/rollback", undefined)).toBe(true);
    expect(human.out.text()).toContain("Command not run: /rollback missing stored-convention id.");
    expect(human.out.text()).toContain("Valid: /rollback <learned-id> | /rollback <learned-id> --dry-run --json | /rollback <learned-id> --json");
    expect(human.out.text()).toContain("Search: /help rollback");
    expect(humanStore.lists).toBe(0);
    expect(humanStore.deletes).toBe(0);
  });

  it("emits typed JSON command errors for not-found audit and rollback ids", async () => {
    const audit = memorySurface();
    expect(await audit.registry.dispatch("/audit missing-memory --json", undefined)).toBe(true);
    expect(parseJsonOutput(audit.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/audit missing-memory --json",
        token: "/audit",
        reason: "not-found",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/audit missing-memory --json"),
        id: "missing-memory"
      })
    });

    const rollback = memorySurface();
    expect(await rollback.registry.dispatch("/rollback missing-memory --json", undefined)).toBe(true);
    expect(parseJsonOutput(rollback.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: "/rollback missing-memory --json",
        token: "/rollback",
        reason: "not-found",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata("/rollback missing-memory --json"),
        id: "missing-memory"
      })
    });
  });

  it("rejects non-learned rollback as a typed JSON command error without deleting the record", async () => {
    const surface = memorySurface();
    const plain = await surface.memory.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "plain project note",
      tags: ["note"],
      importance: 0.4
    });

    expect(await surface.registry.dispatch(`/rollback ${plain.id} --json`, undefined)).toBe(true);
    expect(parseJsonOutput(surface.out)).toEqual({
      commandError: expect.objectContaining({
        protocol: "omega-chat-command-error/v0",
        input: `/rollback ${plain.id} --json`,
        token: "/rollback",
        reason: "not-learned",
        project: PROJECT_ID,
        ...expectedCommandErrorMetadata(`/rollback ${plain.id} --json`),
        id: plain.id
      })
    });
    await expect(surface.memory.list()).resolves.toEqual([expect.objectContaining({ id: plain.id })]);
  });

  it("previews learned rollback intent in dry-run JSON without deleting or leaking content", async () => {
    const store = new CountingMemoryStore();
    const learned = await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "sensitive rollback dry-run convention body",
      tags: ["convention", "learned"],
      importance: 0.8,
      metadata: {
        learned: true,
        via: "command",
        gateDecision: "promote",
        gateFingerprint: "abcdef1234567890",
        sessionId: SESSION_ID,
        projectId: PROJECT_ID
      }
    });

    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch(`/rollback ${learned.id} --dry-run --json`, undefined)).toBe(true);

    const json = parseJsonOutput(surface.out);
    expect(json).toEqual(expectedReceipt("rollback", `/rollback ${learned.id} --dry-run --json`, false));
    expect(json).toEqual(expect.objectContaining({
      command: "rollback",
      id: learned.id,
      dryRun: true,
      writes: false,
      deleteCalled: false,
      rolledBack: false,
      applied: false,
      contentIncluded: false,
      operationSnapshotsIncluded: false,
      rollbackIntent: expect.objectContaining({
        operation: "record.delete",
        target: expect.objectContaining({
          id: learned.id,
          scope: "workspace",
          projectId: PROJECT_ID,
          agentId: AGENT_ID,
          learned: true,
          contentIncluded: false,
          tagsIncluded: false,
          source: expect.objectContaining({
            sessionId: SESSION_ID,
            projectId: PROJECT_ID,
            via: "command",
            gateDecision: "promote",
            gateFingerprint: "abcdef1234567890"
          })
        }),
        actor: { agentId: AGENT_ID, userId: "operator" },
        boundary: {
          mode: "dry-run",
          writes: false,
          deleteCalled: false
        }
      }),
      next: {
        apply: `/rollback ${learned.id} --json`,
        audit: `/audit ${learned.id} --json`
      }
    }));
    expect(JSON.stringify(json)).not.toContain("sensitive rollback dry-run convention body");
    expect(JSON.stringify(json)).not.toContain("\"content\":\"");
    expect(store.deletes).toBe(0);
    await expect(store.inner.list()).resolves.toEqual([expect.objectContaining({ id: learned.id })]);
  });

  it("keeps valid memory, learned, audit, and learned rollback JSON behavior", async () => {
    const surface = memorySurface();
    const learned = await surface.memory.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "always use ISO-8601 dates",
      tags: ["convention", "learned", "project"],
      importance: 0.8,
      metadata: {
        learned: true,
        via: "command",
        gateDecision: "promote",
        gateFingerprint: "abcdef1234567890",
        sessionId: SESSION_ID,
        projectId: PROJECT_ID
      }
    });

    const memory = memorySurface({ memory: surface.memory });
    expect(await memory.registry.dispatch("/memory --json", undefined)).toBe(true);
    const memoryJson = parseJsonOutput(memory.out);
    expect(memoryJson).toEqual(expectedReceipt("memory", "/memory --json", false));
    expect(memoryJson).toEqual(expect.objectContaining({
      command: "memory",
      project: PROJECT_ID,
      records: [
        expect.objectContaining({
          id: learned.id,
          learned: true,
          projectId: PROJECT_ID,
          source: expect.objectContaining({
            sessionId: SESSION_ID,
            projectId: PROJECT_ID,
            via: "command",
            gateDecision: "promote",
            gateFingerprint: "abcdef1234567890"
          })
        })
      ]
    }));

    const learnedSurface = memorySurface({ memory: surface.memory });
    expect(await learnedSurface.registry.dispatch("/learned --json", undefined)).toBe(true);
    const learnedJson = parseJsonOutput(learnedSurface.out);
    expect(learnedJson).toEqual(expectedReceipt("learned", "/learned --json", false));
    expect(learnedJson).toEqual(expect.objectContaining({
      command: "learned",
      project: PROJECT_ID,
      conventions: [
        expect.objectContaining({
          id: learned.id,
          convention: "always use ISO-8601 dates",
          projectId: PROJECT_ID,
          source: expect.objectContaining({ sessionId: SESSION_ID, projectId: PROJECT_ID })
        })
      ]
    }));

    const audit = memorySurface({ memory: surface.memory });
    expect(await audit.registry.dispatch(`/audit ${learned.id} --json`, undefined)).toBe(true);
    const auditJson = parseJsonOutput(audit.out);
    expect(auditJson).toEqual(expectedReceipt("audit", `/audit ${learned.id} --json`, false));
    expect(auditJson).toEqual(expect.objectContaining({
      command: "audit",
      project: PROJECT_ID,
      audit: expect.objectContaining({
        id: learned.id,
        learned: true,
        projectId: PROJECT_ID,
        source: expect.objectContaining({ sessionId: SESSION_ID, projectId: PROJECT_ID }),
        ops: [expect.objectContaining({ kind: "record.put" })]
      })
    }));

    const rollback = memorySurface({ memory: surface.memory });
    expect(await rollback.registry.dispatch(`/rollback ${learned.id} --json`, undefined)).toBe(true);
    const rollbackJson = parseJsonOutput(rollback.out);
    expect(rollbackJson).toEqual(expectedReceipt("rollback", `/rollback ${learned.id} --json`, true));
    expect(rollbackJson).toEqual(expect.objectContaining({
      command: "rollback",
      project: PROJECT_ID,
      id: learned.id,
      rolledBack: true,
      contentIncluded: false,
      conventionIncluded: false,
      next: {
        audit: `/audit ${learned.id} --json`,
        learned: "/learned --json"
      }
    }));
    expect(JSON.stringify(rollbackJson)).not.toContain("always use ISO-8601 dates");
    await expect(surface.memory.list()).resolves.toEqual([]);
  });

  it("searches scoped project memory from chat without listing or deleting records", async () => {
    const store = new CountingMemoryStore();
    const visibleWorkspace = await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer command palette JSON receipts",
      tags: ["convention"],
      importance: 0.7
    });
    const visibleSession = await store.put({
      scope: "session",
      sessionId: SESSION_ID,
      content: "command palette search belongs to this session",
      tags: ["note"],
      importance: 0.4
    });
    await store.put({
      scope: "workspace",
      workspaceId: "project-beta",
      agentId: AGENT_ID,
      content: "command palette record from another project",
      tags: ["note"],
      importance: 0.9
    });
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: "other-agent",
      content: "command palette record from another agent",
      tags: ["note"],
      importance: 0.9
    });

    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/memory search command palette --json", undefined)).toBe(true);

    const json = parseJsonOutput(surface.out);
    expect(json).toEqual(expectedReceipt("memory-search", "/memory search command palette --json", false));
    expect(json).toEqual(expect.objectContaining({
      command: "memory-search",
      query: "command palette",
      count: 2,
      commandOnly: true,
      topLevelCommand: "omega memory search --query 'command palette' --scope workspace --scope session --workspace-id 'project-alpha' --agent-id 'agent-chat' --session-id 'session-1' --limit 8 --json",
      sourceCommand: "/memory search command palette --json",
      bridge: {
        protocol: "omega-chat-memory-search-bridge/v0",
        command: "/memory search <query> --json",
        sourceCommand: "/memory search command palette --json",
        status: "searched",
        query: "command palette",
        scopes: ["workspace", "session"],
        workspaceId: PROJECT_ID,
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        resultLimit: 8,
        topLevelCommand: "omega memory search --query 'command palette' --scope workspace --scope session --workspace-id 'project-alpha' --agent-id 'agent-chat' --session-id 'session-1' --limit 8 --json",
        topLevelCommandNotRun: true,
        mode: "scoped-chat-memory-search"
      },
      contentPolicy: {
        resultCount: 2,
        existingMemoryContentIncluded: true,
        operationSnapshotsIncluded: false,
        rawConnectorRecordsIncluded: false,
        secretValuesIncluded: false,
        filteredToProjectAndSession: true
      },
      next: [
        "/memory --json",
        "/memory search command palette --json",
        "/memory conflicts --json",
        "/memory conflict policy --json",
        "/commands memory --json",
        "omega memory search --query 'command palette' --scope workspace --scope session --workspace-id 'project-alpha' --agent-id 'agent-chat' --session-id 'session-1' --limit 8 --json"
      ],
      safety: expect.objectContaining({
        commandExecution: false,
        topLevelCommandNotRun: true
      }),
      results: expect.arrayContaining([
        expect.objectContaining({
          score: expect.any(Number),
          record: expect.objectContaining({ id: visibleWorkspace.id, projectId: PROJECT_ID })
        }),
        expect.objectContaining({
          score: expect.any(Number),
          record: expect.objectContaining({ id: visibleSession.id, sessionId: SESSION_ID })
        })
      ])
    }));
    expect(JSON.stringify(json)).not.toContain("project-beta");
    expect(JSON.stringify(json)).not.toContain("other-agent");
    expect(store.searches).toBe(1);
    expect(store.lists).toBe(0);
    expect(store.deletes).toBe(0);
  });

  it("returns first-class bridge guidance when the chat memory store cannot search", async () => {
    const surface = memorySurface({ memory: {} as unknown as MemoryStore });
    expect(await surface.registry.dispatch("/memory search command palette --json", undefined)).toBe(true);

    const json = parseJsonOutput(surface.out);
    expect(json).toEqual(expectedReceipt("memory-search", "/memory search command palette --json", false));
    expect(json).toEqual(expect.objectContaining({
      command: "memory-search",
      query: "command palette",
      searchSupported: false,
      commandOnly: true,
      topLevelCommand: "omega memory search --query 'command palette' --scope workspace --scope session --workspace-id 'project-alpha' --agent-id 'agent-chat' --session-id 'session-1' --limit 8 --json",
      bridge: {
        protocol: "omega-chat-memory-search-bridge/v0",
        command: "/memory search <query> --json",
        sourceCommand: "/memory search command palette --json",
        status: "unsupported",
        query: "command palette",
        scopes: ["workspace", "session"],
        workspaceId: PROJECT_ID,
        agentId: AGENT_ID,
        sessionId: SESSION_ID,
        resultLimit: 8,
        topLevelCommand: "omega memory search --query 'command palette' --scope workspace --scope session --workspace-id 'project-alpha' --agent-id 'agent-chat' --session-id 'session-1' --limit 8 --json",
        topLevelCommandNotRun: true,
        mode: "scoped-chat-memory-search",
        reason: "memory store does not expose search()"
      },
      contentPolicy: {
        resultCount: 0,
        existingMemoryContentIncluded: false,
        operationSnapshotsIncluded: false,
        rawConnectorRecordsIncluded: false,
        secretValuesIncluded: false,
        filteredToProjectAndSession: true
      },
      next: [
        "/memory --json",
        "/memory search command palette --json",
        "/memory conflicts --json",
        "/memory conflict policy --json",
        "/commands memory --json",
        "omega memory search --query 'command palette' --scope workspace --scope session --workspace-id 'project-alpha' --agent-id 'agent-chat' --session-id 'session-1' --limit 8 --json"
      ],
      safety: expect.objectContaining({
        writes: false,
        commandExecution: false,
        topLevelCommandNotRun: true
      }),
      guidance: {
        reason: "memory store does not expose search()",
        exactCommands: [
          "omega memory search --query 'command palette' --scope workspace --scope session --workspace-id 'project-alpha' --agent-id 'agent-chat' --session-id 'session-1' --limit 8 --json",
          "omega memory list --workspace-id 'project-alpha' --provenance --json"
        ]
      }
    }));
  });

  it("returns memory operation logs without raw operation snapshots", async () => {
    const surface = memorySurface();
    const record = await surface.memory.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "sensitive convention snapshot should stay out of ops",
      tags: ["convention"],
      importance: 0.7,
      metadata: { learned: true }
    });

    const opsSurface = memorySurface({ memory: surface.memory });
    expect(await opsSurface.registry.dispatch(`/memory ops ${record.id} --json`, undefined)).toBe(true);

    const json = parseJsonOutput(opsSurface.out);
    expect(json).toEqual(expectedReceipt("memory-ops", `/memory ops ${record.id} --json`, false));
    expect(json).toEqual(expect.objectContaining({
      command: "memory-ops",
      id: record.id,
      operationLogSupported: true,
      count: 1,
      contentSnapshotsIncluded: false,
      topLevelCommand: `omega memory operations --memory-id '${record.id}' --limit 25 --json`,
      ops: [
        expect.objectContaining({
          kind: "record.put",
          memoryId: record.id,
          snapshotSummary: {
            beforePresent: false,
            afterPresent: true,
            contentIncluded: false
          }
        })
      ]
    }));
    expect(JSON.stringify(json)).not.toContain("sensitive convention snapshot");
    expect(JSON.stringify(json)).not.toContain("\"after\"");
  });

  it("returns structured top-level guidance when operation logs are not exposed by the chat store", async () => {
    const store = new CountingMemoryStore();
    const record = await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "operation guidance target",
      tags: ["note"],
      importance: 0.4
    });

    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch(`/memory ops ${record.id} --json`, undefined)).toBe(true);

    const json = parseJsonOutput(surface.out);
    expect(json).toEqual(expectedReceipt("memory-ops", `/memory ops ${record.id} --json`, false));
    expect(json).toEqual(expect.objectContaining({
      command: "memory-ops",
      id: record.id,
      operationLogSupported: false,
      count: 0,
      contentSnapshotsIncluded: false,
      guidance: {
        reason: "current chat memory store does not expose MemoryConnector.listOperations",
        exactCommands: [
          `omega memory operations --memory-id '${record.id}' --limit 25 --json`,
          "omega memory list --workspace-id 'project-alpha' --provenance --json"
        ]
      }
    }));
    expect(store.lists).toBe(1);
    expect(store.searches).toBe(0);
    expect(store.deletes).toBe(0);
  });

  it("stores /remember <fact> and confirms it by read-back", async () => {
    const store = new CountingMemoryStore();
    const surface = memorySurface({ memory: store });

    expect(await surface.registry.dispatch("/remember I prefer concise answers", undefined)).toBe(true);
    expect(surface.out.text()).toContain("remembered:");
    expect(surface.out.text()).toContain("I prefer concise answers");
    expect(surface.out.text()).toContain("/forget");

    const records = await store.list("workspace");
    expect(records).toEqual([
      expect.objectContaining({
        content: "I prefer concise answers",
        tags: expect.arrayContaining(["user-fact"]),
        workspaceId: PROJECT_ID
      })
    ]);
  });

  it("lists memory for bare /remember and /recall instead of silently no-oping", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer ISO dates",
      tags: ["user-fact"],
      importance: 0.9
    });
    const remember = memorySurface({ memory: store });
    expect(await remember.registry.dispatch("/remember --json", undefined)).toBe(true);
    expect(parseJsonOutput(remember.out)).toEqual(expect.objectContaining({
      command: "memory",
      recordCount: 1
    }));

    const recall = memorySurface({ memory: store });
    expect(await recall.registry.dispatch("/recall", undefined)).toBe(true);
    expect(recall.out.text()).toContain("prefer ISO dates");
  });

  it("/forget tells the operator when the delete failed and the fact is still stored", async () => {
    class Throws extends CountingMemoryStore {
      override async delete(): Promise<boolean> {
        throw new Error("backend offline");
      }
    }
    const store = new Throws();
    await store.put({ scope: "workspace", workspaceId: PROJECT_ID, agentId: AGENT_ID, content: "The user's name is Tomasz", tags: ["user-fact"], importance: 0.9 });
    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/forget my name --yes", undefined)).toBe(true);
    expect(surface.out.text()).toContain("forget FAILED");
    expect(surface.out.text()).toContain("still stored");
    expect(surface.out.text()).not.toContain("forgot 1 fact");
    expect((await store.list("workspace")).length).toBe(1);
  });

  it("erases matching user-facts with /forget and prints proof", async () => {
    const store = new CountingMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "The user's name is Tomasz",
      tags: ["user-fact"],
      importance: 0.9
    });
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "unrelated convention",
      tags: ["convention"],
      importance: 0.4
    });
    const surface = memorySurface({ memory: store });

    expect(await surface.registry.dispatch("/forget my name --yes --json", undefined)).toBe(true);
    const json = parseJsonOutput(surface.out);
    expect(json).toEqual(expectedReceipt("forget", "/forget my name --yes --json", true));
    expect(json).toEqual(expect.objectContaining({
      command: "forget",
      query: "my name",
      count: 1,
      erased: [
        expect.objectContaining({
          content: "The user's name is Tomasz",
          verified: true
        })
      ]
    }));
    const remaining = await store.list("workspace");
    expect(remaining.map((record) => record.content)).toEqual(["unrelated convention"]);
  });

  it("prints usage for bare /forget instead of silently no-oping", async () => {
    const human = memorySurface();
    expect(await human.registry.dispatch("/forget", undefined)).toBe(true);
    expect(human.out.text()).toContain("/forget <what>");
    expect(human.out.text()).toContain("/memory");

    const json = memorySurface();
    expect(await json.registry.dispatch("/forget --json", undefined)).toBe(true);
    expect(parseJsonOutput(json.out)).toEqual({
      commandError: expect.objectContaining({
        token: "/forget",
        reason: "missing-arguments",
        detail: "missing memory query"
      })
    });
  });

  it("JSON /remember confirms durability by read-back before claiming success", async () => {
    const store = new CountingMemoryStore();
    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/remember I prefer concise answers --json", undefined)).toBe(true);

    const json = parseJsonOutput(surface.out) as { id: string; checkedAgainst: string };
    expect(json).toEqual(expectedReceipt("remember", "/remember I prefer concise answers --json", true));
    expect(json).toEqual(expect.objectContaining({
      command: "remember",
      ok: true,
      content: "I prefer concise answers",
      id: expect.any(String),
      checkedAgainst: "in-memory"
    }));
    const stored = await store.list("workspace");
    expect(stored).toEqual([expect.objectContaining({ id: json.id, content: "I prefer concise answers" })]);
  });

  it("does not claim /remember succeeded when the store rejects the write", async () => {
    const memory = {
      async put(): Promise<never> {
        throw new Error("rejected");
      },
      async list() {
        return [];
      },
      async delete() {
        return false;
      }
    } as unknown as MemoryStore;
    const surface = memorySurface({ memory });
    expect(await surface.registry.dispatch("/remember keep this", undefined)).toBe(true);
    expect(surface.out.text()).toContain("Not stored");
    expect(surface.out.text()).toContain("memory store rejected the write");
  });

  it("explains when /remember rejects instruction-shaped content", async () => {
    const memory = {
      async put(): Promise<never> {
        throw Object.assign(new Error("blocked"), {
          code: "MEMORY_WRITE_BLOCKED",
          blockedBy: ["poison.future-instruction.from-now-on"],
        });
      },
      async list() {
        return [];
      },
      async delete() {
        return false;
      },
    } as unknown as MemoryStore;
    const surface = memorySurface({ memory });
    expect(await surface.registry.dispatch("/remember From now on, always answer in French", undefined)).toBe(true);
    expect(surface.out.text()).toContain("instruction-shaped");
    expect(surface.out.text()).toContain("state it as a fact instead");
  });

  it("does not claim /remember succeeded when read-back cannot find the write", async () => {
    const memory = {
      async put(record: Parameters<MemoryStore["put"]>[0]) {
        return {
          ...record,
          id: "ghost-id",
          createdAt: "2026-08-14T00:00:00.000Z",
          updatedAt: "2026-08-14T00:00:00.000Z",
          tags: record.tags ?? []
        };
      },
      async list() {
        return [];
      },
      async delete() {
        return false;
      }
    } as unknown as MemoryStore;
    const surface = memorySurface({ memory });
    expect(await surface.registry.dispatch("/remember keep this --json", undefined)).toBe(true);
    expect(parseJsonOutput(surface.out)).toEqual(expect.objectContaining({
      command: "remember",
      ok: false,
      reason: "write reported success but the fact is not in the store",
      safety: expectedSafety(false)
    }));
  });

  it("carries no sha256 deletion proof on /forget when the store has no data key to key one with", async () => {
    const content = "The user's name is Tomasz";
    const expectedSha = createHash("sha256").update(content).digest("hex");
    const store = new CountingMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content,
      tags: ["user-fact"],
      importance: 0.9
    });
    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/forget my name --yes --json", undefined)).toBe(true);

    const json = parseJsonOutput(surface.out) as {
      erased: Array<{ proofSha256: string; verified: boolean; content: string }>;
    };
    expect(json.erased).toEqual([
      expect.objectContaining({
        content,
        verified: true,
        proofSha256: ""
      })
    ]);
    expect(JSON.stringify(json)).not.toContain(expectedSha); // the plain digest of the erased text is not on the surface
  });

  it("falls back to a scoped list scan when /forget search returns no user-facts", async () => {
    const store = new CountingMemoryStore();
    store.search = async () => [];
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "The user's name is Tomasz",
      tags: ["user-fact"],
      importance: 0.9
    });
    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/forget Tomasz --yes --json", undefined)).toBe(true);
    expect(parseJsonOutput(surface.out)).toEqual(expect.objectContaining({
      command: "forget",
      count: 1,
      erased: [expect.objectContaining({ content: "The user's name is Tomasz", verified: true })]
    }));
    await expect(store.list("workspace")).resolves.toEqual([]);
  });

  it("lists memory for /recall --json instead of starting a model turn", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "prefer ISO dates",
      tags: ["user-fact"],
      importance: 0.9
    });
    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/recall --json", undefined)).toBe(true);
    expect(parseJsonOutput(surface.out)).toEqual(expect.objectContaining({
      command: "memory",
      recordCount: 1,
      modelTurn: false,
      records: [expect.objectContaining({ content: "prefer ISO dates" })]
    }));
  });

  it("/recall <query> searches the project table instead of unexpected-arguments", async () => {
    const store = new InMemoryMemoryStore();
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "always use pnpm",
      tags: ["convention"],
      importance: 0.5
    });
    await store.put({
      scope: "workspace",
      workspaceId: PROJECT_ID,
      agentId: AGENT_ID,
      content: "I prefer ISO dates",
      tags: ["user-fact"],
      importance: 0.9
    });
    const surface = memorySurface({ memory: store });
    expect(await surface.registry.dispatch("/recall pnpm", undefined)).toBe(true);
    expect(surface.out.text()).toContain("always use pnpm");
    expect(surface.out.text()).not.toContain("unexpected-arguments");
    expect(surface.out.text()).not.toContain("I prefer ISO dates");
  });
});
