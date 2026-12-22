import fs from "node:fs";
import util from "node:util";

/**
 * Parse and load leading top-level `--env-file` / `--env-file-if-exists` flags
 * (before the subcommand or `--`) with Node `--env-file` semantics:
 *   - Supports `--env-file <path>`, `--env-file=<path>`,
 *     `--env-file-if-exists <path>`, and `--env-file-if-exists=<path>`.
 *   - Multiple flags apply left-to-right (later files override earlier files).
 *   - Existing keys in `env` (even when set to `""`) are never clobbered.
 *   - Stops at `--` or the first non-env-file argument, stripping only the
 *     consumed leading flags from `argv`.
 *   - Subcommand-scoped `--env-file` arguments remain untouched in `argv`,
 *     with a friendly missing-file check before `--`.
 */
export function applyLeadingEnvFileFlags(
  argv = process.argv,
  env = process.env,
  { writeStderr = (text) => process.stderr.write(text), exit = (code) => process.exit(code) } = {},
) {
  const rawArgs = argv.slice(2);
  const leadingSpecs = [];
  let consumed = 0;

  while (consumed < rawArgs.length) {
    const arg = rawArgs[consumed];
    if (arg === "--") break;
    if (arg === "--env-file" || arg === "--env-file-if-exists") {
      const next = consumed + 1 < rawArgs.length ? rawArgs[consumed + 1] : undefined;
      if (next === undefined || next.length === 0) {
        writeStderr(`omega: ${arg} requires a file path\n`);
        exit(1);
        return;
      }
      leadingSpecs.push({ flag: arg, filePath: next, required: arg === "--env-file" });
      consumed += 2;
      continue;
    }
    if (arg.startsWith("--env-file=")) {
      const filePath = arg.slice("--env-file=".length);
      if (filePath.length === 0) {
        writeStderr("omega: --env-file requires a file path\n");
        exit(1);
        return;
      }
      leadingSpecs.push({ flag: "--env-file", filePath, required: true });
      consumed += 1;
      continue;
    }
    if (arg.startsWith("--env-file-if-exists=")) {
      const filePath = arg.slice("--env-file-if-exists=".length);
      if (filePath.length === 0) {
        writeStderr("omega: --env-file-if-exists requires a file path\n");
        exit(1);
        return;
      }
      leadingSpecs.push({ flag: "--env-file-if-exists", filePath, required: false });
      consumed += 1;
      continue;
    }
    break;
  }

  if (leadingSpecs.length > 0) {
    const merged = new Map();
    for (const spec of leadingSpecs) {
      let content;
      try {
        content = fs.readFileSync(spec.filePath, "utf8");
      } catch (error) {
        const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
        if (code === "ENOENT") {
          if (!spec.required) continue;
          writeStderr(`omega: ${spec.flag} ${spec.filePath}: file not found\n`);
          exit(1);
          return;
        }
        const message = error instanceof Error ? error.message : String(error);
        writeStderr(`omega: ${spec.flag} ${spec.filePath}: ${message}\n`);
        exit(1);
        return;
      }
      const parsed = util.parseEnv(content);
      for (const [key, value] of Object.entries(parsed)) {
        merged.set(key, value);
      }
    }
    for (const [key, value] of merged) {
      if (!Object.hasOwn(env, key)) {
        env[key] = value;
      }
    }
    argv.splice(2, consumed);
  }

  const remainingArgs = argv.slice(2);
  for (let i = 0; i < remainingArgs.length; i += 1) {
    const arg = remainingArgs[i];
    if (arg === "--") break;
    let envFilePath;
    if (arg === "--env-file" && i + 1 < remainingArgs.length) {
      envFilePath = remainingArgs[i + 1];
      i += 1;
    } else if (arg.startsWith("--env-file=")) {
      envFilePath = arg.slice("--env-file=".length);
    }
    if (envFilePath !== undefined && envFilePath.length > 0 && !fs.existsSync(envFilePath)) {
      writeStderr(`omega: --env-file ${envFilePath}: file not found\n`);
      exit(1);
      return;
    }
  }
}
