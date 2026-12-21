import { describe, expect, it } from "vitest";
import { ChatSlashRegistry } from "../chat-slash-registry.js";
import {
  buildPrCommentsReceipt,
  createPrCommentsSlashCommand,
  type ChatPrCommentsReceipt
} from "./pr-comments-surface.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

function capture(): { readonly stdout: { write(value: string): boolean }; readonly text: () => string } {
  const chunks: string[] = [];
  return {
    stdout: {
      write(value: string): boolean {
        chunks.push(value);
        return true;
      }
    },
    text: () => chunks.join("")
  };
}

function createSurface(globalJson = false, workflowReceipt?: ChatWorkflowTurnReceipt) {
  const out = capture();
  const registry = new ChatSlashRegistry<undefined>().register(createPrCommentsSlashCommand<undefined>({
    io: { stdout: out.stdout },
    json: globalJson,
    sessionId: "session-a",
    projectId: "project-a",
    workspaceRoot: "/workspace",
    getProviderId: () => "fixture-provider",
    getModel: () => "fixture-model",
    ...(workflowReceipt !== undefined ? { getLastWorkflowReceipt: () => workflowReceipt } : {})
  }));
  return { out, registry };
}

function fixtureReceipt(ref = "123"): ChatPrCommentsReceipt {
  return buildPrCommentsReceipt({
    io: {},
    json: false,
    sessionId: "session-a",
    projectId: "project-a",
    workspaceRoot: "/workspace",
    getProviderId: () => "fixture-provider",
    getModel: () => "fixture-model"
  }, ref);
}

function onePrCommentsReceipt(output: string): ChatPrCommentsReceipt {
  const line = output.split("\n").find((candidate) => candidate.startsWith("{\"prComments\":"));
  expect(line).toBeDefined();
  return (JSON.parse(line!) as { readonly prComments: ChatPrCommentsReceipt }).prComments;
}

const EXPECTED_SURFACE_SAFETY = {
  runsShell: false,
  fetchesNetwork: false,
  readsSecrets: false,
  modelTurn: false
} as const;

const EXPECTED_SAFETY_POSTURE = {
  receiptOnly: true,
  commandGuidanceOnly: true,
  liveExecutionSupportedNow: false,
  currentTurn: {
    ...EXPECTED_SURFACE_SAFETY,
    readsWorkspace: false,
    writesWorkspace: false,
    startsServer: false,
    launchesBrowser: false,
    mutatesGit: false
  },
  listedGhCommandsIfCopiedByUser: {
    runsShell: true,
    fetchesNetwork: true,
    mayReadGitHubAuth: true,
    mutatesRemote: false,
    writesWorkspace: false
  }
} as const;

describe("pr comments chat surface", () => {
  it("builds typed inspection and execution plans without live execution", () => {
    const receipt = fixtureReceipt("123");

    expect(receipt.command).toBe("/pr-comments --json");
    expect(receipt.sourceCommand).toBe("/pr-comments 123 --json");
    expect(receipt.safety).toEqual(EXPECTED_SURFACE_SAFETY);
    expect(receipt.commands).toEqual({
      comments: "gh pr view 123 --comments",
      reviewThreads: "gh pr view 123 --json comments,reviews,reviewThreads",
      checks: "gh pr checks 123",
      diff: "gh pr diff 123",
      localReview: ["/review", "/code-review", "/security-review", "/handoff --json"]
    });
    expect(receipt.inspectionPlan).toEqual({
      status: "guidance",
      liveExecutionSupportedNow: false,
      ghCommands: [
        {
          id: "comments",
          kind: "github-cli",
          classification: "timeline-comments",
          command: "gh pr view 123 --comments",
          outputFormat: "human",
          expectedJsonFields: [],
          executesNow: false,
          liveExecutionSupportedNow: false
        },
        {
          id: "reviewThreads",
          kind: "github-cli",
          classification: "structured-review-threads",
          command: "gh pr view 123 --json comments,reviews,reviewThreads",
          outputFormat: "json",
          expectedJsonFields: ["comments", "reviews", "reviewThreads"],
          executesNow: false,
          liveExecutionSupportedNow: false
        },
        {
          id: "checks",
          kind: "github-cli",
          classification: "ci-check-status",
          command: "gh pr checks 123",
          outputFormat: "human",
          expectedJsonFields: [],
          executesNow: false,
          liveExecutionSupportedNow: false
        },
        {
          id: "diff",
          kind: "github-cli",
          classification: "pull-request-diff",
          command: "gh pr diff 123",
          outputFormat: "human",
          expectedJsonFields: [],
          executesNow: false,
          liveExecutionSupportedNow: false
        }
      ],
      expectedJsonFields: {
        comments: [],
        reviewThreads: ["comments", "reviews", "reviewThreads"],
        checks: [],
        diff: []
      },
      localReviewCommands: [
        {
          command: "/review",
          classification: "general-review",
          executesNow: false,
          liveExecutionSupportedNow: false
        },
        {
          command: "/code-review",
          classification: "code-review",
          executesNow: false,
          liveExecutionSupportedNow: false
        },
        {
          command: "/security-review",
          classification: "security-review",
          executesNow: false,
          liveExecutionSupportedNow: false
        },
        {
          command: "/handoff --json",
          classification: "handoff-package",
          executesNow: false,
          liveExecutionSupportedNow: false
        }
      ],
      safetyPosture: EXPECTED_SAFETY_POSTURE
    });
    expect(receipt.bridge).toEqual({
      protocol: "omega-chat-pr-comments-bridge/v0",
      command: "/pr-comments --json",
      sourceCommand: "/pr-comments 123 --json",
      kind: "pr-comments",
      request: { ref: "123", source: "explicit-ref" },
      status: "guidance",
      mode: "guidance-only-pr-review-comment-inspection",
      chatExecutes: "no-shell-no-network",
      ghCommands: [
        {
          id: "comments",
          command: "gh pr view 123 --comments",
          classification: "timeline-comments",
          outputFormat: "human",
          executesNow: false
        },
        {
          id: "reviewThreads",
          command: "gh pr view 123 --json comments,reviews,reviewThreads",
          classification: "structured-review-threads",
          outputFormat: "json",
          executesNow: false
        },
        {
          id: "checks",
          command: "gh pr checks 123",
          classification: "ci-check-status",
          outputFormat: "human",
          executesNow: false
        },
        {
          id: "diff",
          command: "gh pr diff 123",
          classification: "pull-request-diff",
          outputFormat: "human",
          executesNow: false
        }
      ],
      localReviewCommands: [
        { command: "/review", classification: "general-review", executesNow: false },
        { command: "/code-review", classification: "code-review", executesNow: false },
        { command: "/security-review", classification: "security-review", executesNow: false },
        { command: "/handoff --json", classification: "handoff-package", executesNow: false }
      ],
      liveExecutionSupportedNow: false,
      shellExecution: false,
      networkFetch: false,
      secretReads: false,
      workspaceWrites: false,
      gitMutation: false,
      modelTurn: false,
      commandExecution: false
    });
    expect(receipt.executionPlan).toEqual({
      status: "not-supported",
      liveExecutionSupportedNow: false,
      executesGhCommandsNow: false,
      executesLocalReviewCommandsNow: false,
      shellCommands: [],
      networkRequests: [],
      secretReads: [],
      workspaceWrites: [],
      safetyPosture: EXPECTED_SAFETY_POSTURE
    });
  });

  it("emits the inspection and execution plans in JSON mode", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/review-comments 123 --json", undefined)).resolves.toBe(true);

    const receipt = onePrCommentsReceipt(surface.out.text());
    expect(receipt.request).toEqual({ ref: "123", source: "explicit-ref" });
    expect(receipt.bridge).toEqual(expect.objectContaining({
      protocol: "omega-chat-pr-comments-bridge/v0",
      command: "/pr-comments --json",
      sourceCommand: "/pr-comments 123 --json",
      kind: "pr-comments",
      request: { ref: "123", source: "explicit-ref" },
      mode: "guidance-only-pr-review-comment-inspection",
      chatExecutes: "no-shell-no-network",
      shellExecution: false,
      networkFetch: false,
      commandExecution: false
    }));
    expect(receipt.bridge.ghCommands.map((command) => command.command)).toEqual([
      "gh pr view 123 --comments",
      "gh pr view 123 --json comments,reviews,reviewThreads",
      "gh pr checks 123",
      "gh pr diff 123"
    ]);
    expect(receipt.inspectionPlan.ghCommands.map((command) => command.classification)).toEqual([
      "timeline-comments",
      "structured-review-threads",
      "ci-check-status",
      "pull-request-diff"
    ]);
    expect(receipt.inspectionPlan.expectedJsonFields.reviewThreads).toEqual(["comments", "reviews", "reviewThreads"]);
    expect(receipt.inspectionPlan.localReviewCommands.map((command) => command.command)).toEqual([
      "/review",
      "/code-review",
      "/security-review",
      "/handoff --json"
    ]);
    expect(receipt.executionPlan).toEqual(expect.objectContaining({
      status: "not-supported",
      liveExecutionSupportedNow: false,
      executesGhCommandsNow: false,
      executesLocalReviewCommandsNow: false,
      shellCommands: [],
      networkRequests: [],
      secretReads: [],
      workspaceWrites: []
    }));
    expect(receipt.executionPlan.safetyPosture.currentTurn).toEqual(EXPECTED_SAFETY_POSTURE.currentTurn);
  });

  it("keeps human output explicit about guidance status and no execution", async () => {
    const surface = createSurface();

    await expect(surface.registry.dispatch("/pr-comments", undefined)).resolves.toBe(true);

    const text = surface.out.text();
    expect(text).toContain("status       : guidance");
    expect(text).toContain("bridge       : omega-chat-pr-comments-bridge/v0 · guidance-only-pr-review-comment-inspection");
    expect(text).toContain("live exec    : false (guidance only)");
    expect(text).toContain("gh classes   : comments=timeline-comments | reviewThreads=structured-review-threads | checks=ci-check-status | diff=pull-request-diff");
    expect(text).toContain("json fields  : reviewThreads[comments,reviews,reviewThreads]");
    expect(text).toContain("execution    : no gh commands run | no local reviews run");
    expect(text).toContain("safety       : does not run shell | no network fetch | no secret reads | no model turn");
  });

  it("fetches a self-hosted GitLab diff and queues it as a governed review turn", async () => {
    const out = capture();
    const requests: { url: string; headers: Record<string, string> }[] = [];
    let queuedPrompt: string | undefined;
    const fetch = async (url: string, init?: { readonly headers?: Record<string, string> }) => {
      requests.push({ url, headers: init?.headers ?? {} });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ changes: [{ diff: "diff --git a/src/app.ts b/src/app.ts\\n@@ -1 +1 @@\\n-old\\n+new" }] })
      } as Response;
    };
    const registry = new ChatSlashRegistry<undefined>().register(createPrCommentsSlashCommand<undefined>({
      io: {
        stdout: out.stdout,
        env: { GITLAB_TOKEN: "gitlab-secret", GITLAB_HOST: "https://git.example.com" },
        fetch: fetch as unknown as typeof globalThis.fetch
      },
      json: false,
      sessionId: "session-a",
      projectId: "project-a",
      workspaceRoot: "/workspace",
      getProviderId: () => "fixture-provider",
      getModel: () => "fixture-model",
      queueModelTurn: (prompt) => { queuedPrompt = prompt; }
    }));

    await expect(registry.dispatch("/pr-comments https://git.example.com/group/project/-/merge_requests/7 --review --json", undefined)).resolves.toBe(true);

    expect(requests).toEqual([{
      url: "https://git.example.com/api/v4/projects/group%2Fproject/merge_requests/7/changes",
      headers: { "PRIVATE-TOKEN": "gitlab-secret", Accept: "application/json" }
    }]);
    expect(queuedPrompt).toContain("Review the hosted merge request at https://git.example.com/group/project/-/merge_requests/7.");
    expect(queuedPrompt).toContain("diff --git a/src/app.ts b/src/app.ts");
    expect(JSON.parse(out.text())).toEqual({
      hostedReview: {
        protocol: "omega-chat-hosted-review/v0",
        status: "queued",
        provider: "gitlab",
        ref: "https://git.example.com/group/project/-/merge_requests/7",
        diff: { chars: 61, truncated: false },
        execution: { networkFetch: true, modelTurn: true }
      }
    });
  });

  it.each([
    ["https://review.attacker.dev/acme/app/pull/1", "GH_HOST=review.attacker.dev"],
    ["https://git.attacker.dev/group/project/-/merge_requests/7", "GITLAB_HOST=https://git.attacker.dev"]
  ])("never sends a token to an unconfigured host (%s)", async (ref, hint) => {
    const out = capture();
    let fetched = 0;
    const registry = new ChatSlashRegistry<undefined>().register(createPrCommentsSlashCommand<undefined>({
      io: {
        stdout: out.stdout,
        env: { GITHUB_TOKEN: "github-secret", GITLAB_TOKEN: "gitlab-secret" },
        fetch: (async () => { fetched += 1; throw new Error("no network"); }) as unknown as typeof globalThis.fetch
      },
      json: false,
      sessionId: "session-a",
      projectId: "project-a",
      workspaceRoot: "/workspace",
      getProviderId: () => "fixture-provider",
      getModel: () => "fixture-model",
      queueModelTurn: () => { throw new Error("must not queue"); }
    }));

    await expect(registry.dispatch(`/pr-comments ${ref} --review`, undefined)).resolves.toBe(true);

    expect(fetched).toBe(0);
    expect(out.text()).toContain(hint);
    expect(out.text()).not.toContain("secret");
  });

  it("threads latest workflow cockpit evidence through receipts and argument errors", async () => {
    const surface = createSurface(false, prCommentsWorkflowReceipt());

    await expect(surface.registry.dispatch("/pr-comments 123 --json", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/pr-comments", undefined)).resolves.toBe(true);
    await expect(surface.registry.dispatch("/pr-comments 123 extra --json", undefined)).resolves.toBe(true);

    const receipt = onePrCommentsReceipt(surface.out.text()) as ChatPrCommentsReceipt & {
      readonly workflow: {
        readonly summary: string;
        readonly blocker: string;
        readonly last: { readonly available: boolean };
      };
    };
    expect(receipt.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /pr-comments --json before claiming PR review-comment readiness.",
      blocker: "needs setup: next action Inspect /pr-comments --json before claiming PR review-comment readiness.",
      last: { available: true }
    });
    expect(receipt.safety).toEqual(EXPECTED_SURFACE_SAFETY);
    expect(surface.out.text()).toContain("workflow     : needs setup: next action Inspect /pr-comments --json before claiming PR review-comment readiness.");

    const error = JSON.parse(surface.out.text().split("\n").find((line) => line.startsWith("{\"commandError\":"))!) as {
      commandError: {
        workflow: { summary: string; last: { available: boolean } };
      };
    };
    expect(error.commandError.workflow).toMatchObject({
      summary: "needs setup: next action Inspect /pr-comments --json before claiming PR review-comment readiness.",
      last: { available: true }
    });
  });
});

function prCommentsWorkflowReceipt(): ChatWorkflowTurnReceipt {
  return {
    protocol: "omega-chat-workflow-turn-receipt/v0",
    routeMode: "organism",
    source: "classifier",
    classifier: {
      route: "organism",
      reason: "PR review comments need workflow evidence",
      signalCount: 3,
      signals: ["review", "github comments", "task distribution"],
      suggestedTool: "run_task_tree"
    },
    routeControl: true,
    execution: {
      modelTurn: true,
      suggestedTool: "run_task_tree",
      organismStatus: {
        toolCalled: true,
        toolName: "organism_status",
        resultId: "organism-status-pr-comments",
        ok: false,
        fullCapabilityVisible: false,
        taskTreeCoreReady: true,
        statusOrgansReady: true,
        threeLaneToolsReady: true,
        nextActions: ["Inspect /pr-comments --json before claiming PR review-comment readiness."]
      },
      taskTree: {
        expected: true,
        toolCalled: true,
        toolName: "run_task_tree",
        phase: "drive",
        stopReason: "preflight-blocked"
      }
    }
  };
}
