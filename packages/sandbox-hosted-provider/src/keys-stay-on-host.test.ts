import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDaytonaBackend } from "./daytona.js";
import { createE2BBackend } from "./e2b.js";
import { createModalBackend } from "./modal.js";
import { createOmegaHostedBackend } from "./omega.js";

const KEY = "stub-credential";

interface Seen {
  readonly method: string;
  readonly headerKey: boolean;
  readonly body: number;
}

let status = 307;
let toOther = true;
let first: Seen[] = [];
let moved: Seen[] = [];
let other: Seen[] = [];
let home: Server;
let elsewhere: Server;
let base = "";
let otherBase = "";

async function seen(request: IncomingMessage): Promise<Seen> {
  let body = 0;
  for await (const chunk of request) body += (chunk as Buffer).length;
  return {
    method: request.method ?? "",
    headerKey: JSON.stringify(request.headers).includes(KEY),
    body,
  };
}

beforeAll(async () => {
  home = createServer(async (request, response) => {
    const what = await seen(request);
    if (request.url?.startsWith("/moved") === true) {
      moved.push(what);
      response.writeHead(200, { "content-type": "application/json" }).end("{}");
      return;
    }
    first.push(what);
    response.writeHead(status, { location: `${toOther ? otherBase : base}/moved` }).end();
  });
  elsewhere = createServer(async (request, response) => {
    other.push(await seen(request));
    response.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((done) => home.listen(0, "127.0.0.1", done));
  await new Promise<void>((done) => elsewhere.listen(0, "localhost", done));
  base = `http://127.0.0.1:${(home.address() as AddressInfo).port}`;
  otherBase = `http://localhost:${(elsewhere.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const server of [home, elsewhere]) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
});

const clients: Record<string, () => unknown> = {
  e2b: () => createE2BBackend({ apiKey: KEY, apiUrl: base } as never).getInfo!("box"),
  daytona: () => createDaytonaBackend({ apiKey: KEY, apiUrl: base } as never).getInfo!("box"),
  modal: () =>
    createModalBackend({ apiKey: KEY, tokenId: KEY, tokenSecret: KEY, apiUrl: base } as never)
      .getInfo!("box"),
  "modal, command": () =>
    createModalBackend({ apiKey: KEY, tokenId: KEY, tokenSecret: KEY, apiUrl: base } as never).run(
      "box",
      { script: "true", env: {}, timeoutSec: 5 },
    ),
  omega: () =>
    createOmegaHostedBackend({ apiKey: KEY, secretKey: KEY, apiUrl: base } as never).getInfo!(
      "box",
    ),
  "omega, command": () =>
    createOmegaHostedBackend({ apiKey: KEY, secretKey: KEY, apiUrl: base } as never).run("box", {
      script: "true",
      env: {},
      timeoutSec: 5,
    }),
  "omega, code": () =>
    createOmegaHostedBackend({ apiKey: KEY, secretKey: KEY, apiUrl: base } as never).runCode!(
      "box",
      "1",
    ),
  "omega, image": () =>
    createOmegaHostedBackend({ apiKey: KEY, secretKey: KEY, apiUrl: base } as never).buildImage!({
      name: "n",
      dockerfile: "FROM a",
    }),
};

async function send(
  name: string,
  next: { readonly status: number; readonly toOther: boolean },
): Promise<string> {
  ({ status, toOther } = next);
  first = [];
  moved = [];
  other = [];
  let result: string;
  try {
    result = `answer ${JSON.stringify(await clients[name]!())}`;
  } catch (error) {
    result = `error ${error instanceof Error ? error.message : String(error)}`;
  }
  expect(first.length, `${name} sent nothing: ${result}`).toBeGreaterThan(0);
  return result;
}

/** These answer with an empty result when a request fails, as they did before. */
const quiet = new Set<string>([]);

describe.each(Object.keys(clients))("%s", (name) => {
  it.each([307, 302])("sends nothing to another host (%s)", async (code) => {
    const result = await send(name, { status: code, toOther: true });
    expect(other).toEqual([]);
    expect(result).not.toContain(KEY);
    if (!quiet.has(name))
      expect(result).toContain(`${base} redirected the request to ${otherBase}, so Omega stopped`);
  });

  it("follows a redirect on its own host", async () => {
    await send(name, { status: 307, toOther: false });
    expect(moved[0]).toEqual(first[0]);
    await send(name, { status: 302, toOther: false });
    expect(moved[0]).toEqual(
      first[0]!.method === "POST"
        ? { method: "GET", headerKey: first[0]!.headerKey, body: 0 }
        : first[0],
    );
  });
});
