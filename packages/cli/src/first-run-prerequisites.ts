import { spawnSync } from "node:child_process";
import { describeSandboxNetworkNoneHost, type SandboxNetworkNoneHostInput } from "@omega/core";

const NODE_FLOOR = { major: 22, minor: 18, patch: 0 } as const;
const PNPM_FLOOR = 10;
const PYTHON_FLOOR = 3.1;

export type FirstRunPrerequisiteId = "node" | "pnpm" | "python" | "linux-sandbox";
export type FirstRunPrerequisiteStatus = "ready" | "blocked" | "skipped";

export interface FirstRunPrerequisiteCheck {
  readonly id: FirstRunPrerequisiteId;
  readonly label: string;
  readonly status: FirstRunPrerequisiteStatus;
  readonly required: boolean;
  readonly detail: string;
  readonly fix?: string;
}

export interface FirstRunPrerequisiteResult {
  readonly action: "first-run.preflight";
  readonly ok: boolean;
  readonly source: boolean;
  readonly python: boolean;
  readonly checks: readonly FirstRunPrerequisiteCheck[];
}

export interface FirstRunPrerequisiteInput {
  /** Source installs need pnpm; release tarballs do not. */
  readonly source?: boolean;
  /** Require Python's venv and pip modules for the Python client or bridge. */
  readonly python?: boolean;
  readonly pythonCommand?: string;
  readonly nodeVersion?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  /** Test seam shared with omega init's sandbox preflight. */
  readonly sandboxNetworkHost?: SandboxNetworkNoneHostInput;
  readonly runCommand?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => CommandResult;
}

interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const defaultRunCommand = (
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): CommandResult => {
  const result = spawnSync(command, [...args], { encoding: "utf8", env });
  return {
    status: result.status,
    stdout: `${result.stdout ?? ""}`,
    stderr: `${result.stderr ?? ""}`,
  };
};

function versionParts(value: string): [number, number, number] | undefined {
  const match = value.trim().match(/(?:^|\D)(\d+)\.(\d+)(?:\.(\d+))?(?:\D|$)/u);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function atLeast(
  version: readonly [number, number, number],
  floor: readonly [number, number, number],
): boolean {
  return (
    version[0] > floor[0] ||
    (version[0] === floor[0] &&
      (version[1] > floor[1] || (version[1] === floor[1] && version[2] >= floor[2])))
  );
}

function checkNode(version: string): FirstRunPrerequisiteCheck {
  const parts = versionParts(version);
  if (
    parts !== undefined &&
    atLeast(parts, [NODE_FLOOR.major, NODE_FLOOR.minor, NODE_FLOOR.patch])
  ) {
    return {
      id: "node",
      label: "Node.js",
      status: "ready",
      required: true,
      detail: `Node.js ${version}`,
    };
  }
  return {
    id: "node",
    label: "Node.js",
    status: "blocked",
    required: true,
    detail: `Node.js ${version || "is missing or unreadable"}`,
    fix: "Install Node.js 22.18.0 or later: https://nodejs.org",
  };
}

function checkPnpm(
  run: (command: string, args: readonly string[]) => CommandResult,
): FirstRunPrerequisiteCheck {
  const result = run("pnpm", ["--version"]);
  const version = versionParts(result.stdout);
  if (result.status === 0 && version !== undefined && version[0] >= PNPM_FLOOR) {
    return {
      id: "pnpm",
      label: "pnpm",
      status: "ready",
      required: true,
      detail: `pnpm ${result.stdout.trim()}`,
    };
  }
  return {
    id: "pnpm",
    label: "pnpm",
    status: "blocked",
    required: true,
    detail: "pnpm is missing or too old for this source checkout",
    fix: "Enable Corepack with `corepack enable`, or install the pinned version with `npm install -g pnpm@10.12.1`",
  };
}

function checkPython(
  command: string,
  run: (command: string, args: readonly string[]) => CommandResult,
): FirstRunPrerequisiteCheck {
  const result = run(command, [
    "-c",
    "import sys, venv, ensurepip, pip; print(f'{sys.version_info[0]}.{sys.version_info[1]}.{sys.version_info[2]}')",
  ]);
  const version = versionParts(result.stdout);
  if (
    result.status === 0 &&
    version !== undefined &&
    version[0] === 3 &&
    version[1] + version[2] / 100 >= PYTHON_FLOOR
  ) {
    return {
      id: "python",
      label: "Python client",
      status: "ready",
      required: true,
      detail: `Python ${result.stdout.trim()} with venv and pip`,
    };
  }
  return {
    id: "python",
    label: "Python client",
    status: "blocked",
    required: true,
    detail: `${command} needs Python 3.10+ with the venv and pip modules`,
    fix: "Install Python with venv and pip; Debian/Ubuntu: `sudo apt install python3-venv python3-pip`",
  };
}

function checkSandbox(
  platform: NodeJS.Platform,
  host: SandboxNetworkNoneHostInput | undefined,
): FirstRunPrerequisiteCheck {
  if (platform !== "linux") {
    return {
      id: "linux-sandbox",
      label: "Linux sandbox",
      status: "skipped",
      required: false,
      detail: `not required on ${platform}`,
    };
  }
  try {
    const report = describeSandboxNetworkNoneHost({ ...host, platform });
    if (report.enforceable) {
      return {
        id: "linux-sandbox",
        label: "Linux sandbox",
        status: "ready",
        required: true,
        detail: "unprivileged user namespaces can enforce the local sandbox",
      };
    }
    if (report.backend === "docker") {
      return {
        id: "linux-sandbox",
        label: "Linux sandbox",
        status: "ready",
        required: true,
        detail: `local user namespaces are unavailable; Docker ${report.docker?.serverVersion ?? ""} can enforce network isolation`,
      };
    }
    return {
      id: "linux-sandbox",
      label: "Linux sandbox",
      status: "blocked",
      required: true,
      detail: report.shortReason ?? "unprivileged user namespaces cannot enforce the local sandbox",
      fix:
        report.fix ??
        "Run `omega doctor sandbox` for the available user-namespace and Docker fixes",
    };
  } catch {
    return {
      id: "linux-sandbox",
      label: "Linux sandbox",
      status: "blocked",
      required: true,
      detail: "the sandbox prerequisite could not be checked",
      fix: "Run `omega doctor sandbox` to inspect the host and available fixes",
    };
  }
}

export function checkFirstRunPrerequisites(
  input: FirstRunPrerequisiteInput = {},
): FirstRunPrerequisiteResult {
  const source = input.source === true;
  const python = input.python === true;
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const runCommand = input.runCommand ?? defaultRunCommand;
  const run = (command: string, args: readonly string[]): CommandResult =>
    runCommand(command, args, env);
  const checks: FirstRunPrerequisiteCheck[] = [
    checkNode(input.nodeVersion ?? process.versions.node),
  ];
  checks.push(
    source
      ? checkPnpm(run)
      : {
          id: "pnpm",
          label: "pnpm",
          status: "skipped",
          required: false,
          detail: "not required for a release tarball",
        },
  );
  checks.push(
    python
      ? checkPython(input.pythonCommand ?? "python3", run)
      : {
          id: "python",
          label: "Python client",
          status: "skipped",
          required: false,
          detail: "not selected",
        },
  );
  checks.push(checkSandbox(platform, input.sandboxNetworkHost));
  return {
    action: "first-run.preflight",
    ok: checks.every((check) => check.status !== "blocked"),
    source,
    python,
    checks,
  };
}

export function formatFirstRunPrerequisites(result: FirstRunPrerequisiteResult): string {
  const lines = ["Omega first-run preflight", ""];
  for (const check of result.checks) {
    const marker = check.status === "ready" ? "✓" : check.status === "skipped" ? "-" : "✗";
    lines.push(`  ${marker} ${check.label} · ${check.detail}`);
    if (check.fix !== undefined) lines.push(`      fix: ${check.fix}`);
  }
  lines.push(
    "",
    result.ok
      ? "Ready to continue."
      : "Resolve the blocked prerequisites, then run this preflight again.",
  );
  return `${lines.join("\n")}\n`;
}
