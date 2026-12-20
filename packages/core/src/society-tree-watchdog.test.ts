/** A swarm hold parks new work until release; it never fails the run. */
import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createSocietyTreeControl,
  runSocietyTree,
  type Charter,
} from "./society-tree.js";

const charter: Charter = {
  goal: "Inspect the evidence",
  successCriteria: ["inspected"],
  budget: { steps: 1, depthRemaining: 0 },
  authorityScope: ["inspect"],
};

const candidates = [{ id: "researcher", name: "Researcher", capabilities: "research inspect" }];

it("parks new work while the swarm is held and completes it after release", async () => {
  const control = createSocietyTreeControl();
  control.hold("no member made progress for 10 minutes");
  let workerCalls = 0;

  const pending = runSocietyTree(
    charter,
    candidates,
    {},
    {
      control,
      runtimeOptions: {
        roleSource: "fixed",
        decompositionProvider: createMockDecompositionProvider([
          {
            id: "inspect",
            objective: "Inspect evidence",
            role: "researcher",
            dependsOn: [],
            successCriterion: "inspected",
          },
        ]),
        workerExecutor: async () => {
          workerCalls += 1;
          return "inspected";
        },
      },
    },
  );

  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(control.getWorkBlockReason()).toBe("swarm held: no member made progress for 10 minutes");
  expect(workerCalls).toBe(0);
  control.release("operator resumed the swarm");
  const result = await pending;
  expect(workerCalls).toBe(1);
  expect(result.rootResult.terminationReason).not.toContain("swarm held");
});

describe("SocietyTreeControl watchdog contract", () => {
  it("releases admission after the hold is released", () => {
    const control = createSocietyTreeControl();
    control.hold("watchdog");
    expect(control.getWorkBlockReason()).toContain("swarm held");
    control.release("operator resumed the swarm");
    expect(control.getWorkBlockReason()).toBeUndefined();
  });
});
