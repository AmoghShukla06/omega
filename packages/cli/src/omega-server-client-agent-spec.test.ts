import { afterEach, expect, it, vi } from "vitest";
import { claimRemoteRun } from "./omega-server-client.js";

const parse = vi.hoisted((): { fail: unknown } => ({ fail: undefined }));
vi.mock("@omega/core", async (importOriginal) => {
  const core = await importOriginal<typeof import("@omega/core")>();
  return {
    ...core,
    parseAgentSpec: (value: unknown) => {
      if (parse.fail !== undefined) throw parse.fail;
      return core.parseAgentSpec(value);
    },
  };
});

afterEach(() => {
  parse.fail = undefined;
  vi.unstubAllGlobals();
});

const claim = (agent: unknown): Promise<unknown> => {
  vi.stubGlobal(
    "fetch",
    async () => new Response(JSON.stringify({ record: { id: "run_demo", agent } })),
  );
  return claimRemoteRun("http://127.0.0.1:8787", { enabled: false, headers: {} }, {});
};

it("names the server when its run record holds an agent spec core refuses", async () => {
  await expect(claim({ id: "demo" })).rejects.toThrow(
    "Omega server returned a run record with an invalid agent spec: Invalid AgentSpec:\n",
  );
});

it.each([
  ["a runtime error", new TypeError("x is not a function")],
  ["a runtime error with the refusal's text", new TypeError("Invalid AgentSpec:\n$: x")],
  ["an error with a code", Object.assign(new Error("Invalid AgentSpec:\n$: x"), { code: "EIO" })],
  ["another failure", new Error("Unexpected state")],
])("passes %s from the parser through unchanged", async (_name, failure) => {
  parse.fail = failure;
  await expect(claim({ id: "demo" })).rejects.toBe(failure);
});
