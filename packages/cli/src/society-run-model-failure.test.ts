/**
 * `omega society run` when every member's model call fails: the report names the cause (the host that was not
 * reached, or the provider's own message) and the fix, on every route. The model is scripted; no network.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "@omega/core";
import { runSocietyRunSubcommand, type SocietyRunReport } from "./society-run-command.js";
import { watchSocietyModel } from "./society/run-failure.js";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "omega-society-failure-"));
  // The society waits up to 8 s between a member's retries; the runs' own limits (60 s and more) stay as they are.
  const realSetTimeout = globalThis.setTimeout;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    run: () => void,
    ms?: number,
    ...args: []
  ) =>
    realSetTimeout(
      run,
      ms !== undefined && ms >= 100 && ms <= 10_000 ? 1 : ms,
      ...args,
    )) as typeof setTimeout);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

const unreachable = (): Error =>
  Object.assign(new TypeError("fetch failed"), {
    cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
      code: "ECONNREFUSED",
      address: "127.0.0.1",
      port: 1,
    }),
  });
const unknownModel = (): Error =>
  new Error(
    'Model provider nosuch-model failed: 404 {"error":{"message":"The model nosuch-model does not exist","type":"invalid_request_error"}}',
  );

const failing = (error: () => Error): ModelProvider => ({
  id: "scripted-failure",
  supports: ["text"],
  async generate(): Promise<ModelResponse> {
    throw error();
  },
});

async function run(
  route: string,
  provider: ModelProvider,
  json = true,
  more: readonly string[] = [],
) {
  let out = "";
  let err = "";
  const code = await runSocietyRunSubcommand(
    [
      "--goal",
      "Say hi",
      "--route",
      route,
      "--model",
      "openai:nosuch-model",
      ...(json ? ["--json"] : []),
      ...more,
    ],
    {
      stdout: {
        write: (chunk: string) => {
          out += chunk;
          return true;
        },
      },
      stderr: {
        write: (chunk: string) => {
          err += chunk;
          return true;
        },
      },
      env: { HOME: home, OMEGA_HOME: home, OMEGA_BRAIN_DIR: home },
      resolveModel: async () => ({ ok: true, provider, model: "nosuch-model" }),
      workspaceRoot: home,
      isTty: false,
    },
  );
  return { code, out, err };
}

describe("omega society run: no member got an answer from the model", { timeout: 90_000 }, () => {
  it.each(["fixed", "tree", "elastic"])(
    "--route %s names the host that could not be reached",
    async (route) => {
      const { code, out } = await run(route, failing(unreachable));
      expect(code).toBe(1);
      const report = JSON.parse(out) as SocietyRunReport;
      expect(report.deliverable).toBe(false);
      expect(report.error).toMatch(
        /^Could not reach 127\.0\.0\.1(?::1)?: the connection was refused \(ECONNREFUSED\)/u,
      );
      expect(report.terminatedBy).toBe(`the run failed: ${report.error}`);
      expect(report.result).toContain(report.error);
      expect(report.result).not.toMatch(/ask me again/iu);
    },
  );

  it.each(["fixed", "tree", "elastic"])(
    "--route %s shows the provider's own message and the fix, not its raw JSON",
    async (route) => {
      const { code, out } = await run(route, failing(unknownModel), false);
      expect(code).toBe(1);
      const said = out.slice(out.indexOf("  Terminated"));
      expect(said).toContain("404 The model nosuch-model does not exist.");
      expect(said).toContain('has no model named "nosuch-model"');
      expect(said).not.toContain("invalid_request_error");
      expect(said).not.toMatch(/ask me again/iu);
    },
  );

  it("a fetch failure with no network code keeps the reason Node gives, such as a port fetch refuses", async () => {
    const { out } = await run(
      "fixed",
      failing(() => Object.assign(new TypeError("fetch failed"), { cause: new Error("bad port") })),
    );
    expect((JSON.parse(out) as SocietyRunReport).error).toMatch(
      /^fetch failed: bad port\. Omega could not reach openai\./u,
    );
  });

  const answer = (content: string): ModelResponse => ({
    content,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });
  const isMember = (request: ModelRequest): boolean =>
    request.agent.name.startsWith("worker-") || request.metadata?.society !== undefined;

  it.each(["fixed", "tree", "elastic"])(
    "--route %s does not blame an early failed call when the members failed for another reason",
    async (route) => {
      let calls = 0;
      const { code, out } = await run(route, {
        ...failing(unknownModel),
        generate: async () => {
          calls += 1;
          if (calls === 1) throw new Error("Model provider m failed: 400 first call malformed");
          return answer("");
        },
      });
      expect(code).toBe(1);
      const report = JSON.parse(out) as SocietyRunReport;
      expect(report.members.length).toBeGreaterThan(0);
      expect(report.members.every((member) => member.status === "failed")).toBe(true);
      expect(report.usage.inputTokens).toBeGreaterThan(0);
      expect(report).not.toHaveProperty("error");
      expect(out).not.toMatch(/first call malformed|No member finished/u);
    },
  );

  it.each(["fixed", "tree"])(
    "--route %s names one member's failed call without saying that no member was answered",
    async (route) => {
      let failed: string | undefined;
      const { code, out } = await run(route, {
        ...failing(unknownModel),
        generate: async (request) => {
          if (isMember(request)) failed ??= request.agent.name;
          if (failed !== undefined && request.agent.name === failed) throw unknownModel();
          return answer("");
        },
      });
      expect(code).toBe(1);
      const report = JSON.parse(out) as SocietyRunReport;
      const reasons = report.members.map((member) => member.reason).join("\n");
      expect(reasons).toContain("404");
      expect(reasons).toContain("no user-visible content");
      expect(report.result).toBe(`No member finished. ${report.error}`);
      expect(report.error).toContain("404 The model nosuch-model does not exist.");
    },
  );

  it.each([
    ["fixed", []],
    ["tree", []],
    ["elastic", []],
    ["fixed", ["--member-copies"]],
  ])(
    "--route %s %j names the members' failure when the run's other calls are answered",
    async (route, more) => {
      const { code, out } = await run(
        route,
        {
          ...failing(unknownModel),
          generate: async (request) => {
            if (isMember(request)) throw unknownModel();
            return answer("not a plan");
          },
        },
        true,
        more,
      );
      expect(code).toBe(1);
      expect((JSON.parse(out) as SocietyRunReport).error).toContain(
        "404 The model nosuch-model does not exist.",
      );
    },
  );

  it("control: a run whose members answer has no error", async () => {
    const provider: ModelProvider = {
      ...failing(unreachable),
      generate: async () => ({
        content: "Hi there, this is the full answer.",
        usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      }),
    };
    const { code, out, err } = await run("tree", provider);
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).not.toHaveProperty("error");
  });
});

describe("watchSocietyModel", () => {
  const request = (name: string, signal?: AbortSignal) =>
    ({
      agent: { name },
      messages: [],
      tools: [],
      ...(signal !== undefined ? { signal } : {}),
    }) as unknown as ModelRequest;
  const drain = async (events: AsyncIterable<ModelStreamEvent>): Promise<void> => {
    for await (const _ of events);
  };

  it("keeps the error of a member's failed stream, and exposes a stream only when the model has one", async () => {
    const inner: ModelProvider = {
      ...failing(unknownModel),
      // biome-ignore lint/correctness/useYield: the stream fails before its first event
      stream: async function* (): AsyncIterable<ModelStreamEvent> {
        throw unreachable();
      },
    };
    const watched = watchSocietyModel(inner);
    await expect(drain(watched.provider.stream!(request("worker-a")))).rejects.toThrow(
      "fetch failed",
    );
    expect(watched.memberFailure()?.error).toBeInstanceOf(TypeError);
    expect(watchSocietyModel(failing(unreachable)).provider.stream).toBeUndefined();
  });

  it("does not count a call the run itself stopped", async () => {
    const watched = watchSocietyModel(failing(unreachable));
    await expect(
      watched.provider.generate(request("worker-a", AbortSignal.abort())),
    ).rejects.toThrow("fetch failed");
    expect(watched.memberFailure()).toBeUndefined();
  });

  it("drops a member's failure once a later call of that member is answered, streamed or not", async () => {
    let fail = true;
    const response: ModelResponse = { content: "ok" };
    const inner: ModelProvider = {
      ...failing(unreachable),
      generate: async () => {
        if (fail) throw unreachable();
        return response;
      },
      stream: async function* (): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.completed", response } as ModelStreamEvent;
      },
    };
    const { provider, memberFailure } = watchSocietyModel(inner);
    for (const name of ["worker-a", "worker-b", "Society Planner"])
      await expect(provider.generate(request(name))).rejects.toThrow("fetch failed");
    fail = false;
    await provider.generate(request("Society Planner"));
    await provider.generate(request("worker-a"));
    expect(memberFailure()).toBeDefined();
    await drain(provider.stream!(request("worker-b")));
    expect(memberFailure()).toBeUndefined();
  });
});
