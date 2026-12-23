/**
 * SOC-EXEC-VERIFIER-CONFINE: the opt-in that lets a team's execution check
 * (`execution-verifier.ts`) run bash and python answers outside a `docker` or `remote` sandbox, and the startup notice
 * that names what it then runs and with which access. Off by default: by default only confined code runs.
 */
import { CHAT_HOME_SECRET_DIRS } from "../chat/sandbox-policy.js";

/**
 * The environment variable that lets a team's execution check run bash and python answers outside a `docker` or
 * `remote` sandbox: `1` on; `0`, empty or unset off; any other value is refused when the check is made.
 */
export const OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV = "OMEGA_SOCIETY_VERIFY_UNCONFINED" as const;

/** The environment the opt-in is read from. */
export type VerifierEnv = Readonly<Record<string, string | undefined>>;

function verifyUnconfinedValue(env: VerifierEnv): string | undefined {
  return env[OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV]?.trim();
}

/**
 * The error a {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} value other than `1`, `0`, empty or unset gets when a team's
 * execution check is made ({@link resolveSocietyVerifyUnconfined}): a `RangeError`, as `OMEGA_SOCIETY_SHARE_TOOLS`
 * gives, whose message names the variable, the values it takes and the value it got.
 */
export class SocietyVerifyUnconfinedValueError extends RangeError {
  override readonly name = "SocietyVerifyUnconfinedValueError";
  /** The value that was refused, trimmed. */
  readonly value: string;

  constructor(value: string) {
    super(`${OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} must be 1, 0, empty or unset, got ${JSON.stringify(value)}`);
    this.value = value;
  }
}

/** On, off, or the error for a value that is neither. */
function verifyUnconfinedSetting(env: VerifierEnv): boolean | SocietyVerifyUnconfinedValueError {
  const value = verifyUnconfinedValue(env);
  if (value === undefined || value === "" || value === "0") return false;
  return value === "1" ? true : new SocietyVerifyUnconfinedValueError(value);
}

/**
 * Whether {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV} is on in `env`, after trimming: `1` on; `0`, empty or unset off.
 *
 * @throws SocietyVerifyUnconfinedValueError - For any other value, naming the variable and the values it takes.
 */
export function resolveSocietyVerifyUnconfined(env: VerifierEnv = process.env): boolean {
  const setting = verifyUnconfinedSetting(env);
  if (setting instanceof SocietyVerifyUnconfinedValueError) throw setting;
  return setting;
}

/**
 * The startup notice for {@link OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}, or undefined when there is nothing to announce
 * (`0`, empty or unset: only confined code runs). When it is `1`: what the opt-in runs and with which access. Any
 * other value: that it is refused ({@link SocietyVerifyUnconfinedValueError}'s message), so a team run that would
 * check its answers fails; this function never throws. Line-mode chat prints it when it makes the verifier
 * (`ExecutionVerifierOptions.notice`; to stderr with `--json`), except for a refused value, which stops line-mode chat
 * at startup instead. The full-screen chat shows it at startup.
 */
export function societyVerifyUnconfinedNotice(env: VerifierEnv = process.env): string | undefined {
  const setting = verifyUnconfinedSetting(env);
  if (setting === false) return undefined;
  if (setting instanceof SocietyVerifyUnconfinedValueError) {
    return `⚠ ${setting.message}: a team run that would check its answers fails until you change it.`;
  }
  // Named without `~/`: the full-screen chat redacts `~/.aws` and `~/.config/...` paths in what it shows.
  const homes = [...CHAT_HOME_SECRET_DIRS];
  const kernelDenied = `the home folders ${homes.slice(0, -1).join(", ")} and ${homes[homes.length - 1] ?? ""}`;
  return `⚠ ${OMEGA_SOCIETY_VERIFY_UNCONFINED_ENV}=1: a team's execution check runs the bash and python answers team members write, with no approval. ` +
    "They get only PATH, HOME and the temp variables of your environment, and they have network. " +
    `bash runs in this workspace: it can read any file you can (on macOS the kernel denies ${kernelDenied}, unless OMEGA_SHELL_CONFINEMENT=off) ` +
    "and write the workspace and temp folders " +
    "(anywhere you can where the shell is not kernel-confined: before Linux 5.13, or with OMEGA_SHELL_CONFINEMENT=off). " +
    "python runs on macOS and Linux 5.13 or later only, in a temp folder of its own: it can read any file you can and write only there and in the temp folders. " +
    "node answers still run only confined (where the host can hold that): they read only their own folder and have no network.";
}
