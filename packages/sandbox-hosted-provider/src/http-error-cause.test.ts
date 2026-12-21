import { describe, expect, it } from "vitest";
import { HostedSandboxError } from "./errors.js";
import { hostedRequest } from "./http.js";

describe("hostedRequest transport error diagnostics", () => {
  it("includes cause.code and target host[:port] in HostedSandboxError message without leaking path or query", async () => {
    const cause = Object.assign(new Error("connect timeout"), { code: "UND_ERR_CONNECT_TIMEOUT" });
    const fetchErr = new TypeError("fetch failed", { cause });
    let caught: unknown;
    try {
      await hostedRequest(
        {
          service: "e2b",
          keyVariable: "E2B_API_KEY",
          fetchImpl: async () => {
            throw fetchErr;
          },
        },
        {
          method: "POST",
          url: "https://49983-abc123.e2b.app:443/secret-path?token=should-not-leak",
          what: "run command",
          timeoutMs: 5_000,
        },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HostedSandboxError);
    const err = caught as HostedSandboxError;
    expect(err.message).toContain("49983-abc123.e2b.app");
    expect(err.message).toContain("UND_ERR_CONNECT_TIMEOUT");
    expect(err.message).not.toContain("secret-path");
    expect(err.message).not.toContain("should-not-leak");
  });
});
