import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createSapAiCoreChatProvider } from "./sap-ai-core-chat.js";
import { createWatsonxChatProvider } from "./watsonx-chat.js";
import { createWatsonxEmbedder } from "./watsonx-embedder.js";

const SECRET = "stub-client-secret";
const ask = { messages: [{ role: "user", content: "hello" }], tools: [] } as never;

let status = 307;
let location = "";
let home: string[] = [];
let other: string[] = [];
const servers: Server[] = [];
let base = "";
let otherBase = "";

beforeAll(async () => {
  const listen = async (host: string, seen: () => string[]): Promise<string> => {
    const server = createServer(async (request, response) => {
      let body = "";
      for await (const chunk of request) body += String(chunk);
      seen().push(`${request.method} ${request.url} ${body.includes(SECRET)}`);
      if (request.url === "/moved" || seen() === other)
        response.writeHead(200, { "content-type": "application/json" }).end("{}");
      else response.writeHead(status, { location }).end();
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, host, done));
    return `http://${host}:${(server.address() as AddressInfo).port}`;
  };
  base = await listen("127.0.0.1", () => home);
  otherBase = await listen("localhost", () => other);
});

afterAll(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

it.each<[string, () => Promise<unknown>]>([
  [
    "watsonx",
    () =>
      createWatsonxChatProvider({
        model: "m",
        baseUrl: base,
        projectId: "p",
        apiKey: SECRET,
        iamTokenUrl: `${base}/token`,
      }).generate(ask),
  ],
  [
    "watsonx embeddings",
    () =>
      createWatsonxEmbedder({
        model: "m",
        dimensions: 1,
        baseUrl: base,
        projectId: "p",
        apiKey: SECRET,
        iamTokenUrl: `${base}/token`,
      } as never).embedBatch(["hello"]),
  ],
  [
    "SAP AI Core",
    () =>
      createSapAiCoreChatProvider({
        model: "m",
        deploymentId: "d",
        serviceKey: {
          clientid: "c",
          clientsecret: SECRET,
          url: base,
          serviceurls: { AI_API_URL: base },
        },
      } as never).generate(ask),
  ],
])("the token request of %s sends its secret to its own host only", async (name, call) => {
  for (status of [302, 303, 307, 308]) {
    home = [];
    other = [];
    location = `${otherBase}/moved`;
    const error = await call().catch((caught: unknown) => caught);
    // The embedder answers a failure with vectors of its own, as before.
    if (error instanceof Error)
      expect(error.message).toContain(`${base} redirected the request to ${otherBase}, so Omega`);
    else expect(name).toBe("watsonx embeddings");
    expect(String(error)).not.toContain(SECRET);
    expect(home.length).toBeGreaterThan(0);
    expect(other).toEqual([]);
  }
  status = 308;
  home = [];
  location = "/moved";
  await call().catch(() => undefined);
  expect(home[1]).toBe("POST /moved true");
});
