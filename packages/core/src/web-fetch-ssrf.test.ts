import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createHttpWebFetchPort } from "./web-research.js";

function fixtureResponse(
  status: number,
  body: string,
  headers: Readonly<Record<string, string>> = {}
) {
  const response = new Response(body, { status, headers });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: response.headers,
    body: response.body,
    async json() { return {}; },
    async text() { return body; }
  };
}

describe("native web_fetch destination policy", () => {
  it.each([
    "http://127.0.0.1/",
    "http://10.0.0.7/",
    "http://169.254.169.254/latest/meta-data/",
    "http://192.0.2.10/",
    "http://[::1]/",
    "http://[fc00::1]/",
    "http://[fe80::1]/",
    "http://[2001:db8::1]/",
    "http://[::ffff:127.0.0.1]/"
  ])("rejects a private, link-local, or reserved literal before connecting: %s", async (url) => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      nativeRequestImpl: async () => {
        requests += 1;
        return fixtureResponse(200, "unreachable");
      }
    });

    await expect(port.fetchPage(url)).rejects.toThrow(/non-public web destination/i);
    expect(requests).toBe(0);
  });

  it("rejects localhost names before DNS or connection", async () => {
    let lookups = 0;
    let requests = 0;
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => {
        lookups += 1;
        return [{ address: "93.184.216.34", family: 4 }];
      },
      nativeRequestImpl: async () => {
        requests += 1;
        return fixtureResponse(200, "unreachable");
      }
    });

    await expect(port.fetchPage("http://api.localhost./data")).rejects.toThrow(/localhost/i);
    expect(lookups).toBe(0);
    expect(requests).toBe(0);
  });

  it("rejects metadata names before DNS or connection", async () => {
    let lookups = 0;
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => {
        lookups += 1;
        return [{ address: "93.184.216.34", family: 4 }];
      }
    });

    await expect(port.fetchPage("http://metadata.google.internal/latest/meta-data/")).rejects.toThrow(/metadata/i);
    expect(lookups).toBe(0);
  });

  it("rejects URL credentials before DNS or connection", async () => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      nativeRequestImpl: async () => {
        requests += 1;
        return fixtureResponse(200, "unreachable");
      }
    });

    await expect(port.fetchPage("https://user:secret@example.com/private")).rejects.toThrow(/credentials/i);
    expect(requests).toBe(0);
  });

  it("rejects a hostname whose DNS resolves to a private address", async () => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => [{ address: "10.1.2.3", family: 4 }],
      nativeRequestImpl: async () => {
        requests += 1;
        return fixtureResponse(200, "unreachable");
      }
    });

    await expect(port.fetchPage("https://service.example/data")).rejects.toThrow(/DNS includes a non-public/i);
    await expect(port.fetchPage("https://service.example/data")).rejects.toThrow(/OMEGA_WEB_FETCH_ALLOW_CIDRS/);
    expect(requests).toBe(0);
  });

  it("allows only the configured CIDR, including when configured through the environment", async () => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      env: { OMEGA_WEB_FETCH_ALLOW_CIDRS: "198.18.0.0/15" },
      nativeRequestImpl: async (input) => {
        requests += 1;
        expect(input.address).toBe("198.18.0.7");
        return fixtureResponse(200, "fake-IP service");
      }
    });

    await expect(port.fetchPage("http://198.18.0.7/status")).resolves.toMatchObject({ text: "fake-IP service" });
    expect(requests).toBe(1);
    await expect(createHttpWebFetchPort({
      env: { OMEGA_WEB_FETCH_ALLOW_CIDRS: "198.18.0.0/15" },
      nativeRequestImpl: async () => fixtureResponse(200, "must not connect")
    }).fetchPage("http://10.1.2.3/status")).rejects.toThrow(/OMEGA_WEB_FETCH_ALLOW_CIDRS/);
  });

  it("sends a name only the proxy can resolve to HTTP_PROXY", async () => {
    let target = "";
    const proxy = createServer((request, response) => {
      target = request.url ?? "";
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("proxy result");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address() as AddressInfo;
    try {
      const port = createHttpWebFetchPort({
        env: { HTTP_PROXY: `http://127.0.0.1:${address.port}`, NO_PROXY: "" },
        dnsLookupImpl: async () => { throw new Error("no local DNS answer for this name"); }
      });
      await expect(port.fetchPage("http://internal.example/data")).resolves.toMatchObject({ text: "proxy result" });
      expect(target).toBe("http://internal.example/data");
    } finally {
      proxy.closeAllConnections?.();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it("refuses through HTTP_PROXY a name that resolves to a non-public address unless its CIDR is allowed", async () => {
    const targets: string[] = [];
    const proxy = createServer((request, response) => {
      targets.push(request.url ?? "");
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("proxy result");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address() as AddressInfo;
    const proxyEnv = { HTTP_PROXY: `http://127.0.0.1:${address.port}`, NO_PROXY: "" };
    try {
      for (const answer of ["127.0.0.1", "10.0.0.5", "169.254.169.254"]) {
        const port = createHttpWebFetchPort({
          env: proxyEnv,
          dnsLookupImpl: async () => [{ address: answer, family: 4 }]
        });
        await expect(port.fetchPage("http://10.0.0.5.nip.example/admin")).rejects.toThrow(/DNS includes a non-public/i);
      }
      expect(targets).toEqual([]);
      const allowed = createHttpWebFetchPort({
        env: { ...proxyEnv, OMEGA_WEB_FETCH_ALLOW_CIDRS: "10.0.0.0/8" },
        dnsLookupImpl: async () => [{ address: "10.0.0.5", family: 4 }]
      });
      await expect(allowed.fetchPage("http://service.internal.example/status")).resolves.toMatchObject({ text: "proxy result" });
      expect(targets).toEqual(["http://service.internal.example/status"]);
    } finally {
      proxy.closeAllConnections?.();
      await new Promise<void>((resolve) => proxy.close(() => resolve()));
    }
  });

  it("rejects the entire DNS answer set when public and private answers are mixed", async () => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "127.0.0.1", family: 4 }
      ],
      nativeRequestImpl: async () => {
        requests += 1;
        return fixtureResponse(200, "unreachable");
      }
    });

    await expect(port.fetchPage("https://mixed.example/data")).rejects.toThrow(/DNS includes a non-public/i);
    expect(requests).toBe(0);
  });

  it("pins the validated address instead of resolving the hostname again", async () => {
    let lookups = 0;
    let requestInput: {
      readonly address: string;
      readonly family: number;
      readonly servername?: string;
      readonly headers: Readonly<Record<string, string>>;
    } | undefined;
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => {
        lookups += 1;
        // A second resolution would model a rebinding answer and must never happen in the transport.
        return lookups === 1
          ? [{ address: "93.184.216.34", family: 4 }]
          : [{ address: "127.0.0.1", family: 4 }];
      },
      nativeRequestImpl: async (input) => {
        requestInput = input;
        return fixtureResponse(200, "<title>Public document</title><p>safe</p>", {
          "content-type": "text/html"
        });
      }
    });

    const page = await port.fetchPage("https://docs.example:8443/report");
    expect(page.title).toBe("Public document");
    expect(lookups).toBe(1);
    expect(requestInput).toMatchObject({
      address: "93.184.216.34",
      family: 4,
      servername: "docs.example",
      headers: { Host: "docs.example:8443" }
    });
  });

  it("falls back across the already validated DNS answers without resolving again", async () => {
    let lookups = 0;
    const attempted: string[] = [];
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => {
        lookups += 1;
        return [
          { address: "93.184.216.34", family: 4 },
          { address: "1.1.1.1", family: 4 },
        ];
      },
      nativeRequestImpl: async (input) => {
        attempted.push(input.address);
        if (input.address === "93.184.216.34") throw new Error("first route unreachable");
        return fixtureResponse(200, "<title>Fallback</title><p>reachable</p>", {
          "content-type": "text/html",
        });
      },
    });

    const page = await port.fetchPage("https://fallback.example/document");
    expect(page.title).toBe("Fallback");
    expect(lookups).toBe(1);
    expect(attempted).toEqual(["93.184.216.34", "1.1.1.1"]);
  });

  it("the real native transport connects to the pinned address, not the URL hostname", async () => {
    let receivedHost = "";
    const server = createServer((request, response) => {
      receivedHost = request.headers.host ?? "";
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<title>Pinned</title><p>connected</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const portNumber = (server.address() as AddressInfo).port;
    let lookups = 0;
    try {
      const port = createHttpWebFetchPort({
        // The loopback opt-in exists only to make the otherwise production-identical socket path
        // observable. The URL hostname deliberately has no DNS route of its own.
        allowPrivateNetworkForTesting: true,
        dnsLookupImpl: async () => {
          lookups += 1;
          return lookups === 1
            ? [{ address: "127.0.0.1", family: 4 }]
            : [{ address: "10.0.0.1", family: 4 }];
        }
      });

      const page = await port.fetchPage(`http://rebind.invalid:${portNumber}/document`);
      expect(page.title).toBe("Pinned");
      expect(lookups).toBe(1);
      expect(receivedHost).toBe(`rebind.invalid:${portNumber}`);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects a redirect to a private destination before making the second request", async () => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      nativeRequestImpl: async () => {
        requests += 1;
        return fixtureResponse(302, "redirect", {
          location: "http://169.254.169.254/latest/meta-data/"
        });
      }
    });

    await expect(port.fetchPage("https://public.example/start")).rejects.toThrow(/non-public/i);
    expect(requests).toBe(1);
  });

  it("resolves, validates, and pins every public redirect hop", async () => {
    const lookups: string[] = [];
    const connections: Array<{ host: string; address: string; servername?: string }> = [];
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async (hostname) => {
        lookups.push(hostname);
        return [{
          address: hostname === "first.example" ? "93.184.216.34" : "1.1.1.1",
          family: 4
        }];
      },
      nativeRequestImpl: async (input) => {
        connections.push({
          host: input.headers["Host"] ?? "",
          address: input.address,
          ...(input.servername !== undefined ? { servername: input.servername } : {})
        });
        return connections.length === 1
          ? fixtureResponse(302, "redirect", { location: "https://second.example/final" })
          : fixtureResponse(200, "<title>Final</title><p>done</p>");
      }
    });

    const page = await port.fetchPage("https://first.example/start");
    expect(page.url).toBe("https://second.example/final");
    expect(lookups).toEqual(["first.example", "second.example"]);
    expect(connections).toEqual([
      { host: "first.example", address: "93.184.216.34", servername: "first.example" },
      { host: "second.example", address: "1.1.1.1", servername: "second.example" }
    ]);
  });

  it("detects a redirect loop without reconnecting to the same target", async () => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      nativeRequestImpl: async () => {
        requests += 1;
        return fixtureResponse(302, "redirect", { location: "/start#different-fragment" });
      }
    });

    await expect(port.fetchPage("https://loop.example/start")).rejects.toThrow(/redirect loop/i);
    expect(requests).toBe(1);
  });

  it("enforces a bounded redirect count", async () => {
    let requests = 0;
    const port = createHttpWebFetchPort({
      maxRedirects: 2,
      dnsLookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
      nativeRequestImpl: async (input) => {
        requests += 1;
        const hop = Number(/hop(\d+)/.exec(input.url.pathname)?.[1] ?? "0");
        return fixtureResponse(302, "redirect", { location: `/hop${hop + 1}` });
      }
    });

    await expect(port.fetchPage("https://redirect.example/hop0")).rejects.toThrow(/limit exceeded \(2\)/i);
    expect(requests).toBe(3);
  });

  it("allows a validated public destination", async () => {
    const port = createHttpWebFetchPort({
      dnsLookupImpl: async () => [{ address: "1.1.1.1", family: 4 }],
      nativeRequestImpl: async () => fixtureResponse(
        200,
        "<html><title>Public</title><body><p>reachable</p></body></html>",
        { "content-type": "text/html" }
      )
    });

    await expect(port.fetchPage("https://public.example/data")).resolves.toMatchObject({
      url: "https://public.example/data",
      title: "Public",
      text: "Public reachable"
    });
  });

  it("keeps an explicitly injected fetch as a trusted adapter", async () => {
    let called = "";
    const port = createHttpWebFetchPort({
      fetchImpl: async (url) => {
        called = url;
        return fixtureResponse(200, "<title>Fixture</title><p>local adapter</p>");
      }
    });

    const page = await port.fetchPage("http://127.0.0.1/fixture");
    expect(called).toBe("http://127.0.0.1/fixture");
    expect(page.title).toBe("Fixture");
  });
});
