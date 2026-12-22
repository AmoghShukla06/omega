// One server-local deployment slot; worker reloads do not replace it.
import { randomUUID } from "node:crypto";
import {
  StudioProtocolError,
  type StudioDeploy,
  type StudioDeployEvent,
  type StudioDeployPhase,
  type StudioDeploySnapshot,
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { looksLikeCredential } from "../project/parse-error.js";
import { regExpTest } from "../own-fields.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";

const PHASES: Readonly<Record<StudioDeployPhase, string>> = {
  bundling: "Bundling project",
  building: "Building image",
  starting: "Starting deployment",
  health: "Checking health",
};

function localAddress(value: string): string | null {
  if (
    !regExpTest(
      /^(?:https:\/\/[^\s\\/?#@\u0000-\u001f\u007f-\u009f]+(?:\/[^\s\\?#@\u0000-\u001f\u007f-\u009f]*)?|http:\/\/(?:127\.0\.0\.1|\[::1\])(?::[0-9]+)?\/?)$/u,
      value,
    )
  )
    return null;
  try {
    new URL(value);
    return value;
  } catch {
    return null;
  }
}
export function createStudioDeploy(run?: StudioDeploy, target?: "self-hosted") {
  let accessToken: string | undefined;
  let closed = false;
  let current: StudioDeploySnapshot = {
    attempt: 0,
    version: 0,
    state: "idle",
    logs: [],
    url: null,
  };
  const read = (): StudioDeploySnapshot => ({
    ...current,
    ...(target === undefined ? {} : { target }),
    logs: [...current.logs],
  });
  return {
    get available() {
      return !closed && run !== undefined;
    },
    read,
    token(attempt: string, attemptId: string): string {
      if (
        closed ||
        current.state !== "succeeded" ||
        attempt !== String(current.attempt) ||
        !attemptId ||
        attemptId !== current.attemptId ||
        accessToken === undefined
      ) {
        throw new StudioProtocolError(
          "invalid_request",
          "Deployment token unavailable for this attempt.",
          403,
        );
      }
      return accessToken;
    },
    // Closing the server cannot cancel external work already requested through the CLI.
    close: () => {
      closed = true;
      accessToken = undefined;
    },
    start(): StudioDeploySnapshot {
      if (closed || run === undefined)
        throw new StudioProtocolError("invalid_request", "Deployment is unavailable here.", 403);
      if (current.state === "running")
        throw new StudioProtocolError("invalid_request", "A deployment is already running.", 409);
      accessToken = undefined;
      const attempt = current.attempt + 1,
        attemptId = randomUUID();
      current = {
        attempt,
        attemptId,
        version: current.version + 1,
        state: "running",
        logs: [],
        url: null,
      };
      let url: string | null = null,
        failureReason: string | undefined;
      const active = () =>
        !closed && current.attemptId === attemptId && current.state === "running";
      const finish = (code: number) => {
        if (!active()) return;
        if (code !== 0) accessToken = undefined;
        current = {
          ...current,
          version: current.version + 1,
          state: code === 0 ? "succeeded" : "failed",
          url: code === 0 ? url : null,
          ...(code !== 0 && failureReason !== undefined ? { failureReason } : {}),
        };
      };
      void Promise.resolve()
        .then(() =>
          run((event) => {
            if (!active()) return;
            if ("phase" in event && Object.hasOwn(PHASES, event.phase)) {
              current = {
                ...current,
                version: current.version + 1,
                logs: [...current.logs, PHASES[event.phase]].slice(-200),
              };
            } else if ("accessToken" in event && event.accessToken.length > 0) {
              accessToken = event.accessToken;
            } else if (Object.hasOwn(event, "refusal")) {
              failureReason =
                formatDeployRefusal((event as { readonly refusal: unknown }).refusal) ??
                failureReason;
            } else if (Object.hasOwn(event, "url")) {
              url = localAddress((event as { readonly url: string }).url);
            }
          }),
        )
        .then(finish, () => finish(1));
      return read();
    },
  };
}

/** Why a running deployment cannot start a deploy or hand out a token: it holds no Docker or control-plane credentials. */
const SERVE_DEPLOY_UNAVAILABLE =
  "A running deployment cannot deploy itself: it has no Docker or control-plane credentials. Run omega deploy from your project.";
/** Why omega serve started for a project (its identity names no deployment) does not deploy it, and what does. */
const SERVE_PROJECT_DEPLOY_UNAVAILABLE =
  "omega serve does not deploy this project: run omega deploy --local-docker in its folder. Deployments… lists its local deployments.";
/** The 409 under omega serve: a deployment's own server says it cannot deploy itself; serve for a project names the command. */
function deployUnavailableUnderServe(state: StudioRouteContext["state"]): StudioProtocolError {
  const deployment = state.identity.deployment;
  return new StudioProtocolError(
    "deploy_unavailable",
    deployment === undefined || deployment === null
      ? SERVE_PROJECT_DEPLOY_UNAVAILABLE
      : SERVE_DEPLOY_UNAVAILABLE,
    409,
  );
}

async function handleDeploy({ state, req, reply }: StudioRouteContext): Promise<void> {
  // Under omega serve nothing deploys from inside the deployment: the status reads the (always idle) slot, a start is a 409 with the setup sentence.
  if (state.identity.mode === "serve") {
    if (req.method === "GET") {
      reply.json(200, state.deploy.read());
      return;
    }
    throw deployUnavailableUnderServe(state);
  }
  if (state.identity.mode !== "dev" || !state.deploy.available)
    throw new StudioProtocolError("invalid_request", "Deployment is unavailable here.", 403);
  if (req.method === "GET") {
    reply.json(200, state.deploy.read());
    return;
  }
  const raw = await readBody(req, Math.min(1024, state.maxBodyBytes));
  const body = parseJsonBody(raw);
  if (
    !raw.trim() ||
    typeof body !== "object" ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).length !== 0
  ) {
    throw new StudioProtocolError(
      "invalid_request",
      "Deployment requires an empty JSON object.",
      400,
    );
  }
  reply.json(202, state.deploy.start());
}
async function handleDeployToken({
  state,
  req,
  res,
  url,
  reply,
}: StudioRouteContext): Promise<void> {
  res.setHeader("cache-control", "no-store");
  res.setHeader("pragma", "no-cache");
  if (state.identity.mode === "serve") throw deployUnavailableUnderServe(state);
  const host = Object.hasOwn(req.headers, "host") ? req.headers.host : undefined;
  if (
    state.identity.mode !== "dev" ||
    !state.deploy.available ||
    (req.headers.origin !== undefined && req.headers.origin !== `http://${host}`) ||
    url.searchParams.getAll("attempt").length !== 1 ||
    url.searchParams.getAll("attemptId").length !== 1
  ) {
    throw new StudioProtocolError(
      "invalid_request",
      "Deployment token unavailable for this attempt.",
      403,
    );
  }
  const token = state.deploy.token(
    url.searchParams.get("attempt")!,
    url.searchParams.get("attemptId")!,
  );
  // Preserve normal redaction; refuse an unusable redacted credential rather than bypass it.
  if (reply.redact(JSON.stringify(token)) !== JSON.stringify(token))
    throw new StudioProtocolError(
      "invalid_request",
      "Deployment token unavailable for this attempt.",
      403,
    );
  reply.json(200, { token });
}
export const deployRoutes: readonly StudioRoute[] = [
  {
    method: "GET",
    path: "/studio/v1/deploy/token",
    group: "api",
    operationId: "getDeployToken",
    handle: handleDeployToken,
  },
  {
    method: "GET",
    path: "/studio/v1/deploy",
    group: "api",
    operationId: "getDeploy",
    handle: handleDeploy,
  },
  {
    method: "POST",
    path: "/studio/v1/deploy",
    group: "api",
    operationId: "startDeploy",
    handle: handleDeploy,
  },
];

const NPM_PACKAGE_NAME = /^(?:@[A-Za-z0-9~-][A-Za-z0-9._~-]*\/)?[A-Za-z0-9~-][A-Za-z0-9._~-]*$/;
const INSTALL_COMMANDS: Readonly<Record<"npm" | "pnpm" | "yarn", string>> = {
  npm: "npm install",
  pnpm: "pnpm install",
  yarn: "yarn install",
};

function safePackageName(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length > 0 &&
    value.length <= 214 &&
    regExpTest(NPM_PACKAGE_NAME, value) &&
    !looksLikeCredential(value)
    ? value
    : undefined;
}

const DEPLOY_SIZE_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

function safePackageManager(value: unknown): "npm" | "pnpm" | "yarn" | undefined {
  return value === "npm" || value === "pnpm" || value === "yarn" ? value : undefined;
}

function safeDeploySize(value: unknown): string | undefined {
  return typeof value === "string" && regExpTest(DEPLOY_SIZE_PATTERN, value) ? value : undefined;
}

type DeployRefusalReason = Extract<
  StudioDeployEvent,
  { readonly refusal: unknown }
>["refusal"]["reason"];
const REFUSAL_MESSAGES: Readonly<
  Record<DeployRefusalReason, (dep?: string, pm?: "npm" | "pnpm" | "yarn", size?: string) => string>
> = {
  local_path_dependency: (dep) =>
    dep !== undefined
      ? `Cannot deploy: ${dep} is a local-path dependency. Publish ${dep} to a reachable registry, update package.json and your lockfile, then deploy again.`
      : "Cannot deploy: a dependency uses a local path. Publish it to a reachable registry, update package.json and your lockfile, then deploy again.",
  workspace_dependency: (dep) =>
    dep !== undefined
      ? `Cannot deploy: ${dep} is a workspace dependency. Publish ${dep} to a reachable registry, update package.json and your lockfile, then deploy again.`
      : "Cannot deploy: a dependency uses a workspace link. Publish it to a reachable registry, update package.json and your lockfile, then deploy again.",
  runtime_alias_dependency: (dep) =>
    dep !== undefined
      ? `Cannot deploy: ${dep} aliases a package the Omega runtime provides. Depend on that Omega package directly (or remove ${dep}), reinstall, then deploy again.`
      : "Cannot deploy: a dependency aliases a package the Omega runtime provides. Depend on that Omega package directly, reinstall, then deploy again.",
  missing_lockfile: (dep, pm) => {
    const cmd = INSTALL_COMMANDS[pm ?? "npm"];
    return dep !== undefined
      ? `Cannot deploy: ${dep} requires a lockfile. Run ${cmd} to write one, then deploy again.`
      : `Cannot deploy: third-party dependencies require a lockfile. Run ${cmd} to write one, then deploy again.`;
  },
  lockfile_mismatch: (_dep, pm) =>
    `Cannot deploy: the lockfile does not match package.json. Run ${INSTALL_COMMANDS[pm ?? "npm"]} to update it, then deploy again.`,
  multiple_lockfiles: () =>
    "Cannot deploy: lockfiles for more than one package manager are present. Set packageManager in package.json or remove the unused lockfile, then deploy again.",
  unsupported_package_manager: () =>
    "Cannot deploy: bun lockfiles are not supported for deploys. Run npm install to write package-lock.json and set packageManager to npm, then deploy again.",
  docker_missing: () =>
    "Cannot deploy: Docker is not installed or not on PATH. Install Docker, then deploy again.",
  docker_permission_denied: () =>
    "Cannot deploy: Docker refused access to the Docker daemon socket. Grant your user access to Docker (for example, add your user to the docker group), then deploy again.",
  docker_unreachable: () =>
    "Cannot deploy: cannot connect to the Docker daemon. Start Docker, then deploy again.",
  gpu_unsupported: (_dep, _pm, size) =>
    size !== undefined
      ? `Cannot deploy: GPU size ${size} is not supported on this control plane (gpu_unsupported). GPU deployments never fall back to CPU. Choose a CPU size or deploy to a GPU-enabled control plane.`
      : "Cannot deploy: the requested GPU size is not supported on this control plane (gpu_unsupported). GPU deployments never fall back to CPU. Choose a CPU size or deploy to a GPU-enabled control plane.",
};

function formatDeployRefusal(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const reason = Object.hasOwn(record, "reason") ? record.reason : undefined;
  if (typeof reason !== "string" || !Object.hasOwn(REFUSAL_MESSAGES, reason)) return undefined;
  const dep = Object.hasOwn(record, "dependency") ? safePackageName(record.dependency) : undefined;
  const pm = Object.hasOwn(record, "packageManager")
    ? safePackageManager(record.packageManager)
    : undefined;
  const size = Object.hasOwn(record, "size") ? safeDeploySize(record.size) : undefined;
  return REFUSAL_MESSAGES[reason as DeployRefusalReason](dep, pm, size);
}
