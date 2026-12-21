/**
 * @module telemetry/telemetry-command
 *
 * `omega telemetry [on|off|status] [--json]` — inspect or toggle anonymous
 * CLI/TUI product analytics and crash reporting.
 */
import {
  resolveTelemetryConfig,
  setTelemetryEnabled,
  type TelemetryDisableReason,
} from "./config.js";
import { discardTelemetryQueues, loadTelemetryQueue } from "./queue.js";

export interface TelemetryCommandIo {
  readonly stdout: { write(text: string): boolean };
  readonly stderr?: { write(text: string): boolean };
  readonly env?: NodeJS.ProcessEnv;
  readonly allowInTest?: boolean;
}

const REASON_COPY: Readonly<Record<TelemetryDisableReason, string>> = Object.freeze({
  enabled: "on by default (anonymous usage & scrubbed crashes only)",
  env_omega_telemetry: "disabled via OMEGA_TELEMETRY environment variable",
  env_do_not_track: "disabled via DO_NOT_TRACK environment variable",
  env_offline: "disabled via OMEGA_OFFLINE environment variable",
  env_local_only: "disabled via OMEGA_LOCAL_ONLY local-only mode",
  ci: "disabled automatically in CI environments",
  test: "disabled automatically in test environments",
  managed_policy: "disabled by enterprise managed settings",
  user_opt_out: "disabled via `omega telemetry off`",
  config_opt_out: "disabled via `telemetry: false` in config",
});

/** Status only: nothing above turned telemetry off, but this build has no ingest key, so nothing is sent. */
const NO_INGEST_KEY = "no_ingest_key";
const NO_INGEST_KEY_COPY = "no ingest key in this build, so nothing is sent";

export async function telemetryCommand(
  args: readonly string[],
  io: TelemetryCommandIo = { stdout: process.stdout, stderr: process.stderr },
): Promise<number> {
  const env = io.env ?? process.env;
  const json = args.includes("--json");
  const errOut = io.stderr ?? io.stdout;

  if (args.includes("--help") || args.includes("-h")) {
    io.stdout.write(
      [
        "Usage: omega telemetry [status|on|off] [--json]",
        "",
        "Inspect or toggle anonymous CLI/TUI usage analytics and crash reporting.",
        "Telemetry is on by default and anonymous. It never collects prompts, file contents, paths,",
        "command arguments, or API keys.",
        "",
        "Subcommands:",
        "  status   Show current telemetry status, install ID, and active controls (default)",
        "  on       Turn anonymous usage and crash telemetry back on",
        "  off      Disable telemetry and clear any queued offline events",
        "",
        "Environment overrides:",
        "  OMEGA_TELEMETRY=0      Disable telemetry for this command or shell",
        "  OMEGA_LOCAL_ONLY=1     Disable telemetry and remote/background network work",
        "  DO_NOT_TRACK=1         Standard Do Not Track opt-out",
        "  OMEGA_POSTHOG_HOST     Override PostHog ingestion host (self-hosting)",
        "  OMEGA_POSTHOG_KEY      Override PostHog project API key (self-hosting)",
        "",
      ].join("\n"),
    );
    return 0;
  }

  const positional = args.filter((a) => !a.startsWith("-"));
  const sub = (positional[0] ?? "status").toLowerCase();
  const unknownFlags = args.filter(
    (a) => a.startsWith("-") && a !== "--json" && a !== "--help" && a !== "-h",
  );
  if (unknownFlags.length > 0) {
    const msg = `Unknown option for omega telemetry: ${unknownFlags.join(", ")}. Valid flags: --json, --help.`;
    if (json) io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
    else errOut.write(`${msg}\n`);
    return 2;
  }

  if (sub === "off" || sub === "disable") {
    const status = setTelemetryEnabled(false, env);
    discardTelemetryQueues(env);
    const resolved = resolveTelemetryConfig(env, { allowInTest: io.allowInTest === true });
    if (json) {
      io.stdout.write(
        `${JSON.stringify({ ok: true, enabled: resolved.enabled, reason: resolved.reason, statePath: status.statePath })}\n`,
      );
    } else {
      io.stdout.write("Telemetry disabled. Queued offline events cleared.\n");
    }
    return 0;
  }

  if (sub === "on" || sub === "enable") {
    setTelemetryEnabled(true, env);
    const resolved = resolveTelemetryConfig(env, { allowInTest: io.allowInTest === true });
    if (json) {
      io.stdout.write(
        `${JSON.stringify({
          ok: true,
          enabled: resolved.enabled,
          reason: resolved.reason,
          host: resolved.host,
          installId: resolved.installId ?? null,
          statePath: resolved.statePath,
        })}\n`,
      );
    } else if (!resolved.enabled) {
      io.stdout.write(
        `Telemetry preference saved as ON, but currently ${REASON_COPY[resolved.reason]}.\n`,
      );
    } else {
      io.stdout.write(
        `Telemetry enabled (host: ${resolved.host}). Disable any time with \`omega telemetry off\`.\n`,
      );
    }
    return 0;
  }

  if (sub === "status") {
    const resolved = resolveTelemetryConfig(env, { allowInTest: io.allowInTest === true });
    const queuedCount = loadTelemetryQueue(env).length;
    // The client records and sends nothing without an ingest key, so status must not claim ON.
    const noKey = resolved.enabled && resolved.apiKey.length === 0;
    const enabled = resolved.enabled && !noKey;
    const reason = noKey ? NO_INGEST_KEY : resolved.reason;
    const reasonText = noKey ? NO_INGEST_KEY_COPY : REASON_COPY[resolved.reason];
    if (json) {
      io.stdout.write(
        `${JSON.stringify({
          ok: true,
          enabled,
          reason,
          reasonText,
          host: resolved.host,
          installId: resolved.installId ?? null,
          queuedEvents: queuedCount,
          statePath: resolved.statePath,
          controls: {
            cli: "omega telemetry off | on | status",
            env: ["OMEGA_TELEMETRY=0", "DO_NOT_TRACK=1"],
            config: "telemetry: false",
            selfHost: ["OMEGA_POSTHOG_HOST", "OMEGA_POSTHOG_KEY"],
          },
        })}\n`,
      );
    } else {
      io.stdout.write(
        [
          `Telemetry: ${enabled ? "ON" : "OFF"} (${reasonText})`,
          `  Host:       ${resolved.host}`,
          `  Install ID: ${resolved.installId ?? "not assigned"}`,
          `  Queued:     ${queuedCount} event(s)`,
          `  State file: ${resolved.statePath}`,
          resolved.enabled
            ? "  Controls:   `omega telemetry off`, `OMEGA_TELEMETRY=0`, `DO_NOT_TRACK=1`, or `telemetry: false` in config"
            : "  Controls:   `omega telemetry on` turns it back on; any off control above still wins",
          "",
        ].join("\n"),
      );
    }
    return 0;
  }

  const msg = `Unknown subcommand for omega telemetry: "${sub}". Expected: status, on, or off.`;
  if (json) io.stdout.write(`${JSON.stringify({ ok: false, error: msg })}\n`);
  else errOut.write(`${msg}\n`);
  return 2;
}
