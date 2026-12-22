import { createServer, request as httpRequest } from "node:http";
import { describe, expect, it } from "vitest";
import { webBindHost, webOrigin, webRequestUrl } from "./web-address.js";
import { createWebChatServer } from "./web-command.js";

/** Whether this machine has an IPv6 loopback address (some containers do not). */
const hasIpv6Loopback = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "::1", () => probe.close(() => resolve(true)));
});

/** One GET with its path sent exactly as given. */
function get(port: number, path: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

describe("omega web: the address it binds and prints", () => {
  it("binds an address without its brackets and prints an IPv6 one with them", () => {
    expect(
      ["::1", "[::1]", " [::1] ", "127.0.0.1 ", "localhost", "[name]"].map(webBindHost),
    ).toEqual(["::1", "::1", "::1", "127.0.0.1", "localhost", "[name]"]);
    expect(webOrigin("::1", 80)).toBe("http://[::1]:80");
    expect(webOrigin("127.0.0.1", 80)).toBe("http://127.0.0.1:80");
    expect(webOrigin("::1", 80, "https")).toBe("https://[::1]:80");
  });

  it.runIf(hasIpv6Loopback).each(["::1", "[::1]"])(
    "serves on --host %s, at the address it prints",
    async (host) => {
      const handle = await createWebChatServer({ backend: "echo", host });
      try {
        expect(handle.url).toBe(`http://[::1]:${String(handle.port)}`);
        const opened = await fetch(handle.launchUrl, { redirect: "manual" });
        expect(opened.status).toBe(303);
        const session = /#s=(.+)$/.exec(opened.headers.get("location") ?? "")![1]!;
        expect(
          (
            await fetch(`${handle.url}/api/overview`, {
              headers: { "x-omega-web-session": session },
            })
          ).status,
        ).toBe(200);
      } finally {
        await handle.close();
      }
    },
  );

  it("serves on an address with a space after it", async () => {
    const handle = await createWebChatServer({ backend: "echo", host: "127.0.0.1 " });
    try {
      expect(handle.url).toBe(`http://127.0.0.1:${String(handle.port)}`);
      expect((await fetch(handle.url)).status).toBe(200);
    } finally {
      await handle.close();
    }
  });

  it("answers a request whose path is unusual and keeps serving", async () => {
    const handle = await createWebChatServer({ backend: "echo" });
    try {
      expect(await get(handle.port, "//")).toBe(404);
      expect(await get(handle.port, "//[")).toBe(404);
      expect(await get(handle.port, "http://[")).toBe(400);
      expect(await get(handle.port, "/")).toBe(200);
    } finally {
      await handle.close();
    }
  });

  it("reads only the path and the query of a request target", () => {
    expect(webRequestUrl(undefined)?.pathname).toBe("/");
    expect(webRequestUrl("//other/api/traces")?.pathname).toBe("//other/api/traces");
    expect(webRequestUrl("/?token=a")?.searchParams.get("token")).toBe("a");
    expect(webRequestUrl("http://[")).toBeUndefined();
  });
});
