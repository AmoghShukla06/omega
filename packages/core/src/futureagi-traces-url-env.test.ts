/**
 * TRACE-FI — the traces URL that `FutureAgiTraceExporter` and `resolveFutureAgiTracingConfig` read
 * from the environment: `FI_TRACES_URL` (a full traces URL) first, then `FI_BASE_URL` (an origin), as
 * the Future AGI SDKs read them.
 *
 * Keyless: every POST goes to an injected `fetch`, and the keys are synthetic values built at runtime.
 */

import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { createFutureAgiTraceSinkFromEnv, resolveFutureAgiTracingConfig } from "./futureagi-tracing.js";
import { traceEvent } from "./index.js";

const FI_NAMES = ["FI_TRACES_URL", "FI_BASE_URL", "FI_API_KEY", "FI_SECRET_KEY", "OMEGA_FI_TRACING"] as const;

let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
  for (const name of FI_NAMES) delete process.env[name];
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const name of Object.keys(process.env)) {
    if (!(name in savedEnv)) delete process.env[name];
  }
  Object.assign(process.env, savedEnv);
});

function syntheticKey(kind: string): string {
  return ["synthetic", kind, "key", String(process.pid)].join("-");
}

function setEnv(values: Record<string, string>): void {
  process.env.FI_API_KEY = syntheticKey("api");
  process.env.FI_SECRET_KEY = syntheticKey("secret");
  for (const [name, value] of Object.entries(values)) process.env[name] = value;
}

function recordingFetch(): { fetch: typeof fetch; posts: Array<{ url: string; headers: Headers }> } {
  const posts: Array<{ url: string; headers: Headers }> = [];
  const fetchImpl = vi.fn(async (url: unknown, init?: RequestInit) => {
    posts.push({ url: String(url), headers: new Headers(init?.headers) });
    return new Response("{}", { status: 200 });
  });
  return { fetch: fetchImpl as unknown as typeof fetch, posts };
}

async function exportedUrl(options: { endpoint?: string } = {}): Promise<{ url: string; headers: Headers }> {
  const { fetch, posts } = recordingFetch();
  const exporter = new FutureAgiTraceExporter({ ...options, fetch });
  try {
    await exporter.export([]);
  } finally {
    exporter.close();
  }
  expect(posts).toHaveLength(1);
  return posts[0]!;
}

const TRACES_URL = "http://127.0.0.1:9101/tracer/v1/traces";
const BASE_URL = "http://127.0.0.1:9202";

describe("the traces URL read from the environment", () => {
  it("uses FI_TRACES_URL over FI_BASE_URL in the exporter and the sink config", async () => {
    setEnv({ FI_TRACES_URL: TRACES_URL, FI_BASE_URL: BASE_URL });
    expect((await exportedUrl()).url).toBe(TRACES_URL);
    expect(resolveFutureAgiTracingConfig(process.env)?.url).toBe(TRACES_URL);
  });

  it("appends the traces path to FI_BASE_URL when FI_TRACES_URL is unset", async () => {
    setEnv({ FI_BASE_URL: `${BASE_URL}/` });
    expect((await exportedUrl()).url).toBe(`${BASE_URL}/tracer/v1/traces`);
    expect(resolveFutureAgiTracingConfig(process.env)?.url).toBe(`${BASE_URL}/tracer/v1/traces`);
  });

  it.each(["", "   ", "\t\n"])("falls back to FI_BASE_URL when FI_TRACES_URL is blank (%j)", async (blank) => {
    setEnv({ FI_TRACES_URL: blank, FI_BASE_URL: BASE_URL });
    expect((await exportedUrl()).url).toBe(`${BASE_URL}/tracer/v1/traces`);
    expect(resolveFutureAgiTracingConfig(process.env)?.url).toBe(`${BASE_URL}/tracer/v1/traces`);
  });

  it("uses the default Future AGI traces URL when neither variable is set", async () => {
    setEnv({});
    expect((await exportedUrl()).url).toBe("https://api.futureagi.com/tracer/v1/traces");
    expect(resolveFutureAgiTracingConfig(process.env)?.url).toBe("https://api.futureagi.com/tracer/v1/traces");
  });

  it("sends the environment's keys to the FI_TRACES_URL destination, and none to an explicit endpoint", async () => {
    setEnv({ FI_TRACES_URL: TRACES_URL, FI_BASE_URL: BASE_URL });
    const environmentPost = await exportedUrl();
    expect(environmentPost.url).toBe(TRACES_URL);
    expect(environmentPost.headers.get("x-api-key")).toBe(syntheticKey("api"));
    expect(environmentPost.headers.get("x-secret-key")).toBe(syntheticKey("secret"));

    const explicitPost = await exportedUrl({ endpoint: "http://127.0.0.1:4318/v1/traces" });
    expect(explicitPost.url).toBe("http://127.0.0.1:4318/v1/traces");
    expect(explicitPost.headers.get("x-api-key")).toBeNull();
    expect(explicitPost.headers.get("x-secret-key")).toBeNull();
  });
});

describe("the cloud refusal notice", () => {
  it("names FI_TRACES_URL, FI_BASE_URL and any programmatic URL override", async () => {
    const written: string[] = [];
    const real = fs.writeSync.bind(fs) as (...args: unknown[]) => number;
    vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
      if (fd === 2 && typeof rest[0] === "string") {
        written.push(rest[0]);
        return rest[0].length;
      }
      return real(fd, ...rest);
    }) as typeof fs.writeSync);

    const posted: string[] = [];
    const sink = createFutureAgiTraceSinkFromEnv(
      { FI_API_KEY: syntheticKey("api"), FI_SECRET_KEY: syntheticKey("secret"), FI_TRACES_URL: "https://api.futureagi.com/tracer/v1/traces" },
      {
        flushOnExit: false,
        sleep: async () => {},
        fetch: async (input) => {
          posted.push(String(input));
          return new Response("{}", { status: 401 });
        }
      }
    )!;
    sink.record(traceEvent("trace_notice", "run_notice", "run.started", { agentId: "a" }));
    sink.record(traceEvent("trace_notice", "run_notice", "run.finished", { output: "done" }));
    await sink.flush();
    sink.close();

    expect(posted).toEqual(["https://api.futureagi.com/tracer/v1/traces"]);
    const notices = written.filter((chunk) => chunk.includes("refused a trace upload"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Check FI_TRACES_URL, FI_BASE_URL and any programmatic URL override.");
    expect(notices[0]).toContain("Set FI_TRACES_URL to your collector's full traces URL");
  });
});
