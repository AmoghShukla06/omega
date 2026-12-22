import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, LOCAL_HEALTH_TIMEOUT_S } from "./deploy-command.js";

const local = vi.hoisted(() => ({
  scale: vi.fn(),
  rollback: vi.fn(),
  env: vi.fn(),
  restart: vi.fn(),
  rotate: vi.fn(),
}));

vi.mock("@omega/agent-server", async () => {
  const actual = await vi.importActual<typeof import("@omega/agent-server")>("@omega/agent-server");
  return {
    ...actual,
    refuseUnprovenLiveEnvChange: async () => undefined,
    recordedReleaseProvenHere: async () => true,
    revisionNamesProvenHere: async () => true,
    scaleLocalDocker: local.scale,
    rollbackLocalDocker: local.rollback,
    changeLocalDockerEnv: local.env,
    restartLocalDocker: local.restart,
    rotateLocalDockerToken: local.rotate,
  };
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-local-default-timeout-"));
  const baseResult = {
    name: "sample",
    revision: 3,
    previousRevision: 2,
    url: "http://127.0.0.1:18100",
    port: 18100,
    container: "omega-deploy-sample-r3",
    image: "omega-deploy-sample:r3",
    volume: "omega-deploy-sample-data",
    tokenFile: path.join(dir, "token"),
    studioUrl: null,
    entries: [{ id: "greet", status: "ready", error: null }],
  };
  local.scale.mockReset().mockResolvedValue({ ...baseResult, limits: { memory: "512m" } });
  local.rollback.mockReset().mockResolvedValue({
    ...baseResult,
    rollbackTarget: { revision: 1, image: "omega-deploy-sample:r1", forward: false },
  });
  local.env.mockReset().mockResolvedValue(baseResult);
  local.restart.mockReset().mockResolvedValue({
    name: "sample",
    revision: 2,
    url: "http://127.0.0.1:18100",
    container: "omega-deploy-sample-r2",
  });
  local.rotate.mockReset().mockResolvedValue({
    name: "sample",
    revision: 2,
    url: "http://127.0.0.1:18100",
    tokenFile: path.join(dir, "token"),
  });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function capture() {
  const out: string[] = [],
    err: string[] = [];
  return {
    out,
    err,
    io: {
      print: (line: string) => {
        out.push(line);
      },
      printError: (line: string) => {
        err.push(line);
      },
      env: {},
    },
  };
}

describe("local-docker management commands default --timeout retry window", () => {
  it("passes LOCAL_HEALTH_TIMEOUT_S * 1000 by default when --timeout is omitted on scale, rollback, env set, restart, and rotate-token", async () => {
    const flags = ["--local-docker", "--project", dir, "--name", "sample"];

    expect(
      await deployCommand(["scale", ...flags, "--memory", "512m", "--yes"], capture().io),
    ).toBe(0);
    expect(local.scale.mock.calls[0]![0]).toMatchObject({
      healthTimeoutMs: LOCAL_HEALTH_TIMEOUT_S * 1000,
    });

    expect(await deployCommand(["rollback", "1", ...flags, "--yes"], capture().io)).toBe(0);
    expect(local.rollback.mock.calls[0]![0]).toMatchObject({
      healthTimeoutMs: LOCAL_HEALTH_TIMEOUT_S * 1000,
    });

    expect(
      await deployCommand(["env", "set", ...flags, "GREETING=hi", "--yes"], capture().io),
    ).toBe(0);
    expect(local.env.mock.calls[0]![0]).toMatchObject({
      healthTimeoutMs: LOCAL_HEALTH_TIMEOUT_S * 1000,
    });

    expect(await deployCommand(["restart", ...flags, "--yes"], capture().io)).toBe(0);
    expect(local.restart.mock.calls[0]![0]).toMatchObject({
      healthTimeoutMs: LOCAL_HEALTH_TIMEOUT_S * 1000,
    });

    expect(await deployCommand(["rotate-token", ...flags, "--yes"], capture().io)).toBe(0);
    expect(local.rotate.mock.calls[0]![0]).toMatchObject({
      healthTimeoutMs: LOCAL_HEALTH_TIMEOUT_S * 1000,
    });
  });

  it("honors an explicit --timeout value on scale, rollback, and env set", async () => {
    const flags = ["--local-docker", "--project", dir, "--name", "sample", "--timeout", "45"];

    expect(
      await deployCommand(["scale", ...flags, "--memory", "512m", "--yes"], capture().io),
    ).toBe(0);
    expect(local.scale.mock.calls[0]![0]).toMatchObject({ healthTimeoutMs: 45_000 });

    expect(await deployCommand(["rollback", "1", ...flags, "--yes"], capture().io)).toBe(0);
    expect(local.rollback.mock.calls[0]![0]).toMatchObject({ healthTimeoutMs: 45_000 });

    expect(
      await deployCommand(["env", "set", ...flags, "GREETING=hi", "--yes"], capture().io),
    ).toBe(0);
    expect(local.env.mock.calls[0]![0]).toMatchObject({ healthTimeoutMs: 45_000 });
  });
});
