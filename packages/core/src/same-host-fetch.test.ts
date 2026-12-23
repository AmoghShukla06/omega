import { describe, expect, it } from "vitest";
import { isTransientModelError } from "./model-retry.js";
import {
  markKeepsToHost,
  RedirectRefusedError,
  sameHostFetch,
  withRedirectReason,
} from "./same-host-fetch.js";
import { isTransientSearchError } from "./web-search-retry.js";

interface Sent {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

/** A fetch that answers from a list and records what it was sent. */
function answering(...answers: Array<{ status: number; location?: string } | Response>): {
  sent: Sent[];
  fetch: typeof fetch;
} {
  const sent: Sent[] = [];
  let next = 0;
  return {
    sent,
    fetch: async (input, init) => {
      sent.push({ url: input instanceof Request ? input.url : String(input), init });
      const answer = answers[Math.min(next, answers.length - 1)]!;
      next += 1;
      return answer instanceof Response
        ? answer
        : new Response(answer.status === 200 ? "done" : null, {
            status: answer.status,
            ...(answer.location === undefined ? {} : { headers: { location: answer.location } }),
          });
    },
  };
}

const post: RequestInit = {
  method: "POST",
  headers: { "api-key": "k", "content-type": "application/json" },
  body: "{}",
};
const headersOf = (sent: Sent | undefined): Record<string, string> =>
  Object.fromEntries(new Headers(sent?.init?.headers));

describe("sameHostFetch", () => {
  it.each([
    ["the same address", "https://a.example/v1", "https://a.example/v2"],
    ["a relative address", "https://a.example/v1", "/v2"],
    ["http to https", "http://a.example/v1", "https://a.example/v2"],
    ["http to https on one port", "http://a.example:8080/v1", "https://a.example:8080/v2"],
    ["http to https on another port", "http://a.example:8080/v1", "https://a.example:8443/v2"],
  ])("follows %s with every header and the body", async (_name, from, to) => {
    for (const status of [307, 308]) {
      const { sent, fetch } = answering({ status, location: to }, { status: 200 });
      expect(await (await sameHostFetch(fetch)(from, post)).text()).toBe("done");
      expect(sent).toHaveLength(2);
      expect(sent[1]!.url).toBe(new URL(to, from).href);
      expect(sent[1]!.init).toMatchObject({ method: "POST", body: "{}", redirect: "manual" });
      expect(headersOf(sent[1])).toEqual({ "api-key": "k", "content-type": "application/json" });
    }
  });

  it.each([
    ["another host", "https://a.example/v1", "https://b.example/v1", "https://b.example"],
    ["a subdomain", "https://a.example/v1", "https://x.a.example/v1", "https://x.a.example"],
    ["another port", "https://a.example/v1", "https://a.example:8443/v1", "https://a.example:8443"],
    ["https to http", "https://a.example/v1", "http://a.example/v1", "http://a.example"],
    ["a host-relative address", "https://a.example/v1", "//b.example/v1", "https://b.example"],
  ])("stops at %s and names the two hosts only", async (_name, from, to, named) => {
    for (const status of [301, 302, 303, 307, 308]) {
      const target = new URL(to, from);
      target.username = "user";
      target.password = "secret-part";
      target.search = "?api-key=secret-part";
      target.pathname = "/secret-part";
      const { sent, fetch } = answering({ status, location: target.href });
      const error = await sameHostFetch(fetch)(`${from}?key=secret-part`, post).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(RedirectRefusedError);
      expect((error as Error).message).toContain(
        `${new URL(from).origin} redirected the request to ${named},`,
      );
      expect(String((error as Error).stack)).not.toContain("secret-part");
      expect(sent).toHaveLength(1);
      expect(isTransientModelError(error)).toBe(false);
      expect(isTransientSearchError(error)).toBe(false);
    }
  });

  it("stops at a user name in the address, also on the same host", async () => {
    for (const location of [
      "https://user@a.example/v1",
      "https://user:secret-part@a.example/v1",
      "https://:secret-part@a.example/v1",
    ]) {
      const { sent, fetch } = answering({ status: 308, location });
      const error = await sameHostFetch(fetch)("https://a.example/v1", post).catch(
        (caught: unknown) => caught,
      );
      expect(error).toBeInstanceOf(RedirectRefusedError);
      expect((error as Error).message).toBe(
        "https://a.example redirected the request to https://a.example, with a user name in the address, so Omega stopped. Nothing was sent to that address.",
      );
      expect(sent).toHaveLength(1);
    }
  });

  it.each([
    ["another host", ["/v2", "https://b.example/v3"]],
    ["another port after https", ["https://a.example/v2", "https://a.example:8443/v3"]],
    ["http after https", ["https://a.example/v2", "http://a.example/v3"]],
  ])("checks every redirect: a second one to %s stops", async (_name, [first, second]) => {
    const { sent, fetch } = answering(
      { status: 308, location: first! },
      { status: 308, location: second! },
      { status: 200 },
    );
    await expect(sameHostFetch(fetch)("http://a.example/v1", post)).rejects.toThrow(
      RedirectRefusedError,
    );
    expect(sent.map((one) => one.url)).toEqual([
      "http://a.example/v1",
      new URL(first!, "http://a.example/v1").href,
    ]);
  });

  it("stops at an address it cannot read", async () => {
    for (const answer of [
      { status: 302, location: "http://" },
      { status: 302, location: "data:text/plain,x" },
    ]) {
      const { sent, fetch } = answering(answer);
      await expect(sameHostFetch(fetch)("https://a.example/v1", post)).rejects.toThrow(
        /an address that cannot be read here/,
      );
      expect(sent).toHaveLength(1);
    }
  });

  it("turns the request into a GET when Fetch does", async () => {
    for (const [status, method, after] of [
      [301, "POST", "GET"],
      [302, "POST", "GET"],
      [303, "POST", "GET"],
      [303, "PUT", "GET"],
      [303, "HEAD", "HEAD"],
      [302, "PUT", "PUT"],
      [308, "POST", "POST"],
    ] as const) {
      const { sent, fetch } = answering({ status, location: "/v2" }, { status: 200 });
      await sameHostFetch(fetch)("https://a.example/v1", {
        ...post,
        method,
        ...(method === "HEAD" ? { body: null } : {}),
      });
      expect(sent[1]!.init?.method, `${status} ${method}`).toBe(after);
      expect(sent[1]!.init?.body ?? undefined).toBe(
        after === "GET" || after === "HEAD" ? undefined : "{}",
      );
      if (after === "GET") expect(headersOf(sent[1])).toEqual({ "api-key": "k" });
    }
  });

  it("goes by the address that answered when the given fetch sends the request elsewhere", async () => {
    const moved = new Response(null, {
      status: 307,
      headers: { location: "https://proxy.example/v2" },
    });
    Object.defineProperty(moved, "url", { value: "https://proxy.example/v1" });
    const { sent, fetch } = answering(moved, { status: 200 });
    await sameHostFetch(fetch)("https://a.example/v1", post);
    expect(sent[1]!.url).toBe("https://proxy.example/v2");
  });

  it("sends a Request again with its method, headers and body", async () => {
    const { sent, fetch } = answering({ status: 307, location: "/v2" }, { status: 200 });
    await sameHostFetch(fetch)(
      new Request("https://a.example/v1", {
        method: "POST",
        headers: { "api-key": "k" },
        body: "hello",
      }),
    );
    expect(sent[1]!.init?.method).toBe("POST");
    expect(headersOf(sent[1])["api-key"]).toBe("k");
    expect(new TextDecoder().decode(sent[1]!.init?.body as ArrayBuffer)).toBe("hello");
  });

  it("does not send a stream twice", async () => {
    const { sent, fetch } = answering({ status: 307, location: "/v2" }, { status: 200 });
    const body = new ReadableStream({
      start(controller) {
        controller.close();
      },
    });
    await expect(
      sameHostFetch(fetch)("https://a.example/v1", {
        ...post,
        body,
        duplex: "half",
      } as RequestInit),
    ).rejects.toThrow(/streamed body cannot be sent again/);
    expect(sent).toHaveLength(1);
  });

  it("stops after 5 redirects", async () => {
    const { sent, fetch } = answering({ status: 302, location: "/again" });
    await expect(sameHostFetch(fetch)("https://a.example/v1")).rejects.toThrow(
      "https://a.example redirected the request more than 5 times.",
    );
    expect(sent).toHaveLength(6);
  });

  it("leaves the caller's own redirect rule, an answer without an address and other answers as they are", async () => {
    for (const redirect of ["error", "manual"] as const) {
      const { sent, fetch } = answering({ status: 307, location: "https://b.example/" });
      const init: RequestInit = { ...post, redirect };
      expect((await sameHostFetch(fetch)("https://a.example/v1", init)).status).toBe(307);
      expect(sent[0]!.init).toBe(init);
    }
    for (const status of [200, 304, 307, 401, 500]) {
      const { sent, fetch } = answering(new Response(null, { status }));
      expect((await sameHostFetch(fetch)("https://a.example/v1", post)).status).toBe(status);
      expect(sent).toHaveLength(1);
    }
  });

  it("sends before it returns and is not wrapped twice", () => {
    const { sent, fetch } = answering({ status: 200 });
    const kept = sameHostFetch(fetch);
    void kept("https://a.example/v1");
    expect(sent).toHaveLength(1);
    expect(sameHostFetch(kept)).toBe(kept);
    const own = markKeepsToHost(async () => new Response());
    expect(sameHostFetch(own)).toBe(own);
  });

  it("adds the reason to a client's own error only for this refusal", () => {
    const refusal = new RedirectRefusedError(
      "https://a.example redirected the request to https://b.example, so Omega stopped.",
    );
    const failure = withRedirectReason(new TypeError("The search failed."), refusal);
    expect(failure).toBeInstanceOf(TypeError);
    expect(failure.message).toBe(`The search failed: ${refusal.message}`);
    expect(
      withRedirectReason(new Error("The search failed."), new Error("https://a.example/secret"))
        .message,
    ).toBe("The search failed.");
  });
});
