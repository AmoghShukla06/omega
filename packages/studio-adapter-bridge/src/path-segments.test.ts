import { describe, expect, it } from "vitest";
import {
  BridgeProtocolError,
  bridgeCancelRoute,
  bridgeHistoryRoute,
  bridgeReplayRoute,
  bridgeSeedRoute,
  bridgeSubgraphsRoute,
  bridgeThreadCancelRoute,
  bridgeThreadRoute,
} from "./protocol.js";

// An id of "", "." or ".." cannot be sent as one URL path segment (the URL parser drops it), so building the route throws.
const ROUTES: ReadonlyArray<readonly [string, (id: string) => string, string]> = [
  ["cancel", bridgeCancelRoute, "/omega-bridge/v1/runs/id-1/cancel"],
  ["thread", bridgeThreadRoute, "/omega-bridge/v1/threads/id-1"],
  ["history", bridgeHistoryRoute, "/omega-bridge/v1/threads/id-1/history"],
  ["subgraphs", bridgeSubgraphsRoute, "/omega-bridge/v1/threads/id-1/subgraphs"],
  ["replay", bridgeReplayRoute, "/omega-bridge/v1/threads/id-1/replay"],
  ["seed", bridgeSeedRoute, "/omega-bridge/v1/threads/id-1/seed"],
  [
    "thread cancel (thread)",
    (id) => bridgeThreadCancelRoute(id, "r", "rollback", true),
    "/omega-bridge/v1/threads/id-1/runs/r/cancel?action=rollback&wait=true",
  ],
  [
    "thread cancel (run)",
    (id) => bridgeThreadCancelRoute("t", id, "interrupt", false),
    "/omega-bridge/v1/threads/t/runs/id-1/cancel?action=interrupt&wait=false",
  ],
];

describe("ids in bridge routes", () => {
  it.each(ROUTES)("%s", (_name, route, path) => {
    const sent = (id: string) => {
      const url = new URL(route(id), "http://bridge.example.test");
      return url.pathname + url.search;
    };
    expect(sent("id-1")).toBe(path);
    expect(sent("%2e%2e")).toBe(path.replace("id-1", "%252e%252e"));
    for (const bad of ["", ".", ".."])
      expect(() => route(bad), JSON.stringify(bad)).toThrow(BridgeProtocolError);
  });
});
