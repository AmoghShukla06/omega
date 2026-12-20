const HEALTH_VALUE_FLAGS = new Set(["--id", "--stale-ms", "--probe-timeout-ms"]);
const HEALTH_BOOLEAN_FLAGS = new Set(["--service", "--require-service", "--no-probe", "--fail-on-degraded"]);

const RECOVERY_BOOLEAN_FLAGS = new Set(["--apply", "--install-service", "--activate-service"]);

const SERVICE_VALUE_FLAGS = new Set(["--platform", "--name", "--label", "--service-dir", "--log-dir"]);
const SERVICE_BOOLEAN_FLAGS = new Set(["--activate", "--dry-run", "--json", "--replace"]);

export function personalServiceArgsFromHealthArgs(args: readonly string[]): string[] {
  return stripCliOnlyFlags(args, {
    valueFlags: HEALTH_VALUE_FLAGS,
    booleanFlags: HEALTH_BOOLEAN_FLAGS
  });
}

export function personalServiceArgsFromRecoveryArgs(args: readonly string[]): string[] {
  return stripCliOnlyFlags(args, {
    valueFlags: HEALTH_VALUE_FLAGS,
    booleanFlags: union(HEALTH_BOOLEAN_FLAGS, RECOVERY_BOOLEAN_FLAGS, new Set(["--json"]))
  });
}

export function personalSupervisorArgsFromRecoveryArgs(args: readonly string[]): string[] {
  return stripCliOnlyFlags(args, {
    valueFlags: union(HEALTH_VALUE_FLAGS, SERVICE_VALUE_FLAGS),
    booleanFlags: union(HEALTH_BOOLEAN_FLAGS, RECOVERY_BOOLEAN_FLAGS, SERVICE_BOOLEAN_FLAGS)
  });
}

function stripCliOnlyFlags(
  args: readonly string[],
  options: {
    readonly valueFlags: ReadonlySet<string>;
    readonly booleanFlags: ReadonlySet<string>;
  }
): string[] {
  const result: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (options.booleanFlags.has(arg)) {
      continue;
    }
    if (options.valueFlags.has(arg)) {
      index += 1;
      continue;
    }
    result.push(arg);
  }
  return result;
}

function union(...sets: readonly ReadonlySet<string>[]): ReadonlySet<string> {
  return new Set(sets.flatMap((set) => [...set]));
}
