/**
 * The retry count of a vendor only Omega's own routes reach (`--backend bedrock`, `cohere`, ...). Each case builds the
 * provider the way a command does, sends one request that never succeeds to a local stand-in, and counts what arrived:
 * every resend can be billed, so `--max-retries` caps refused requests and dropped connections together.
 * Not covered by that count: the transport resends a stream whose first byte never comes once more, on every route.
 */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest } from "@omega/core";
import { resolveBackendProvider } from "./backend-provider.js";
import { resolveChatBackend } from "./chat/backend-resolution.js";

/** What the stand-in does with one request: answer a status, close the socket unanswered, or start a stream and go quiet. */
type Answer = 429 | 503 | "drop" | "silent" | "quiet-after-first-bytes";

const FAKE_KEY = ["route", "count", "placeholder"].join("-");
const env = {
  AWS_BEARER_TOKEN_BEDROCK: FAKE_KEY,
  AWS_REGION: "us-east-1",
  COHERE_API_KEY: FAKE_KEY,
};
const request = { messages: [{ role: "user", content: "hi" }] } as unknown as ModelRequest;
const realFetch = globalThis.fetch;

const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(
    servers.splice(0).map((server) => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    }),
  );
});

/** A stand-in that gives `answers` in turn (the last one from then on), and a `fetch` that sends every call to it. */
async function standIn(answers: readonly Answer[]) {
  let hits = 0;
  const server = createServer((req, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const answer = answers[Math.min(hits, answers.length - 1)];
      hits += 1;
      if (answer === "drop") return void req.socket.destroy();
      if (answer === "silent") return;
      if (answer === "quiet-after-first-bytes") {
        res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
        res.write(Buffer.from([0, 0, 0]));
        return;
      }
      res.writeHead(answer!, { "content-type": "application/json", "retry-after": "0" });
      res.end(JSON.stringify({ message: "refused" }));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const toStandIn = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return realFetch(`${base}${url.pathname}`, init);
  });
  return { hits: () => hits, fetch: toStandIn as unknown as typeof fetch, calls: toStandIn };
}

type StandIn = Awaited<ReturnType<typeof standIn>>;

const BEDROCK = ["--backend", "bedrock", "--model", "amazon.nova-lite-v1:0"];
const COHERE = ["--backend", "cohere", "--model", "command-a"];

/** `omega run` and the other `--backend` commands: the global `fetch`. */
async function runRoute(args: readonly string[], server: StandIn): Promise<ModelProvider> {
  vi.stubGlobal("fetch", server.fetch);
  const resolved = await resolveBackendProvider(args, env);
  if (!resolved.ok) throw new Error(resolved.message);
  return resolved.provider;
}

/** `omega chat`: its own `fetch` and the stall limits of its config. */
async function chatRoute(
  args: readonly string[],
  server: StandIn,
  config?: { readonly firstByteTimeoutMs?: number; readonly streamIdleTimeoutMs?: number },
): Promise<ModelProvider> {
  vi.stubGlobal("fetch", () => {
    throw new Error("the chat's own fetch was not used");
  });
  const resolved = await resolveChatBackend(
    { env, fetch: server.fetch } as Parameters<typeof resolveChatBackend>[0],
    args,
    config !== undefined ? { config } : undefined,
  );
  if (!resolved.ok) throw new Error(resolved.message);
  return resolved.provider;
}

async function failure(provider: ModelProvider, how: "generate" | "stream"): Promise<unknown> {
  try {
    if (how === "generate") await provider.generate(request);
    else for await (const event of provider.stream!(request)) void event;
  } catch (error) {
    return error;
  }
  throw new Error("the request was expected to fail");
}

const routes = [
  {
    name: "omega run --backend bedrock",
    build: (extra: readonly string[], server: StandIn) => runRoute([...BEDROCK, ...extra], server),
  },
  {
    name: "omega chat --backend bedrock",
    build: (extra: readonly string[], server: StandIn) => chatRoute([...BEDROCK, ...extra], server),
  },
  {
    name: "omega run --backend cohere",
    build: (extra: readonly string[], server: StandIn) => runRoute([...COHERE, ...extra], server),
  },
];
const failures: readonly { readonly name: string; readonly answers: readonly Answer[] }[] = [
  { name: "503", answers: [503] },
  { name: "429", answers: [429] },
  { name: "a dropped connection", answers: ["drop"] },
  { name: "a drop, then a 503, then drops", answers: ["drop", 503, "drop"] },
  { name: "a 429, then a drop, then 503s", answers: [429, "drop", 503] },
];

describe("--max-retries on a vendor only core routes", { timeout: 60_000 }, () => {
  for (const route of routes) {
    for (const how of ["generate", "stream"] as const) {
      for (const { name, answers } of failures) {
        it(`${route.name}, ${how}, ${name}: 0 sends once, 2 sends three times in total`, async () => {
          const once = await standIn(answers);
          await failure(await route.build(["--max-retries", "0"], once), how);
          expect(once.hits()).toBe(1);
          expect(once.calls).toHaveBeenCalledTimes(1);

          const twice = await standIn(answers);
          await failure(await route.build(["--max-retries", "2"], twice), how);
          expect(twice.hits()).toBe(3);
          expect(twice.calls).toHaveBeenCalledTimes(3);
        });
      }
    }
  }
});

describe("omega chat --backend bedrock keeps the chat's fetch and stall limits", {
  timeout: 60_000,
}, () => {
  it("ends a stream that goes quiet after streamIdleTimeoutMs, over the chat's fetch", async () => {
    const server = await standIn(["quiet-after-first-bytes"]);
    const provider = await chatRoute([...BEDROCK, "--max-retries", "0"], server, {
      firstByteTimeoutMs: 20_000,
      streamIdleTimeoutMs: 321,
    });
    expect(await failure(provider, "stream")).toMatchObject({ phase: "idle", afterMs: 321 });
    expect(server.calls).toHaveBeenCalledTimes(1);
  });

  it("ends a stream that never starts after firstByteTimeoutMs", async () => {
    const server = await standIn(["silent"]);
    const provider = await chatRoute([...BEDROCK, "--max-retries", "0"], server, {
      firstByteTimeoutMs: 234,
      streamIdleTimeoutMs: 20_000,
    });
    expect(await failure(provider, "stream")).toMatchObject({ phase: "first-byte", afterMs: 234 });
    expect(server.calls).toHaveBeenCalledTimes(1);
  });
});
