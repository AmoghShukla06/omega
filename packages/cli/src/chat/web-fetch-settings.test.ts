import { describe, expect, it } from "vitest";
import { DEFAULT_WEB_FETCH_USER_AGENT } from "@omega/core";
import { OMEGA_WEB_FETCH_USER_AGENT_ENV, webFetchUserAgentFromEnv } from "./web-fetch-settings.js";

describe("web_fetch user-agent setting", () => {
  it("uses the configured printable value", () => {
    expect(
      webFetchUserAgentFromEnv({
        [OMEGA_WEB_FETCH_USER_AGENT_ENV]: " Mozilla/5.0 (compatible; Example/1.0) ",
      }),
    ).toBe("Mozilla/5.0 (compatible; Example/1.0)");
  });

  it("keeps the honest default for missing or unsafe values", () => {
    expect(webFetchUserAgentFromEnv({})).toBe(DEFAULT_WEB_FETCH_USER_AGENT);
    expect(webFetchUserAgentFromEnv({ [OMEGA_WEB_FETCH_USER_AGENT_ENV]: "bad\nheader" })).toBe(
      DEFAULT_WEB_FETCH_USER_AGENT,
    );
    expect(webFetchUserAgentFromEnv({ [OMEGA_WEB_FETCH_USER_AGENT_ENV]: "x".repeat(257) })).toBe(
      DEFAULT_WEB_FETCH_USER_AGENT,
    );
  });
});
