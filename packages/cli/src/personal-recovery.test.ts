import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPersonalHealthReport } from "./personal-health.js";
import { createPersonalRecoveryPlan, formatPersonalRecoveryPlan } from "./personal-recovery.js";
import type { PersonalServicePlan } from "./personal-service.js";

describe("personal recovery helpers", () => {
  it("plans service installation when the service artifact is missing", () => {
    const plan = createPersonalRecoveryPlan({
      health: createPersonalHealthReport({
        now: new Date("2026-05-23T00:00:00.000Z"),
        service: { plan: servicePlan, artifactExists: false, required: true }
      }),
      servicePlan,
      serviceArtifactExists: false
    });

    expect(plan.status).toBe("needs-action");
    expect(plan.actions).toEqual([
      expect.objectContaining({
        id: "service.install",
        kind: "service.install",
        mode: "automatic",
        writes: "/tmp/omega-personal.service"
      })
    ]);
    expect(formatPersonalRecoveryPlan(plan)).toContain("writes: /tmp/omega-personal.service");
  });

  it("plans service activation when the artifact exists and activation is requested", () => {
    const plan = createPersonalRecoveryPlan({
      health: createPersonalHealthReport({
        now: new Date("2026-05-23T00:00:00.000Z"),
        service: { plan: servicePlan, artifactExists: true, required: true }
      }),
      servicePlan,
      serviceArtifactExists: true,
      activateService: true
    });

    expect(plan.actions[0]).toMatchObject({
      id: "service.activate",
      mode: "automatic",
      commands: [{ command: "systemctl", args: ["--user", "enable", "--now", "omega-personal.service"] }]
    });
  });

  it("does not restart an existing service for warning-only health reports", () => {
    const plan = createPersonalRecoveryPlan({
      health: createPersonalHealthReport({
        record: runningRecord,
        now: new Date("2026-05-23T00:00:03.000Z"),
        heartbeatStaleMs: 5_000,
        service: { plan: servicePlan, artifactExists: true }
      }),
      servicePlan,
      serviceArtifactExists: true,
      activateService: true
    });

    expect(plan).toEqual({ status: "clear", healthStatus: "degraded", actions: [] });
  });

  it("falls back to a direct supervisor command when no service plan is present", () => {
    const plan = createPersonalRecoveryPlan({
      health: createPersonalHealthReport({ now: new Date("2026-05-23T00:00:00.000Z") }),
      supervisorCommand
    });

    expect(plan.actions[0]).toMatchObject({
      id: "supervisor.run",
      mode: "manual",
      commands: [{ command: "node", args: ["omega", "personal", "supervise", "--spec", "omega.agent.json"] }]
    });
  });

  it("does not create actions for healthy processes", () => {
    const plan = createPersonalRecoveryPlan({
      health: createPersonalHealthReport({
        record: runningRecord,
        now: new Date("2026-05-23T00:00:03.000Z"),
        heartbeatStaleMs: 5_000,
        serverProbe: { checked: true, ok: true, status: 200 }
      })
    });

    expect(plan).toEqual({ status: "clear", healthStatus: "healthy", actions: [] });
  });
});

/**
 * `omega personal recover` IN THE PUBLIC CLI (F-047 / MZ-12).
 *
 * The plan used to recommend `node .../cli-main.js personal supervise`: cli-main.js has no entry
 * point, so that line printed nothing and exited 0, and the same verb through the real bin is refused
 * because supervision ships with the hosted product. And `--apply` with nothing to apply printed no word about it.
 */
describe("omega personal recover in the public CLI (F-047)", { timeout: 20_000 }, () => {
  let tmp: string;
  let previousExitCode: typeof process.exitCode;

  beforeAll(async () => {
    await import("./index.js");
  }, 60_000);

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(tmpdir(), "omega-personal-recover-"));
    previousExitCode = process.exitCode;
    process.exitCode = undefined;
  });

  afterEach(async () => {
    process.exitCode = previousExitCode;
    await rm(tmp, { recursive: true, force: true });
  });

  it("recommends no runnable supervise command and names the hosted product instead", async () => {
    const stdout = await runCli(["personal", "recover", "--state", path.join(tmp, "personal-process.json"), "--json"]);
    const { recovery } = JSON.parse(stdout);
    const supervisor = recovery.actions.find((action: { kind: string }) => action.kind === "supervisor.run");
    expect(supervisor).toMatchObject({ mode: "manual", reason: expect.stringContaining("hosted Future AGI product") });
    expect(supervisor.commands).toBeUndefined();
    expect(stdout).not.toMatch(/cli-main\.(js|ts)/);
  });

  it("--apply with nothing applicable says 'nothing applied'", async () => {
    const stdout = await runCli(["personal", "recover", "--state", path.join(tmp, "personal-process.json"), "--apply"]);
    expect(stdout).toContain("Apply: yes");
    expect(stdout).toContain("nothing applied");
    expect(stdout).not.toContain("command:");
  });

  it("refuses service installation flags without creating an artifact", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await runCli(["personal", "recover", "--state", path.join(tmp, "personal-process.json"), "--install-service", "--apply"]);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("omega personal service uninstall"));
    } finally {
      stderr.mockRestore();
    }
  });

  it("removes a previously generated service artifact", async () => {
    const serviceDir = path.join(tmp, "services");
    const servicePath = path.join(serviceDir, "omega-personal.service");
    await mkdir(serviceDir, { recursive: true });
    await writeFile(servicePath, "stale service\n", "utf8");

    await runCli([
      "personal",
      "service",
      "uninstall",
      "--platform",
      "systemd",
      "--service-dir",
      serviceDir,
      "--name",
      "omega-personal"
    ]);
    await expect(access(servicePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

async function runCli(argv: string[]): Promise<string> {
  let stdout = "";
  const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    stdout += chunk.toString();
    return true;
  });
  try {
    const { main } = await import("./index.js");
    await main(argv);
    return stdout;
  } finally {
    write.mockRestore();
  }
}

const servicePlan: PersonalServicePlan = {
  serviceName: "omega-personal",
  platform: "systemd",
  label: "omega-personal.service",
  installPath: "/tmp/omega-personal.service",
  workingDirectory: "/repo",
  command: "node",
  args: ["omega", "personal", "supervise"],
  content: "[Service]\n",
  activateCommands: [{ command: "systemctl", args: ["--user", "enable", "--now", "omega-personal.service"] }],
  deactivateCommands: [],
  postUninstallCommands: [],
  scheduleDaemon: {
    scheduledTaskStorePath: "/repo/.omega/scheduled-tasks.json",
    durableTaskSchedulesPath: "/repo/.omega/durable-task-schedules.json",
    handoffStorePath: "/repo/.omega/handoff-runs.json",
    heartbeatPath: "/repo/.omega/schedule-daemon-heartbeat.json"
  }
};

const supervisorCommand = {
  command: "node",
  args: ["omega", "personal", "supervise", "--spec", "omega.agent.json"]
};

const runningRecord = {
  id: "personal_process_test",
  agentId: "agent_test",
  agentName: "Agent Test",
  status: "running",
  pid: 123,
  host: "127.0.0.1",
  port: 8787,
  serverUrl: "http://127.0.0.1:8787",
  startedAt: "2026-05-23T00:00:00.000Z",
  updatedAt: "2026-05-23T00:00:01.000Z",
  heartbeatAt: "2026-05-23T00:00:02.000Z",
  sessions: [],
  channelBindings: [],
  events: [],
  capabilities: []
} as const;
