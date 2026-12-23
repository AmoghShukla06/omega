import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

// The first hop accepts the POST body, stops listening and answers 307 to its own origin. Omega follows the
// redirect and the second hop is refused before it connects, so the refusal comes after a sent body.
const fixture = fileURLToPath(new URL("../test/model-no-send-redirect.fixture.mjs", import.meta.url));

let server: Server;
let base: string;
const accepted: string[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.method === "POST" && req.url === "/first-hop/chat/completions") accepted.push(body);
      server.close();
      res.writeHead(307, { location: "/chat/completions", connection: "close" }).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => { server.closeAllConnections(); });

describe("a native fetch redirected after its first hop accepted the POST body", () => {
  it("fails without a re-send when the 307 target refuses the connection", async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", fixture, `${base}/first-hop`], { timeout: 20_000 });
    expect(JSON.parse(stdout)).toEqual({ outcome: "rejected", code: "ECONNREFUSED", calls: 1, waits: [] });
    expect(accepted).toHaveLength(1);
    expect(JSON.parse(accepted[0]!)).toMatchObject({ model: "fixture" });
  }, 25_000);
});
