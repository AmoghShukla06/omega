import { request } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpToolServer } from "./mcp-server.js";
import { serveMcpHttp, type McpHttpServer } from "./mcp-server-transports.js";

let endpoint: McpHttpServer | undefined;
afterEach(async () => {
  await endpoint?.close();
  endpoint = undefined;
});

/** The status of one request with this `Authorization` header; 401 means that the token was not taken. */
async function statusFor(authorization: string): Promise<number | undefined> {
  endpoint ??= await serveMcpHttp(createMcpToolServer({ tools: [] }), {
    authToken: "tea-and-cake",
  });
  const url = endpoint.url;
  return new Promise((resolve, reject) => {
    const sent = request(
      url,
      { method: "POST", headers: { authorization, "content-type": "application/json" } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    sent.on("error", reject);
    sent.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }));
  });
}

describe("the bearer token of a served MCP endpoint", () => {
  it.each(["Bearer tea-and-cake", "bearer tea-and-cake", "BEARER \t tea-and-cake \t "])(
    "takes %j",
    async (header) => {
      expect(await statusFor(header)).toBe(200);
    },
  );

  it.each([
    "Bearer",
    "Bearer ",
    "Bearertea-and-cake",
    "Basic tea-and-cake",
    "Bearer tea-and-cak",
    "Bearer tea-and-cake x",
    "Bearer tea-and-cake\u00a0",
  ])("refuses %j", async (header) => {
    expect(await statusFor(header)).toBe(401);
  });

  it("reads a header of blanks as fast as a header of letters", async () => {
    const tenRequests = async (header: string): Promise<number> => {
      const from = performance.now();
      for (let count = 0; count < 10; count += 1) expect(await statusFor(header)).toBe(401);
      return performance.now() - from;
    };
    const letters = `Bearer x${"x".repeat(15_000)}x`;
    await tenRequests(letters); // the first requests also pay for starting the server
    const plain = await tenRequests(letters);
    // About the same; the wide margin is for a busy machine.
    expect(await tenRequests(`Bearer x${" ".repeat(15_000)}x`)).toBeLessThan(plain * 25);
  });
});
