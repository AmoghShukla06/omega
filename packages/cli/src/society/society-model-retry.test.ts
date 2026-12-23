/** `retrySocietyCalls`: a provider that already sends a refused call again keeps its rule, and a society gets its own count. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRetryingModelProvider,
  ModelProviderHttpError,
  withRefusedRetry,
  type ModelProvider,
  type ModelRequest,
  type ModelRetryOptions,
} from "@omega/core";
import {
  retrySocietyCalls,
  SOCIETY_MODEL_RETRIES,
  withSocietyModelRetry,
} from "./society-model-retry.js";

const request = { agent: { id: "a", name: "a" }, messages: [] } as unknown as ModelRequest;
const quick: ModelRetryOptions = { baseDelayMs: 0, maxDelayMs: 0 };

/** Fails every call with `error` and counts the calls. */
function failing(error: () => Error): { provider: ModelProvider; sent: () => number } {
  let sent = 0;
  return {
    sent: () => sent,
    provider: {
      id: "fixture",
      supports: ["text"],
      async generate() {
        sent += 1;
        throw error();
      },
      async *stream() {
        sent += 1;
        throw error();
        yield undefined as never;
      },
    },
  };
}
const refused = (): Error => new ModelProviderHttpError("rate limited", 429, 1);

/** Waits for a call that fails, with every wait between its attempts skipped. */
async function finished(call: Promise<unknown>): Promise<void> {
  const end = call.catch(() => undefined);
  await vi.runAllTimersAsync();
  await end;
}

async function sentFor(
  options: Parameters<typeof retrySocietyCalls>[1],
  how: "generate" | "stream",
  inside: boolean,
  chat: ModelRetryOptions = {},
  error = refused,
): Promise<number> {
  const { provider, sent } = failing(error);
  const wrapped = retrySocietyCalls(
    createRetryingModelProvider(provider, withRefusedRetry({ ...quick, maxRetries: 3, ...chat })),
    options,
  );
  const call = async (): Promise<void> => {
    if (how === "generate") return void (await wrapped.generate(request));
    for await (const _event of wrapped.stream!(request)) void _event;
  };
  await finished(inside ? withSocietyModelRetry(call) : call());
  return sent();
}

describe("a society's calls on a provider that already sends a refused call again", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  for (const how of ["generate", "stream"] as const) {
    it(`${how}: six more times inside a society without a count, the provider's own three outside`, async () => {
      expect(await sentFor({}, how, true)).toBe(1 + SOCIETY_MODEL_RETRIES);
      expect(await sentFor({}, how, false)).toBe(4);
    });
    it(`${how}: exactly the count the user set, never both counts multiplied`, async () => {
      expect(await sentFor({ maxRetries: 1 }, how, true)).toBe(2);
      expect(await sentFor({ maxRetries: 9 }, how, true)).toBe(10);
    });
  }

  it("a provider that does not retry stays as it is", async () => {
    const { provider, sent } = failing(refused);
    expect(retrySocietyCalls(provider, { maxRetries: 0 })).toBe(provider);
    await withSocietyModelRetry(() => provider.generate(request)).catch(() => undefined);
    expect(sent()).toBe(1);
  });

  it("what may be sent again is the provider's own rule", async () => {
    const odd = (): Error => new ModelProviderHttpError("odd but safe", 500);
    const own: ModelRetryOptions = {
      isAdditionalReplaySafe: (error) => /odd but safe/.test(String(error)),
    };
    expect(await sentFor({}, "generate", true, {}, odd)).toBe(1);
    const { provider, sent } = failing(odd);
    const wrapped = retrySocietyCalls(
      createRetryingModelProvider(provider, { ...quick, ...own }),
      {},
    );
    await finished(withSocietyModelRetry(() => wrapped.generate(request)));
    expect(sent()).toBe(1 + SOCIETY_MODEL_RETRIES);
  });

  it("tells of each wait and of its end", async () => {
    const seen: string[] = [];
    await sentFor(
      {
        maxRetries: 2,
        onRetry: ({ attempt }) => seen.push(`wait ${attempt}`),
        onRetryResume: ({ attempt }) => seen.push(`sent ${attempt}`),
      },
      "generate",
      true,
    );
    expect(seen).toEqual(["wait 1", "sent 1", "wait 2", "sent 2"]);
  });
});
