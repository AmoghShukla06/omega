import path from "node:path";
import { resolveScheduledTaskStorePath } from "./chat/scheduler-store.js";
import {
  resolveDurableTaskSchedulesPath,
  resolveScheduleDaemonHeartbeatPath,
  resolveScheduleDaemonLockPath
} from "./schedule-daemon.js";

export type PersonalServicePlatform = "launchd" | "systemd" | "windows-task";

/**
 * W2-08 — what the armed personal service drains on a clock (schedules fire without a terminal).
 * `omega personal start` arms the schedule daemon against these workspace paths; the TUI's
 * "⏰ daemon armed" chip reads the heartbeat file.
 */
export interface PersonalServiceSchedulePlan {
  readonly scheduledTaskStorePath: string;
  readonly durableTaskSchedulesPath: string;
  readonly heartbeatPath: string;
  /** A process-wide lock shared by every service manager entry point. */
  readonly lockPath?: string | undefined;
}

export interface PersonalServiceCommand {
  readonly command: string;
  readonly args: readonly string[];
}

export interface PersonalServicePlan {
  readonly serviceName: string;
  readonly platform: PersonalServicePlatform;
  readonly label: string;
  readonly installPath: string;
  readonly workingDirectory: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly logPath?: string | undefined;
  readonly errorLogPath?: string | undefined;
  readonly content: string;
  /** Exit 0 means the manager already owns this label (see personalServiceProbeRegistered). */
  readonly managerProbeCommand?: PersonalServiceCommand | undefined;
  readonly activateCommands: readonly PersonalServiceCommand[];
  readonly deactivateCommands: readonly PersonalServiceCommand[];
  readonly postUninstallCommands: readonly PersonalServiceCommand[];
  /** The schedule-daemon seam the service drains once running (W2-08). */
  readonly scheduleDaemon: PersonalServiceSchedulePlan;
}

export interface PersonalServicePlanOptions {
  readonly nodePath: string;
  readonly cliPath: string;
  readonly cwd: string;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

const SERVICE_VALUE_FLAGS = new Set(["--platform", "--name", "--label", "--service-dir", "--log-dir"]);
const SERVICE_BOOLEAN_FLAGS = new Set(["--activate", "--dry-run", "--json", "--replace"]);

export function createPersonalServicePlan(args: readonly string[], options: PersonalServicePlanOptions): PersonalServicePlan {
  const platform = servicePlatform(valueAfter(args, "--platform"), options.platform);
  const serviceName = valueAfter(args, "--name") ?? "omega-personal";
  const label = valueAfter(args, "--label") ?? defaultLabel(platform, serviceName);
  const workingDirectory = options.cwd;
  const command = options.nodePath;
  const superviseArgs = [options.cliPath, "personal", "supervise", ...serviceSuperviseArgs(args)];
  // W2-08 — the service runs from this workspace, so its schedule daemon drains these paths.
  const scheduleDaemon: PersonalServiceSchedulePlan = {
    scheduledTaskStorePath: resolveScheduledTaskStorePath(workingDirectory),
    durableTaskSchedulesPath: resolveDurableTaskSchedulesPath(workingDirectory),
    heartbeatPath: resolveScheduleDaemonHeartbeatPath(workingDirectory),
    lockPath: resolveScheduleDaemonLockPath(workingDirectory)
  };
  const paths = servicePaths(platform, {
    homeDir: options.homeDir,
    serviceName,
    label,
    serviceDir: valueAfter(args, "--service-dir"),
    logDir: valueAfter(args, "--log-dir"),
    env: options.env
  });

  if (platform === "launchd") {
    const content = launchdPlist({
      label,
      command,
      args: superviseArgs,
      workingDirectory,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath
    });
    const launchdTarget = `gui/${process.getuid?.() ?? "$UID"}`;
    return {
      serviceName,
      platform,
      label,
      installPath: paths.installPath,
      workingDirectory,
      command,
      args: superviseArgs,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath,
      content,
      managerProbeCommand: { command: "launchctl", args: ["print", `${launchdTarget}/${label}`] },
      activateCommands: [
        { command: "launchctl", args: ["bootstrap", launchdTarget, paths.installPath] },
        { command: "launchctl", args: ["enable", `${launchdTarget}/${label}`] },
        { command: "launchctl", args: ["kickstart", "-k", `${launchdTarget}/${label}`] }
      ],
      deactivateCommands: [{ command: "launchctl", args: ["bootout", `${launchdTarget}/${label}`] }],
      postUninstallCommands: [],
      scheduleDaemon
    };
  }

  if (platform === "systemd") {
    const content = systemdUnit({
      label,
      command,
      args: superviseArgs,
      workingDirectory,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath
    });
    return {
      serviceName,
      platform,
      label,
      installPath: paths.installPath,
      workingDirectory,
      command,
      args: superviseArgs,
      logPath: paths.logPath,
      errorLogPath: paths.errorLogPath,
      content,
      managerProbeCommand: {
        command: "systemctl",
        // `show` exits 0 and prints `not-found` for a unit that does not exist; `cat` fails for it.
        args: ["--user", "cat", path.basename(paths.installPath)]
      },
      activateCommands: [
        { command: "systemctl", args: ["--user", "daemon-reload"] },
        { command: "systemctl", args: ["--user", "enable", "--now", path.basename(paths.installPath)] }
      ],
      deactivateCommands: [{ command: "systemctl", args: ["--user", "disable", "--now", path.basename(paths.installPath)] }],
      postUninstallCommands: [{ command: "systemctl", args: ["--user", "daemon-reload"] }],
      scheduleDaemon
    };
  }

  const content = windowsTaskScript({
    label,
    command,
    args: superviseArgs,
    workingDirectory
  });
  return {
    serviceName,
    platform,
    label,
    installPath: paths.installPath,
    workingDirectory,
    command,
    args: superviseArgs,
    content,
    managerProbeCommand: {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-Command",
        `Get-ScheduledTask -TaskName ${powerShellString(label)} -ErrorAction Stop | Out-Null`
      ]
    },
    activateCommands: [{ command: "powershell.exe", args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", paths.installPath] }],
    deactivateCommands: [
      {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-Command",
          `Unregister-ScheduledTask -TaskName ${powerShellString(label)} -Confirm:$false -ErrorAction SilentlyContinue`
        ]
      }
    ],
    postUninstallCommands: [],
    scheduleDaemon
  };
}

export function formatPersonalServicePlan(plan: PersonalServicePlan): string {
  return [
    "Omega personal service plan",
    `  platform: ${plan.platform}`,
    `  label: ${plan.label}`,
    `  install path: ${plan.installPath}`,
    `  command: ${shellPreview([plan.command, ...plan.args])}`,
    plan.logPath ? `  stdout: ${plan.logPath}` : undefined,
    plan.errorLogPath ? `  stderr: ${plan.errorLogPath}` : undefined,
    plan.managerProbeCommand ? `  manager probe: ${shellPreview([plan.managerProbeCommand.command, ...plan.managerProbeCommand.args])}` : undefined,
    plan.activateCommands.length ? `  activate: ${plan.activateCommands.map((command) => shellPreview([command.command, ...command.args])).join(" && ")}` : undefined,
    plan.deactivateCommands.length ? `  deactivate: ${plan.deactivateCommands.map((command) => shellPreview([command.command, ...command.args])).join(" && ")}` : undefined,
    `  schedule daemon: drains ${plan.scheduleDaemon.scheduledTaskStorePath} + durable-task due-run (${plan.scheduleDaemon.durableTaskSchedulesPath})`,
    `  schedule heartbeat: ${plan.scheduleDaemon.heartbeatPath}`,
    plan.scheduleDaemon.lockPath ? `  schedule lock: ${plan.scheduleDaemon.lockPath}` : undefined
  ].filter((line): line is string => line !== undefined).join("\n");
}

export interface PersonalServiceInstallState {
  readonly artifactExists: boolean;
  readonly managerRegistered: boolean;
  readonly daemonLock?: { readonly pid: number; readonly alive: boolean } | undefined;
}

/**
 * Refuse an install that could create two supervisors. `--replace` only covers the generated
 * artifact or manager registration; a live daemon lock is never overridden.
 */
export function personalServiceInstallConflict(
  plan: PersonalServicePlan,
  state: PersonalServiceInstallState,
  replace: boolean
): string | undefined {
  if (state.daemonLock?.alive) {
    return `Omega personal daemon is already running (lock ${state.daemonLock.pid} at ${plan.scheduleDaemon.lockPath ?? "the workspace lock"}). Stop that daemon before installing another service.`;
  }
  if (!replace && state.artifactExists) {
    return `A personal service artifact already exists at ${plan.installPath}. Re-run with --replace only if you intend to replace it.`;
  }
  if (!replace && state.managerRegistered) {
    return `The ${plan.platform} service manager already owns ${plan.label}. Re-run with --replace only if you intend to replace it.`;
  }
  return undefined;
}

/** Read a manager probe: it succeeded and did not report the unit as missing. */
export function personalServiceProbeRegistered(result: {
  readonly code: number | null;
  readonly stdout: string;
}): boolean {
  return result.code === 0 && result.stdout.trim() !== "not-found";
}

export function serviceFlagEnabled(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function serviceSuperviseArgs(args: readonly string[]): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (SERVICE_BOOLEAN_FLAGS.has(arg)) {
      continue;
    }
    if (SERVICE_VALUE_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

function servicePlatform(value: string | undefined, platform: NodeJS.Platform): PersonalServicePlatform {
  if (value === "launchd" || value === "systemd" || value === "windows-task") {
    return value;
  }
  if (value !== undefined) {
    throw new Error(`Unsupported personal service platform: ${value}`);
  }
  if (platform === "darwin") {
    return "launchd";
  }
  if (platform === "win32") {
    return "windows-task";
  }
  return "systemd";
}

function defaultLabel(platform: PersonalServicePlatform, serviceName: string): string {
  if (platform === "launchd") {
    return serviceName.includes(".") ? serviceName : `com.omega.${serviceName}`;
  }
  if (platform === "windows-task") {
    return serviceName.replace(/[^A-Za-z0-9_.-]+/g, "-");
  }
  return serviceName.endsWith(".service") ? serviceName : `${serviceName}.service`;
}

function servicePaths(
  platform: PersonalServicePlatform,
  input: {
    readonly homeDir: string;
    readonly serviceName: string;
    readonly label: string;
    readonly serviceDir?: string | undefined;
    readonly logDir?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
  }
): { readonly installPath: string; readonly logPath?: string | undefined; readonly errorLogPath?: string | undefined } {
  if (platform === "launchd") {
    const serviceDir = input.serviceDir ?? path.join(input.homeDir, "Library", "LaunchAgents");
    const logDir = input.logDir ?? path.join(input.homeDir, "Library", "Logs", "Omega");
    return {
      installPath: path.join(serviceDir, `${input.label}.plist`),
      logPath: path.join(logDir, `${input.serviceName}.out.log`),
      errorLogPath: path.join(logDir, `${input.serviceName}.err.log`)
    };
  }
  if (platform === "systemd") {
    const serviceDir = input.serviceDir ?? path.join(input.homeDir, ".config", "systemd", "user");
    const logDir = input.logDir ?? path.join(input.homeDir, ".local", "state", "omega");
    return {
      installPath: path.join(serviceDir, input.label),
      logPath: path.join(logDir, `${input.serviceName}.out.log`),
      errorLogPath: path.join(logDir, `${input.serviceName}.err.log`)
    };
  }
  const appData = input.env?.APPDATA ?? path.join(input.homeDir, "AppData", "Roaming");
  const serviceDir = input.serviceDir ?? path.join(appData, "Omega");
  return {
    installPath: path.join(serviceDir, `${input.serviceName}.task.ps1`)
  };
}

function launchdPlist(input: {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly logPath?: string | undefined;
  readonly errorLogPath?: string | undefined;
}): string {
  const programArguments = [input.command, ...input.args].map((item) => `    <string>${xmlText(item)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlText(input.label)}</string>
  <key>ProgramArguments</key>
  <array>
${programArguments}
  </array>
  <key>WorkingDirectory</key>
  <string>${xmlText(input.workingDirectory)}</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
${input.logPath ? `  <key>StandardOutPath</key>\n  <string>${xmlText(input.logPath)}</string>\n` : ""}${input.errorLogPath ? `  <key>StandardErrorPath</key>\n  <string>${xmlText(input.errorLogPath)}</string>\n` : ""}</dict>
</plist>
`;
}

function systemdUnit(input: {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
  readonly logPath?: string | undefined;
  readonly errorLogPath?: string | undefined;
}): string {
  return `[Unit]
Description=Omega personal agent (${input.label})
After=network-online.target

[Service]
Type=simple
WorkingDirectory=${systemdQuote(input.workingDirectory)}
ExecStart=${[input.command, ...input.args].map(systemdQuote).join(" ")}
Restart=no
${input.logPath ? `StandardOutput=append:${input.logPath}\n` : ""}${input.errorLogPath ? `StandardError=append:${input.errorLogPath}\n` : ""}
[Install]
WantedBy=default.target
`;
}

function windowsTaskScript(input: {
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly workingDirectory: string;
}): string {
  return `$ErrorActionPreference = 'Stop'
$Action = New-ScheduledTaskAction -Execute ${powerShellString(input.command)} -Argument ${powerShellString(input.args.map(windowsArg).join(" "))} -WorkingDirectory ${powerShellString(input.workingDirectory)}
$Trigger = New-ScheduledTaskTrigger -AtLogOn
$Settings = New-ScheduledTaskSettingsSet -RestartCount 0 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName ${powerShellString(input.label)} -Action $Action -Trigger $Trigger -Settings $Settings -Description 'Omega personal agent supervisor' -Force
`;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function xmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function systemdQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

function windowsArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `"${value.replace(/"/g, '\\"')}"`;
}

function powerShellString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function shellPreview(parts: readonly string[]): string {
  return parts.map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
