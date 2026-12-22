/**
 * What `omega society run --route tree` checks before it spends a model call, when an answer's code will run in Docker:
 * that Docker runs.
 */
import { execFile } from "node:child_process";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";

const DAEMON_TIMEOUT_MS = 15_000;

interface DockerCall {
  readonly ok: boolean;
  /** There is no docker command on the PATH. */
  readonly missing: boolean;
  /** Docker's first line on stderr, or that it did not answer in time. */
  readonly said: string;
}

function docker(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<DockerCall> {
  return new Promise((resolve) => {
    execFile("docker", [...args], { env, timeout, encoding: "utf8" }, (error, stdout, stderr) => {
      const line = maskForDisplay(stderr)
        .split("\n")
        .map((part) => part.trim())
        .find((part) => part !== "");
      resolve({
        ok: error === null && stdout.trim() !== "",
        missing: (error as NodeJS.ErrnoException | null)?.code === "ENOENT",
        said:
          line !== undefined ? cutForDisplay(line, 200) : `no answer within ${timeout / 1000} s`,
      });
    });
  });
}

/** Why `--sandbox docker` cannot run an answer's code here, with what to do; undefined when Docker answers. */
export async function dockerUnavailable(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const info = await docker(["info", "--format", "{{.ServerVersion}}"], env, DAEMON_TIMEOUT_MS);
  if (info.ok) return undefined;
  const instead = "or use --sandbox auto (Docker only when it runs) or --sandbox local.";
  return info.missing
    ? `--sandbox docker needs Docker, and there is no docker command on your PATH. Install Docker and start it, ${instead}`
    : `--sandbox docker needs a running Docker, and it does not answer (${info.said}). Start Docker, ${instead}`;
}
