import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { expect, it } from "vitest";

import { createAgentLoopExecutor } from "./harness-os/managed/agent-loop/executor.js";
import { createWorkQueue } from "./harness-os/process-queue/index.js";
import { createManagedSocietyWorker } from "./managed-member-model-scope.js";
import { createMockDecompositionProvider, runSociety, type SocietyRunResult, type SocietyRuntimeOptions } from "./society-runtime.js";
import {
  adapter, ANSWER, context, delegatingRoot, fixtureTool, GOAL, MEMBER, nestedInput, OTHER, OTHER_ANSWER, OTHER_TEXT, PIN,
  pinFields, result, rootToolResults,
} from "./subagent-model-round5.fixture.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelResponse } from "./types.js";

const candidates = [{ id: MEMBER, name: "Member one", capabilities: "audit the fixture module" }];
const roles = [{ name: "audit", description: "audit the fixture module", required: true }];
const policy = { quorum: 1, societyId: "fixture-audit" };
const subtask = { id: "audit", objective: GOAL, role: "review", dependsOn: [], successCriterion: "Fixture audited" };
const plainId = `${policy.societyId}/${subtask.id}`;
const outcomeFor = (queueFilePath: string, resume: boolean, objective = GOAL): SocietyRuntimeOptions => ({
  roles, emergenceProvider: createMockEmergenceProvider(),
  decompositionProvider: createMockDecompositionProvider([{ ...subtask, objective }]),
  // A reworded objective is a new plan, so resuming onto it is an explicit re-plan.
  decompositionAuthority: "fixed", durableDispatch: { queueFilePath, resume, ...(objective === GOAL ? {} : { replan: true }) },
});

async function queueFile(): Promise<string> {
  const { workspace } = await context();
  return path.join(workspace.rootDir, "queue.jsonl");
}

function doneResult(queueFilePath: string, workItemId = plainId) {
  return createWorkQueue({ filePath: queueFilePath }).list({ state: "done" })
    .find(({ payload }) => payload["workItemId"] === workItemId)?.result;
}

async function managedSociety(queueFilePath: string, options: {
  resume?: boolean;
  mode?: "fixed" | "allowed-list explicit" | "inherit";
  route?: NonNullable<ModelProvider["route"]>;
  reply?: ModelResponse;
  executorOnly?: boolean;
  objective?: string;
} = {}) {
  const { resume = false, mode, route = PIN, reply = ANSWER, executorOnly = false, objective = GOAL } = options;
  const root = delegatingRoot(undefined, reply);
  const member = adapter("member-adapter", route, () => reply);
  let society: SocietyRunResult | undefined;
  const outcome = await createAgentLoopExecutor({
    provider: root.provider, resolveModelProvider: () => member.provider,
    buildTools: (provider, _spec, _ctx, runtime) => [fixtureTool("fixture_delegate", async () => {
      const worker = executorOnly ? { workerExecutor: createManagedSocietyWorker(runtime, () => nestedInput) }
        : { workerProvider: provider };
      society = await runSociety(GOAL, candidates, policy, { ...outcomeFor(queueFilePath, resume, objective), ...worker });
      return { member: society.mergedArtifact };
    })],
  }).executeTask(await context(mode === undefined ? {} : mode === "inherit" ? { subagentModelPolicy: { mode } }
    : pinFields(mode, `${route.providerId}/${route.modelId}`)));

  expect(outcome.kind, result(outcome).failureReason).toBe("completed");
  expect(society).toBeDefined();
  return { society: society!, member, root };
}

function expectPinnedRerun(
  { society, member, root }: Awaited<ReturnType<typeof managedSociety>>,
  reason = "work changed: subagent model",
) {
  expect(society.durableDispatch).toMatchObject({
    resumedSubtaskIds: [], completed: 1, errors: [],
    rerunSubtasks: [{ subtaskId: subtask.id, reason, workItemId: expect.stringMatching(/^fixture-audit\/audit#[a-f0-9]{64}$/) }],
  });
  expect(rootToolResults(root.generate)).not.toContain(OTHER_TEXT);
  expect(society.mergedArtifact).not.toContain(OTHER_TEXT);
  expect(rootToolResults(root.generate)).toContain(ANSWER.content);
  expect(society.mergedArtifact).toContain(ANSWER.content);
  expect(member.generate).toHaveBeenCalled();
}

it.each([false, true])("reruns work under a different pin (executor only: %s)", async (executorOnly) => {
  const queueFilePath = await queueFile();
  const { society: previous } = await managedSociety(queueFilePath, { mode: "fixed", route: OTHER, reply: OTHER_ANSWER, executorOnly });
  expect(previous.durableDispatch?.completed).toBe(1);
  expect(previous.mergedArtifact).toContain(OTHER_TEXT);

  const resumed = await managedSociety(queueFilePath, { resume: true, mode: "fixed", executorOnly });
  expectPinnedRerun(resumed);
  const rerunId = resumed.society.durableDispatch?.rerunSubtasks[0]?.workItemId;
  expect(doneResult(queueFilePath)?.["workPartsSha256"]).toMatchObject({ subagentModel: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(doneResult(queueFilePath, rerunId)?.["workPartsSha256"]).toMatchObject({ subagentModel: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(doneResult(queueFilePath, rerunId)?.["workPartsSha256"]).not.toEqual(doneResult(queueFilePath)?.["workPartsSha256"]);

  const again = await managedSociety(queueFilePath, { resume: true, mode: "fixed", executorOnly });
  expect(again.society.durableDispatch).toMatchObject({ resumedSubtaskIds: ["audit"], rerunSubtasks: [] });
  expect(again.member.generate).not.toHaveBeenCalled();
  expect(rootToolResults(again.root.generate)).toContain(ANSWER.content);
});

it.each([false, true])("reruns older work under a pin without a recorded pin digest (omit all part digests: %s)", async (omitParts) => {
  const queueFilePath = await queueFile();
  const offList = adapter("other-adapter", OTHER, () => OTHER_ANSWER);
  const previous = await runSociety(GOAL, candidates, policy, { ...outcomeFor(queueFilePath, false), workerProvider: offList.provider });
  expect(previous.durableDispatch?.completed).toBe(1);
  expect(previous.mergedArtifact).toContain(OTHER_TEXT);
  expect(doneResult(queueFilePath)?.["workPartsSha256"]).not.toHaveProperty("subagentModel");
  if (omitParts) {
    const log = await readFile(queueFilePath, "utf8");
    await writeFile(queueFilePath, log.replace(/,"workPartsSha256":\{[^}]*\}/g, ""));
    expect(doneResult(queueFilePath)).not.toHaveProperty("workPartsSha256");
  }

  expectPinnedRerun(await managedSociety(queueFilePath, { resume: true, mode: "fixed" }));
});

it("reruns work when the policy mode changes at the same model route", async () => {
  const queueFilePath = await queueFile();
  const { society: previous } = await managedSociety(queueFilePath, { mode: "fixed", reply: OTHER_ANSWER });
  expect(previous.mergedArtifact).toContain(OTHER_TEXT);

  const resumed = await managedSociety(queueFilePath, { resume: true, mode: "allowed-list explicit" });
  expectPinnedRerun(resumed);
});

it("names the objective and subagent model in work-part order", async () => {
  const queueFilePath = await queueFile();
  await managedSociety(queueFilePath, { mode: "fixed", route: OTHER, reply: OTHER_ANSWER });

  const resumed = await managedSociety(queueFilePath, { resume: true, mode: "fixed", objective: "Audit the fixture module and its tests." });
  expectPinnedRerun(resumed, "work changed: objective, subagent model");
});

it("reuses a society artifact produced under the same pin", async () => {
  const queueFilePath = await queueFile();
  const previous = await managedSociety(queueFilePath, { mode: "fixed" });
  expect(previous.society.durableDispatch?.completed).toBe(1);
  expect(previous.society.mergedArtifact).toContain(ANSWER.content);

  const resumed = await managedSociety(queueFilePath, { resume: true, mode: "fixed" });
  expect(resumed.society.durableDispatch).toMatchObject({ resumedSubtaskIds: ["audit"], rerunSubtasks: [] });
  expect(resumed.member.generate).not.toHaveBeenCalled();
  expect(rootToolResults(resumed.root.generate)).toContain(ANSWER.content);
});

it.each([undefined, "inherit"] as const)("preserves carried work digests without a pin (policy: %s)", async (mode) => {
  const queueFilePath = await queueFile();
  const { society } = await managedSociety(queueFilePath, { ...(mode === undefined ? {} : { mode }) });
  expect(society.durableDispatch?.completed).toBe(1);
  // The carried JSON field order is part of the aggregate digest.
  const legacyWork = {
    objective: subtask.objective,
    role: subtask.role,
    successCriterion: subtask.successCriterion,
    dependsOn: subtask.dependsOn,
    dependencyArtifactSha256: [],
  };
  const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value ?? null)).digest("hex");
  expect(doneResult(queueFilePath)).toMatchObject({ workSha256: sha256(legacyWork) });
  expect(doneResult(queueFilePath)?.["workPartsSha256"]).toEqual(
    Object.fromEntries(Object.entries(legacyWork).map(([key, value]) => [key, sha256(value)])),
  );
});

it("reuses an unpinned artifact under inherit across provider routes", async () => {
  const queueFilePath = await queueFile();
  const offList = adapter("other-adapter", OTHER, () => OTHER_ANSWER);
  const previous = await runSociety(GOAL, candidates, policy, { ...outcomeFor(queueFilePath, false), workerProvider: offList.provider });
  expect(previous.durableDispatch?.completed).toBe(1);

  const resumed = await managedSociety(queueFilePath, { resume: true, mode: "inherit" });
  expect(resumed.society.durableDispatch).toMatchObject({ resumedSubtaskIds: ["audit"], rerunSubtasks: [] });
  expect(rootToolResults(resumed.root.generate)).toContain(OTHER_TEXT);
});

it("reruns pinned work when the pin is removed", async () => {
  const queueFilePath = await queueFile();
  const previous = await managedSociety(queueFilePath, { mode: "fixed", route: OTHER, reply: OTHER_ANSWER });
  expect(previous.society.mergedArtifact).toContain(OTHER_TEXT);

  const resumed = await managedSociety(queueFilePath, { resume: true });
  expect(resumed.society.durableDispatch).toMatchObject({
    resumedSubtaskIds: [], completed: 1, errors: [], rerunSubtasks: [{ subtaskId: "audit", reason: "work changed: subagent model" }],
  });
  expect(rootToolResults(resumed.root.generate)).not.toContain(OTHER_TEXT);
  expect(resumed.society.mergedArtifact).not.toContain(OTHER_TEXT);
  expect(resumed.society.mergedArtifact).toContain(ANSWER.content);
});
