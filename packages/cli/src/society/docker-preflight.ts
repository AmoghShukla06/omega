/**
 * What `omega society run --route tree` checks before it spends a model call, when an answer's code will run in Docker:
 * that Docker runs, and that it has, or can pull, the image the user named.
 */
import { execFile } from "node:child_process";
import { cutForDisplay, maskForDisplay } from "../display-cut.js";

const DAEMON_TIMEOUT_MS = 15_000;
const PULL_TIMEOUT_MS = 10 * 60_000;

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

/**
 * Why Docker has no image named `image` to run an answer's code in, pulling it when it is not on this machine
 * (`pulling` is told first); undefined when it is there.
 */
export async function dockerImageUnavailable(
  image: string,
  env: NodeJS.ProcessEnv,
  pulling: () => void,
): Promise<string | undefined> {
  if (image === "" || image.startsWith("-") || /\s/u.test(image)) {
    return `--docker-image needs an image name, such as python:3.12-slim, not ${JSON.stringify(image)}.`;
  }
  if ((await docker(["image", "inspect", "--format", "{{.Id}}", image], env, DAEMON_TIMEOUT_MS)).ok)
    return undefined;
  pulling();
  const pull = await docker(["pull", "--quiet", image], env, PULL_TIMEOUT_MS);
  if (pull.ok) return undefined;
  return `Docker cannot get the image ${JSON.stringify(image)} (${pull.said}). Check the name with docker pull ${image}, or leave --docker-image and OMEGA_SOCIETY_DOCKER_IMAGE unset to use the default images.`;
}
