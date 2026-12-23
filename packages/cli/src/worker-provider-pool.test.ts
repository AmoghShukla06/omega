import type { ModelProvider, ModelRequest, ModelResponse } from "@omega/core";
import { describe, expect, it } from "vitest";
import { createWorkerEndpointPool, workerEndpointUrls } from "./worker-provider-pool.js";

function provider(id: string, generate: ModelProvider["generate"]): ModelProvider {
  return { id, supports: ["text"], generate };
}

const request = {} as ModelRequest;

function response(content: string): ModelResponse {
  return { content };
}

describe("worker provider endpoint pool", () => {
  it("uses a second endpoint while the first endpoint is busy", async () => {
    let releaseFirst!: () => void;
    const first = provider(
      "first",
      () =>
        new Promise<ModelResponse>((resolve) => {
          releaseFirst = () => resolve(response("first"));
        }),
    );
    const calls: string[] = [];
    const second = provider("second", async () => {
      calls.push("second");
      return response("second");
    });
    const pool = createWorkerEndpointPool("local-model", [first, second]);

    const firstRun = pool.generate(request);
    await Promise.resolve();
    await expect(pool.generate(request)).resolves.toEqual(response("second"));
    releaseFirst();
    await expect(firstRun).resolves.toEqual(response("first"));
    expect(calls).toEqual(["second"]);
  });

  it("fails over to another endpoint after a transport error", async () => {
    const calls: string[] = [];
    const first = provider("first", async () => {
      calls.push("first");
      throw new Error("endpoint down");
    });
    const second = provider("second", async () => {
      calls.push("second");
      return response("ok");
    });

    await expect(
      createWorkerEndpointPool("local-model", [first, second]).generate(request),
    ).resolves.toEqual(response("ok"));
    expect(calls).toEqual(["first", "second"]);
  });

  it("accepts repeated --base-url flags and ignores empty values", () => {
    expect(
      workerEndpointUrls(
        [
          "--provider",
          "chat-completions",
          "--base-url",
          "http://one/v1",
          "--base-url",
          " ",
          "--base-url",
          "http://two/v1",
        ],
        {},
      ),
    ).toEqual(["http://one/v1", "", "http://two/v1"].filter(Boolean));
    expect(workerEndpointUrls([], { OMEGA_MODEL_BASE_URL: " http://one/v1 " })).toEqual([
      "http://one/v1",
    ]);
  });
});
