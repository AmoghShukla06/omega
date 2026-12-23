import { describe, expect, it } from "vitest";
import type { PersonalAgentProcessRecord } from "@omega/core";
import { createPersonalHealthReport, formatPersonalHealthReport } from "./personal-health.js";
import type { PersonalServicePlan } from "./personal-service.js";

const record: PersonalAgentProcessRecord = {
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
};

describe("personal health helpers", () => {
  it("reports a healthy running process with fresh heartbeat and server probe", () => {
    const report = createPersonalHealthReport({
      record,
      now: new Date("2026-05-23T00:00:03.000Z"),
      heartbeatStaleMs: 5_000,
      serverProbe: { checked: true, ok: true, status: 200 }
    });

    expect(report.status).toBe("healthy");
    expect(report.heartbeatAgeMs).toBe(1000);
    expect(formatPersonalHealthReport(report)).toContain("Omega personal health: healthy");
  });

  it("fails stale heartbeats and non-running statuses", () => {
    const report = createPersonalHealthReport({
      record: { ...record, status: "failed", heartbeatAt: "2026-05-23T00:00:00.000Z" },
      now: new Date("2026-05-23T00:01:00.000Z"),
      heartbeatStaleMs: 5_000,
      serverProbe: { checked: true, ok: false, status: 503 }
    });

    expect(report.status).toBe("unhealthy");
    expect(report.checks.filter((check) => check.status === "fail").map((check) => check.id)).toEqual([
      "process.status",
      "process.heartbeat",
      "server.health"
    ]);
  });

  it("can require a service artifact", () => {
    const report = createPersonalHealthReport({
      record,
      now: new Date("2026-05-23T00:00:03.000Z"),
      heartbeatStaleMs: 5_000,
      serverProbe: { checked: true, ok: true, status: 200 },
      service: {
        plan: servicePlan,
        artifactExists: false,
        required: true
      }
    });

    expect(report.status).toBe("unhealthy");
    expect(report.checks.find((check) => check.id === "service.artifact")).toMatchObject({
      status: "fail",
      metadata: {
        installPath: "/tmp/omega-personal.service",
        required: true
      }
    });
  });

  it("still reports service artifact state when the process record is missing", () => {
    const report = createPersonalHealthReport({
      now: new Date("2026-05-23T00:00:03.000Z"),
      service: {
        plan: servicePlan,
        artifactExists: true
      }
    });

    expect(report.status).toBe("unhealthy");
    expect(report.checks.map((check) => check.id)).toEqual(["process.record", "service.artifact"]);
    expect(report.checks.find((check) => check.id === "service.artifact")).toMatchObject({ status: "pass" });
  });
});

const servicePlan: PersonalServicePlan = {
  serviceName: "omega-personal",
  platform: "systemd",
  label: "omega-personal.service",
  installPath: "/tmp/omega-personal.service",
  workingDirectory: "/repo",
  command: "node",
  args: ["omega", "personal", "supervise"],
  content: "[Service]\n",
  activateCommands: [],
  deactivateCommands: [],
  postUninstallCommands: [],
  scheduleDaemon: {
    scheduledTaskStorePath: "/repo/.omega/scheduled-tasks.json",
    durableTaskSchedulesPath: "/repo/.omega/durable-task-schedules.json",
    handoffStorePath: "/repo/.omega/handoff-runs.json",
    heartbeatPath: "/repo/.omega/schedule-daemon-heartbeat.json"
  }
};
