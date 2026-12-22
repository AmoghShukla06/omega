import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createCorePersonalTools, type Sandbox, type ToolExecutionContext } from "@omega/core";
import { startFakeDaytona, type FakeDaytona } from "./fake-daytona.fixture.js";
import { startFakeE2B, type FakeE2B } from "./fake-e2b.fixture.js";
import { createDaytonaSandbox, createE2BSandbox } from "./index.js";

const OLD = "line 1\nline 2\nline 3\n";
let daytona: FakeDaytona;
let e2b: FakeE2B;
beforeAll(async () => {
  daytona = await startFakeDaytona();
  e2b = await startFakeE2B();
});
afterAll(async () => {
  await daytona.close();
  await e2b.close();
});

/** The real `fetch`, except that file downloads fail while `failure` is set. */
let failure: 503 | 429 | "reset" | undefined;
const flakyFetch: typeof fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  if (
    failure !== undefined &&
    (init?.method ?? "GET") === "GET" &&
    /\/files(\/download)?\?/u.test(url)
  ) {
    if (failure === "reset") throw new TypeError("fetch failed");
    return new Response("upstream busy", { status: failure });
  }
  return fetch(input, init);
};
const open = {
  Daytona: () =>
    createDaytonaSandbox({ apiKey: daytona.apiKey, apiUrl: daytona.url, fetch: flakyFetch }),
  E2B: () =>
    createE2BSandbox({
      apiKey: e2b.apiKey,
      apiUrl: e2b.url,
      envdUrl: (id: string) => `${e2b.url}/envd/${id}`,
      fetch: flakyFetch,
    }),
};
const fileWrite = createCorePersonalTools({}).find((tool) => tool.name === "file_write")!;
const append = async (sandbox: Sandbox, path: string): Promise<Record<string, unknown>> =>
  (await fileWrite.execute({ path, content: "line 4\n", mode: "append" }, {
    sandbox,
  } as ToolExecutionContext)) as Record<string, unknown>;

describe.each(["Daytona", "E2B"] as const)("file_write append on %s", (provider) => {
  it.each([503, 429, "reset"] as const)(
    "keeps the file when reading it fails (%s)",
    async (how) => {
      const sandbox = await open[provider]();
      try {
        await sandbox.writeFile("log.txt", OLD);
        failure = how;
        const result = await append(sandbox, "log.txt");
        failure = undefined;
        expect(result.ok).toBe(false);
        expect(await sandbox.readFile("log.txt")).toBe(OLD);
        expect((await append(sandbox, "log.txt")).mode).toBe("append");
        expect(await sandbox.readFile("log.txt")).toBe(`${OLD}line 4\n`);
      } finally {
        failure = undefined;
        await sandbox.dispose?.();
      }
    },
    60_000,
  );

  it("creates a file that is not there", async () => {
    const sandbox = await open[provider]();
    try {
      await append(sandbox, "new.txt");
      expect(await sandbox.readFile("new.txt")).toBe("line 4\n");
    } finally {
      await sandbox.dispose?.();
    }
  }, 60_000);
});
