import { describe, expect, it, vi } from "vitest";
import { decideServeRequest, type ServeAuthHandlers, type ServeAuthRequest } from "./actions.js";
import {
  SERVE_UNMATCHED_AUTH_DENY_REASON,
  serveHasWildcardHandler,
  serveUnmatchedAuthWarning,
  validateServeAuthHandlerKeys,
  withDenyUnmatchedServeAuth,
} from "./policy-checks.js";

function sampleRequest(
  resource: ServeAuthRequest["resource"],
  action: ServeAuthRequest["action"],
): ServeAuthRequest {
  return {
    operationId: "listThreads",
    resource,
    action,
    method: "GET",
    pathname: `/studio/v1/${resource}`,
    principal: { kind: "user", id: "alice" },
  };
}

describe("serve custom auth policy checks", () => {
  it("accepts valid resource, resource:action, wildcard, deployment, share, null, and getRunAnalytics keys", () => {
    expect(() =>
      validateServeAuthHandlerKeys({
        "*": () => ({ allow: true }),
        threads: () => ({ allow: true }),
        "runs:create": () => ({ allow: true }),
        "runs:share": () => ({ allow: false }),
        deployment: () => ({ allow: true }),
        "deployment:read": () => ({ allow: true }),
        "deployment:update": () => ({ allow: true }),
        "deployment:delete": () => ({ allow: true }),
        "prices:write": () => ({ allow: true }),
        "annotationQueues:write": () => ({ allow: true }),
        getRunAnalytics: () => ({ allow: true }),
        "projects:read": null as unknown as undefined,
      }),
    ).not.toThrow();
    expect(() => validateServeAuthHandlerKeys(undefined)).not.toThrow();
  });

  it("refuses unknown handler keys and non-function handler values", () => {
    expect(() =>
      validateServeAuthHandlerKeys({
        "thread:read": () => ({ allow: true }),
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "thread:read"/);
    expect(() =>
      validateServeAuthHandlerKeys({
        unknownResource: () => ({ allow: true }),
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "unknownResource"/);
    expect(() =>
      validateServeAuthHandlerKeys({
        "runs:bogus": null,
      } as unknown as ServeAuthHandlers),
    ).toThrow(/Invalid serve auth handler key "runs:bogus"/);
    expect(() =>
      validateServeAuthHandlerKeys({ threads: "not-a-function" } as unknown as ServeAuthHandlers),
    ).toThrow(/expected a function/);
  });

  it("warns when custom auth handlers omit a wildcard fallback and stays silent when * is present or no handlers exist", () => {
    expect(serveUnmatchedAuthWarning(undefined)).toBeUndefined();
    expect(serveUnmatchedAuthWarning({})).toBeUndefined();
    expect(serveUnmatchedAuthWarning({ "*": () => ({ allow: false }) })).toBeUndefined();

    const partial: ServeAuthHandlers = { threads: () => ({ allow: true }) };
    expect(serveHasWildcardHandler(partial)).toBe(false);
    const warning = serveUnmatchedAuthWarning(partial);
    expect(warning).toContain('without a "*" fallback handler');
    expect(warning).toContain('unmatchedAuthPolicy: "deny"');
  });

  it("fails closed on unmatched routes when wrapped with withDenyUnmatchedServeAuth while preserving matched handlers", async () => {
    const allowThreads = vi.fn(() => ({ allow: true as const }));
    const strict = withDenyUnmatchedServeAuth({ threads: allowThreads });

    expect(serveHasWildcardHandler(strict)).toBe(true);
    expect(serveUnmatchedAuthWarning(strict)).toBeUndefined();

    const matched = await decideServeRequest(strict, sampleRequest("threads", "read"));
    expect(matched).toEqual({ allow: true });
    expect(allowThreads).toHaveBeenCalledTimes(1);

    const unmatched = await decideServeRequest(strict, sampleRequest("runs", "create"));
    expect(unmatched).toEqual({
      allow: false,
      status: 403,
      reason: SERVE_UNMATCHED_AUTH_DENY_REASON,
    });
  });

  it("fails closed on every route when withDenyUnmatchedServeAuth wraps an empty table", async () => {
    const strict = withDenyUnmatchedServeAuth({});
    expect(serveHasWildcardHandler(strict)).toBe(true);
    expect(await decideServeRequest(strict, sampleRequest("runs", "read"))).toEqual({
      allow: false,
      status: 403,
      reason: SERVE_UNMATCHED_AUTH_DENY_REASON,
    });
    expect(await decideServeRequest(strict, sampleRequest("projects", "read"))).toEqual({
      allow: false,
      status: 403,
      reason: SERVE_UNMATCHED_AUTH_DENY_REASON,
    });
  });

  it("preserves an explicit wildcard handler when withDenyUnmatchedServeAuth is called", async () => {
    const customWildcard: ServeAuthHandlers = {
      "*": () => ({ allow: false, status: 403, reason: "Custom fallback." }),
    };
    const wrapped = withDenyUnmatchedServeAuth(customWildcard);
    expect(wrapped).toBe(customWildcard);
    expect(await decideServeRequest(wrapped, sampleRequest("runs", "read"))).toEqual({
      allow: false,
      status: 403,
      reason: "Custom fallback.",
    });
  });
});
