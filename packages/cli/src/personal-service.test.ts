import { describe, expect, it } from "vitest";
import {
  createPersonalServicePlan,
  formatPersonalServicePlan,
  personalServiceInstallConflict,
  personalServiceProbeRegistered
} from "./personal-service.js";

describe("personal service helpers", () => {
  it("builds a launchd service artifact over personal supervise", () => {
    const plan = createPersonalServicePlan([
      "--platform",
      "launchd",
      "--name",
      "omega-personal",
      "--service-dir",
      "/tmp/agents",
      "--log-dir",
      "/tmp/logs",
      "--spec",
      "omega.agent.json",
      "--port",
      "8787",
      "--activate",
      "--replace"
    ], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "darwin"
    });

    expect(plan).toMatchObject({
      platform: "launchd",
      label: "com.omega.omega-personal",
      installPath: "/tmp/agents/com.omega.omega-personal.plist",
      logPath: "/tmp/logs/omega-personal.out.log",
      errorLogPath: "/tmp/logs/omega-personal.err.log"
    });
    expect(plan.args).toEqual([
      "/repo/packages/cli/dist/index.js",
      "personal",
      "supervise",
      "--spec",
      "omega.agent.json",
      "--port",
      "8787"
    ]);
    expect(plan.managerProbeCommand).toEqual({
      command: "launchctl",
      args: ["print", "gui/" + (process.getuid?.() ?? "$UID") + "/com.omega.omega-personal"]
    });
    expect(plan.content).toContain("<key>ProgramArguments</key>");
    expect(plan.content).toContain("<string>omega.agent.json</string>");
    expect(plan.activateCommands.map((command) => command.command)).toContain("launchctl");
    expect(formatPersonalServicePlan(plan)).toContain("activate:");
  });

  it("declares the schedule-daemon seam from the working directory (W2-08)", () => {
    const plan = createPersonalServicePlan(["--platform", "launchd"], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "darwin"
    });

    expect(plan.scheduleDaemon).toEqual({
      scheduledTaskStorePath: "/repo/.omega/scheduled-tasks.json",
      durableTaskSchedulesPath: "/repo/.omega/durable-task-schedules.json",
      heartbeatPath: "/repo/.omega/schedule-daemon-heartbeat.json",
      lockPath: "/repo/.omega/schedule-daemon.lock"
    });
    const rendered = formatPersonalServicePlan(plan);
    expect(rendered).toContain("schedule daemon: drains /repo/.omega/scheduled-tasks.json + durable-task due-run");
    expect(rendered).toContain("schedule heartbeat: /repo/.omega/schedule-daemon-heartbeat.json");
  });

  it("builds a systemd user unit and strips service-only flags", () => {
    const plan = createPersonalServicePlan([
      "--platform",
      "systemd",
      "--name",
      "omega-personal",
      "--service-dir",
      "/tmp/systemd",
      "--dry-run",
      "--json",
      "--spec",
      "omega.agent.json",
      "--state",
      ".omega/personal-process.json"
    ], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "linux"
    });

    expect(plan.platform).toBe("systemd");
    expect(plan.installPath).toBe("/tmp/systemd/omega-personal.service");
    expect(plan.args).not.toContain("--dry-run");
    expect(plan.args).not.toContain("--json");
    expect(plan.content).toContain("ExecStart=/usr/bin/node");
    expect(plan.content).toContain("Restart=no");
    expect(plan.activateCommands).toEqual([
      { command: "systemctl", args: ["--user", "daemon-reload"] },
      { command: "systemctl", args: ["--user", "enable", "--now", "omega-personal.service"] }
    ]);
  });

  it("builds a Windows scheduled task registration script", () => {
    const plan = createPersonalServicePlan(["--platform", "windows-task", "--name", "Omega Personal", "--spec", "omega.agent.json"], {
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      cliPath: "C:\\omega\\packages\\cli\\dist\\index.js",
      cwd: "C:\\omega",
      homeDir: "C:\\Users\\test",
      platform: "win32",
      env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" }
    });

    expect(plan.platform).toBe("windows-task");
    expect(plan.label).toBe("Omega-Personal");
    expect(plan.installPath).toBe("C:\\Users\\test\\AppData\\Roaming/Omega/Omega Personal.task.ps1");
    expect(plan.content).toContain("Register-ScheduledTask");
    expect(plan.deactivateCommands[0]?.command).toBe("powershell.exe");
  });

  it("refuses duplicate artifacts and live daemon locks unless replacement is explicit", () => {
    const plan = createPersonalServicePlan(["--platform", "systemd"], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "linux"
    });

    expect(personalServiceInstallConflict(plan, { artifactExists: true, managerRegistered: false }, false)).toContain("already exists");
    expect(personalServiceInstallConflict(plan, { artifactExists: true, managerRegistered: true }, true)).toBeUndefined();
    expect(personalServiceInstallConflict(plan, {
      artifactExists: false,
      managerRegistered: false,
      daemonLock: { pid: 42, alive: true }
    }, true)).toContain("already running");
  });

  it("lets a first systemd install proceed when the manager reports the unit as missing", () => {
    const plan = createPersonalServicePlan(["--platform", "systemd"], {
      nodePath: "/usr/bin/node",
      cliPath: "/repo/packages/cli/dist/index.js",
      cwd: "/repo",
      homeDir: "/home/test",
      platform: "linux"
    });

    expect(plan.managerProbeCommand).toEqual({ command: "systemctl", args: ["--user", "cat", "omega-personal.service"] });
    for (const result of [
      { code: 0, stdout: "not-found\n" },
      { code: 1, stdout: "" },
      { code: null, stdout: "" }
    ]) {
      const managerRegistered = personalServiceProbeRegistered(result);
      expect(managerRegistered).toBe(false);
      expect(personalServiceInstallConflict(plan, { artifactExists: false, managerRegistered }, false)).toBeUndefined();
    }
    const managerRegistered = personalServiceProbeRegistered({ code: 0, stdout: "[Unit]\nDescription=Omega\n" });
    expect(managerRegistered).toBe(true);
    expect(personalServiceInstallConflict(plan, { artifactExists: false, managerRegistered }, false)).toContain("already owns");
  });
});
