// A request that carries credentials goes to its own endpoint only. The trace exporter's keys and the HTTP secret
// provider's headers are never sent on to where a redirect points, and a redirect's target never supplies a secret.
// Two real local servers: the first redirects, the second counts what reaches it. The keys are fakes.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { FutureAgiTraceExporter } from "./futureagi-exporter.js";
import { createHttpOmegaSecretProvider } from "./secrets.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))),
  );
});

async function listen(
  handler: (
    request: IncomingMessage,
    respond: (status: number, headers: Record<string, string>, body?: string) => void,
  ) => void,
): Promise<string> {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () =>
      handler(request, (status, headers, body) => {
        response.writeHead(status, headers);
        response.end(body);
      }),
    );
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function redirectPair(
  status: number,
): Promise<{ readonly first: string; readonly reached: IncomingMessage[] }> {
  const reached: IncomingMessage[] = [];
  const second = await listen((request, respond) => {
    reached.push(request);
    respond(
      200,
      { "content-type": "application/json" },
      JSON.stringify({ value: "value-from-elsewhere" }),
    );
  });
  const first = await listen((_request, respond) =>
    respond(status, { location: `${second}/elsewhere` }),
  );
  return { first, reached };
}

describe("credentialed requests and redirects", () => {
  it.each([301, 302, 303, 307, 308])(
    "the trace exporter never follows a %i with its keys",
    async (status) => {
      const { first, reached } = await redirectPair(status);
      const exporter = new FutureAgiTraceExporter({
        endpoint: `${first}/v1/traces`,
        apiKey: "fake-api-key",
        secretKey: "fake-secret-key",
      });
      try {
        await expect(exporter.export([])).rejects.toThrow(
          `Future AGI trace export failed: ${status}`,
        );
      } finally {
        exporter.close();
      }
      expect(reached).toHaveLength(0);
    },
  );

  it.each([302, 307])(
    "the HTTP secret provider never follows a %i with its headers or takes the target's value",
    async (status) => {
      const { first, reached } = await redirectPair(status);
      const provider = createHttpOmegaSecretProvider({
        id: "vault",
        endpoint: `${first}/resolve`,
        headers: { "x-vault-token": "fake-vault-token" },
      });
      const resolution = await provider.resolve({ name: "API_TOKEN" } as Parameters<
        typeof provider.resolve
      >[0]);
      expect(resolution.value).toBeUndefined();
      expect(resolution.status).toBe("failed");
      expect(reached).toHaveLength(0);
    },
  );

  it("the HTTP secret provider sends nothing to a plain-http endpoint off this machine", async () => {
    let sent = 0;
    const provider = createHttpOmegaSecretProvider({
      id: "vault",
      endpoint: "http://vault.example/resolve",
      fetch: (async () => {
        sent += 1;
        return new Response("{}");
      }) as typeof fetch,
    });
    const resolution = await provider.resolve({ name: "API_TOKEN" } as Parameters<
      typeof provider.resolve
    >[0]);
    expect(resolution).toMatchObject({ status: "failed" });
    expect(sent).toBe(0);
  });

  it("the HTTP secret provider still resolves from https and from http on loopback", async () => {
    const local = await listen((_request, respond) =>
      respond(
        200,
        { "content-type": "application/json" },
        JSON.stringify({ value: "value-from-vault" }),
      ),
    );
    const provider = createHttpOmegaSecretProvider({ id: "vault", endpoint: `${local}/resolve` });
    expect(
      await provider.resolve({ name: "API_TOKEN" } as Parameters<typeof provider.resolve>[0]),
    ).toMatchObject({ status: "resolved", value: "value-from-vault" });
    let seen = "";
    const remote = createHttpOmegaSecretProvider({
      id: "vault",
      endpoint: "https://vault.example/resolve",
      fetch: (async (url: string) => {
        seen = url;
        return Response.json({ value: "value-from-https" });
      }) as unknown as typeof fetch,
    });
    expect(
      await remote.resolve({ name: "API_TOKEN" } as Parameters<typeof remote.resolve>[0]),
    ).toMatchObject({ status: "resolved", value: "value-from-https" });
    expect(seen).toBe("https://vault.example/resolve");
  });
});
