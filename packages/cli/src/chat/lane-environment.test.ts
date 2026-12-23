import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createLaneEnvironment } from "./lane-environment.js";
import { chatSandboxPolicy } from "./sandbox-policy.js";

describe("createLaneEnvironment", () => {
  it("gives a lane stable, shell-visible namespaces", () => {
    const first = createLaneEnvironment({ laneId: "session one/bg-1" });
    const resumed = createLaneEnvironment({ laneId: "session one/bg-1" });

    expect(resumed).toEqual(first);
    expect(first.variables).toMatchObject({
      OMEGA_LANE: first.laneId,
      OMEGA_LANE_ID: first.laneId,
      COMPOSE_PROJECT_NAME: first.composeProjectName,
      OMEGA_LANE_PORT: String(first.port),
      OMEGA_LANE_PORT_OFFSET: String(first.portOffset),
      OMEGA_LANE_PORT_RANGE: first.portRange,
      OMEGA_LANE_DB_SUFFIX: first.dbSuffix,
      OMEGA_LANE_DATABASE_SUFFIX: first.dbSuffix,
      PORT: String(first.port),
    });
    expect(first.composeProjectName).toMatch(/^omega-[a-z0-9-]+$/u);
    expect(first.portRange).toBe(`${first.port}-${first.port + 9}`);
    expect(first.dbSuffix).toBe(`_${first.laneId}`);
  });

  it("keeps different lane identities apart", () => {
    const first = createLaneEnvironment({ laneId: "session/bg-1" });
    const second = createLaneEnvironment({ laneId: "session/bg-2" });

    expect(second.laneId).not.toBe(first.laneId);
    expect(second.composeProjectName).not.toBe(first.composeProjectName);
    expect(second.variables.COMPOSE_PROJECT_NAME).not.toBe(first.variables.COMPOSE_PROJECT_NAME);
  });

  it("passes the lane contract into every command environment", () => {
    const lane = createLaneEnvironment({ laneId: "session/bg-1" });
    const policy = chatSandboxPolicy("/tmp/omega-lane", { laneEnvironment: lane.variables });

    expect(policy.env).toMatchObject(lane.variables);
  });

  it("names the lane with a SHA-256 identifier digest", () => {
    const digest = createHash("sha256").update("session/bg-1").digest("hex").slice(0, 10);
    expect(createLaneEnvironment({ laneId: "session/bg-1" }).laneId).toBe(`session-bg-1-${digest}`);
  });

  it("rejects a base port that could overflow the lane range", () => {
    expect(() => createLaneEnvironment({ laneId: "lane", basePort: 65_527 })).toThrow(/basePort/u);
  });
});
