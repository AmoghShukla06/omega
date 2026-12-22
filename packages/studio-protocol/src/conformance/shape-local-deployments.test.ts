import { expect, it } from "vitest";
import { exerciseLocalDeployments } from "./shape-local-deployments.js";
import type { StudioShapeCall } from "./shape-runs.js";

function recording(list: unknown): { call: StudioShapeCall; paths: string[] } {
  const paths: string[] = [];
  const call: StudioShapeCall = async (method, path) => {
    paths.push(`${method} ${path}`);
    return {
      status: 200,
      body: path === "/studio/v1/deployments" ? list : undefined,
      text: "",
      headers: new Headers(),
    };
  };
  return { call, paths };
}

const REFUSALS = [
  "GET /studio/v1/deployments",
  "GET /studio/v1/deployments?source=no-such-source",
  "GET /studio/v1/deployments/no-such-deployment",
  "GET /studio/v1/deployments/no-such-deployment/events",
  "GET /studio/v1/deployments/no-such-deployment/events?limit=0",
];

it("reads the first listed deployment and its events, and reports nothing as not applicable", async () => {
  const { call, paths } = recording([{ name: "alpha one" }, { name: "beta" }]);
  expect(await exerciseLocalDeployments(call)).toEqual([]);
  expect(paths).toEqual([
    ...REFUSALS,
    "GET /studio/v1/deployments/alpha%20one",
    "GET /studio/v1/deployments/alpha%20one/events?limit=1",
  ]);
});

it("with no listed deployment (or a list body that does not conform), reports the two reads of one as not applicable", async () => {
  for (const list of [[], null, undefined, { name: "alpha" }, [null], [{ name: 7 }]]) {
    const { call, paths } = recording(list);
    expect(await exerciseLocalDeployments(call)).toEqual([
      "getLocalDeployment 200",
      "listLocalDeploymentEvents 200",
    ]);
    expect(paths).toEqual(REFUSALS);
  }
});
