// DelegateSocietyOptions: defaultDepth, maxConcurrentSubtasks and termination. The limits the tool
// checks when you build it, what it tells the model, and a delegation that runs out of time.
import {
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  type DelegateSocietyOptions,
  type ModelProvider
} from "@omega/core";
import { callTool } from "../delegate-call.ts";

const members: ModelProvider = {
  id: "members",
  supports: ["text"],
  billing: "free",
  generate: async () => ({ content: "Noted." })
};
const PLAN = ["prices", "limits"].map((id) => ({
  id, objective: `List the ${id} of each tier`, role: "explore", dependsOn: [], successCriterion: id
}));

function build(options: Partial<DelegateSocietyOptions>) {
  try {
    return createDelegateSocietyTool({ workerProvider: members, ...options });
  } catch (error) {
    return (error as Error).message; // (1)
  }
}

export async function main() {
  const tool = build({ maxConcurrentSubtasks: 4 });
  const advertised = typeof tool === "string" ? {} : tool.annotations?.metadata ?? {};
  const slow = build({
    decompositionProvider: createMockDecompositionProvider(PLAN),
    maxPeerRounds: 0,
    termination: { maxWallClockMs: 50 }, // (2)
    workerExecutor: async ({ subtaskId }) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return `listed ${subtaskId}`;
    }
  });
  const timedOut = typeof slow === "string"
    ? undefined
    : await callTool(slow, { task: "Compare the plan tiers" });
  return {
    tooDeep: build({ defaultDepth: 4 }),
    noRoles: build({ defaultRoles: [] }),
    noWidth: build({ maxConcurrentSubtasks: 0 }),
    advertised: {
      maxDepth: advertised["maxDepth"],
      maxRoles: advertised["maxRoles"],
      maxConcurrentSubtasks: advertised["maxConcurrentSubtasks"] // (3)
    },
    timedOut: { ok: timedOut?.ok, terminationReason: timedOut?.terminationReason }
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
