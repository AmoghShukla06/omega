import { describe, expect, it } from "vitest";
import { httpCrawlFetch } from "./connector-crawl.js";

describe("httpCrawlFetch public URL and redirect SSRF guard", () => {
  it("refuses loopback, private, link-local, multicast, NAT64, 6to4, and trailing-dot local seeds by default", async () => {
    const crawl = httpCrawlFetch();
    await expect(crawl("http://127.0.0.1:8081/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://224.0.0.1/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://localhost:3000/")).rejects.toThrow(/private or local host/i);
    await expect(crawl("http://localhost./")).rejects.toThrow(/private or local host/i);
    await expect(crawl("http://service.internal./")).rejects.toThrow(/private or local host/i);
    await expect(crawl("http://[::ffff:127.0.0.1]:8081/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://[::ffff:169.254.169.254]/latest/meta-data/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://[fe81::1]/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://[64:ff9b::127.0.0.1]/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://[2002:7f00:0001::1]/")).rejects.toThrow(/private or loopback/i);
    await expect(crawl("http://[ff02::1]/")).rejects.toThrow(/private or loopback/i);
  });

  it("refuses a 302 redirect from a public IP to 127.0.0.1", async () => {
    let calls = 0;
    const crawl = httpCrawlFetch({
      fetchImpl: (async () => {
        calls += 1;
        return new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:8081/internal" }
        });
      }) as typeof fetch
    });
    await expect(crawl("http://93.184.216.34/start")).rejects.toThrow(/private or loopback/i);
    expect(calls).toBe(1);
  });

  it("sends none of its own headers to another host, except neutral ones, and all of them on the same origin", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const crawl = httpCrawlFetch({
      headers: {
        Authorization: "Bearer secret-token",
        "Proxy-Authorization": "Basic proxy-creds",
        Cookie: "sid=abc",
        "X-Api-Key": "secret-key",
        "Accept-Language": "de"
      },
      fetchImpl: (async (url, init) => {
        seenHeaders.push({ ...(init?.headers as Record<string, string>) });
        const u = String(url);
        if (u === "http://93.184.216.34/start") {
          return new Response(null, { status: 302, headers: { location: "http://93.184.216.34/same-origin" } });
        }
        if (u === "http://93.184.216.34/same-origin") {
          return new Response(null, { status: 302, headers: { location: "http://1.1.1.1/cross-origin" } });
        }
        if (u === "http://1.1.1.1/cross-origin") {
          return new Response(null, { status: 302, headers: { location: "http://93.184.216.34/back-to-origin" } });
        }
        return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } });
      }) as typeof fetch
    });

    const res = await crawl("http://93.184.216.34/start");
    expect(res.status).toBe(200);
    expect(seenHeaders).toHaveLength(4);
    // Hop 0 & Hop 1 (same origin): credentials preserved
    expect(seenHeaders[0]!["Authorization"]).toBe("Bearer secret-token");
    expect(seenHeaders[1]!["Authorization"]).toBe("Bearer secret-token");
    expect(seenHeaders[1]!["Cookie"]).toBe("sid=abc");
    expect(seenHeaders[1]!["X-Api-Key"]).toBe("secret-key");
    // Hop 2 (cross origin): only neutral headers are left
    expect(seenHeaders[2]!["Authorization"]).toBeUndefined();
    expect(seenHeaders[2]!["Proxy-Authorization"]).toBeUndefined();
    expect(seenHeaders[2]!["Cookie"]).toBeUndefined();
    expect(seenHeaders[2]!["X-Api-Key"]).toBeUndefined();
    expect(seenHeaders[2]!["Accept-Language"]).toBe("de");
    // Hop 3 (redirected back after crossing origin): stays stripped
    expect(seenHeaders[3]!["Authorization"]).toBeUndefined();
    expect(seenHeaders[3]!["Cookie"]).toBeUndefined();
    expect(seenHeaders[3]!["X-Api-Key"]).toBeUndefined();
  });

  it("keeps its headers from http to https on the same host name only", async () => {
    for (const [target, kept] of [["https://93.184.216.34/start", "secret-key"], ["https://1.1.1.1/start", undefined]] as const) {
      const sent: Array<Record<string, string>> = [];
      const crawl = httpCrawlFetch({
        headers: { "X-Api-Key": "secret-key" },
        fetchImpl: (async (_url, init) => {
          sent.push({ ...(init?.headers as Record<string, string>) });
          return sent.length === 1 ? new Response(null, { status: 308, headers: { location: target } }) : new Response("ok");
        }) as typeof fetch
      });
      await crawl("http://93.184.216.34/start");
      expect(sent.map((headers) => headers["X-Api-Key"])).toEqual(["secret-key", kept]);
    }
  });
});
