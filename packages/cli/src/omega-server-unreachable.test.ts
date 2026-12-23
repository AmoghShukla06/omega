import { describe, expect, it } from "vitest";
import {
  fetchOmegaServerOrExplain,
  isOmegaServerTransportError,
  omegaServerUnreachableMessage
} from "./omega-server-unreachable.js";

/** What Node actually throws from `fetch` when the connection never opens. */
function transportFailure(code: string): Error {
  const error = new TypeError("fetch failed");
  (error as { cause?: unknown }).cause = Object.assign(new Error(code), { code });
  return error;
}

describe("naming an unreachable Omega server (GATE-CT-006)", () => {
  const base = {
    serverUrl: "http://127.0.0.1:8787",
    method: "POST",
    pathname: "/realtime/sessions"
  };

  it("names the server, the port, the request, and the next step", () => {
    const message = omegaServerUnreachableMessage({ ...base, error: transportFailure("ECONNREFUSED") });

    // Everything the two words "fetch failed" left the operator without.
    expect(message).toContain("http://127.0.0.1:8787");
    expect(message).toContain("port 8787");
    expect(message).toContain("nothing is listening there (connection refused)");
    expect(message).toContain("POST /realtime/sessions did not run");
    expect(message).toContain("never sent");
    expect(message).toContain("hosted Future AGI product");
    expect(message).toContain("--server");
    expect(message).not.toBe("fetch failed");
  });

  it("reads the cause from the error rather than guessing one", () => {
    expect(omegaServerUnreachableMessage({ ...base, error: transportFailure("ENOTFOUND") }))
      .toContain("the host name does not resolve");
    expect(omegaServerUnreachableMessage({ ...base, error: transportFailure("ETIMEDOUT") }))
      .toContain("the connection timed out");
    expect(omegaServerUnreachableMessage({ ...base, error: transportFailure("CERT_HAS_EXPIRED") }))
      .toContain("TLS certificate has expired");
    // An unrecognised code is quoted rather than described as something it might not be.
    expect(omegaServerUnreachableMessage({ ...base, error: transportFailure("EWEIRD") }))
      .toContain("the connection failed (EWEIRD)");
    // No code at all: the sentence still stands, with no invented cause.
    expect(omegaServerUnreachableMessage({ ...base, error: new TypeError("fetch failed") }))
      .toContain("the connection failed.");
  });

  it("does not claim a request was never sent when the connection was lost after it opened", () => {
    for (const code of ["ECONNRESET", "EPIPE", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT"]) {
      const message = omegaServerUnreachableMessage({ ...base, error: transportFailure(code) });
      expect(message).toContain("POST /realtime/sessions may or may not have run");
      expect(message).not.toContain("never sent");
    }
  });

  it("says an implicit port out loud instead of omitting it", () => {
    expect(omegaServerUnreachableMessage({ ...base, serverUrl: "https://omega.example", error: transportFailure("ECONNREFUSED") }))
      .toContain("port 443 (the https default)");
    expect(omegaServerUnreachableMessage({ ...base, serverUrl: "http://omega.example", error: transportFailure("ECONNREFUSED") }))
      .toContain("port 80 (the http default)");
  });

  it("still produces a message for a server value that is not a URL", () => {
    const message = omegaServerUnreachableMessage({ ...base, serverUrl: "not a url", error: transportFailure("ECONNREFUSED") });
    expect(message).toContain("not a url");
    expect(message).toContain("port unknown");
  });

  it("recognises a transport failure and nothing else", () => {
    expect(isOmegaServerTransportError(transportFailure("ECONNREFUSED"))).toBe(true);
    expect(isOmegaServerTransportError(new TypeError("fetch failed"))).toBe(true);
    expect(isOmegaServerTransportError(new Error("Expected object response field: snapshot"))).toBe(false);
    expect(isOmegaServerTransportError("fetch failed")).toBe(false);
  });
});

describe("the request wrapper", () => {
  it("returns any reply untouched — an HTTP error is the server talking", async () => {
    const reply = new Response("nope", { status: 500 });
    const result = await fetchOmegaServerOrExplain(
      async () => reply,
      "http://127.0.0.1:8787",
      "/realtime/sessions",
      { method: "POST" }
    );
    expect(result).toBe(reply);
  });

  it("rewrites a transport throw, keeping the original as the cause", async () => {
    const original = transportFailure("ECONNREFUSED");
    await expect(
      fetchOmegaServerOrExplain(async () => { throw original; }, "http://127.0.0.1:8787", "/realtime/sessions", { method: "POST" })
    ).rejects.toThrow(/is unreachable: nothing is listening there/u);

    const failure = await fetchOmegaServerOrExplain(
      async () => { throw original; },
      "http://127.0.0.1:8787",
      "/realtime/sessions",
      { method: "POST" }
    ).catch((error: unknown) => error);
    expect((failure as { cause?: unknown }).cause).toBe(original);
  });

  it("leaves an unrelated throw alone rather than mislabelling it a connection problem", async () => {
    const unrelated = new Error("body is not valid JSON");
    await expect(
      fetchOmegaServerOrExplain(async () => { throw unrelated; }, "http://127.0.0.1:8787", "/x", { method: "GET" })
    ).rejects.toBe(unrelated);
  });
});
