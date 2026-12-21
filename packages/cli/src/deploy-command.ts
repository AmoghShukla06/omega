// `omega deploy`: bundle a Studio project and run it with `omega serve`, on this machine's Docker
// (--local-docker) or through a control plane (--control-plane, the omega-deploy/1 contract). Parsing,
// help and printing live here; the bundle, the deployers and the wire contract in @omega/agent-server.

import { existsSync, lstatSync, mkdirSync, readFileSync, type Stats } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { omegaDocsUrl } from "./docs-urls.js";
import { ACTIONS } from "./deploy-routing.js";
import { DEPLOY_PREVIEW_DISCLOSURE, deployRemoteCommand } from "./deploy-remote.js";
import { cutForDisplay, maskForDisplay } from "./display-cut.js";
import { ownField, regExpTest, setOwn } from "./own-fields.js";
import {
  bundleSummaryLines,
  DEPLOY_REFERENCE_PAGE,
  deployShortHelp,
  dockerBinaryMissing,
  leftOutReason,
  noDockerLines,
  wantsFullDeployHelp,
  wantsShortDeployHelp,
  withDeployHelpIndex,
} from "./deploy-walk-output.js";
import { regionalControlPlane, RegionUsageError } from "./deploy-region.js";
import { applyDeployTarget, deployTargetCommand, DEPLOY_TARGET_HELP } from "./deploy-targets.js";
import {
  deployProfileConnectionIo,
  resolveDeployProfileConnection,
  type DeployConnectionFallback,
} from "./deploy-profile-connection.js";
import { ProfileTokenFileError } from "./profile-token-file.js";
import {
  bundleProject,
  checkDeployProject,
  ControlPlaneError,
  DeploymentClientError,
  DeployProjectError,
  controlPlaneBase,
  deployLocalDocker,
  deploymentNameFrom,
  DEPLOYMENT_NAME_PATTERN,
  DEFAULT_RESOURCE_PREFIX,
  deploySizeRefusal,
  localNames,
  DEFAULT_RUNTIME_IMAGE,
  deployEnvNameProblem,
  DockerError,
  imageTagProblem,
  localDockerEnvironmentRecords,
  localDockerStatus,
  LocalDeployError,
  LocalDeploySecretsRefused,
  ReleaseCommandFailed,
  isDeploymentEnvironment,
  DEPLOY_ENVIRONMENT_ENV,
  readLastReleaseRunOf,
  previewTeardownLocalDocker,
  readLocalRecord,
  recordRelease,
  rollbackTargets,
  teardownLocalDocker,
  type DeploymentSizeName,
  type LocalDeployment,
  type LocalReleaseLog,
  type TeardownReport,
  type LocalDockerDeployOptions,
  previewLocalResetSettings,
  type LocalResetSettingsPreview,
} from "@omega/agent-server";
import {
  resetSettingsRefusal,
  ResetSettingsConfirmationRequired,
} from "./deploy-local-reset-settings.js";
import {
  controlPlaneFailureNote,
  controlPlaneSentKeysNote,
  deployControlPlaneCommand,
} from "./deploy-control-plane.js";
import {
  platformAdopt,
  platformPreflight,
  platformPrescan,
  PlatformUsageError,
  requirePlatformKeys,
  takePlatformFailure,
} from "./deploy-platform.js";

import {
  announceKept,
  keptValues,
  LocalSecretInputRefused,
  secretScope,
} from "./deploy-local-kept-secrets.js";
import { mayReadFromEnvironment } from "./deploy-local-record-proof.js";
import { interceptFrontierDeployArgs } from "./deploy-preflight.js";

export interface DeployArgs {
  readonly action: "deploy" | "bundle" | "status" | "teardown" | DeployManagementAction;
  readonly projectPath: string;
  readonly target: "local-docker" | "control-plane" | undefined;
  readonly controlPlane?: string | undefined;
  /** Status-only selector for replaying a profile-backed operation. Never consult implicit targets. */
  readonly profileOnly?: string | undefined;
  /** Invocation-local endpoint provenance for follow-up commands, never a credential. */
  readonly connectionSource?:
    | import("./deploy-profile-connection.js").DeployConnectionSource
    | undefined;
  /** Captured profile identity, including a command-local OMEGA_PROFILE override. */
  readonly connectionProfile?: string | undefined;
  /** A name alone cannot replay a connection selected from a different profile registry. */
  readonly profileHomeIsLocal?: boolean;
  readonly region?: string | undefined;
  readonly targetName?: string | undefined;
  readonly tokenFile?: string | undefined;
  readonly name?: string | undefined;
  readonly envName?: string;
  readonly env: Readonly<Record<string, string>>;
  readonly envFile?: string | undefined;
  /** --no-project-env: langgraph.json `env` is not read or sent (either target). */
  readonly noProjectEnv?: boolean | undefined;
  readonly secrets: readonly string[];
  readonly studio: boolean;
  readonly port?: number | undefined;
  readonly prefix: string;
  readonly imageUri?: string;
  readonly watch?: boolean;
  readonly imageCredential?: string;
  readonly runtimeImage: string;
  readonly baseImage?: string | undefined;
  readonly rebuildRuntime: boolean;
  readonly keepData: boolean;
  /** list --local-docker: every labelled deployment on this Docker host, not only this project's. */
  readonly listAll?: boolean | undefined;
  readonly yes?: boolean | undefined;
  readonly out?: string | undefined;
  /** --timeout; unset: each target's default (CONTROL_PLANE_TIMEOUT_S, LOCAL_HEALTH_TIMEOUT_S). */
  readonly timeoutSeconds?: number | undefined;
  /** --drain-timeout (omega deploy --local-docker only); unset: the deployment's recorded value, else 30 s. */
  readonly drainTimeoutSeconds?: number | undefined;
  /** --run-store (omega deploy --local-docker only); unset: the deployment's own store, sqlite for a new one. */
  readonly runStore?: "sqlite" | "postgres" | undefined;
  readonly memorySize?:
    | string
    | undefined /** --release-command / --release-timeout (omega deploy --local-docker only; deploy-release.ts). */;
  readonly releaseCommand?: string | undefined;
  readonly releaseTimeoutSeconds?: number | undefined;
  readonly clearReleaseCommand?: boolean | undefined;
  readonly releaseLog?: boolean | undefined;
  readonly cpuLimit?: number | undefined;
  /** `--memory none` / `--cpus none` (omega deploy scale --local-docker only): the limits the new revision does not set. */
  readonly clearLimits?: readonly ("memory" | "cpus")[] | undefined;
  /** --reset-settings (a plain omega deploy --local-docker only): drop the settings set with omega deploy env set instead of keeping them. */
  readonly resetSettings?: boolean | undefined;
  /** Distinct images kept for rollback by this project deploy. */
  readonly keepImages?: number | undefined;
  /** omega deploy --local-docker: the managed revision deployer is the default (--managed is a no-op alias); --unmanaged opts out to stop-then-start. */
  readonly managed?: boolean | undefined;
  readonly unmanaged?: boolean | undefined;
  readonly json: boolean /** --install-command / --build-command (omega deploy only): this run's build.install and build.command. */;
  readonly buildOverrides?: BuildOverrides | undefined;
}

/** How long a deploy waits to be live when --timeout is not given: a control plane builds; local Docker has built already. */
export const CONTROL_PLANE_TIMEOUT_S = 600;
export const LOCAL_HEALTH_TIMEOUT_S = 120;

type Draft = { -readonly [K in keyof DeployArgs]: DeployArgs[K] } & {
  env: Record<string, string>;
  secrets: string[];
};

interface DeployFlag {
  readonly names: readonly string[];
  readonly value?: string;
  readonly help: string;
  apply(draft: Draft, value: string): void;
}

// Common rows precede the subcommand-specific rows in DEPLOY_FLAGS.
const baseDeployFlags: readonly DeployFlag[] = [
  {
    names: ["--image-uri"],
    value: "<ref@sha256:digest>",
    help: "new deployment from a digest-pinned image: --control-plane layers the project bundle onto it; --local-docker uses a standalone Omega serving image (requires --name; --project is a state directory, not a project to inspect)",
    apply: (d, v) => {
      d.imageUri = v;
    },
  },
  {
    names: ["--image-credential"],
    value: "<NAME>",
    help: "name of a registry credential the control-plane operator configured (requires --image-uri and --control-plane; never a value)",
    apply: (d, v) => {
      if (deployEnvNameProblem(v) !== undefined)
        throw new Error(
          "--image-credential takes the NAME of a registry credential your control-plane operator configured; the given text is not a valid name, and a value is never accepted.",
        );
      d.imageCredential = v;
    },
  },
  {
    names: ["--project", "-p"],
    value: "<dir|omega.studio.json>",
    help: "the project to deploy (default: this directory)",
    apply: (d, v) => {
      d.projectPath = v;
    },
  },
  {
    names: ["--local-docker"],
    help: "build an image and run it on this machine's Docker (DOCKER_CONTEXT is honoured)",
    apply: (d) => {
      d.target = "local-docker";
    },
  },
  {
    names: ["--watch"],
    help: "redeploy project changes at the same URL (--local-docker only); Ctrl-C stops watching, not the deployment; remote status, restart and redeploy: wait until live or failed (--json: one object per change; Ctrl-C exits 130)",
    apply: (d) => {
      d.watch = true;
    },
  },
  {
    names: ["--control-plane"],
    value: "<url>",
    help: "deploy a bundle, or manage an existing deployment (status, teardown, list, logs, revisions, rollback, restart, redeploy, rotate-token)",
    apply: (d, v) => {
      d.target = "control-plane";
      d.controlPlane = v;
    },
  },
  {
    names: ["--profile-only"],
    value: "<name>",
    help: "status: use only this profile connection, ignoring implicit targets",
    apply: (d, v) => {
      setOwn(d, "profileOnly", v);
    },
  },
  {
    names: ["--region"],
    value: "<name>",
    help: "select a control plane from OMEGA_DEPLOY_REGION_ENDPOINTS (may replace --control-plane); assert that region on create and reads",
    apply: (d, v) => {
      Object.defineProperty(d, "region", {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    },
  },
  {
    names: ["--target"],
    value: "<name>",
    help: "use a saved deploy target (default OMEGA_DEPLOY_TARGET); explicit endpoint, token file and region must match",
    apply: (d, v) => {
      Object.defineProperty(d, "targetName", {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    },
  },
  {
    names: ["--token-file"],
    value: "<path>",
    help: "the control plane's bearer token, or explicitly select a reported legacy candidate during deploy for adoption; for a selected candidate OMEGA_CONTROL_PLANE_TOKEN supplies separate management authentication if set",
    apply: (d, v) => {
      d.tokenFile = v;
    },
  },
  {
    names: ["--name"],
    value: "<name>",
    help: "the deployment's name (default: the project's name)",
    apply: (d, v) => {
      d.name = v;
    },
  },
  {
    names: ["--env-name"],
    value: "<env>",
    help: "select a local Docker deployment's environment (1–32 lowercase letters, digits or dashes; starts with a letter)",
    apply: (d, v) => {
      setOwn(d, "envName", v);
    },
  },
  {
    names: ["--env"],
    value: "<NAME=value>",
    help: "a plain setting for the served project (repeatable)",
    apply: (d, v) => {
      if (d.action === "env") addEnvQuietly(d.env, v);
      else addEnv(d.env, v);
    },
  },
  {
    names: ["--env-file"],
    value: "<file>",
    help: "secret values from a dotenv file (--local-docker; values stay out of the argument list; refused with --control-plane, which takes the file langgraph.json `env` names); env set: settings to send",
    apply: (d, v) => {
      d.envFile = v;
    },
  },
  {
    names: ["--no-project-env"],
    help: "do not read or send the langgraph.json `env` (a file of secret values, or a map of settings); only --env, --env-file and --secret values are sent",
    apply: (d) => {
      d.noProjectEnv = true;
    },
  },
  {
    names: ["--allow-secret-file"],
    value: "<path>",
    help: "explicitly allow a project-relative file past bundle content secret scanning (repeatable)",
    apply: (d, v) => {
      const list = (ownField(d, "allowSecretFiles") as string[] | undefined) ?? [];
      list.push(v);
      setOwn(d, "allowSecretFiles", list);
    },
  },
  {
    names: ["--secret"],
    value: "<NAME>",
    help: "a secret by name: its value from this shell (--local-docker; rollback, scale and env set/unset also read a recorded secret you did not pass from the environment when it is set) or the control plane's store; env set/unset: add/remove that reference",
    apply: (d, v) => {
      d.secrets.push(d.action === "env" ? quietEnvName(v, "--secret") : envName(v));
    },
  },
  {
    names: ["--no-studio"],
    help: "do not serve the Studio page in the deployment",
    apply: (d) => {
      d.studio = false;
    },
  },
  {
    names: ["--port"],
    value: "<n>",
    help: "--local-docker: 127.0.0.1 port (current one, else a free one); kept by env set, scale, rollback",
    apply: (d, v) => {
      d.port = port(v);
    },
  },
  {
    names: ["--prefix"],
    value: "<prefix>",
    help: `what Docker resource names start with (default ${DEFAULT_RESOURCE_PREFIX})`,
    apply: (d, v) => {
      d.prefix = v;
    },
  },
  {
    names: ["--runtime-image"],
    value: "<ref>",
    help: `the image project images build FROM (default ${DEFAULT_RUNTIME_IMAGE}; built when missing; dockerfile also reads OMEGA_RUNTIME_IMAGE)`,
    apply: (d, v) => {
      d.runtimeImage = v;
    },
  },
  {
    names: ["--base-image"],
    value: "<ref>",
    help: "the Node image the runtime is built FROM (default node:22-bookworm-slim)",
    apply: (d, v) => {
      d.baseImage = v;
    },
  },
  {
    names: ["--rebuild-runtime"],
    help: "build the runtime image from this omega even when it exists",
    apply: (d) => {
      d.rebuildRuntime = true;
    },
  },
  {
    names: ["--keep-data"],
    help: "teardown: keep deployment-built images, the run store volume and the token (--local-docker teardown without --yes offers it at the prompt, and needs no --yes with it)",
    apply: (d) => {
      d.keepData = true;
    },
  },
  {
    names: ["--yes"],
    help: "remote teardown, local teardown (--local-docker: instead of the prompt, which a non-interactive shell cannot answer), rollback (also --local-docker), restart, redeploy, rotate-token and env set/unset: confirm the change; start --local-docker of a stopped deployment: confirm clearing an emergency stop or another actor's stop; local deploy: confirm dropping recorded secrets or resetting settings; env pull: replace an existing file (teardown permanently deletes the deployment and its data)",
    apply: (d) => {
      d.yes = true;
    },
  },
  {
    names: ["--out"],
    value: "<file>",
    help: "bundle: where to write the project's tar.gz; sbom: a new file (0600) for the whole SBOM document; env pull: the dotenv file to write (default .env.<name>)",
    apply: (d, v) => {
      d.out = v;
    },
  },
  {
    names: ["--timeout"],
    value: "<seconds>",
    help: `how long to wait for the deployment to be live (default ${CONTROL_PLANE_TIMEOUT_S} with --control-plane; ${LOCAL_HEALTH_TIMEOUT_S} with --local-docker: the wait for the new revision's /health); not the release command's limit, which is --release-timeout`,
    apply: (d, v) => {
      d.timeoutSeconds = seconds(v);
    },
  },
  {
    names: ["--drain-timeout"],
    value: "<seconds>",
    help: "--local-docker: how long this revision's container drains when it is stopped or a later deploy replaces it, before Docker kills it (1 to 3600; default the deployment's, else 30); the revision it replaces keeps its own window; teardown removes containers without draining",
    apply: (d, v) => {
      d.drainTimeoutSeconds = drainSeconds(v);
    },
  },
  {
    names: ["--run-store"],
    value: "<sqlite|postgres>",
    help: "--local-docker: where the deployment keeps its runs: sqlite (default) on its volume, or postgres: one Postgres container per deployment (<prefix>-<name>-pg, data in the volume <prefix>-<name>-pgdata, on the deployment's network, no published port) with a generated password kept beside the token file; needs a serve version with the Postgres run store; teardown removes the container and, without --keep-data, the volume; an existing deployment cannot switch store",
    apply: (d, v) => {
      d.runStore = runStoreKind(v);
    },
  },
  {
    names: ["--memory"],
    value: "<size>",
    help: "--local-docker: this revision's container memory limit, a whole number with b, k, m or g (512m, 2g); later deploys of the deployment keep it and a rollback serves the revision's own; with scale --local-docker, none removes the limit",
    apply: (d, v) => {
      limitValue(d, "memory", v);
    },
  },
  {
    names: ["--cpus"],
    value: "<n>",
    help: "--local-docker: this revision's container CPU limit, a decimal above 0 (0.5, 2); kept like --memory; with scale --local-docker, none removes the limit",
    apply: (d, v) => {
      limitValue(d, "cpus", v);
    },
  },
  {
    names: ["--reset-settings"],
    help: "--local-docker: drop settings set with env set; lists them and needs --yes; limits are kept",
    apply: (d) => {
      d.resetSettings = true;
    },
  },
  {
    names: ["--keep-images"],
    value: "<n>",
    help: "--local-docker project deploy: distinct images kept for rollback (2 to 100; default 5); this deploy only",
    apply: (d, v) => {
      d.keepImages = keepImagesValue(v);
    },
  },
  {
    names: ["--managed"],
    help: "--local-docker: already the default, a no-op alias; deploys a managed revision, which must report ready and acknowledge activation before it serves; a managed redeploy keeps the old revision serving until the new one is acknowledged, to a different --port directly and on the same port behind the deployment's front; refused on a deployment made without it and a leftover run-store volume (pass --unmanaged for those); with --watch, each redeploy is managed",
    apply: (d) => {
      d.managed = true;
    },
  },
  {
    names: ["--unmanaged"],
    help: "--local-docker: opt out of the managed default: a redeploy stops the old revision, then starts the new one, and starts the old one again if the new one does not come up; not with --managed",
    apply: (d) => {
      d.unmanaged = true;
    },
  },
  {
    names: ["--host"],
    help: "list --local-docker: every labelled local deployment on this Docker host, not only this project's; --prefix filters when it is not the default",
    apply: (d) => {
      d.listAll = true;
    },
  },
  {
    names: ["--json"],
    help: "print the result as one JSON object (logs, local revisions and status --watch: one per line); failures without a result are reported as text on stderr",
    apply: (d) => {
      d.json = true;
    },
  },
];
export { ACTIONS, futureAgiPlatformHost } from "./deploy-routing.js";

export function parseDeployArgs(
  args: readonly string[],
  cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): DeployArgs {
  return parseDeployArgsWithConnection(args, cwd, env);
}

/** Internal seam shared with GitHub/previews; the public parser remains synchronous without profile IO. */
const LOCAL_ENVIRONMENT_ACTIONS = new Set([
  "deploy",
  "status",
  "list",
  "logs",
  "revisions",
  "rollback",
  "restart",
  "redeploy",
  "stop",
  "start",
  "teardown",
  "open",
  "env",
  "scale",
  "sizes",
  "metrics",
  "events",
  "run-history",
  "sbom",
  "vulnerabilities",
  "rotate-token",
]);
const REMOTE_ENVIRONMENT_SELECTORS = [
  "--control-plane",
  "--target",
  "--region",
  "--platform",
  "--profile-only",
];
const hasEnvironmentFlag = (args: readonly string[]) => hasDeployFlag(args, "--env-name");
function hasDeployFlag(args: readonly string[], flag: string): boolean {
  return args.some((arg) => arg === flag || arg.startsWith(`${flag}=`));
}
function unsupportedEnvironmentAction(action: string): Error {
  return new Error(
    `--env-name selects a local Docker deployment's environment; ${action} does not accept this selector. Remove --env-name and run the command again.`,
  );
}
function remoteEnvironmentSelector(): Error {
  return new Error(
    "--env-name selects a local Docker deployment's environment. For a control plane, remove --env-name and use a separate --name.",
  );
}

export function parseDeployArgsWithConnection(
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  connectionFallback?: DeployConnectionFallback,
): DeployArgs {
  if (keepImagesOutOfScope(args)) throw new DeployKeepImagesUsageError(KEEP_IMAGES_SCOPE);
  const first = args[0];
  const action =
    first !== undefined && ACTIONS.has(first) ? (first as DeployArgs["action"]) : "deploy";
  const draft: Draft = {
    region: undefined,
    action,
    projectPath: ".",
    target: undefined,
    env: {},
    secrets: [],
    studio: true,
    prefix: DEFAULT_RESOURCE_PREFIX,
    runtimeImage: DEFAULT_RUNTIME_IMAGE,
    rebuildRuntime: false,
    keepData: false,
    yes: false,
    json: false,
    controlPlane: undefined,
    tokenFile: undefined,
    name: undefined,
    envFile: undefined,
    port: undefined,
    baseImage: undefined,
    out: undefined,
    timeoutSeconds: undefined,
  };
  if (hasEnvironmentFlag(args)) {
    if (
      action === "bundle" ||
      first === "github" ||
      first === "previews" ||
      (first === "env" && args[1] === "pull")
    ) {
      throw unsupportedEnvironmentAction(first === "env" ? "env pull" : first!);
    }
    if (REMOTE_ENVIRONMENT_SELECTORS.some((flag) => hasDeployFlag(args, flag)))
      throw remoteEnvironmentSelector();
  }
  const explicit = new Set<string>();
  platformPrescan(args);
  for (let index = action === "deploy" ? 0 : 1; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    explicit.add(name);
    const flag = DEPLOY_FLAGS.find((item) => item.names.includes(name));
    if (flag === undefined) {
      if (takeRevision(draft, arg) || takeEnvArgument(draft, arg)) continue;
      throw new Error(`Unknown omega deploy option ${JSON.stringify(arg)}. ${deployUsage()}`);
    }
    if (
      (action === "status" || action === "teardown" || isManagementAction(action)) &&
      ((name === "--local-docker" && draft.target === "control-plane") ||
        (name === "--control-plane" && draft.target === "local-docker"))
    ) {
      throw new Error("Choose one target: --local-docker or --control-plane, not both.");
    }
    if (flag.value === undefined) {
      if (equals > 0) throw new Error(`${name} takes no value`);
      flag.apply(draft, "");
      continue;
    }
    const value = equals > 0 ? arg.slice(equals + 1) : args[++index];
    // --grep=<text> may search for text that starts with "--" (such as --verbose); a following option is still no value.
    if (
      name === "--keep-images" &&
      (value === undefined || (equals < 0 && value.startsWith("--")))
    ) {
      throw new DeployKeepImagesUsageError("--keep-images requires a value");
    }
    if (name === "--env-name" && (value === undefined || value.startsWith("--")))
      throw new Error(
        "--env-name needs a value. Use --env-name <env>, for example --env-name staging.",
      );
    if (
      value === undefined ||
      (value.startsWith("--") &&
        !(equals > 0 && (name === "--grep" || name === "--cursor" || name === "--keep-images")))
    )
      throw isBuildOverrideFlag(name)
        ? new DeployBuildOverrideUsageError(`${name} requires a value`)
        : new Error(`${name} requires a value`);
    flag.apply(draft, value);
  }
  if (action === "rollback" && ownField(draft, "rollbackRevisionFlag") !== undefined)
    rollbackRevisionFlag(draft);
  // Remote status --watch (deploy-remote.ts) polls until live or failed; every other --watch is the local redeploy loop.
  if (
    draft.watch &&
    !(action === "status" && !explicit.has("--local-docker")) &&
    action !== "restart" &&
    action !== "redeploy"
  ) {
    if (action !== "deploy")
      throw new Error("--watch supports a deploy only, not bundle or subcommands.");
    if (
      draft.target !== "local-docker" ||
      explicit.has("--control-plane") ||
      explicit.has("--region")
    )
      throw new Error("--watch requires --local-docker alone.");
    if (draft.json) throw new Error("--watch cannot be used with --json.");
    if (draft.imageUri !== undefined) throw new Error("--watch cannot be used with --image-uri.");
  }
  const pinned = explicit.has("--profile-only");
  platformPreflight(draft, env, cwd);
  if (
    pinned &&
    (action !== "status" ||
      !connectionFallback ||
      ["--target", "--local-docker", "--control-plane", "--region", "--token-file"].some((flag) =>
        explicit.has(flag),
      ))
  ) {
    throw new ProfileTokenFileError(
      "--profile-only requires remote status without another connection selector.",
    );
  }
  const selectedTarget = !pinned && applyDeployTarget(draft, explicit, cwd, env);
  if (!pinned && !selectedTarget)
    Object.defineProperty(draft, "controlPlane", {
      value: regionalControlPlane(ownField(draft, "region"), ownField(draft, "controlPlane"), env),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  if (ownField(draft, "region") !== undefined) {
    if (explicit.has("--local-docker") || action === "bundle")
      throw new Error("--region selects a remote control plane, not --local-docker or bundle.");
    draft.target = "control-plane";
  }
  const envName = ownField(draft, "envName");
  if (envName !== undefined) {
    if (
      !LOCAL_ENVIRONMENT_ACTIONS.has(action) ||
      (action === "env" && ownField(draft, "envAction") === "pull")
    )
      throw unsupportedEnvironmentAction(action === "env" ? "env pull" : action);
    if (draft.target === "control-plane" || selectedTarget) throw remoteEnvironmentSelector();
    if (!explicit.has("--local-docker"))
      throw new Error(
        "--env-name needs a local Docker target. Add --local-docker or remove --env-name.",
      );
    if (!isDeploymentEnvironment(envName))
      throw new Error(
        "Invalid --env-name. Use 1–32 lowercase letters, digits or dashes, starting with a letter.",
      );
    if (draft.name !== undefined) localEnvironmentSelection(draft, draft.name);
  }
  if (
    draft.target === "local-docker" &&
    (Object.hasOwn(draft.env, DEPLOY_ENVIRONMENT_ENV) ||
      draft.secrets.includes(DEPLOY_ENVIRONMENT_ENV))
  ) {
    throw new Error(
      `${DEPLOY_ENVIRONMENT_ENV} is owned by the local deployment. Remove it from settings and secrets; use --env-name to select an environment.`,
    );
  }
  connectionFallback?.(draft, selectedTarget);
  if (
    draft.imageCredential !== undefined &&
    (draft.imageUri === undefined || draft.target !== "control-plane")
  ) {
    throw new Error("--image-credential requires --image-uri with --control-plane.");
  }
  if (
    ownField(draft, "resetSettings") === true &&
    (action !== "deploy" || draft.target !== "local-docker" || draft.imageUri !== undefined)
  ) {
    throw new DeployResetSettingsUsageError(
      "--reset-settings is for omega deploy --local-docker (a plain deploy of a project: it drops the settings set with omega deploy env set); remove it here.",
    );
  }
  if (draft.imageUri !== undefined) {
    if (action !== "deploy")
      throw new Error("--image-uri supports a new deploy only, not management or bundle actions.");
    if (explicit.has("--local-docker") && explicit.has("--control-plane"))
      throw new Error("Choose one target: --local-docker or --control-plane, not both.");
    if (draft.target === undefined)
      throw new Error("--image-uri requires --local-docker or --control-plane.");
    if (
      draft.target === "local-docker" &&
      (draft.name === undefined || !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
    )
      throw new Error("--image-uri requires an explicit valid --name.");
    const parts = draft.imageUri.split("@sha256:");
    if (
      parts.length !== 2 ||
      !/^[a-f0-9]{64}$/.test(parts[1]!) ||
      imageTagProblem(parts[0]!) !== undefined
    )
      throw new Error("--image-uri requires ref@sha256:<64 lowercase hex digits>.");
    const imageFlags = new Set(
      draft.target === "local-docker"
        ? [
            "--local-docker",
            "--image-uri",
            "--name",
            "--env-name",
            "--project",
            "-p",
            "--prefix",
            "--env",
            "--env-file",
            "--secret",
            "--no-project-env",
            "--port",
            "--run-store",
            "--timeout",
            "--json",
          ]
        : [
            "--control-plane",
            "--platform",
            "--org",
            "--workspace",
            "--region",
            "--token-file",
            "--image-uri",
            "--image-credential",
            "--name",
            "--project",
            "-p",
            "--env",
            "--secret",
            "--no-project-env",
            "--no-studio",
            "--timeout",
            "--json",
          ],
    );
    if ([...explicit].some((flag) => !imageFlags.has(flag))) {
      if ([...explicit].some(isBuildOverrideFlag))
        throw new DeployBuildOverrideUsageError(
          "--install-command and --build-command build a project image; --image-uri deploys an image already built, so remove them.",
        );
      throw new Error(
        draft.target === "local-docker"
          ? "--image-uri cannot use build options, Studio overrides, credentials or teardown options."
          : "--image-uri cannot use local Docker build options or teardown options with --control-plane.",
      );
    }
  }
  draft.projectPath = path.resolve(cwd, draft.projectPath);
  if (draft.tokenFile !== undefined) draft.tokenFile = path.resolve(cwd, draft.tokenFile);
  if (draft.envFile !== undefined) draft.envFile = path.resolve(cwd, draft.envFile);
  if (draft.out !== undefined) draft.out = path.resolve(cwd, draft.out);
  if (
    ownField(draft, "drainTimeoutSeconds") !== undefined &&
    (action !== "deploy" || draft.target === "control-plane")
  ) {
    throw new Error("--drain-timeout is for omega deploy --local-docker; remove it here.");
  }
  checkReleaseArgs(draft, action, () => recordedReleaseCommand(draft as unknown as DeployArgs));
  if (
    ownField(draft, "runStore") !== undefined &&
    (action !== "deploy" || draft.target !== "local-docker")
  )
    throw new DeployRunStoreUsageError(
      "--run-store is for omega deploy --local-docker; remove it here.",
    );
  for (const limit of ownField(draft, "clearLimits") ?? []) {
    if (!(action === "scale" && draft.target === "local-docker"))
      throw new Error(
        `--${limit} none removes a limit with omega deploy scale --local-docker; give a value here (such as ${limit === "memory" ? "512m" : "0.5"}) or leave --${limit} out.`,
      );
  }
  for (const [field, flag] of [
    ["memorySize", "--memory"],
    ["cpuLimit", "--cpus"],
  ] as const) {
    if (
      ownField(draft, field) !== undefined &&
      ((action !== "deploy" && !(action === "scale" && draft.target === "local-docker")) ||
        draft.target === "control-plane")
    )
      throw new Error(`${flag} is for omega deploy --local-docker; remove it here.`);
  }
  if (
    action === "deploy" &&
    ownField(draft, "size") !== undefined &&
    draft.target === "local-docker"
  ) {
    throw new DeployScaleUsageError(
      "--size is for a control plane deploy or omega deploy scale; with --local-docker use --memory and --cpus.",
    );
  }
  if (
    ownField(draft, "managed") === true &&
    (action !== "deploy" || draft.target === "control-plane")
  )
    throw new Error("--managed is for omega deploy --local-docker; remove it here.");
  if (
    ownField(draft, "unmanaged") === true &&
    (action !== "deploy" || draft.target === "control-plane")
  )
    throw new Error("--unmanaged is for omega deploy --local-docker; remove it here.");
  if (ownField(draft, "unmanaged") === true) {
    if (ownField(draft, "managed") === true)
      throw new Error("Choose --managed or --unmanaged, not both.");
  } else if (action === "deploy" && draft.target === "local-docker" && draft.imageUri === undefined)
    draft.managed = true; // the default; an --image-uri deploy runs its own image path
  if (
    ownField(draft, "listAll") === true &&
    !(action === "list" && draft.target === "local-docker")
  )
    throw new Error("--host is for omega deploy list --local-docker; remove it here.");
  // --watch is managed by default: each redeploy goes behind the deployment's front, and a failed one leaves the previous revision serving.
  if (action === "bundle") {
    if (draft.out === undefined) throw new Error("omega deploy bundle needs --out <file>.");
    return draft;
  }
  if (draft.target === "control-plane") platformAdopt(draft, action, env);
  if (
    action !== "deploy" &&
    (draft.target !== "control-plane" || action === "stop" || action === "start")
  )
    requireTarget(action, draft.target, ownField(draft, "envAction"));
  if (action === "deploy" && draft.target === undefined)
    throw new Error(
      `omega deploy needs a target: --local-docker, or --control-plane <url> --token-file <path>. ${deployUsage()}`,
    );
  if (draft.target === "control-plane") {
    // The Future AGI platform (--platform, or a futureagi.com control plane) is deploy-platform.ts's port: omega-deploy/1 with the key pair, or a per-request assertion.
    platformAdopt(draft, action, env);
    const platformSelected = ownField(draft, "platform") === true;
    // Checked before anything is printed: a URL with credentials in it is refused, never echoed.
    controlPlaneBase(draft.controlPlane!);
    if (platformSelected) requirePlatformKeys(draft);
    else if (
      draft.tokenFile === undefined &&
      environmentCredential(env, "OMEGA_CONTROL_PLANE_TOKEN") === undefined
    )
      throw missingControlPlaneCredential(draft.projectPath, draft.controlPlane!, draft.name);
    if (
      draft.envFile !== undefined &&
      !(action === "env" && ownField(draft, "envAction") === "set")
    ) {
      throw new Error(
        action === "env"
          ? "--env-file is for omega deploy env set."
          : action === "deploy"
            ? '--env-file is for --local-docker; for a control plane, name the dotenv file in langgraph.json ("env": ".env") to send its values as secrets, or pass --secret NAME for a secret its store holds.'
            : `--env-file is for omega deploy --local-docker and omega deploy env set; omega deploy ${action} takes none.`,
      );
    }
    if (action === "status" || action === "teardown" || isManagementAction(action)) {
      const name = ownField(draft, "name");
      if (
        action === "events" &&
        ownField(draft, "deploymentId") !== undefined &&
        name !== undefined
      )
        throw new DeployEventsUsageError("omega deploy events takes --name or --id, not both.");
      if (
        (name === undefined &&
          action !== "list" &&
          action !== "sizes" &&
          !(action === "events" && ownField(draft, "deploymentId") !== undefined)) ||
        (name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, name))
      )
        throw new Error(
          "Remote management needs --name <name>: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
        );
      if (ownField(draft, "keepData"))
        throw new Error(
          "--keep-data is for --local-docker; remote teardown permanently removes all deployment data.",
        );
      checkManagementArgs(draft);
    }
  }
  if (
    draft.target === "local-docker" &&
    action === "open" &&
    draft.name !== undefined &&
    !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name)
  )
    throw new Error(
      "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
    );
  if (draft.target === "local-docker" && action === "sbom") {
    checkManagementArgs(draft);
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (draft.target === "local-docker" && action === "events") {
    if (ownField(draft, "deploymentId") !== undefined)
      throw new DeployEventsUsageError(
        "--id is for omega deploy events with --control-plane; a local deployment is read by --name.",
      );
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (draft.target === "local-docker" && (action === "sbom" || action === "run-history")) {
    checkManagementArgs(draft);
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (draft.target === "local-docker" && action === "rotate-token") {
    const ignored = [
      "--base-image",
      "--rebuild-runtime",
      "--runtime-image",
      "--no-studio",
      "--port",
      "--keep-data",
      "--env",
      "--env-file",
      "--secret",
    ].filter((flag) => explicit.has(flag));
    if (ignored.length > 0)
      throw new Error(
        `omega deploy rotate-token --local-docker serves the live revision again with its own settings; remove ${ignored.join(", ")}.`,
      );
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (draft.target === "local-docker" && (action === "scale" || action === "sizes")) {
    checkManagementArgs(draft);
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (draft.target === "local-docker" && action === "vulnerabilities") {
    checkManagementArgs(draft);
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (draft.target === "local-docker" && action === "env") {
    checkManagementArgs(draft);
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (
    draft.target === "local-docker" &&
    ownField(draft, "samples") !== undefined &&
    action !== "metrics"
  )
    throw new Error("--samples is for omega deploy metrics --local-docker.");
  if (draft.target === "local-docker" && action === "metrics") {
    if (
      (ownField(draft, "start") !== undefined || ownField(draft, "end") !== undefined) &&
      ownField(draft, "samples") !== undefined
    )
      throw new Error(
        "--samples takes readings now; --start and --end read the saved history. Use one or the other.",
      );
    metricsQuery(draft, LOCAL_NAMES, "local");
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
  }
  if (
    draft.target === "local-docker" &&
    (action === "logs" || action === "revisions" || action === "rollback")
  ) {
    if (action === "rollback") {
      checkManagementArgs(draft);
      const ignored = [
        "--base-image",
        "--rebuild-runtime",
        "--runtime-image",
        "--no-studio",
        "--keep-data",
      ].filter((flag) => explicit.has(flag));
      if (ignored.length > 0)
        throw new Error(
          `omega deploy rollback --local-docker serves revision n's recorded image as it was deployed; remove ${ignored.join(", ")}.`,
        );
    }
    if (draft.name !== undefined && !regExpTest(DEPLOYMENT_NAME_PATTERN, draft.name))
      throw new Error(
        "Local management needs a valid --name: lowercase letters, digits and dashes, starting with a letter, at most 40 characters.",
      );
    if (
      Object.hasOwn(draft, "after") &&
      !(Object.hasOwn(draft, "logSource") && draft.logSource === "build")
    )
      throw new Error(
        "--after needs --build with --local-docker: it names a line of the build log.",
      );
    logFilters(draft); // --since and --grep: the control plane's values and refusals, before Docker runs.
    if (Object.hasOwn(draft, "tail") && draft.tail !== undefined && draft.tail > 100000)
      throw new Error("--tail with --local-docker must be an integer from 0 to 100000.");
  }
  refuseNoEffectFlags(draft, explicit, args);
  return draft; // a flag the local command does not read exits 2 (deploy-no-effect-flags.ts)
}

export function deployHelp(): string {
  const rows = DEPLOY_FLAGS.flatMap((flag) => {
    const prefix = `  ${`${flag.names.join(", ")} ${flag.value ?? ""}`.padEnd(32)} `;
    if (!["--port", "--reset-settings", "--yes"].some((name) => flag.names.includes(name)))
      return [`${prefix}${flag.help}`];
    return (flag.help.match(/.{1,65}(?: |$)|\S+/gu) ?? []).map(
      (line, index) => `${index === 0 ? prefix : " ".repeat(prefix.length)}${line.trim()}`,
    );
  });
  return [
    deployUsage(),
    `--local-docker needs Docker on this machine. ${LOCAL_WITHOUT_DOCKER_HINT}.`,
    ...DEPLOY_TARGET_HELP,
    "",
    "Deploy a Studio project: check its omega.studio.json, bundle it deterministically (a tar.gz of the project",
    "without .omega/, node_modules/, version control or secret files such as .env), then run it with",
    "`omega serve`:",
    "",
    "  --local-docker     build an image FROM the Omega serve runtime image (built from this omega's own files when",
    "                     missing), run it on 127.0.0.1 with its runs in a Docker volume, wait until /health",
    "                     reports the new revision, and print the URL, the token file and an Open in Studio link.",
    "                     Each revision is managed by default: it must report ready and acknowledge activation before it serves.",
    "                     --unmanaged opts out; --managed is a no-op alias. A plain --watch needs --unmanaged.",
    "                     Without a front, a redeploy builds the next revision, drains the old container and starts the new one on",
    "                     the same port and volume; if it does not come up, the old one is started again.",
    "                     Ordinary local deployments and managed deployments without a front may interrupt service on redeploy/rollback; no zero-downtime guarantee.",
    "                     --env-name <env> isolates revisions, settings, secrets and data under the <name>-<env> key (40 characters max).",
    "                     Use the same --name and --env-name when managing that environment.",
    "                     Later deploys keep --memory, --cpus and the settings set with env set;",
    "                     --reset-settings drops those settings (it lists them first and needs --yes).",
    "                     The project and --env take precedence by name.",
    ...localFrontHelp(),
    "  --local-docker --watch  redeploy project file changes at the same URL; a failed redeploy keeps the last good revision.",
    "                     Ctrl-C stops watching, not the deployment; SIGTERM does the same. An in-flight deploy finishes first.",
    "                     Each redeploy is managed (the default) and goes behind the front: a failed one leaves the previous revision serving and watching continues.",
    "                     To stop the deployment, use omega deploy teardown --local-docker with the same --project, --name, --env-name (if used) and --prefix.",
    "  --control-plane    POST the bundle to <url>/workspace/deployments (omega-deploy/1) with the token from",
    "                     --token-file (or OMEGA_CONTROL_PLANE_TOKEN) and an Idempotency-Key, then poll until live or failed.",
    "                     Every remote management verb but rotate-token (status, teardown, list, logs, revisions, metrics, open, rollback, restart, redeploy, env, scale, sizes, sbom, vulnerabilities, events, run-history, domains, alerts, run-limits, github and previews) falls back",
    "                     to a profile. Set both controlPlane and controlPlaneTokenFile (deploy management bearer).",
    "                     The profile's tokenFile is for Studio datasets, experiments and evaluators, never deploy.",
    "                     A profile endpoint accepts only its own management credential. To use --token-file or",
    "                     OMEGA_CONTROL_PLANE_TOKEN, select an explicit control plane or saved target. A missing",
    "                     field or mixed pairing exits 2 before credential reads or requests. Profile files are",
    "                     checked for ownership, permissions, size and namespace before a request.",
    "                     Status follow-ups pin the current profile with --profile-only <name>, never its token or",
    "                     path. Setting OMEGA_HOME in the invocation or shell suppresses the suggestion. Only profile",
    "                     connections report a source on stderr. Bundling never uses profile credentials for auth.",
    "                     Save a create-only token to .omega/deploy/control-plane/<host-key>/<name>/<id>/token",
    "                     before polling (0700 directories, 0600 file; symlinks refused). Print only its path (JSON: tokenFile).",
    "                     New tokens use origin-v1, hashing the canonical origin (scheme, host, port; no path). Only the returned id's bound token is reused. If absent, a legacy host/base-path file is reported separately as legacyTokenCandidate; tokenFile stays null. It was saved by an earlier version; its origin is not recorded.",
    "                     Verify the candidate's intended origin and deployment, then rerun omega deploy for that origin/project with --token-file <candidate>. For a deployment-access token, supply separate management authentication through OMEGA_CONTROL_PLANE_TOKEN; for this explicit legacy selection the environment bearer authenticates the request if set. Other --token-file inputs retain normal bearer precedence. After a successful same-origin authenticated operation and matching returned identity, it is copied to the absent origin-v1 slot; the earlier file is unchanged. Without explicit/env authentication, legacy-only recovery refuses before network calls with ELEGACYTOKENUNBOUND. Recovery metadata cannot fail a completed remote operation. Issued tokens still require disk recovery; omega deploy rotate-token issues a new one where the control plane has a rotation route (otherwise use its UI). Check your control plane's token-rotation instructions before requesting a new token.",
    "  --platform         create, list, status, logs, revisions, rollback and teardown on the Future AGI platform (omega-deploy/1): --token-file holds two lines (API key, secret key);",
    "                     --org/--workspace go with the key pair only. A futureagi.com --control-plane is the same platform. Hosted deployments default to https://app.futureagi.com; set OMEGA_PLATFORM_FA_URL to your Future AGI origin (deploys then use <origin>/omega/api); OMEGA_PLATFORM_URL may change only its path; another deploy origin exits 1 before any request.",
    "                     Each request carries the key pair; on HTTP 401 it is sent once more with a one-use assertion from the sign-in exchange instead (never both; none is kept, saved or printed). Cannot combine with --control-plane, --local-docker or --region.",
    "                     A platform that does not serve Deployments yet exits 1 with one line saying so. When OMEGA_PLATFORM_FA_URL is set, your Future AGI key pair is sent to that origin (its deploy routes and its sign-in exchange). With OMEGA_PLATFORM_FA_URL unset, your Future AGI key pair is sent to https://app.futureagi.com.",
    "                     If your control plane runs Omega's self-hosted Deployments:",
    `                     ${DEPLOY_PREVIEW_DISCLOSURE}`,
    "                     At EE 6fb08253 or later it is on if Docker answers at boot (OMEGA_WORKSPACE_DEPLOYMENTS=0 turns it off), as are region, scaling and sizes.",
    "                     Redeploy/rollback may interrupt service; no zero-downtime guarantee.",
    "",
    "  omega deploy bundle --out <file>        write the bundle and print its digest (the same tree gives the same bytes)",
    ...deployImageHelp(),
    ...localStatusHelpLines(),
    "  omega deploy teardown --local-docker    remove a local deployment, including deployment-built images, stored runs and access token: asks first (a preview of what goes), or needs --yes; --keep-data keeps the data",
    "  omega deploy status --control-plane <url> --token-file <path> --name <name> [--json] [--region <name>] [--watch] [--timeout <seconds>]",
    "                     resolve the workspace name, read the deployment and probe its health; no local project needed.",
    "                     --watch polls detail only at 2/4/8/10-second intervals (then 10s), printing state/revision changes until live (0), failed (1), timeout (124) or Ctrl+C (130).",
    "  omega deploy teardown --control-plane <url> --token-file <path> --name <name> --yes [--json] [--region <name>]",
    "                     permanently remove the deployment and its data. An accepted response is not completed deletion.",
    "                     Remote --keep-data is unsupported. Each invocation uses a fresh Idempotency-Key.",
    "                     Remote management uses a 30-second total request timeout unless --timeout is supplied; status --watch defaults to 600 seconds.",
    ...managementHelpLines(),
    ...deployCronHelp(),
    ...deployDataHelp(),
    ...deployGithubHelp(),
    ...deployDomainsHelp(),
    ...deployAlertsHelp(),
    ...deployRunLimitsHelp(),
    ...deployEventsHelp(managementUsage("events")),
    ...deployRunHistoryHelp(managementUsage("run-history")),
    "",
    deployImportHelp(),
    "",
    "Settings given with --env reach the served project's environment. Local Docker forwards named secret",
    "values through the Docker process environment. Its OMEGA_SERVE_TOKEN setting contains the server token's",
    "SHA-256 digest. Authenticated requests still carry the bearer token.",
    "",
    "Options:",
    ...rows,
  ].join("\n");
}

function localFrontLines(status: object): string[] {
  // This optional extension must be own data, not inherited fields or getters; older servers omit it.
  const field = (value: unknown, key: string): unknown => {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !Object.hasOwn(value, key)
    )
      return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  try {
    const front = field(status, "front"),
      id = field(front, "containerId"),
      network = field(front, "network");
    const generation = field(front, "generation"),
      revision = field(front, "targetRevision");
    const record = field(status, "record"),
      prefix = field(record, "prefix"),
      recordName = field(record, "name");
    // The same identity bounds the local record writer enforces: the deployment's own network and a below-maximum generation.
    // The container id is checked for shape but never printed: the front is named by its deterministic container name.
    if (
      typeof id !== "string" ||
      !regExpTest(/^[a-f0-9]{12,64}$/, id) ||
      typeof prefix !== "string" ||
      typeof recordName !== "string" ||
      network !== `${prefix}-${recordName}-net` ||
      typeof generation !== "number" ||
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      generation >= Number.MAX_SAFE_INTEGER ||
      typeof revision !== "number" ||
      !Number.isSafeInteger(revision) ||
      revision < 1
    )
      return [];
    // Only a front whose own data state is "running" is reported as serving; anything else (including an inspection that
    // failed, which the producer reports as "missing") is "not confirmed running", never confirmed downtime.
    const shown = `${prefix}-${recordName}-front`;
    return [
      field(front, "state") === "running"
        ? `${shown}, serving revision ${revision}`
        : `${shown}, not confirmed running (target revision ${revision})`,
    ];
  } catch {
    return [];
  } // Malformed optional metadata must not change status or echo caller errors.
}

function deployUsage(): string {
  return (
    "omega deploy [bundle|status|teardown|list|logs|revisions|metrics|open|github|previews|domains|rollback <revision>|restart|redeploy|rotate-token|sbom|vulnerabilities|env list|pull|set|unset|target|cron|threads|runs|build|dockerfile] [--project <dir>] (--local-docker | --target <name> | --control-plane <url> [--token-file <path>] | --region <name> [--token-file <path>]) " +
    "[--name <name>] [--env-name <env>] [--env NAME=value]... [--env-file <file>] [--secret NAME]... [--no-project-env] [--no-studio] [--port <n>] [--json] [--region <name>]\n" +
    "omega deploy import <langgraph.json>\nomega deploy frameworks [--help|-h]"
  );
}

export interface DeployCommandIo {
  readonly print: (line: string) => void;
  readonly printError: (line: string) => void;
  readonly env: NodeJS.ProcessEnv;
  readonly onDeploy?: (
    event:
      | { readonly phase: Parameters<NonNullable<LocalDockerDeployOptions["onPhase"]>>[0] }
      | { readonly url: string }
      | { readonly accessToken: string }
      | { readonly refusal: DeployRefusalEvent },
  ) => void;
  /** --local-docker: true when no docker binary can be found, checked before entries are listed or anything is bundled. Absent: no check. */
  readonly dockerMissing?: () => boolean;
  /** Asks one question and returns the typed answer line. Absent: no terminal to answer at (non-interactive), so a local teardown needs --yes or --keep-data. */
  readonly ask?: (prompt: string) => Promise<string>;
  /** A deploy that would drop a recorded secret asks on a terminal: whether this is one (default: stdin is a TTY), and how to ask (default: a prompt on stderr). */
  readonly isTty?: boolean;
  readonly confirm?: (question: string) => Promise<boolean>;
}

async function askAtTerminal(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(prompt);
  } finally {
    rl.close();
  }
}

const DEFAULT_IO: DeployCommandIo = {
  print: (line) => {
    process.stdout.write(`${line}\n`);
  },
  printError: (line) => {
    process.stderr.write(`${line}\n`);
  },
  env: process.env,
  dockerMissing: () => dockerBinaryMissing(),
  // Only with a terminal on both ends; otherwise absent, which makes a local teardown without --yes or --keep-data refuse.
  ...(process.stdin.isTTY === true && process.stdout.isTTY === true ? { ask: askAtTerminal } : {}),
};

async function runDeployCommand(args: readonly string[], io: DeployCommandIo): Promise<number> {
  if (keepImagesOutOfScope(args)) {
    io.printError(KEEP_IMAGES_SCOPE);
    return 2;
  }
  if (
    ["build", "dockerfile", "import", "cron", "frameworks"].includes(args[0] ?? "") &&
    args.some((arg) => arg === "--watch" || arg.startsWith("--watch="))
  ) {
    io.printError("--watch supports a deploy only, not bundle or subcommands.");
    return 1;
  }
  if (
    ["build", "dockerfile", "import", "cron", "frameworks", "threads", "runs"].includes(
      args[0] ?? "",
    ) &&
    args.some((arg) =>
      ["--image-uri", "--image-credential"].some(
        (flag) => arg === flag || arg.startsWith(`${flag}=`),
      ),
    )
  ) {
    io.printError(
      "--image-uri and --image-credential support only a new deploy, not build or other subcommands.",
    );
    return 1;
  }
  // `omega deploy --help` with no subcommand is the short page; a local command's --help its own page (deploy-command-help.ts); `--help --all` prints deployHelp() after its index; a subcommand's --help prints deployHelp().
  if (wantsShortDeployHelp(args)) {
    io.print(deployShortHelp());
    return 0;
  }
  const dockerMissing = ownField(io, "dockerMissing"); // read before a profile connection rebuilds io
  const terminal = { isTty: ownField(io, "isTty"), confirm: ownField(io, "confirm") };
  let dropped: DroppedSecrets | undefined,
    droppedShown = false,
    passedSecrets: string[] = [],
    scope: RetryScope = {},
    releaseRoot: string | undefined;
  let confirmingLocalChange: DeployArgs | undefined, retryingLocalDeploy: DeployArgs | undefined;
  if (
    hasEnvironmentFlag(args) &&
    [
      "target",
      "build",
      "dockerfile",
      "import",
      "cron",
      "frameworks",
      "threads",
      "runs",
      "github",
      "previews",
      "domains",
      "alerts",
      "run-limits",
    ].includes(args[0] ?? "") &&
    !args.includes("--help") &&
    !args.includes("-h")
  ) {
    io.printError(unsupportedEnvironmentAction(args[0]!).message);
    return 1;
  }
  if (args[0] === "frameworks") return deployFrameworksCommand(args.slice(1), io);
  let localDockerDeploy = false;
  const output = createDeployOutputRedactor();
  if (args[0] !== "import" && (args.includes("--help") || args.includes("-h"))) {
    io.print(
      deployCommandHelp(args) ??
        (args[0] === "env"
          ? deployEnvHelp(args)
          : wantsFullDeployHelp(args)
            ? withDeployHelpIndex(deployHelp())
            : deployHelp()),
    );
    return 0;
  }
  const frontierIntercept = interceptFrontierDeployArgs(args, io, process.cwd(), io.env);
  if (frontierIntercept?.kind === "handled") return frontierIntercept.exitCode ?? 0;
  if (frontierIntercept?.kind === "rewrite" && frontierIntercept.rewrittenArgs !== undefined) {
    args = frontierIntercept.rewrittenArgs;
  }
  const canaryRolloutExit = await maybeRunFrontierCanaryRollout(args, io, output);
  if (canaryRolloutExit !== undefined) return canaryRolloutExit;
  try {
    if (args[0] === "target")
      return deployTargetCommand(args.slice(1), {
        env: deployProfileSelectionEnv(io.env),
        print: (line) => io.print(line),
        printError: (line) => io.printError(line),
      });
    if (args[0] === "import") return deployImportCommand(args.slice(1), io);
    if (args[0] === "build" || args[0] === "dockerfile")
      return await (args[0] === "build" ? deployBuildCommand : deployDockerfileCommand)(
        args.slice(1),
        io,
      ).catch((error: unknown) => withProjectGuidance(error, io, output));
    if (args[0] === "cron") return await deployCronCommand(args.slice(1), io, output);
    if (args[0] === "threads" || args[0] === "runs")
      return await deployDataCommand(args, io, output);
    if (args[0] === "github" || args[0] === "previews")
      return await deployGithubCommand(args, io, output);
    if (args[0] === "domains") return await deployDomainsCommand(args.slice(1), io, output);
    if (args[0] === "alerts") return await deployAlertsCommand(args, io, output);
    if (args[0] === "run-limits") return await deployRunLimitsCommand(args, io, output);
    const connection = await resolveDeployProfileConnection(
      (fallback, scopedEnv) =>
        parseDeployArgsWithConnection(args, process.cwd(), scopedEnv, fallback),
      io.env,
    );
    const parsed = connection.parsed,
      envName = ownField(parsed, "envName");
    io = deployProfileConnectionIo(connection, io, output);
    if (
      parsed.target === "control-plane" &&
      (parsed.action === "status" || parsed.action === "teardown")
    )
      return await deployRemoteCommand(parsed, io, output);
    if (isManagementAction(parsed.action)) {
      if (
        parsed.target === "local-docker" &&
        (parsed.action === "scale" ||
          parsed.action === "rollback" ||
          (parsed.action === "redeploy" && parsed.revision !== undefined))
      )
        confirmingLocalChange = parsed;
      return await deployManagementCommand(parsed, io, output);
    }
    const emit = (value: unknown, lines: readonly (string | { readonly stderr: string })[]) => {
      if (parsed.json)
        io.print(
          JSON.stringify(value, null, 2).replace(
            /[\u007f-\u009f]/gu,
            (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`,
          ),
        );
      else
        lines.forEach((line) =>
          typeof line === "string" ? io.print(line) : io.printError(line.stderr),
        );
    };
    const log = parsed.json
      ? () => undefined
      : (line: string) => {
          droppedShown ||= droppedWarningShown(line);
          io.print(output.text(`  ${line}`));
        };
    if (parsed.target === "local-docker" && parsed.imageUri !== undefined) {
      log(
        `Image source: --project is the state directory ${parsed.projectPath}; no project is inspected or built.`,
      );
      const imagePort = ownField(parsed, "port");
      const selection = localEnvironmentSelection(parsed, parsed.name!);
      checkLocalEnvironment(localProjectRoot(parsed), selection);
      const deployed = await deployLocalDocker({
        projectPath: parsed.projectPath,
        ...selection,
        imageUri: parsed.imageUri,
        prefix: parsed.prefix,
        env: parsed.env,
        secrets: secretValues(parsed, io.env, output),
        keepSecretValues: true,
        log,
        ...(ownField(parsed, "runStore") === undefined
          ? {}
          : { runStore: { kind: parsed.runStore! } }),
        ...(imagePort === undefined ? {} : { port: imagePort }),
        healthTimeoutMs: (parsed.timeoutSeconds ?? LOCAL_HEALTH_TIMEOUT_S) * 1000,
        onPhase: (phase) => io.onDeploy?.({ phase }),
      });
      io.onDeploy?.({ url: deployed.url });
      emit(deployed, [
        ...localLines(deployed),
        "  Bundle / SBOM   not available for image source; the caller owns the source image",
        ...(envName === undefined
          ? []
          : localNextStepLines(deployed, parsed, localProjectRoot(parsed))),
      ]);
      return 0;
    }
    if (
      parsed.action === "deploy" &&
      parsed.target === "local-docker" &&
      parsed.name !== undefined
    ) {
      const selection = localEnvironmentSelection(parsed, parsed.name),
        inputRoot = localProjectRoot(parsed);
      checkLocalEnvironment(inputRoot, selection);
      if (
        existsSync(
          path.join(inputRoot, ".omega", "deploy", "local", selection.name, "image-claim"),
        ) ||
        readLocalRecord(inputRoot, selection.name)?.revisions.some(
          (item) => item.source === "image",
        )
      ) {
        throw new LocalDeployError(
          "An image-source deployment cannot change source or be updated; teardown first or choose a new name.",
        );
      }
    }
    let project: ReturnType<typeof checkDeployProject> | undefined;
    try {
      const overrides = ownField(parsed, "buildOverrides");
      project =
        parsed.action === "teardown" || parsed.action === "status"
          ? undefined
          : parsed.target === "control-plane" && parsed.imageUri === undefined
            ? checkDeployProject(parsed.projectPath, overrides, { controlPlane: true })
            : parsed.action === "bundle"
              ? checkDeployProject(parsed.projectPath, overrides, { bundleOnly: true })
              : checkDeployProject(
                  parsed.projectPath,
                  ...(overrides === undefined ? [] : [overrides]),
                );
    } catch (error) {
      if (error instanceof DeployProjectError && error.langgraphJson === true)
        return langGraphRefusal(error, io, output, parsed.json === true);
      if (
        !(error instanceof Error) ||
        !(
          error.message.endsWith("(run omega dev in it to see what it serves).") ||
          error.message === "omega.studio.json lists no entries."
        )
      )
        throw error;
      io.printError(output.text(error.message));
      io.printError(output.text(`Next: run omega deploy frameworks. ${DEPLOY_PROJECT_GUIDANCE}`));
      return 1;
    }
    const root = project?.root ?? localProjectRoot(parsed);
    if (parsed.action === "deploy" && parsed.target !== "local-docker" && project !== undefined)
      refuseOverridesWithoutManifest(project.root, ownField(parsed, "buildOverrides"));
    const base = parsed.name ?? deploymentNameFrom(project?.name ?? localProjectName(root));
    const selection = localEnvironmentSelection(parsed, base),
      { name } = selection;
    if (parsed.target === "local-docker") checkLocalEnvironment(root, selection);
    if (parsed.action === "bundle") {
      const destination = deployOutputDestination(parsed.out!, true);
      const bundle = bundleProject(project!.root, {
        outputPath: parsed.out!,
        leaveOutEarlierBundles: true,
      });
      writeBundleOut(parsed.out!, bundle.archive, destination);
      const summary = bundleSummaryLines({
        out: parsed.out!,
        projectName: project!.name,
        files: bundle.files.length,
        bytes: bundle.archive.length,
        name,
        root: project!.root,
      });
      emit(
        {
          out: parsed.out,
          sha256: bundle.sha256,
          contentSha256: bundle.contentSha256,
          files: bundle.files.map((file) => file.path),
          excluded: bundle.excluded,
        },
        [
          summary.first,
          `  sha256 ${bundle.sha256}`,
          ...excludedLines(bundle.excluded),
          summary.next,
        ],
      );
      return 0;
    }
    if (parsed.action === "status") {
      const status = await localDockerStatus({ projectRoot: root, name });
      const environments = envName === undefined ? await localEnvironmentStatus(root, base) : [];
      const environmentLines =
        environments.length === 0
          ? []
          : [
              `Environments of ${base}:`,
              ...environments.map(
                (item) =>
                  `  ${item.environment}  ${item.name}  revision ${item.revision ?? "none"}  ${item.state}  ${item.url}`,
              ),
            ];
      const environmentsPass = environments.every((item) => item.state === "live");
      if (status === undefined && environments.length > 0) {
        emit({ name, environments }, environmentLines);
        return environmentsPass ? 0 : 1;
      }
      if (
        status === undefined &&
        existsSync(path.join(root, ".omega", "deploy", "local", name, "image-claim"))
      ) {
        throw new LocalDeployError(
          "Image deployment claim remains without a record; wait for any active deploy to finish, then teardown first or choose a new name.",
        );
      }
      if (status === undefined) {
        io.printError(notFoundLine(maskEchoedSpan(name), maskEchoedSpan(root)));
        return 1;
      }
      // Neither Docker's running state nor /health 200 means new runs are admitted. Studio stops live only on the managed boot.
      const runtimeStop = Object.hasOwn(status, "runtimeStop") ? status.runtimeStop : undefined;
      const liveStop = runtimeStop?.readable ? runtimeStop.stop : undefined;
      const recordedStop = stopField(status.record, "stopped");
      const stopped = localStoppedAt(recordedStop ?? liveStop);
      const stopUnknown = runtimeStop?.readable === false;
      const unknownHeadline =
        stopUnknown &&
        stopped === undefined &&
        status.record.current !== null &&
        status.state === "running";
      const unknownMessage = "runtime stop state could not be read";
      const firstStop = distinctLocalStop(),
        reviewStop = localReviewStop([recordedStop, liveStop], output, root, name),
        needsYes = reviewStop !== undefined || stopUnknown; // start's --yes (requireResumeConfirmation, requireUnreadStopConfirmation)
      const stopLines =
        runtimeStop === undefined
          ? []
          : [recordedStop, liveStop].flatMap((value, index) => {
              const stop = describedStop(value, output);
              if (stop === undefined || !firstStop(stop)) return [];
              const confirmation =
                stop.emergency || !stop.sameActor
                  ? ["    review this stop before resuming (start requires --yes)"]
                  : []; // one short line each, not one long one
              return [
                `  ${stop.description}`,
                ...(stop.emergency
                  ? [
                      "    emergency stop: in-flight runs were asked to cancel",
                      `    ${LOCAL_CANCEL_OUTCOME}`,
                    ]
                  : []),
                ...confirmation,
                index === 0
                  ? `    its record event: ${localReadCommand(["events"], parsed, root, name)}`
                  : "    held by the running deployment's Studio, not in omega deploy events",
              ];
            });
      // A stopped record whose live revision's container Docker does not hold (status.state "missing": the inspect of the recorded
      // container failed) is not a paused boot a start can resume: the headline says both, so "stopped" never hides that it is gone.
      // A redeploy keeps the record's stop (the new boot comes up stopped), so a start follows it. An unconfirmed stop or start keeps
      // its own next step (a deploy is refused until the stop is run again), with the missing container named beside it.
      const containerMissing = stopped !== undefined && status.state === "missing";
      const stoppedWhen = stopped === undefined || stopped === null ? "" : ` at ${stopped}`;
      const admission =
        runtimeStop !== undefined && liveStop === undefined
          ? stopUnknown
            ? "recorded stop; live admission unknown"
            : "recorded stop; runtime reports no stop"
          : "new runs refused";
      const deployAgain =
        envName === undefined
          ? "omega deploy --local-docker"
          : localReadCommand([], parsed, root, name);
      const teardownKeepData =
        envName === undefined
          ? `omega deploy teardown --local-docker --keep-data --name ${name}`
          : localCommand(["teardown"], parsed, root, name, ["--keep-data"], false);
      const teardown =
        envName === undefined
          ? `omega deploy teardown --local-docker --name ${name}`
          : localCommand(["teardown"], parsed, root, name, [], false);
      // A managed deployment whose every revision failed and that holds no boot (its first deploy did not start; the record keeps only
      // the run store's admission) has nothing running and no run store to fall behind: it says so, with the two next steps, instead of
      // "Its record may be behind its run store" and a --keep-data teardown (fi-infra depfail F3). An unmanaged one keeps its line (C08).
      const neverStarted =
        status.record.current === null &&
        !Object.hasOwn(status.record, "managed") &&
        !Object.hasOwn(status.record, "pendingBootstrap") &&
        Object.hasOwn(status.record, "admission") &&
        status.record.revisions.length > 0 &&
        status.record.revisions.every(
          (item) => item.status === "failed" && item.source !== "image",
        );
      const headline = neverStarted
        ? `${name} has no live revision: revision ${Math.max(...status.record.revisions.map((item) => item.revision))} did not start, and nothing is running. ` +
          `Fix the cause its deploy printed, then deploy again with ${deployAgain}, or remove it with ${teardown}.`
        : status.record.current === null
          ? `${name} has no current local revision recorded. ${
              status.record.revisions.some((item) => item.source === "image")
                ? "Image-source deployments require teardown first or a new name."
                : Object.hasOwn(status.record, "pendingBootstrap")
                  ? `A boot is still being reconciled: deploy it again with ${deployAgain}. The deploy settles that boot first and starts from the run store's own admission generation; your stored runs are kept.`
                  : Object.hasOwn(status.record, "managed") ||
                      Object.hasOwn(status.record, "admission")
                    ? `Its record may be behind its run store. Run ${teardownKeepData}, then ${deployAgain}: the deploy starts from the run store's own admission generation, and your stored runs are kept.`
                    : `Deploy it again with ${deployAgain}.`
            }`
          : stopped !== undefined
            ? // A stop or start written to the record before dispatch but never confirmed (pendingDelivery): a start is refused until the stop is run again.
              localPendingDelivery(status.record)
              ? `${name}: stopped${stoppedWhen}, but ${containerMissing ? "its container is missing and " : ""}the last stop or start was not confirmed; run it again: ${localCommand(["stop"], parsed, root, name)}`
              : containerMissing
                ? `${name}: stopped${stoppedWhen}, but its container is missing; redeploy with: ${localReadCommand([], parsed, root, name)} (it comes back stopped; then start it with: ${localReadCommand(["start"], parsed, root, name)}${needsYes ? ", which asks for --yes to clear this stop" : ""})`
                : reviewStop !== undefined
                  ? `${name}: ${reviewStop.stop.emergency ? "emergency stop" : "stopped"}${typeof reviewStop.at === "string" ? ` at ${reviewStop.at}` : ""}${reviewStop.by === undefined ? "" : ` by ${reviewStop.by}`} (${admission}); review it, then resume with: ${localReadCommand(["start"], parsed, root, name)} (${START_ASKS_FOR_YES})`
                  : `${name}: stopped${stoppedWhen} (${admission}); start it with: ${localReadCommand(["start"], parsed, root, name)}${needsYes ? ` (${START_ASKS_FOR_YES})` : ""}`
            : unknownHeadline
              ? `${name}: revision ${status.record.current}: ${unknownMessage}.`
              : status.state === "running" && status.health === null
                ? `${name}: revision ${status.record.current} running, but its /health response could not be read. Check the deployment's logs.`
                : `${name}: revision ${status.record.current} ${status.state}${status.health === null ? "" : `, health ${status.health.status} ${localHealthWord(status.health)}`}`;
      const runtime = Object.hasOwn(status, "runtime") ? status.runtime : undefined;
      const uptime =
        runtime != null && Object.hasOwn(runtime, "uptimeSeconds") ? runtime.uptimeSeconds : null;
      const restarts =
        runtime != null && Object.hasOwn(runtime, "restartCount") ? runtime.restartCount : null;
      const image = runtime != null && Object.hasOwn(runtime, "image") ? runtime.image : null;
      const oomKilled =
        runtime != null && Object.hasOwn(runtime, "oomKilled") && runtime.oomKilled === true;
      // A retired revision whose container is still stopping: the record says replaced, Docker says it is draining.
      const draining = Object.hasOwn(status, "draining") ? status.draining : undefined;
      const drainingRevision =
        draining != null && Object.hasOwn(draining, "revision") ? draining.revision : undefined;
      // A retired container left running with no deploy stopping it.
      const stuck = Object.hasOwn(status, "retiredRunning") ? status.retiredRunning : undefined;
      const stuckRevision =
        stuck != null && Object.hasOwn(stuck, "revision") ? stuck.revision : undefined;
      // The live revision's limits, as `deploy sizes` names them: "no limit" for one that is not set.
      const limits = Object.hasOwn(status, "limits") ? status.limits : undefined;
      const parts: string[] = [];
      if (typeof uptime === "number" && Number.isFinite(uptime) && uptime >= 0)
        parts.push(`up ${uptimeWords(uptime)}`);
      if (typeof restarts === "number" && Number.isSafeInteger(restarts) && restarts >= 0)
        parts.push(`restarts ${restarts}`);
      if (typeof image === "string" && image !== "") parts.push(`image ${image}`);
      // Secret NAMES only once the live revision's secrets MAC verifies and Docker holds it as this project's (recordedSecretNames); setting names from the record.
      const secrets = parsed.json
          ? undefined
          : localSecretsValue(
              await recordedSecretNames(root, name),
              secretScope(root, name, status.record.prefix),
            ),
        settings =
          status.record.current === null
            ? undefined
            : localSettingsValue(
                status.record,
                localReadCommand(["env", "list"], parsed, root, name),
              );
      // One block under the headline, a label column and its values aligned; the release command's lines follow it.
      const block = labelledBlock([
        ...(status.record.current === null ? [] : [["URL", status.url] as const]),
        ["Runtime", parts.length === 0 ? "unknown" : parts.join(", ")] as const,
        ...(status.record.current === null || limits == null
          ? []
          : [
              [
                "Limits",
                `memory ${limits.memory ?? "no limit"}, cpus ${limits.cpus ?? "no limit"}`,
              ] as const,
            ]),
        ...(settings === undefined ? [] : [["Settings", settings] as const]),
        ...(secrets === undefined ? [] : [["Secrets", secrets] as const]),
        [
          "Revisions",
          revisionsSummary(
            status.record,
            {
              ...(typeof drainingRevision === "number" ? { draining: drainingRevision } : {}),
              ...localMissingLive(
                status.record,
                status.state,
                containerMissing,
                localReadCommand([], parsed, root, name),
              ),
              ...(stopped !== undefined ? { stopped: true } : {}),
              drainSeconds:
                draining != null && Object.hasOwn(draining, "drainSeconds")
                  ? draining.drainSeconds
                  : undefined,
              ...(typeof stuckRevision === "number" ? { stuck: stuckRevision } : {}),
            },
            `see ${localReadCommand(["revisions"], parsed, root, name)}`,
          ),
        ] as const,
        ...(parsed.json ? [] : localFrontLines(status).map((front) => ["Front", front] as const)),
      ]);
      // --json prints the record: a revision's secret names only once that revision is proven written on this machine (recordWithProvenNames).
      // The server projected the stop fields and masked its bearer; the CLI also masks local display credentials in both stops.
      const maskedStop =
        parsed.json && liveStop !== undefined ? jsonStopFields(liveStop, output) : undefined;
      const provenRecord = parsed.json
        ? await recordWithProvenNames(root, name, status.record)
        : status.record;
      emit(
        parsed.json
          ? {
              ...localStatusSummary(
                recordedStop,
                liveStop,
                stopUnknown,
                !stopUnknown &&
                  stopped === undefined &&
                  status.state === "running" &&
                  status.health?.status === 200,
                output,
              ),
              ...status,
              ...(envName === undefined
                ? environments.length === 0
                  ? {}
                  : { environments }
                : { environment: envName }),
              ...(maskedStop === undefined
                ? {}
                : { runtimeStop: { readable: true, stop: maskedStop } }),
              record: Object.hasOwn(provenRecord, "stopped")
                ? { ...provenRecord, stopped: jsonStopFields(provenRecord.stopped, output) }
                : provenRecord,
            }
          : status,
        [
          headline,
          ...(envName === undefined ? [] : [`  environment: ${envName}`]),
          ...(stopUnknown && !unknownHeadline
            ? [
                {
                  stderr: output.text(
                    `warning: ${unknownMessage}: ${localUnreadStopCause(status)}`,
                  ),
                },
              ]
            : []),
          ...stopLines,
          ...(oomKilled ? ["warning: oom-killed"] : []),
          ...(Object.hasOwn(status, "restartOnCrash") && status.restartOnCrash === false
            ? [
                "warning: restart policy is no, so Docker will not restart this revision after a crash; deploy again, or run docker update --restart unless-stopped on its container",
              ]
            : []),
          ...block,
          ...releaseStatusLines(
            status.record,
            name,
            (command) => lastReleaseRunOf(root, name, command),
            (command) => lastReleaseRunOf(root, name, command, true),
            (text) => output.text(text),
            envName === undefined
              ? undefined
              : localReadCommand(["logs"], parsed, root, name, ["--release"]),
          ),
          ...environmentLines,
        ],
      );
      // A live revision whose container Docker does not hold exits 3, as start and stop do for it: a script tells it from 1 (not serving).
      if (status.record.current !== null && status.state === "missing") return 3;
      // A stopped deployment refuses new runs: not a passed check, even while its boot answers /health 200.
      return environmentsPass &&
        !stopUnknown &&
        stopped === undefined &&
        status.state === "running" &&
        status.health?.status === 200
        ? 0
        : 1;
    }
    if (parsed.action === "teardown") {
      // Teardown deletes the stored runs and the access token: --yes, --keep-data (which deletes neither) or an answer at the terminal, before any Docker call.
      let keepData = parsed.keepData;
      if (!parsed.yes && !parsed.keepData) {
        // The two commands that go ahead, each pasteable as printed: --keep-data needs no --yes (it deletes neither the runs, the token nor the images).
        const again = (args: readonly string[], yes: boolean) =>
          localCommand(
            ["teardown"],
            parsed,
            root,
            name,
            [...(parsed.json ? ["--json"] : []), ...args],
            yes,
          );
        let previewKept: { file: string; names: readonly string[] } | undefined;
        const refusal = () =>
          [
            `Teardown permanently deletes ${name}'s containers, images, stored runs, access token and network.`,
            `To delete all of it: ${again([], true)}`,
            `To keep the stored runs, the access token${previewKept === undefined ? "" : ", the kept secrets"} and the images: ${again(["--keep-data"], false)}`,
          ].join("\n");
        // --json is never interactive and never previews: the refusal alone, with no Docker call.
        if (parsed.json) throw new DeployConfirmationRequired(refusal());
        const ask = io.ask;
        // The refusal shows what the prompt would have shown (the same read-only preview), then the --yes / --keep-data line. A preview
        // that cannot be read (no Docker, a namespace refusal) leaves the one line, which is still true.
        let preview: Awaited<ReturnType<typeof previewTeardownLocalDocker>> | undefined;
        try {
          preview = await previewTeardownLocalDocker({
            projectRoot: root,
            ...selection,
            prefix: parsed.prefix,
            onKeptSecrets: (file, names) => {
              previewKept = { file, names };
            },
          });
        } catch (error) {
          if (ask !== undefined) throw error;
        }
        if (ask === undefined)
          throw new DeployConfirmationRequired(
            preview?.found === true
              ? [...teardownPreviewLines(name, preview, previewKept), refusal()]
                  .map((line) => output.text(line))
                  .join("\n")
              : refusal(),
          );
        if (preview?.found === true) {
          for (const item of teardownPreviewLines(name, preview, previewKept))
            io.print(output.text(item));
          const answer = (
            await ask(
              `Delete all of it? [y] yes, [k] keep the stored runs, token${previewKept === undefined ? "" : ", kept secrets"} and images (--keep-data), [N] cancel: `,
            ).catch(() => "")
          )
            .trim()
            .toLowerCase(); // Ctrl+C / Ctrl+D abort the question: cancel
          if (answer === "k" || answer === "keep" || answer === "keep-data") keepData = true;
          else if (answer !== "y" && answer !== "yes") {
            io.print("Teardown cancelled. Nothing was removed.");
            return 1;
          }
        }
      }
      // Approved C-01 copy and C-07.a use the same project root as teardown's destructive target.
      const sameProjectRoot =
        !parsed.json && root === localProjectRoot({ ...parsed, action: "status" });
      const recordDirectory = path.join(root, ".omega", "deploy", "local", name);
      const recordFound =
        sameProjectRoot && existsSync(path.join(recordDirectory, "deployment.json"));
      // The record as teardown finds it: its run store's volume.
      let before: ReturnType<typeof readLocalRecord>;
      try {
        before = recordFound ? readLocalRecord(root, name) : undefined;
      } catch {
        before = undefined;
      }
      const runStoreVolume =
        before?.volume ??
        localNames(before?.prefix ?? parsed.prefix ?? DEFAULT_RESOURCE_PREFIX, name).volume;
      let facts = { found: false, dataRetained: false, nothingFound: false };
      let keptFile: string | undefined;
      checkLocalEnvironment(root, selection);
      const report = await teardownLocalDocker({
        projectRoot: root,
        ...selection,
        prefix: parsed.prefix,
        keepData,
        manageKeptSecrets: true,
        ...(parsed.json
          ? {}
          : {
              onObserved: (observed: typeof facts) => {
                facts = observed;
              },
              onKeptSecrets: (file: string) => {
                keptFile = file;
              },
            }),
      });
      const removedAll =
        recordFound &&
        facts.found &&
        !report.keptData &&
        fileAbsent(path.join(recordDirectory, "token"));
      const keptData = recordFound && facts.found && report.keptData && facts.dataRetained;
      const line =
        sameProjectRoot && facts.nothingFound
          ? `No local Docker deployment named ${name} in ${root}. Nothing was removed.`
          : // The delete was confirmed (--yes or [y] at the prompt, which offered --keep-data): no advice after the fact.
            removedAll
            ? `Removed ${name}, including its stored runs and access token.`
            : keptData
              ? report.images.length === 0
                ? `Removed ${name}'s containers. Its images, stored runs and access token were kept.`
                : `Removed ${name}'s containers and images. Its stored runs and access token were kept.`
              : // No approved replacement covers missing records/data or unavailable observations.
                `Removed ${name}: ${report.containers.length} container(s), ${report.images.length} image(s), ${report.volumes.length} volume(s)` +
                `${report.keptData ? " (run store volume and token kept)" : ""}`;
      emit(report, [
        line,
        ...(removedAll || keptData
          ? teardownRemovedLines(report, runStoreVolume).map((item) => output.text(item))
          : []),
        ...(keptFile === undefined
          ? []
          : [
              output.text(
                `  kept values: ${keptFile} ${keepData ? "kept (--keep-data)" : "removed"}`,
              ),
            ]),
      ]);
      return 0;
    }
    if (
      parsed.target === "local-docker" &&
      parsed.action === "deploy" &&
      dockerMissing !== undefined &&
      dockerMissing()
    ) {
      // No docker binary: say so before entries are listed or anything is bundled or built (walk 3 R10).
      io.onDeploy?.({ refusal: { reason: "docker_missing" } });
      if (!parsed.json) io.print(`Deploying ${name} to local Docker`);
      for (const line of noDockerLines(base, project!.root, {
        watch: parsed.watch === true,
        dockerSetting: process.env.OMEGA_DOCKER_BIN,
        environment: envName,
      }))
        io.printError(output.text(line));
      return 1;
    }
    let prepared: Awaited<ReturnType<typeof withProjectEnv>> | undefined;
    const checkReset =
      parsed.target === "local-docker" &&
      parsed.action === "deploy" &&
      ownField(parsed, "resetSettings") === true &&
      parsed.yes !== true;
    // Without --yes, the deployer checks again under its lock that a --reset-settings deploy drops nothing it did not list.
    // A --reset-settings deploy without --yes prints its agent lines and its first line only once that check passes, so a refusal prints
    // nothing on stdout.
    let announced = false,
      deployingLine = false;
    const announce = () => {
      if (announced) return;
      announced = true;
      if (!parsed.json) {
        for (const line of deployAgentLines(
          project!,
          (message) => io.printError(output.text(message)),
          parsed.target !== "local-docker",
        ))
          io.print(output.text(line));
        if (deployingLine) io.print(`Deploying ${name} to local Docker`);
      }
    };
    const resetCheck = (local: { readonly secrets: Readonly<Record<string, string>> }) =>
      checkReset
        ? {
            beforeResetSettings: async (preview: LocalResetSettingsPreview | undefined) => {
              if (preview !== undefined)
                throw resetSettingsRefusal(
                  preview,
                  await droppedSecretsOf(root, name, Object.keys(local.secrets)),
                  name,
                  args,
                  output,
                );
              announce();
            },
          }
        : {};
    if (parsed.target === "local-docker" && parsed.action === "deploy") {
      prepared = await withProjectEnv(root, name, parsed, io, output);
      // A deploy that leaves out a recorded secret drops it from the new revision: confirmed before anything is listed or started.
      const found = await droppedSecretsOf(root, name, Object.keys(prepared.secrets));
      if (checkReset) {
        // --reset-settings without --yes: the settings it would drop are listed and nothing is deployed (exit 2).
        const preview = await previewLocalResetSettings({
          projectRoot: root,
          name,
          env: prepared.parsed.env,
          secrets: prepared.secrets,
          ...(ownField(parsed, "memorySize") === undefined ? {} : { memory: parsed.memorySize! }),
          ...(ownField(parsed, "cpuLimit") === undefined ? {} : { cpus: parsed.cpuLimit! }),
        });
        if (preview !== undefined) throw resetSettingsRefusal(preview, found, name, args, output);
      }
      if (found !== undefined) {
        const kept = new Set(prepared.kept);
        const omit =
          parsed.yes === true
            ? kept
            : await omittableKeptSecrets(parsed, io, output).catch(() => kept);
        const declined = await confirmDroppedSecrets(
          found,
          name,
          parsed.yes === true,
          terminal,
          { printError: (line) => io.printError(output.text(line)) },
          withoutSecretFlags(args, omit),
          (word) => output.text(word) === word,
        );
        if (declined !== undefined) return declined;
        dropped = found;
      }
    }
    if (!checkReset) announce();
    if (parsed.target === "local-docker") {
      if (parsed.watch) {
        const controller = new AbortController(),
          stopWatching = () => controller.abort();
        process.on("SIGINT", stopWatching);
        process.on("SIGTERM", stopWatching);
        let firstDeploy = true;
        let watchLeftOut: ReadonlyMap<string, string> | undefined;
        try {
          return await watchLocalDeploy({
            projectDir: project!.root,
            signal: controller.signal,
            io: {
              print: (line) => io.print(output.text(line)),
              printError: (line) => io.printError(output.text(line)),
            },
            deploy: async () => {
              try {
                const local = prepared ?? (await withProjectEnv(root, name, parsed, io, output));
                prepared = undefined;
                watchLeftOut = local.leftOut;
                showProjectEnv(local, io, output);
                const deployed = await deployLocalDocker({
                  ...localDockerOptions(local.parsed, {
                    projectPath: root,
                    ...selection,
                    secrets: local.secrets,
                    log,
                  }),
                  keepSecretValues: true,
                  ...resetCheck(local),
                  ...(local.kept.length === 0 ? {} : { keptSecretNames: local.kept }),
                  onPhase: (phase) => io.onDeploy?.({ phase }),
                });
                announce();
                io.onDeploy?.({ url: deployed.url });
                if (firstDeploy)
                  emit(
                    deployed,
                    (project!.source === "init" && deployed.previousRevision === null
                      ? localShortLines(deployed, parsed, root, project!.entries, [
                          ...deployDockerSandboxShortLines(project!),
                          ...describedAgentLines(deployed.entries),
                        ])
                      : [
                          ...localLines(deployed, watchLeftOut),
                          ...deployDockerSandboxShortLines(project!),
                          ...describedAgentLines(deployed.entries),
                          ...localNextStepLines(deployed, parsed, root, project!.entries),
                        ]
                    ).map((line) => output.text(line)),
                  );
                firstDeploy = false;
                return { ok: true, url: deployed.url, revision: deployed.revision };
              } catch (error) {
                if (error instanceof ResetSettingsConfirmationRequired) {
                  io.printError(output.text(error.message));
                  return { ok: false, confirmationRequired: true };
                }
                // Keep multiline container diagnostics out of the watch result's one-line summary.
                if (
                  error instanceof LocalDeployError &&
                  error.logs !== undefined &&
                  error.logs.trim() !== ""
                )
                  io.printError(output.text(`Container output:\n${error.logs.trim()}`));
                if (dropped !== undefined && !droppedShown)
                  for (const line of droppedSecretsFooter(dropped))
                    io.printError(output.text(line));
                return {
                  ok: false,
                  message: output.text(
                    error instanceof Error ? error.message : "Local Docker deployment failed.",
                  ),
                };
              }
            },
          });
        } finally {
          process.off("SIGINT", stopWatching);
          process.off("SIGTERM", stopWatching);
        }
      }
      const local = prepared!,
        secrets = local.secrets;
      showProjectEnv(local, io, output);
      retryingLocalDeploy = parsed;
      scope = retryScope(parsed);
      passedSecrets = parsed.secrets.filter((key) => !local.kept.includes(key));
      releaseRoot = project!.root; // names given with --secret; an --env-file name is no --secret
      localDockerDeploy = true;
      deployingLine = true;
      if (!parsed.json && !checkReset) io.print(`Deploying ${name} to local Docker`);
      // The revisions whose image this deploy removes are named once, after the summary (read from the record before and after it): the
      // deployer's own progress line saying it is held back, and printed after all only when the record cannot tell.
      const imagesBefore = parsed.json ? undefined : removedImageRevisions(project!.root, name);
      const releaseBefore = savedReleaseBefore(project!.root, name);
      const failedImagesBefore = parsed.json
        ? undefined
        : removedImageRevisions(project!.root, name, true);
      const rollbackUndo = parsed.json ? undefined : latestRollbackUndo(project!.root, name); // a printed rollback To undo this deploy may break
      let heldBack: string | undefined;
      const progress = (line: string) => {
        if (imagesBefore !== undefined && REMOVED_IMAGES_PROGRESS.test(line)) heldBack = line;
        else if (releaseBefore === undefined || !CLEARED_RELEASE_PROGRESS.test(line)) log(line);
      };
      const deployed = await deployLocalDocker({
        ...localDockerOptions(local.parsed, {
          projectPath: project!.root,
          ...selection,
          secrets,
          ...(local.parsed.json ? {} : { log: progress }),
        }),
        keepSecretValues: true,
        ...resetCheck(local),
        ...(local.kept.length === 0 ? {} : { keptSecretNames: local.kept }),
        onPhase: (phase) => io.onDeploy?.({ phase }),
      });
      announce();
      io.onDeploy?.({ url: deployed.url });
      const removedImages = parsed.json
        ? undefined
        : removedImagesLine(
            imagesBefore,
            removedImageRevisions(project!.root, name),
            ownField(parsed, "keepImages"),
          );
      const removedFailedImages = parsed.json
        ? undefined
        : removedFailedImagesLine(
            failedImagesBefore,
            removedImageRevisions(project!.root, name, true),
          );
      const undoRemoved = parsed.json
        ? undefined
        : undoTargetRemovedLine(
            rollbackUndo,
            imagesBefore,
            removedImageRevisions(project!.root, name),
          );
      if (removedImages === undefined && heldBack !== undefined) log(heldBack);
      const removedLines = [
        removedImages,
        removedFailedImages,
        undoRemoved,
        parsed.json
          ? undefined
          : savedReleaseLine(local.parsed, releaseBefore, deployed.release !== undefined, (text) =>
              output.text(text),
            ),
      ].flatMap((line) => (line === undefined ? [] : [output.text(line)]));
      // A deploy that replaced a live revision: a short summary (where it serves, what a rollback can serve). The first one: the full block.
      // An omega init project's summaries are short: one Sandbox row at most, and only where its tools can run a command.
      const init = project!.source === "init";
      const sandboxLines = deployDockerSandboxShortLines(project!);
      const forwardedLines = forwardedEnvLines(local.parsed.env, [
        ...Object.keys(local.secrets),
        ...local.kept,
      ]).map((line) => output.text(line));
      const back = cameBackStopped(project!.root, name, parsed, output);
      emit(
        back === undefined ? deployed : { ...deployed, stopped: back.json },
        deployed.previousRevision !== null
          ? [
              ...repeatLines(deployed, project!.root, name, parsed),
              ...forwardedLines,
              ...(back?.lines ?? []),
              ...sandboxLines,
              ...removedLines,
            ]
          : init
            ? localShortLines(deployed, parsed, root, project!.entries, [
                ...forwardedLines,
                ...sandboxLines,
                ...describedAgentLines(deployed.entries).map((line) => output.text(line)),
                ...removedLines,
                ...(back?.lines ?? []),
              ]).map((line) => output.text(line))
            : [
                ...localLines(deployed, local.leftOut),
                ...forwardedLines,
                ...sandboxLines,
                ...describedAgentLines(deployed.entries).map((line) => output.text(line)),
                ...removedLines,
                ...(back?.lines ?? []),
                ...localNextStepLines(deployed, parsed, root, project!.entries),
              ],
      );
      return 0;
    }
    await deployControlPlaneCommand(
      parsed,
      project!.root,
      name,
      parsed.timeoutSeconds ?? CONTROL_PLANE_TIMEOUT_S,
      io,
      output,
    );
    return 0;
  } catch (error) {
    emitDeployRefusal(io, error);
    if (error instanceof ResetSettingsConfirmationRequired) {
      io.printError(output.text(error.message));
      return 2;
    }
    let confirmArgs = args;
    if (error instanceof DeployConfirmationRequired && confirmingLocalChange !== undefined) {
      try {
        secretValues(confirmingLocalChange, io.env, output, true);
      } catch {
        /* The change validates its inputs after confirmation. */
      }
      confirmArgs = await omittableKeptSecrets(confirmingLocalChange, io, output).then(
        (names) => withoutSecretFlags(args, names),
        () => args,
      );
    }
    if (
      error instanceof ReleaseCommandFailed &&
      retryingLocalDeploy !== undefined &&
      passedSecrets.length > 0
    ) {
      const omit = await omittableKeptSecrets(retryingLocalDeploy, io, output).catch(
        () => new Set<string>(),
      );
      passedSecrets = passedSecrets.filter((key) => !omit.has(key));
    }
    io.printError(
      output.text(
        takePlatformFailure(output) ??
          withConfirmCommand(
            failureMessage(error, scope, String(error)),
            confirmArgs,
            (word) => output.text(word) === word,
          ),
      ),
    );
    for (const line of releaseFailureLines(error, {
      secrets: passedSecrets,
      scope,
      output,
      dropped,
      processEnv: io.env,
      previousRun: releaseRoot === undefined ? undefined : previousReleaseRun(error, releaseRoot),
    }))
      io.printError(output.text(line));
    if (dropped !== undefined && !droppedShown)
      for (const line of droppedSecretsFooter(dropped)) io.printError(output.text(line));
    if (localDockerDeploy && dockerNotFound(error))
      io.printError(output.text(LOCAL_WITHOUT_DOCKER_HINT));
    const tokenNote = controlPlaneFailureNote(error);
    if (tokenNote !== undefined) io.printError(output.text(tokenNote));
    const sentKeysNote = controlPlaneSentKeysNote(error);
    if (sentKeysNote !== undefined) io.printError(output.text(sentKeysNote));
    if (error instanceof LocalDeployError && error.logs !== undefined && error.logs.trim() !== "")
      io.printError(output.text(`Container output:\n${error.logs.trim()}`));
    if (error instanceof ControlPlaneError && error.deployment?.url)
      io.printError(output.text(`Deployment: ${error.deployment.url}`));
    return error instanceof RegionUsageError ||
      error instanceof PlatformUsageError ||
      error instanceof LogFilterUsageError ||
      error instanceof ProfileTokenFileError ||
      error instanceof DeployConfirmationRequired ||
      error instanceof DeployBuildOverrideUsageError ||
      error instanceof DeployRunStoreUsageError ||
      error instanceof DeployResetSettingsUsageError ||
      error instanceof DeployKeepImagesUsageError ||
      error instanceof DeployScaleUsageError ||
      error instanceof DeploySbomUsageError ||
      error instanceof DeployEventsUsageError ||
      error instanceof DeployRunHistoryUsageError ||
      error instanceof DeployEnvPullUsageError ||
      error instanceof LocalSecretInputRefused ||
      error instanceof LocalDeploySecretsRefused ||
      error instanceof DeployReleaseUsageError ||
      error instanceof ReleaseCommandUnproven ||
      error instanceof LiveRevisionUnproven ||
      error instanceof DeployNoEffectFlagError
      ? 2
      : 1;
  }
}

/** What `omega deploy --local-docker` asks the deployer for: the parsed flags, --timeout included. */
/** What a local teardown will delete, one line each: the same lines the prompt shows and a refusal for lack of --yes shows. */
function teardownPreviewLines(
  name: string,
  preview: Awaited<ReturnType<typeof previewTeardownLocalDocker>>,
  kept?: { file: string; names: readonly string[] },
): string[] {
  // Named by short id, as the removal line names them: an untagged image is an earlier build whose tag a rebuild took.
  const ids = (
    Object.hasOwn(preview, "untaggedImageIds") && Array.isArray(preview.untaggedImageIds)
      ? preview.untaggedImageIds
      : []
  ).map((id) =>
    String(id)
      .replace(/^sha256:/u, "")
      .slice(0, 12),
  );
  const what =
    ids.length === 0
      ? ""
      : ` (${ids.join(", ")}${ids.length === 1 ? ", left by a rebuilt tag" : "; left by rebuilt tags"})`;
  const untagged =
    preview.untaggedImages > 0
      ? `${preview.untaggedImages} untagged image${preview.untaggedImages === 1 ? "" : "s"}${what}`
      : "";
  const images = `${preview.images.join(", ")}${preview.images.length > 0 && untagged !== "" ? " and " : ""}${untagged}`;
  const otherVolumes = preview.volumes.filter((volume) => volume !== preview.runStoreVolume);
  return [
    `Teardown will permanently delete ${name}:`,
    `  containers: ${preview.containers.length === 0 ? "none found" : preview.containers.join(", ")}`,
    `  images: ${images === "" ? "none found" : images}`,
    `  run store: volume ${preview.runStoreVolume} (stored runs)`,
    ...(otherVolumes.length === 0
      ? []
      : [`  other volume${otherVolumes.length === 1 ? "" : "s"}: ${otherVolumes.join(", ")}`]),
    `  access token: ${preview.tokenFile ?? "none found"}`,
    ...(kept === undefined ? [] : [`  kept values: ${kept.file} (${kept.names.join(", ")})`]),
    `  network${preview.networks.length > 1 ? "s" : ""}: ${preview.networks.length === 0 ? "none found" : preview.networks.join(", ")}`,
  ];
}

/**
 * Under a local teardown's headline: what the report says it removed, and what --keep-data kept. Never a resource it does not name.
 * Containers are named five at most; every image tag is named (with the number of tags), then the untagged images by short id (with their number).
 */
export function teardownRemovedLines(report: TeardownReport, runStoreVolume: string): string[] {
  const kept = "kept (--keep-data)";
  const named = (items: readonly string[]) =>
    `${items.length} removed (${items.slice(0, 5).join(", ")}${items.length > 5 ? ` and ${items.length - 5} more` : ""})`;
  const untagged = report.untaggedImages.map((id) => id.replace(/^sha256:/, "").slice(0, 12));
  const tags =
    report.images.length === 0
      ? ""
      : `${report.images.length} tag${report.images.length === 1 ? "" : "s"} removed (${report.images.join(", ")})`;
  const untaggedText =
    untagged.length === 0 ? "" : `${untagged.length} untagged removed (${untagged.join(", ")})`;
  const images =
    tags !== "" && untaggedText !== "" ? `${tags}; ${untaggedText}` : tags || untaggedText;
  const others = report.volumes.filter((volume) => volume !== runStoreVolume);
  return [
    `  containers: ${report.containers.length === 0 ? "none found" : named(report.containers)}`,
    `  images: ${images !== "" ? images : report.keptData ? kept : "none found"}`,
    `  run store: ${report.keptData ? kept : report.volumes.includes(runStoreVolume) ? `volume ${runStoreVolume} removed` : "none found"}`,
    ...(others.length === 0
      ? []
      : [`  other volume${others.length === 1 ? "" : "s"}: ${others.join(", ")} removed`]),
    `  network${report.networks.length > 1 ? "s" : ""}: ${report.networks.length === 0 ? "none found" : `${report.networks.join(", ")} removed`}`,
    `  token file: ${report.tokenFile !== null ? `${report.tokenFile} removed` : report.keptData ? kept : "none found"}`,
  ];
}

export function localDockerOptions(
  parsed: DeployArgs,
  resolved: Pick<
    LocalDockerDeployOptions,
    "projectPath" | "name" | "deploymentEnvironment" | "secrets" | "log"
  >,
): LocalDockerDeployOptions {
  return {
    ...resolved,
    prefix: parsed.prefix,
    env: parsed.env,
    studio: parsed.studio,
    runtimeImage: parsed.runtimeImage,
    rebuildRuntime: parsed.rebuildRuntime,
    healthTimeoutMs: (parsed.timeoutSeconds ?? LOCAL_HEALTH_TIMEOUT_S) * 1000,
    ...(parsed.port === undefined ? {} : { port: parsed.port }),
    ...(parsed.baseImage === undefined ? {} : { baseImage: parsed.baseImage }),
    ...(ownField(parsed, "buildOverrides") === undefined
      ? {}
      : { buildOverrides: ownField(parsed, "buildOverrides")! }),
    ...(ownField(parsed, "drainTimeoutSeconds") === undefined
      ? {}
      : { drainTimeoutS: parsed.drainTimeoutSeconds! }),
    ...(ownField(parsed, "runStore") === undefined ? {} : { runStore: { kind: parsed.runStore! } }),
    ...(ownField(parsed, "keepImages") === undefined ? {} : { keepImages: parsed.keepImages! }),
    ...(ownField(parsed, "memorySize") === undefined ? {} : { memory: parsed.memorySize! }),
    ...(ownField(parsed, "cpuLimit") === undefined ? {} : { cpus: parsed.cpuLimit! }),
    ...(ownField(parsed, "resetSettings") === true ? { resetSettings: true } : {}),
    ...releaseOptions(parsed),
    ...(ownField(parsed, "managed") === true
      ? {
          managedRevision: {
            expectedAdmissionGeneration: committedAdmissionGeneration(
              parsed,
              resolved.projectPath,
              resolved.name,
            ),
            frontCutover: true,
          },
        }
      : {}),
  };
}

/**
 * --managed: the admission generation the deployment's record last committed, 0 for a deployment with no revisions yet.
 * A record without its managed generation (deployed without --managed, or torn down with --keep-data) is adopted at 0; refused before
 * Docker runs where the deployer cannot recover: a stopped one, or one with a cutover that never settled. A same-port managed redeploy
 * goes behind the deployment's front (frontCutover): the old revision keeps serving until the new one is active and healthy.
 */
function committedAdmissionGeneration(
  parsed: DeployArgs,
  projectRoot: string,
  name: string | undefined,
): number {
  const record = name === undefined ? undefined : readLocalRecord(projectRoot, name);
  if (record === undefined) return 0;
  const revisions = ownField(record, "revisions") ?? [];
  if (!Array.isArray(revisions))
    throw new Error("Invalid revisions in the local deployment record.");
  const managed = ownField(record, "managed");
  const hasManaged = managed !== undefined && managed !== null && typeof managed === "object";
  if (!hasManaged) {
    const stopped = ownField(record, "stopped");
    if (stopped !== undefined && stopped !== null)
      throw new Error(
        "--managed cannot redeploy a stopped deployment that was not managed; resume it first, then deploy it with --unmanaged or tear it down.",
      );
    // A first managed deploy that died before its receipt: the deployer's own recovery reads the pending generation.
    const pending = ownField(record, "pendingBootstrap");
    if (pending !== undefined && pending !== null && typeof pending === "object") {
      const pendingGeneration = ownField(pending, "expectedAdmissionGeneration");
      if (
        typeof pendingGeneration !== "number" ||
        !Number.isSafeInteger(pendingGeneration) ||
        pendingGeneration < 0
      )
        throw new Error("Invalid admission generation in the local deployment record.");
      return pendingGeneration;
    }
    // Kept by the record across a plain deploy or a keep-data teardown; the booting runtime checks it against the volume.
    const admission = ownField(record, "admission");
    if (admission !== undefined && admission !== null && typeof admission === "object") {
      const kept = ownField(admission, "generation");
      if (typeof kept !== "number" || !Number.isSafeInteger(kept) || kept < 0)
        throw new Error("Invalid admission generation in the local deployment record.");
      return kept;
    }
    if (ownField(record, "pendingCutover") !== undefined)
      throw new Error(
        "--managed starts a new deployment or redeploys a managed one; this deployment has a cutover that never settled. Resume or tear it down first.",
      );
    // Never managed (deployed without --managed, or torn down with --keep-data): its run store holds no admission row, so it starts at
    // generation 0. A wrong guess cannot commit: the booting runtime commits only when the volume's floor equals the generation it is given.
    return 0;
  }
  const receipt = ownField(managed, "receipt");
  const generation =
    receipt !== undefined && receipt !== null && typeof receipt === "object"
      ? ownField(receipt, "committedAdmissionGeneration")
      : undefined;
  if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0)
    throw new Error("Invalid admission generation in the local deployment record.");
  return generation;
}

/**
 * The entry the Next steps call line names: the project's first agent entry the deployment serves ready (an `omega init` project's
 * default entry can be its workflow, which pauses at its approval, so the line names the agent). None when the project has no agent
 * entry, or the deployment does not serve one ready: the summary then prints no call line.
 */
export function callLineEntry(
  projectEntries: readonly { readonly id: string; readonly kind: string }[] | undefined,
  served: LocalDeployment["entries"],
): { entry: string } | undefined {
  const ready = new Set(
    served.filter((entry) => entry.status === "ready").map((entry) => entry.id),
  );
  const agent = (projectEntries ?? []).find(
    (entry) => entry.kind === "agent" && ready.has(entry.id),
  );
  return agent === undefined ? undefined : { entry: agent.id };
}

function localNextStepLines(
  deployed: Pick<LocalDeployment, "name" | "url" | "tokenFile" | "entries">,
  parsed: DeployArgs,
  projectRoot: string,
  projectEntries?: readonly { readonly id: string; readonly kind: string }[],
): string[] {
  const lines = nextStepLines(
    deployed,
    retryScope(parsed),
    callLineEntry(projectEntries, deployed.entries),
  );
  if (ownField(parsed, "envName") === undefined) return lines;
  return [
    ...lines.slice(0, -2),
    ...["logs", "teardown"].map(
      (verb) => `    ${localReadCommand([verb], parsed, projectRoot, deployed.name)}`,
    ),
  ];
}

/** Where the short summary sends a deployer for the rows it leaves out (health, token file, Studio, container, bundle). */
export const LOCAL_SUMMARY_DOCS = `${DEPLOY_REFERENCE_PAGE}#the-local-docker-summary`;

/**
 * The summary of an `omega init` project's first local deploy, short: what is live (name, revision, URL, and any entry not ready),
 * then `extra` (a Sandbox row, described agents, removed images), then the one line that calls the agent, three next commands (the
 * run list, logs, teardown) and the docs page for the rest. Without an agent entry served ready there is no call line, and the health
 * check is the first next command. --json prints every field.
 */
function localShortLines(
  deployed: Pick<
    LocalDeployment,
    "name" | "revision" | "previousRevision" | "url" | "tokenFile" | "entries"
  >,
  parsed: DeployArgs,
  projectRoot: string,
  projectEntries: readonly { readonly id: string; readonly kind: string }[] | undefined,
  extra: readonly string[],
): string[] {
  const notReady = deployed.entries.filter((entry) => entry.status !== "ready");
  const full = localNextStepLines(deployed, parsed, projectRoot, projectEntries);
  const call = full.find((line) => line.startsWith("    omega runs create "));
  const [logs, teardown] = full.slice(-2) as [string, string];
  return [
    `Deployed ${deployed.name} revision ${deployed.revision} to local Docker`,
    `  URL             ${deployed.url}`,
    ...(notReady.length === 0
      ? []
      : [`  Entries         ${notReady.map((entry) => `${entry.id} ${entry.status}`).join(", ")}`]),
    ...extra,
    ...(call === undefined
      ? ["  Next steps", full[1]!]
      : ["  Call it", call, "  Next steps", runsListLine(deployed)]),
    logs,
    teardown,
    `  Details: ${localSummaryDocs()}`,
  ];
}

async function localEnvironmentStatus(projectRoot: string, base: string) {
  return Promise.all(
    localDockerEnvironmentRecords(projectRoot, base).map(async (record) => {
      const status = await localDockerStatus({ projectRoot, name: record.name });
      const runtimeStop = status === undefined ? undefined : ownField(status, "runtimeStop");
      const stopped =
        localStoppedAt(
          stopField(status?.record ?? record, "stopped") ??
            (runtimeStop?.readable ? runtimeStop.stop : undefined),
        ) !== undefined;
      const revision = status === undefined ? record.current : status.record.current;
      const latest = (status?.record ?? record).revisions.at(-1);
      const front = status === undefined ? undefined : ownField(status, "front");
      const state = stopped
        ? "stopped"
        : status === undefined || runtimeStop?.readable === false
          ? "unknown"
          : status.state === "running" &&
              status.health?.status === 200 &&
              (front === undefined ||
                (front.state === "running" && front.targetRevision === revision))
            ? "live"
            : (revision === null && latest?.status === "failed") ||
                status.state === "dead" ||
                status.state === "exited" ||
                (status.health != null && status.health.status !== 200)
              ? "failed"
              : "unknown";
      return {
        environment: record.environment!,
        name: record.name,
        revision,
        state,
        url: status?.url ?? `http://127.0.0.1:${record.port}`,
      };
    }),
  );
}

function localLines(
  deployed: Omit<
    LocalDeployment,
    "bundle" | "sbom" | "dependencies" | "runtimeImage" | "runtimeBuilt"
  > & { readonly bundle?: LocalDeployment["bundle"] },
  leftOut?: ReadonlyMap<string, string>,
): string[] {
  return [
    `Deployed ${deployed.name} revision ${deployed.revision} to local Docker${deployed.previousRevision === null ? "" : ` (replaced revision ${deployed.previousRevision})`}`,
    `  URL             ${deployed.url}`,
    `  Health          ${deployed.url}/health`,
    `  Token file      ${path.resolve(deployed.tokenFile)} (send its contents as Authorization: Bearer)`,
    ...(deployed.studioUrl === null ? [] : [`  Open in Studio  ${deployed.studioUrl}`]),
    `  Container       ${deployed.container} (image ${deployed.image}, runs kept in volume ${deployed.volume})`,
    `  Entries         ${deployed.entries.map((entry) => `${entry.id} ${entry.status}`).join(", ") || "(could not list them)"}`,
    ...(deployed.bundle === undefined
      ? []
      : [
          `  Bundle          ${deployed.bundle.files} files, sha256 ${deployed.bundle.sha256.slice(0, 12)}`,
          ...excludedLines(deployed.bundle.excluded, leftOut),
        ]),
  ];
}

/** A deploy that replaced a live revision: its headline, URL and the revisions a rollback can serve now (`rollbackTargets`, the list the
 * rollback refusal's "Valid rollback targets" names), or "none" when no other revision keeps its image. Without a readable record the
 * targets row is left out. */
function repeatLines(
  deployed: Pick<LocalDeployment, "name" | "revision" | "previousRevision" | "url" | "entries">,
  projectRoot: string,
  name: string,
  parsed: DeployArgs,
): string[] {
  let targets: readonly number[] | undefined;
  try {
    const record = readLocalRecord(projectRoot, name);
    targets = record === undefined ? undefined : rollbackTargets(record);
  } catch {
    targets = undefined;
  }
  // An entry that is not ready is told: the full block's Entries row is not printed here.
  const notReady = deployed.entries.filter((entry) => entry.status !== "ready");
  return [
    `Deployed ${deployed.name} revision ${deployed.revision} to local Docker (replaced revision ${String(deployed.previousRevision)})`,
    ...labelledBlock([
      ["URL", deployed.url],
      ...(notReady.length === 0
        ? []
        : [
            ["Entries", notReady.map((entry) => `${entry.id} ${entry.status}`).join(", ")] as const,
          ]),
      ...(targets === undefined
        ? []
        : [
            [
              "Rollback targets",
              targets.length === 0 ? "none" : targets.map((n) => `r${n}`).join(", "),
            ] as const,
          ]),
    ]),
    ...(ownField(parsed, "envName") === undefined || targets?.[0] === undefined
      ? []
      : [
          `  To roll back: ${localCommand(["rollback", String(targets[0])], parsed, projectRoot, name)}`,
        ]),
  ];
}

/**
 * 1d: a redeploy keeps the record's stop, so the new revision comes up stopped. The deploy says so: who stopped it, when and why
 * (describedStop, masked and capped), that new runs are refused, and the start that clears it, with --yes when start asks for it (an
 * emergency stop, or a stop another actor made). The same in --json as `stopped`. Undefined when the record holds no stop or cannot be read.
 */
function cameBackStopped(
  projectRoot: string,
  name: string,
  parsed: DeployArgs,
  output: DeployOutputRedactor,
): { readonly lines: string[]; readonly json: Record<string, unknown> } | undefined {
  let stopped: unknown;
  try {
    stopped = readLocalRecord(projectRoot, name)?.stopped;
  } catch {
    return undefined;
  }
  const stop = describedStop(stopped, output);
  if (stop === undefined) return undefined;
  const yes = startNeedsYes(stop),
    start = `${localReadCommand(["start"], parsed, projectRoot, name)}${yes ? " --yes" : ""}`;
  const why = stop.emergency
    ? "that was an emergency stop"
    : "another actor than omega deploy made that stop";
  const field = (key: string) => {
    const value = stopField(stopped, key);
    return typeof value === "string" ? output.text(value) : null;
  };
  return {
    lines: [
      output.text(`It came back stopped: ${stop.description}. New runs are refused.`),
      output.text(`Start it with: ${start}${yes ? ` (it asks for --yes: ${why})` : ""}`),
    ],
    json: {
      at: field("at"),
      by: field("by"),
      actorDisplayName: stop.who,
      reason: field("reason"),
      emergency: stop.emergency,
      start,
    },
  };
}

/** The bundle's left-out files; `reasons` overrides one file's words (a .env sent by --env-file, or one not sent). */
export function excludedLines(
  excluded: ReadonlyArray<{ readonly path: string; readonly reason: string }>,
  reasons?: ReadonlyMap<string, string>,
): string[] {
  return excluded.length === 0
    ? []
    : [
        `  Left out        ${excluded.map((item) => `${item.path} (${reasons?.get(item.path) ?? leftOutReason(item)})`).join(", ")}`,
      ];
}

/** How to write an env file, at the end of a refused line (dotenv walk 4 step 8). */
const ENV_LINE_FIX =
  "Fix: write one NAME=value per line, for example LOG_LEVEL=debug; blank lines and lines starting with # are skipped.";

/** A path inside the working directory by its relative spelling, as the user typed it; any other path as it is. */
function shownPath(file: string): string {
  if (!path.isAbsolute(file)) return file;
  const relative = path.relative(process.cwd(), file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
    ? relative
    : file;
}

/** --secret values from this shell and --env-file values: both are secret values (recorded by name only), so they reach
 * docker's environment, never its arguments, and each is remembered so no printed line carries it. */
function secretValues(
  parsed: DeployArgs,
  env: NodeJS.ProcessEnv,
  output: Pick<DeployOutputRedactor, "remember">,
  deferMissing = false,
): Record<string, string> {
  const values: Record<string, string> = {};
  if (parsed.envFile !== undefined)
    Object.assign(values, parseEnvFile(readFileSync(parsed.envFile, "utf8"), parsed.envFile));
  for (const name of parsed.secrets) {
    const value = Object.hasOwn(env, name) ? env[name] : undefined;
    if (value === undefined) {
      if (deferMissing) continue;
      throw new LocalSecretInputRefused(name);
    }
    values[name] = value;
    // Remembered as it is read (round 9 review): a later --secret that is not set throws, and a caller that goes on to print
    // (the env set confirmation) must still mask the values read before it.
    output.remember(value);
  }
  for (const value of Object.values(values)) output.remember(value);
  return values;
}

function isSingleLineClosedDoubleQuote(value: string): boolean {
  if (value.length < 2 || !value.startsWith('"')) return false;
  let escaped = false;
  for (let i = 1; i < value.length; i += 1) {
    const ch = value[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') return i === value.length - 1;
  }
  return false;
}

function hasAnyUnescapedDoubleQuote(text: string, startIndex: number): boolean {
  let escaped = false;
  for (let i = startIndex; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') return true;
  }
  return false;
}

function endsWithUnescapedDoubleQuote(text: string): boolean {
  if (!text.endsWith('"')) return false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') return i === text.length - 1;
  }
  return false;
}

export function parseEnvFile(text: string, file = "the env file"): Record<string, string> {
  const values: Record<string, string> = {};
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = raw.trimStart().match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (match === null)
      throw new Error(
        `${shownPath(file)}: line ${index + 1} is not NAME=value (its text is not shown). ${ENV_LINE_FIX}`,
      ); // a bare value may be a secret
    const key = match[1]!;
    const rhs = match[2]!;
    const rhsTrimmed = rhs.trimEnd();
    if (rhsTrimmed.startsWith('"')) {
      if (isSingleLineClosedDoubleQuote(rhsTrimmed)) {
        values[key] = unquoteEnvValue(rhsTrimmed);
      } else if (!hasAnyUnescapedDoubleQuote(rhsTrimmed, 1)) {
        const startLine = index + 1;
        const parts: string[] = [rhs];
        let closed = false;
        while (index + 1 < lines.length) {
          index += 1;
          const nextRaw = lines[index]!;
          const nextTrimmed = nextRaw.trimEnd();
          if (endsWithUnescapedDoubleQuote(nextTrimmed)) {
            parts.push(nextTrimmed);
            closed = true;
            break;
          }
          parts.push(nextRaw);
        }
        if (!closed) {
          throw new Error(
            `${shownPath(file)}: line ${startLine} has an unterminated double-quoted value (its text is not shown). ${ENV_LINE_FIX}`,
          );
        }
        values[key] = unquoteEnvValue(parts.join("\n"));
      } else {
        values[key] = unquoteEnvValue(rhsTrimmed);
      }
      continue;
    }
    values[key] = unquoteEnvValue(rhsTrimmed);
  }
  return values;
}

function addEnv(env: Record<string, string>, value: string): void {
  const at = value.indexOf("=");
  // The argument may hold a value: refuse without repeating it.
  if (at <= 0)
    throw new Error("--env takes NAME=value; an argument is not NAME=value (not repeated).");
  env[envName(value.slice(0, at))] = value.slice(at + 1);
}

function envName(value: string): string {
  const problem = deployEnvNameProblem(value);
  if (problem !== undefined) throw new Error(problem);
  return value;
}

function port(value: string): number {
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(number) || number < 1 || number > 65535)
    throw new Error(`--port must be an integer from 1 to 65535, got ${JSON.stringify(value)}`);
  return number;
}

function drainSeconds(value: string): number {
  const number = /^\d{1,4}$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(number) || number < 1 || number > 3600)
    throw new Error(
      `--drain-timeout must be a whole number of seconds from 1 to 3600, got ${JSON.stringify(value)}`,
    );
  return number;
}

/** --reset-settings anywhere but a plain omega deploy --local-docker is a usage error (exit 2). */
export class DeployResetSettingsUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeployResetSettingsUsageError";
  }
}

const KEEP_IMAGES_SCOPE =
  "--keep-images is for omega deploy --local-docker (a deploy that builds the project); remove it here.";

class DeployKeepImagesUsageError extends Error {}

function keepImagesOutOfScope(args: readonly string[]): boolean {
  const flags = args.map((arg) => arg.split("=", 1)[0]);
  return (
    flags.includes("--keep-images") &&
    (!args[0]?.startsWith("-") ||
      !args.includes("--local-docker") ||
      [
        "--image-uri",
        "--target",
        "--control-plane",
        "--region",
        "--platform",
        "--profile-only",
      ].some((flag) => flags.includes(flag)))
  );
}

function keepImagesValue(value: string): number {
  const count = regExpTest(/^\d+$/u, value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(count) || count < 2 || count > 100) {
    throw new DeployKeepImagesUsageError(
      `--keep-images must be a whole number from 2 to 100, got ${JSON.stringify(value)}`,
    );
  }
  return count;
}

/** A --run-store problem is a usage error (exit 2). */
export class DeployRunStoreUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DeployRunStoreUsageError";
  }
}

function runStoreKind(value: string): "sqlite" | "postgres" {
  if (value !== "sqlite" && value !== "postgres")
    throw new DeployRunStoreUsageError(
      `--run-store must be sqlite or postgres, got ${JSON.stringify(cutForDisplay(value, 40, "…"))}.`,
    );
  return value;
}

/** `--memory <size>` / `--cpus <n>`, or `none` (a scale clears that limit); the last one given wins. */
function limitValue(draft: Draft, limit: "memory" | "cpus", value: string): void {
  const field = limit === "memory" ? "memorySize" : "cpuLimit",
    others = (draft.clearLimits ?? []).filter((item) => item !== limit);
  if (value === "none") {
    delete draft[field];
    draft.clearLimits = [...others, limit];
    return;
  }
  if (limit === "memory") draft.memorySize = memorySize(value);
  else draft.cpuLimit = cpuLimit(value);
  if (others.length > 0) draft.clearLimits = others;
  else delete draft.clearLimits;
}

function memorySize(value: string): string {
  if (!/^[1-9][0-9]{0,11}[bkmg]$/i.test(value))
    throw new Error(
      `--memory must be a whole number with b, k, m or g, such as 512m or 2g, got ${JSON.stringify(cutForDisplay(value, 40, "…"))}.`,
    );
  return value;
}

function cpuLimit(value: string): number {
  const number = /^[0-9]+(\.[0-9]+)?$/.test(value) ? Number(value) : Number.NaN;
  if (
    !Number.isFinite(number) ||
    number <= 0 ||
    number > 1000 ||
    !/^[0-9]+(\.[0-9]+)?$/.test(String(number))
  ) {
    throw new Error(
      `--cpus must be a decimal above 0 and at most 1000, such as 0.5 or 2, got ${JSON.stringify(cutForDisplay(value, 40, "…"))}.`,
    );
  }
  return number;
}

function seconds(value: string): number {
  const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isInteger(number) || number < 1)
    throw new Error(`--timeout takes whole seconds, got ${JSON.stringify(value)}`);
  return number;
}

/** What the verbs that do not use the platform yet (cron) print for a futureagi.com host (exit 1):
 * the verbs that do. */
export function futureAgiPlatformPointer(host: string): string {
  return [
    `${host} is the Future AGI platform. This command does not run there yet; create, list, status, logs, revisions, rollback and teardown do with --platform, such as:`,
    "  omega deploy --platform --token-file <keys>                    create (<keys>: two lines, see omega deploy --help --all)",
    "  omega deploy list --platform --token-file <keys>               list the workspace's deployments",
    "  omega deploy status --platform --token-file <keys> --name <n>  one deployment's status and health",
    "  OMEGA_PLATFORM_FA_URL names the Future AGI origin (deploys use <origin>/omega/api)",
    "  omega deploy bundle --out agent.tgz                            bundle this project",
  ].join("\n");
}

/** Confirm absence without reading credentials; an unreadable path or a dangling symlink is not absence. */
function fileAbsent(file: string): boolean {
  try {
    lstatSync(file);
    return false;
  } catch (error) {
    return error instanceof Error && ownField(error, "code") === "ENOENT";
  }
}

function localProjectRoot({ projectPath }: DeployArgs): string {
  // Status and teardown match checkDeployProject without requiring a manifest or validating its entries.
  return path.basename(projectPath) === "omega.studio.json"
    ? path.dirname(projectPath)
    : projectPath;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged.
import { maskEchoedSpan } from "./environment-variable-name.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { createDeployOutputRedactor } from "./deploy-connection-output.js";

// Imported last (imports are hoisted)
import { environmentCredential } from "./store-environment.js";

// Imported last (imports are hoisted)
import { missingControlPlaneCredential } from "./deploy-legacy-token.js";

/**
 * Writes the bundle to --out, creating its folder first as mkdir -p does. A folder that cannot be made, or a file
 * that cannot be written, is reported in words that name --out, never as a bare ENOENT.
 */
function writeBundleOut(out: string, archive: Buffer, destination: Stats | undefined): void {
  const folder = path.dirname(out);
  try {
    mkdirSync(folder, { recursive: true });
  } catch (error) {
    throw new Error(
      `--out ${out}: could not create its folder ${folder} (${fsProblem(error)}). Create the folder, or choose another --out.`,
    );
  }
  try {
    writeDeployOutput(out, archive, destination);
  } catch (error) {
    throw new Error(
      `--out ${out}: could not write the bundle there (${fsProblem(error)}). Choose another --out.`,
    );
  }
}

function fsProblem(error: unknown): string {
  const code = typeof error === "object" && error !== null ? ownField(error, "code") : undefined;
  return code === "ENOTDIR" || code === "EEXIST"
    ? "a file is in the way"
    : code === "EACCES" || code === "EPERM"
      ? "permission denied"
      : code === "EISDIR"
        ? "it is a folder"
        : code === "EROFS"
          ? "read-only file system"
          : typeof code === "string"
            ? code
            : "unknown error";
}

// The remote management verbs (list, logs, revisions, rollback, rotate-token): their arguments, help, checks and
// dispatch. Declared here, below the lines the docs cite, so those line numbers are unchanged.

/** A verb that manages deployments on a control plane through the typed deployments client. */
export type DeployManagementAction =
  | "list"
  | "logs"
  | "revisions"
  | "metrics"
  | "open"
  | "rollback"
  | "rotate-token"
  | "restart"
  | "redeploy"
  | "env"
  | "scale"
  | "sizes"
  | "sbom"
  | "vulnerabilities"
  | "events"
  | "run-history"
  | "stop"
  | "start";

/** The management verbs' own arguments (merged into DeployArgs above). */
export interface DeployArgs {
  /** rollback, redeploy: the revision to serve again; logs: a local container revision or control-plane build revision. */
  readonly revision?: number | undefined;
  /** restart, redeploy, env set/unset, scale: the Idempotency-Key to send (default: a fresh one per invocation; scale: a fresh UUID). */
  readonly idempotencyKey?: string | undefined;
  /** logs --build: start after this numeric log sequence. */
  readonly after?: number | undefined;
  /** logs --runtime: how many earlier lines to start with. */
  readonly tail?: number | undefined;
  /** logs: the build and activation log, or what the serving container prints (default runtime). */
  readonly logSource?: "build" | "runtime" | undefined;
  /** logs: keep reading, and reconnect when the stream drops. */
  readonly follow?: boolean | undefined;
  readonly since?: string | undefined;
  readonly grep?: string | undefined;
  readonly start?: string | undefined;
  readonly end?: string | undefined;
  readonly metrics?: string | undefined;
  /** metrics --local-docker: how many `docker stats` readings to take, one second apart (1..60, default 1). */
  readonly samples?: number | undefined;
  readonly print?: boolean | undefined;
  /** env: the verb and the names unset drops (set's NAME=value arguments go into `env`; --idempotency-key is above). */
  readonly envAction?: DeployEnvAction | undefined;
  readonly envUnset?: readonly string[] | undefined;
  /** scale: the replica range to set, the size class to set, or the scaling history to read (--idempotency-key is above). */
  readonly scaleMin?: number | undefined;
  readonly scaleMax?:
    | number
    | undefined /** scale --local-docker: the container count asked for (only 1 runs). */;
  readonly replicas?: number | undefined;
  readonly size?: DeploymentSizeName | undefined;
  readonly events?: boolean | undefined;
  /** vulnerabilities: the lowest severity shown (the contract's scale: CRITICAL, HIGH, MODERATE, LOW, UNKNOWN). */
  readonly severity?:
    | string
    | undefined /** events: show only the newest <n> audit events of the page. */;
  readonly limit?:
    | number
    | undefined /** events: read this deployment id directly (a deleted deployment is no longer listed by name). */;
  readonly deploymentId?: string | undefined;
}

export function isManagementAction(action: string): action is DeployManagementAction {
  return (
    action === "list" ||
    action === "logs" ||
    action === "revisions" ||
    action === "metrics" ||
    action === "open" ||
    action === "rollback" ||
    action === "rotate-token" ||
    action === "restart" ||
    action === "redeploy" ||
    action === "env" ||
    action === "scale" ||
    action === "sizes" ||
    action === "sbom" ||
    action === "vulnerabilities" ||
    action === "events" ||
    action === "run-history" ||
    action === "stop" ||
    action === "start"
  );
}

/** A management verb's target-specific synopses, as the help and refusals print them. */
function scaleWithEnvironment(usage: string): string {
  return usage.replace(
    "--local-docker [--project <dir>] [--name <name>]",
    "--local-docker [--project <dir>] [--name <name>] [--env-name <env>]",
  );
}

export function managementUsage(action: DeployManagementAction): string {
  const target = "--control-plane <url> --token-file <path>";
  switch (action) {
    case "list":
      return `omega deploy list ${target} [--name <name>] [--json] [--region <name>]\n  omega deploy list --local-docker [--project <dir>] [--host] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--json]`;
    case "logs":
      return `omega deploy logs ${target} --name <name> [--build|--runtime] [--follow] [--json] [--revision <n>] [--after <sequence>] [--tail <n>] [--region <name>] [--since <duration|RFC3339>] [--grep <text>]\n  omega deploy logs --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--tail <n>] [--follow] [--json] [--since <duration|RFC3339>] [--grep <text>]`;
    case "revisions":
      return `omega deploy revisions ${target} --name <name> [--json] [--region <name>]\n  omega deploy revisions --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]`;
    case "open":
      return `omega deploy open ${target} --name <name> [--print] [--json] [--region <name>]\n  omega deploy open --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--print] [--json]`;
    case "metrics":
      return `omega deploy metrics ${target} --name <name> [--start <RFC3339>] [--end <RFC3339>] [--metrics <csv>] [--json] [--region <name>]\n  omega deploy metrics --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--revision <n>] [--metrics <csv>] [--samples <1..60> | --start <RFC3339> [--end <RFC3339>]] [--json]`;
    case "rollback":
      return `omega deploy rollback <revision> ${target} --name <name> --yes [--json] [--region <name>]\n  omega deploy rollback <revision> --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] --yes [--json]`;
    case "stop":
    case "start":
      return `omega deploy ${action} --local-docker [--project <dir>] [--name <name>] [--env-name <env>]${action === "stop" ? " [--emergency] [--reason <text>] --yes" : " [--reason <text>] [--yes]"} [--json]`;
    case "restart":
      return `omega deploy restart ${target} --name <name> --yes [--idempotency-key <key>] [--watch] [--json] [--region <name>]\n  omega deploy restart --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--timeout <seconds>] --yes [--json]`;
    case "redeploy":
      return `omega deploy redeploy ${target} --name <name> [--revision <n>] --yes [--idempotency-key <key>] [--watch] [--json] [--region <name>]\n  omega deploy redeploy --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--revision <n>] [--env-file <file>] [--secret NAME]... [--timeout <seconds>] --yes [--json]`;
    case "env":
      return deployEnvUsage();
    case "scale":
    case "sizes":
      return scaleWithEnvironment(scaleUsage(action));
    case "sbom":
      return `omega deploy sbom ${target} --name <name> [--revision <n>] [--json | --out <new file>] [--region <name>]\n  omega deploy sbom --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--json | --out <new file>]`;
    case "vulnerabilities":
      return `omega deploy vulnerabilities ${target} --name <name> [--revision <n>] [--severity <min>] [--json] [--region <name>]\n  omega deploy vulnerabilities --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--severity <min>] [--json] [--offline | --osv-url <https-url>]`;
    case "events":
      return `omega deploy events ${target} (--name <name> | --id <dep-id>) [--limit <n>] [--json] [--region <name>]`;
    case "run-history":
      return `omega deploy run-history ${target} --name <name> [--limit <n>] [--cursor <cursor>] [--all] [--json] [--region <name>]`;
    default:
      return `omega deploy rotate-token ${target} --name <name> --yes [--project <dir>] [--json] [--region <name>]\n  omega deploy rotate-token --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--prefix <prefix>] [--timeout <seconds>] --yes [--json]`;
  }
}

/** The flags only `omega deploy logs` takes. DEPLOY_FLAGS spreads them in while this module loads: rows only, no reads. */
function managementFlags(): DeployFlag[] {
  return [
    {
      names: ["--print"],
      help: "open: print the Studio URL instead of opening a browser",
      apply: (d) => {
        if (d.action !== "open") throw new Error("--print is for omega deploy open.");
        Object.defineProperty(d, "print", { value: true, enumerable: true, configurable: true });
      },
    },
    ...(["start", "end", "metrics"] as const).map(
      (key): DeployFlag => ({
        names: [`--${key}`],
        value: key === "metrics" ? "<csv>" : "<RFC3339>",
        help:
          key === "metrics"
            ? "metrics: cpu_usage,memory_usage,replica_count,in_flight (default all)"
            : "metrics: window boundary (default last hour; end > start, at most 7 days, hourly points past 24 h; --local-docker: at most 24 h)",
        apply: (d, v) => {
          if (d.action !== "metrics") throw new Error(`--${key} is for omega deploy metrics.`);
          Object.defineProperty(d, key, { value: v, enumerable: true, configurable: true });
        },
      }),
    ),
    {
      names: ["--samples"],
      value: "<1..60>",
      help: "metrics --local-docker: how many docker stats readings to take, one second apart (default 1)",
      apply: (d, v) => {
        if (d.action !== "metrics")
          throw new Error("--samples is for omega deploy metrics --local-docker.");
        const count = regExpTest(/^[0-9]+$/, v) ? Number(v) : Number.NaN;
        if (!Number.isSafeInteger(count) || count < 1 || count > 60)
          throw new Error("--samples must be a whole number from 1 to 60.");
        Object.defineProperty(d, "samples", { value: count, enumerable: true, configurable: true });
      },
    },
    {
      names: ["--build"],
      help: "logs: the build and activation log of the revision the last change (deploy, rollback or rotate-token) acted on, else the newest",
      apply: (d) => {
        chooseLog(d, "--build", "build");
      },
    },
    {
      names: ["--runtime"],
      help: "logs: what the serving container prints (the default)",
      apply: (d) => {
        chooseLog(d, "--runtime", "runtime");
      },
    },
    {
      names: ["--revision"],
      value: "<n>",
      help: "logs, metrics --local-docker: revision, 1..9007199254740991 (local: default current; control plane: requires --build, default last change else newest); redeploy: the revision to serve again (default the live one); rollback: the same as its <revision> argument; sbom, vulnerabilities: the revision to read (default the live one)",
      apply: (d, v) => {
        if (d.action === "rollback") {
          setOwn(d, "rollbackRevisionFlag", v);
          return;
        }
        d.revision =
          d.action === "redeploy" || d.action === "restart"
            ? redeployRevision(d.action, v)
            : scanAction(d)
              ? scanRevision(v)
              : logNumber(d, "--revision", v, 1);
      },
    },
    // One row for three verbs (the lookup takes the first row with a name): each verb keeps its own check and refusal.
    {
      names: ["--idempotency-key"],
      value: "<key>",
      help: "restart, redeploy: the Idempotency-Key to send (default: a fresh one per invocation); repeat a key to retry the same change. env set/unset and scale take it the same way",
      apply: (d, v) => {
        if (d.action === "env") {
          idempotencyKeyArgument(d, v);
          return;
        }
        if (d.action === "scale" || d.action === "sizes") {
          scaleIdempotencyKeyArgument(d, v);
          return;
        }
        if (d.action !== "restart" && d.action !== "redeploy") {
          throw new Error(
            "--idempotency-key is for omega deploy restart and redeploy. --idempotency-key is for omega deploy env set and unset. --idempotency-key is for omega deploy scale.",
          );
        }
        Object.defineProperty(d, "idempotencyKey", {
          value: restartIdempotencyKey(d.action, v),
          enumerable: true,
          configurable: true,
        });
      },
    },
    {
      names: ["--after"],
      value: "<sequence>",
      help: "logs: start after this numeric sequence, not a timestamp, 0..9007199254740991 (requires --build; with --local-docker: a line number of the kept build log)",
      apply: (d, v) => {
        d.after = logNumber(d, "--after", v, 0);
      },
    },
    {
      names: ["--tail"],
      value: "<n>",
      help: "logs: initial earlier lines, 0..100000 locally, 0..9007199254740991 on a control plane (runtime only; default: target's)",
      apply: (d, v) => {
        d.tail = logNumber(d, "--tail", v, 0);
      },
    },
    {
      names: ["--since"],
      value: "<duration|RFC3339>",
      help: "logs (control plane and local Docker): keep lines at or after a duration ago (30s, 5m, 2h, 1d) or an RFC3339 time; undated lines remain",
      apply: (d, v) => {
        logsOnly(d, "--since");
        Object.defineProperty(d, "since", { value: v, enumerable: true, configurable: true });
      },
    },
    {
      names: ["--grep"],
      value: "<text>",
      help: "logs (control plane and local Docker): literal case-sensitive substring of the redacted line; works with --follow and --json",
      apply: (d, v) => {
        logsOnly(d, "--grep");
        Object.defineProperty(d, "grep", { value: v, enumerable: true, configurable: true });
      },
    },
    {
      names: ["--follow"],
      help: "logs: keep printing new lines until the log ends or you stop it, reconnecting if the stream drops",
      apply: (d) => {
        logsOnly(d, "--follow");
        d.follow = true;
      },
    },
    {
      names: ["--offline"],
      help: "vulnerabilities --local-docker: make no request; every package is listed as not checked",
      apply: (d) => {
        if (d.action !== "vulnerabilities")
          throw new DeploySbomUsageError(
            "--offline is for omega deploy vulnerabilities --local-docker.",
          );
        Object.defineProperty(d, "offline", { value: true, enumerable: true, configurable: true });
      },
    },
    {
      names: ["--osv-url"],
      value: "<https-url>",
      help: "vulnerabilities --local-docker: an OSV-compatible mirror to query instead of https://api.osv.dev (https only; no user, password, query or fragment)",
      apply: (d, v) => {
        if (d.action !== "vulnerabilities")
          throw new DeploySbomUsageError(
            "--osv-url is for omega deploy vulnerabilities --local-docker.",
          );
        try {
          osvBaseUrl(v);
        } catch (error) {
          throw new DeploySbomUsageError(
            error instanceof Error ? error.message : "--osv-url must be an https URL.",
          );
        }
        Object.defineProperty(d, "osvUrl", { value: v, enumerable: true, configurable: true });
      },
    },
    {
      names: ["--severity"],
      value: "<min>",
      help: "vulnerabilities: show findings at or above CRITICAL, HIGH, MODERATE, LOW or UNKNOWN (any case; filtered client-side)",
      apply: (d, v) => {
        if (d.action !== "vulnerabilities")
          throw new Error("--severity is for omega deploy vulnerabilities.");
        Object.defineProperty(d, "severity", {
          value: severityOption(v),
          enumerable: true,
          configurable: true,
        });
      },
    },
  ];
}

/** sbom and vulnerabilities read one revision's supply-chain reports. */
function scanAction(draft: Draft): boolean {
  return draft.action === "sbom" || draft.action === "vulnerabilities";
}

function scanRevision(value: string): number {
  const number = regExpTest(/^[0-9]+$/, value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < 1)
    throw new DeploySbomUsageError(
      `--revision must be a safe integer from 1 to ${Number.MAX_SAFE_INTEGER}.`,
    );
  return number;
}

function logsOnly(draft: Draft, flag: string): void {
  if (draft.action !== "logs") throw new Error(`${flag} is for omega deploy logs.`);
}

function logNumber(draft: Draft, flag: string, value: string, least: number): number {
  if (!(flag === "--revision" && (draft.action === "metrics" || draft.action === "env")))
    logsOnly(draft, flag);
  const number = regExpTest(/^[0-9]+$/, value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number) || number < least)
    throw new Error(`${flag} must be a safe integer from ${least} to ${Number.MAX_SAFE_INTEGER}.`);
  return number;
}

function chooseLog(draft: Draft, flag: string, source: "build" | "runtime"): void {
  logsOnly(draft, flag);
  if (draft.logSource !== undefined && draft.logSource !== source)
    throw new Error("Choose one log: --build or --runtime.");
  draft.logSource = source;
}

/** `omega deploy rollback` given its revision twice, as the argument and as --revision, with different numbers: refused with exit 1, as other argument errors are. */
export class DeployRollbackUsageError extends Error {}

/** `omega deploy rollback --revision <n>`: the same as the positional `<n>`, checked the same way; both given must agree. */
function rollbackRevisionFlag(draft: Draft): void {
  const value = String(ownField(draft, "rollbackRevisionFlag"));
  if (!regExpTest(/^[1-9][0-9]{0,14}$/, value))
    throw new Error(
      `omega deploy rollback takes a revision number (a whole number from 1): ${managementUsage("rollback")}`,
    );
  if (draft.revision !== undefined && draft.revision !== Number(value)) {
    throw new DeployRollbackUsageError(
      `omega deploy rollback got revision ${draft.revision} and --revision ${value}; give the revision once.`,
    );
  }
  draft.revision = Number(value);
}

/** rollback's one positional argument, the revision to serve again; false for anything else (an unknown option). */
function takeRevision(draft: Draft, arg: string): boolean {
  if (draft.action !== "rollback" || arg.startsWith("-")) return false;
  if (draft.revision !== undefined) throw new Error("omega deploy rollback takes one revision.");
  if (!regExpTest(/^[1-9][0-9]{0,14}$/, arg))
    throw new Error(
      `omega deploy rollback takes a revision number (a whole number from 1): ${managementUsage("rollback")}`,
    );
  draft.revision = Number(arg);
  return true;
}

/** The target check for a verb other than deploy that was not given a control plane. */
function requireTarget(
  action: DeployArgs["action"],
  target: DeployArgs["target"],
  envVerb?: unknown,
): void {
  if (
    action === "env" &&
    target === "local-docker" &&
    (envVerb === "list" || envVerb === "set" || envVerb === "unset")
  )
    return;
  if (action === "logs" || action === "revisions") {
    if (target === "local-docker") return;
    throw new Error(
      `omega deploy ${action}: add --local-docker, or --control-plane. ${managementUsage(action)}`,
    );
  }
  if (
    (action === "rollback" ||
      action === "metrics" ||
      action === "stop" ||
      action === "start" ||
      action === "list" ||
      action === "sbom" ||
      action === "vulnerabilities" ||
      action === "restart" ||
      action === "open" ||
      action === "events" ||
      action === "run-history" ||
      action === "rotate-token" ||
      action === "scale" ||
      action === "sizes" ||
      action === "redeploy") &&
    target === "local-docker"
  )
    return;
  if (action === "stop" || action === "start")
    throw new Error(
      `omega deploy ${action} is for a local deployment: add --local-docker. ${managementUsage(action)}`,
    );
  if (isManagementAction(action)) {
    throw new Error(
      `omega deploy ${action} needs a control plane${target === "local-docker" ? "; it does not take --local-docker" : ""}: ${managementUsage(action)}`,
    );
  }
  if (target === undefined)
    throw new Error(
      `omega deploy ${action}: add --local-docker, or --control-plane <url> --token-file <path> --name <name>.`,
    );
}

/** What a management verb needs beyond the control plane, a credential and --name. */
function checkManagementArgs(draft: Draft): void {
  if (draft.action === "metrics") {
    if (ownField(draft, "samples") !== undefined || ownField(draft, "revision") !== undefined)
      throw new Error("--samples and --revision are for omega deploy metrics --local-docker.");
    metricsQuery(draft);
  }
  if (draft.action === "env") checkEnvArgs(draft);
  if (draft.action === "scale" || draft.action === "sizes") checkScaleArgs(draft);
  if (
    draft.action === "sbom" &&
    ownField(draft, "json") === true &&
    ownField(draft, "out") !== undefined
  )
    throw new Error("omega deploy sbom: choose --json or --out <new file>, not both.");
  if (
    draft.action === "vulnerabilities" &&
    draft.target !== "local-docker" &&
    (ownField(draft, "offline") !== undefined || ownField(draft, "osvUrl") !== undefined)
  )
    throw new DeploySbomUsageError(
      "--offline and --osv-url are for omega deploy vulnerabilities --local-docker; a control plane scans with its own advisory mirror.",
    );
  if (draft.action === "vulnerabilities" && ownField(draft, "out") !== undefined)
    throw new Error(
      "--out is for omega deploy sbom and bundle; omega deploy vulnerabilities prints its report (use --json).",
    );
  if (draft.action === "logs") {
    logFilters(draft);
    const source = ownField(draft, "logSource") ?? "runtime";
    for (const flag of ["revision", "after"] as const) {
      if (source !== "build" && ownField(draft, flag) !== undefined)
        throw new Error(`--${flag} requires --build.`);
    }
    if (source === "build" && ownField(draft, "tail") !== undefined)
      throw new Error("--tail requires runtime logs (the default or --runtime), not --build.");
  }
  if (draft.action === "rollback" && ownField(draft, "revision") === undefined) {
    throw new Error(
      `omega deploy rollback needs the revision to serve again: ${managementUsage("rollback")}`,
    );
  }
}

function managementHelpLines(): string[] {
  return [
    `  ${managementUsage("list")}`,
    `  ${managementUsage("stop")}`,
    '                     Local Docker: stop pauses the serving container (the volume, runs and token stay); start resumes it at the same URL. Managed deployments use the fenced control path; others stop and start the container itself. A start of a stopped deployment shows when it was stopped, by whom and why, and needs --yes when it was an emergency stop or made by another actor (Studio included); a plain stop omega deploy made needs none. --reason <text> (at most 280 printable characters on one line) is recorded with the stop; --emergency also cancels the runs in flight. Each prints one more line, the control summary ("Stopped by you: <reason>", with the count of cancelled runs when the deployment reports it, or "Resumed by you."), and --json adds control, the omega.run-control/v1 record.',
    `  ${managementUsage("start")}`,
    "                     list the workspace's deployments: revision, status, live revision and URL (--name shows one).",
    "                     Local Docker adds the environment from the project record; --env-name selects one environment.",
    `  ${managementUsage("logs")}`,
    "                     Local Docker: --revision selects a recorded container (default current), --tail takes 0..100000,",
    "                     and --follow streams until it stops; --since and --grep filter as below. --build prints a revision's kept build output; --after <line> skips lines.",
    "                     With --control-plane: print container output (--runtime, the default), or the build and activation log",
    "                     of the revision the last change (deploy, rollback or rotate-token) acted on, else the newest",
    "                     (--build). --follow keeps printing new lines and reconnects if the stream drops, waiting while",
    "                     the control plane is busy or restarting: a build log resumes after the last line read; runtime",
    "                     output continues without repeating lines, and lines printed while disconnected are not shown.",
    "                     --revision selects an explicit build log; --after starts after a build sequence (both require --build).",
    "                     --tail selects initial runtime lines; runtime reconnects request tail=0 regardless of the initial tail.",
    "                     --since filters timestamped lines locally; undated lines remain. --grep matches literal case-sensitive text after redaction.",
    "                     Both filters work with --follow and --json; filtered JSON contains matching line records only, not end records.",
    "                     --json prints one JSON object per line. --timeout bounds opening the stream, not reading it.",
    "                     Exits 1 unless the log ends as complete, container stopped or revision log closed (for example",
    "                     when nothing is running or the runtime log is unavailable).",
    `  ${managementUsage("metrics")}`,
    "                     CPU, memory, replicas and in-flight calls; samples every 30 s; a control-plane restart can lose samples.",
    "                     With --local-docker: the recorded container's docker stats (--samples readings, one second apart); each reading is",
    "                     saved, and --start/--end read the saved readings; a stopped container reports replica_count 0 and exits 1.",
    `  ${managementUsage("open")}`,
    "                     open the deployment's Studio page; --print prints its URL, --json prints {deployment, url, studioUrl}; no browser falls back to the URL.",
    "                     --local-docker reads the local record only (no Docker call) and opens http://127.0.0.1:<port>/studio (the URL itself for --no-studio);",
    "                     it refuses when there is no deployment or no live revision.",
    `  ${managementUsage("revisions")}`,
    "                     list the deployment's revisions, newest first, and mark the live one (--json: newest first too).",
    "                     Local Docker: one row per revision with current (*), status, created, image and bundle digest; JSON is one object per line.",
    `  ${managementUsage("rollback")}`,
    "                     serve an earlier revision again: one that served before (superseded). The revision live when you",
    "                     run it is sent as a fence: the control plane refuses if another revision went live first. The",
    "                     change runs on the control plane; check it with omega deploy status.",
    "                     Local Docker: serves revision n's recorded image again without a build, as a redeploy would;",
    "                     refused when the image is missing or differs from the record. A failed rollback restores the live revision.",
    `  ${managementUsage("sbom")}`,
    "                     a revision's SBOM (CycloneDX 1.5: npm packages and, when collected, base image OS packages); the revision",
    "                     defaults to the live one. Prints the format, component count and the first 20 components; --json prints",
    "                     the whole document (credentials masked); --out writes it to a NEW file (exclusive, no symlink, 0600). Up to 16 MiB.",
    "                     Local Docker: the omega-sbom/1 list (runtime and project packages) kept with the revision, read without starting a container.",
    `  ${managementUsage("vulnerabilities")}`,
    "                     a revision's report-only vulnerability findings (npm and base image OS packages): id, severity, package,",
    "                     installed and fixed version, highest severity first. --severity keeps findings at or above it. Exits 0 for",
    "                     any successful read: it reports, it does not gate. A revision without a scan exits 1 with the server's code.",
    "                     Local Docker: the revision's recorded SBOM is looked up in OSV; the package NAMES and VERSIONS are sent to",
    "                     api.osv.dev (nothing else leaves the machine), and only for packages provably public on registry.npmjs.org: file, link,",
    "                     git, workspace, other-registry, unknown-source and (with npmjs auth in a project or user .npmrc, or a token variable)",
    "                     scoped packages are listed, not sent.",
    "                     npm packages only; OS packages are not reported; no recorded SBOM exits 1; an SBOM without sources exits 3 (redeploy).",
    "                     --offline sends nothing and lists every package as not checked; --osv-url <https-url> queries an OSV mirror instead.",
    `  ${managementUsage("rotate-token")}`,
    "                     issue a new access token for the served project and save it 0600 to",
    "                     <project>/.omega/deploy/control-plane/<host-key>/<name>/<id>/token, where omega deploy saves one.",
    "                     Only its path is printed. Clients of the served project may need the new token.",
    "                     Local Docker: a new token in the deployment's token file (0600, replaced atomically), served by a NEW",
    "                     container of the live revision with its own settings (the token's digest is read once, at container",
    "                     start); the old token is then refused. A managed deployment goes through its fenced restore path. If the",
    "                     new container does not become healthy, the old token file and the old container serve again (exit 1).",
    "                     Each rollback and rotate-token invocation uses a fresh Idempotency-Key.",
    `  ${managementUsage("restart")}`,
    "                     start the live revision again in place, with no new revision and no upload. The revision live when",
    "                     you run it is sent as a fence. Settings are not re-read.",
    `  ${managementUsage("redeploy")}`,
    "                     serve a revision again without uploading a bundle: the live one (the default) restarts;",
    "                     an earlier revision is a rollback, as the control plane treats it. Settings are not re-read.",
    "                     restart and redeploy send one POST, not retried, with a fresh Idempotency-Key unless --idempotency-key",
    "                     repeats one to retry the same change; --watch then waits until live (0) or failed (1), as status --watch.",
    "                     Local Docker: the live revision (the default, or its own --revision) starts again as a new container, as",
    "                     restart does; another --revision is served again from its recorded image, as rollback does (secrets from",
    "                     this shell or --env-file). No --watch locally: it returns once /health answers.",
    `  ${managementUsage("env")}`,
    ...deployEnvHelpLines(),
    ...scaleHelpLines().map(scaleWithEnvironment),
    "  omega deploy events --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]",
    "  omega deploy run-history --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]",
  ];
}

/** Runs a management verb after parseDeployArgs validates its target and target-specific arguments. */
function deployManagementCommand(
  parsed: DeployArgs,
  io: DeployCommandIo,
  output: DeployOutputRedactor,
): Promise<number> {
  const inventoryArgs = (): DeployArgs =>
    parsed.target === "local-docker" ? { ...parsed, name: localLocation(parsed).name } : parsed;
  switch (parsed.action) {
    case "list":
      return (parsed.target === "local-docker" ? localListCommand : deployListCommand)(
        parsed,
        io,
        output,
      );
    case "logs":
      return (parsed.target === "local-docker" ? localLogsCommand : deployLogsCommand)(
        parsed,
        io,
        output,
      );
    case "revisions":
      return (parsed.target === "local-docker" ? localRevisionsCommand : deployRevisionsCommand)(
        parsed,
        io,
        output,
      );
    case "metrics":
      return (parsed.target === "local-docker" ? localMetricsCommand : deployMetricsCommand)(
        parsed,
        io,
        output,
      );
    case "open":
      return (parsed.target === "local-docker" ? localOpenCommand : deployOpenCommand)(
        parsed,
        io,
        output,
      );
    case "rollback":
      return parsed.target === "local-docker"
        ? localRollbackCommand(parsed, io, output, () => secretValues(parsed, io.env, output, true))
        : deployRollbackCommand(parsed, io, output);
    case "stop":
    case "start":
      return localStopStartCommand(parsed, io, output);
    case "restart":
      return parsed.target === "local-docker"
        ? localRestartCommand(parsed, io, output)
        : deployRestartCommand(parsed, io, output);
    case "redeploy":
      return parsed.target === "local-docker"
        ? localRedeployCommand(parsed, io, output, () => secretValues(parsed, io.env, output, true))
        : deployRestartCommand(parsed, io, output);
    case "env":
      return parsed.target === "local-docker"
        ? localEnvCommand(parsed, io, output, () => secretValues(parsed, io.env, output, true))
        : deployEnvCommand(parsed, io, output);
    case "scale":
      return parsed.target === "local-docker"
        ? localScaleCommand(parsed, io, output, () => secretValues(parsed, io.env, output, true))
        : deployScaleCommand(parsed, io, output);
    case "sizes":
      return parsed.target === "local-docker"
        ? localSizesCommand(parsed, io, output)
        : deploySizesCommand(parsed, io, output);
    case "sbom":
      return parsed.target === "local-docker"
        ? localSbomCommand(inventoryArgs(), io, output)
        : deploySbomCommand(parsed, io, output);
    case "vulnerabilities":
      return parsed.target === "local-docker"
        ? localVulnerabilitiesCommand(inventoryArgs(), io, output)
        : deployVulnerabilitiesCommand(parsed, io, output);
    case "events":
      return parsed.target === "local-docker"
        ? Promise.resolve(localEventsCommand(parsed, io, output))
        : deployEventsCommand(parsed, io, output);
    case "run-history":
      return deployRunHistoryCommand(inventoryArgs(), io, output);
    default:
      return parsed.target === "local-docker"
        ? localRotateTokenCommand(parsed, io, output)
        : deployRotateTokenCommand(parsed, io, output);
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import type { DeployOutputRedactor } from "./deploy-connection-output.js";
import { deployListCommand } from "./deploy-list.js";
import { deployLogsCommand, logFilters, LogFilterUsageError } from "./deploy-logs.js";
import { deployRevisionsCommand } from "./deploy-revisions.js";
import { deployMetricsCommand, LOCAL_NAMES, metricsQuery } from "./deploy-metrics.js";
import { deployOpenCommand } from "./deploy-open.js";
import { deployGithubCommand, deployGithubHelp } from "./deploy-github.js";
import {
  describedStop,
  distinctLocalStop,
  startNeedsYes,
  stopField,
  drainingStatus,
  labelledBlock,
  localCommand,
  localReadCommand,
  localSecretsValue,
  recordedSecretNames,
  omittableKeptSecrets,
  revisionsSummary,
  uptimeWords,
  location as localLocation,
  checkLocalEnvironment,
  localEnvironmentSelection,
  localProjectName,
  localLogsCommand,
  localMetricsCommand,
  localRestartCommand,
  localRevisionsCommand,
  localRollbackCommand,
  localRotateTokenCommand,
  localStopStartCommand,
  localScaleCommand,
  localSizesCommand,
  localRedeployCommand,
  removedFailedImagesLine,
  latestRollbackUndo,
  undoTargetRemovedLine,
  removedImageRevisions,
  removedImagesLine,
  REMOVED_IMAGES_PROGRESS,
  notFoundLine,
} from "./deploy-local-management.js";
import { recordWithProvenNames } from "./deploy-local-record-proof.js";
import { localListCommand } from "./deploy-local-list.js";
import { localOpenCommand } from "./deploy-local-open.js";
import { deployRollbackCommand } from "./deploy-rollback.js";
import { deployRotateTokenCommand } from "./deploy-rotate-token.js";
import { deployRestartCommand, redeployRevision, restartIdempotencyKey } from "./deploy-restart.js";
import {
  addEnvQuietly,
  checkEnvArgs,
  deployEnvCommand,
  localEnvCommand,
  quietEnvName,
  deployEnvHelp,
  deployEnvHelpLines,
  deployEnvUsage,
  idempotencyKeyArgument,
  takeEnvArgument,
  type DeployEnvAction,
} from "./deploy-env.js";
import { DeployConfirmationRequired } from "./deploy-confirmation.js";
import {
  checkScaleArgs,
  deployScaleCommand,
  deploySizesCommand,
  DeployScaleUsageError,
  scaleFlags,
  scaleHelpLines,
  scaleIdempotencyKeyArgument,
  scaleUsage,
} from "./deploy-scale.js";
import { localSbomCommand } from "./deploy-local-sbom.js";
import { localEventsCommand } from "./deploy-local-events.js";
import { localVulnerabilitiesCommand } from "./deploy-local-vulns.js";
import {
  deploySbomCommand,
  DeploySbomUsageError,
  deployVulnerabilitiesCommand,
  severityOption,
} from "./deploy-sbom.js";
import {
  deployEventsCommand,
  deployEventsHelp,
  DeployEventsUsageError,
  eventsFlags,
} from "./deploy-audit-events.js";
// omega deploy run-history (the control plane's run index, listWorkspaceDeploymentRuns): its flags, help, usage error and
// command. Not omega deploy runs, which reads the deployment's own runtime with its saved access token (deploy-data.ts).
import {
  deployRunHistoryCommand,
  deployRunHistoryHelp,
  DeployRunHistoryUsageError,
  runHistoryFlags,
} from "./deploy-run-history.js";
/** run-history: the page to start at (a previous page's nextCursor, sent as given) and whether to follow every next page. */
export interface DeployArgs {
  readonly cursor?: string | undefined;
  readonly all?: boolean | undefined;
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged:
// omega deploy build and omega deploy dockerfile, their dispatch and their help lines.
import { deployBuildCommand, deployImageHelp } from "./deploy-build.js";
import { deployDockerfileCommand } from "./deploy-dockerfile.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged: omega deploy cron, its dispatch and help.
import { deployCronCommand, deployCronHelp } from "./deploy-cron.js";
import { deployDataCommand, deployDataHelp } from "./deploy-data.js";
import { deployImportCommand, deployImportHelp } from "./deploy-import.js";
import {
  deployAgentLines,
  describedAgentLines,
  forwardedEnvLines,
} from "./deploy-agents-output.js";
import { deployDockerSandboxShortLines } from "./deploy-sandbox-note.js";
import { deployFrameworksCommand, DEPLOY_PROJECT_GUIDANCE } from "./deploy-frameworks.js";
import { watchLocalDeploy } from "./deploy-watch.js";
import {
  LiveRevisionUnproven,
  osvBaseUrl,
  ReleaseCommandUnproven,
  withBundleAllowedSecretFiles,
  withBundleSecretFiles,
} from "@omega/agent-server";
import { deployOutputDestination, writeDeployOutput } from "./deploy-output-file.js";
import { profileBundleCredentialPaths } from "./chat/profiles.js";
import { deployProfileSelectionEnv } from "./deploy-profile-connection.js";
import { deployAlertsCommand, deployAlertsHelp } from "./deploy-alerts.js";
import { deployRunLimitsCommand, deployRunLimitsHelp } from "./deploy-run-limits.js";

export function deployCommand(
  args: readonly string[],
  io: DeployCommandIo = DEFAULT_IO,
): Promise<number> {
  // Archive exclusions are path metadata, not endpoint or authentication fallback. Resolve
  // them only when a project is checked or bundled (including build/dockerfile and watch).
  return withBundleSecretFiles(
    () => {
      try {
        return profileBundleCredentialPaths(deployProfileSelectionEnv(io.env));
      } catch {
        throw new ProfileTokenFileError(
          "Cannot establish credential exclusions: repair the selected profile connection before packaging.",
        );
      }
    },
    () => {
      const allowed: string[] = [];
      for (let i = 0; i < args.length; i += 1) {
        const tok = args[i]!;
        if (tok === "--allow-secret-file" && typeof args[i + 1] === "string") {
          allowed.push(args[i + 1]!);
          i += 1;
        } else if (tok.startsWith("--allow-secret-file=")) {
          allowed.push(tok.slice("--allow-secret-file=".length));
        }
      }
      return allowed.length > 0
        ? withBundleAllowedSecretFiles(allowed, () => runDeployCommand(args, io))
        : runDeployCommand(args, io);
    },
  );
}

// Appended last so the line numbers above, which the docs cite, are unchanged: build and dockerfile
// refuse a folder with nothing to deploy with the same two lines as omega deploy --local-docker.
function withProjectGuidance(
  error: unknown,
  io: DeployCommandIo,
  output: ReturnType<typeof createDeployOutputRedactor>,
): number {
  if (
    !(error instanceof Error) ||
    !(
      error.message.endsWith("(run omega dev in it to see what it serves).") ||
      error.message === "omega.studio.json lists no entries."
    )
  )
    throw error;
  io.printError(output.text(error.message));
  io.printError(output.text(`Next: run omega deploy frameworks. ${DEPLOY_PROJECT_GUIDANCE}`));
  return 1;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged: omega deploy domains, its dispatch and help.
import { deployDomainsCommand, deployDomainsHelp } from "./deploy-domains.js";

import {
  DEPLOY_BUILD_OVERRIDE_ROWS,
  DeployBuildOverrideUsageError,
  isBuildOverrideFlag,
  refuseOverridesWithoutManifest,
  type BuildOverrides,
} from "./deploy-build-overrides.js";

/** --platform, --org and --workspace (omega deploy --platform; see deploy-platform.ts). */
function platformFlags(): DeployFlag[] {
  const text = (name: "org" | "workspace") => (d: Draft, v: string) => {
    setOwn(d, name, v);
  };
  return [
    {
      names: ["--platform"],
      help: "create, list, status, logs, revisions, rollback and teardown on the Future AGI platform; --token-file holds two lines (API key, secret key); OMEGA_PLATFORM_FA_URL names the Future AGI origin (deploys use <origin>/omega/api)",
      apply: (d) => {
        setOwn(d, "platform", true);
      },
    },
    {
      names: ["--org"],
      value: "<id>",
      help: "--platform: the organization, sent with the Future AGI key pair",
      apply: text("org"),
    },
    {
      names: ["--workspace"],
      value: "<id>",
      help: "--platform: the workspace, sent with the Future AGI key pair",
      apply: text("workspace"),
    },
  ];
}

// Imported last (imports are hoisted) so the line numbers above are unchanged: --env-file quoting, shared with env pull,
// and env pull's usage error (exit 2).
import { unquoteEnvValue } from "./env-file-quoting.js";
import { DeployEnvPullUsageError } from "./deploy-env-pull.js";

/** The --local-docker help rows about the deployment's front (appended here so the line numbers above are unchanged). */
function localFrontHelp(): string[] {
  return [
    "                     A same-port managed redeploy goes through the deployment's front: a small container that owns the port and",
    "                     forwards each new connection to the live revision, which runs on its own loopback port. The old revision",
    "                     keeps serving until the new one is active and healthy; then the front moves to the new one, and the old one",
    "                     drains and stops. The front keeps its target in its own Docker volume, <prefix>-<name>-front-state, so it",
    "                     serves the same revision again after a restart or a reboot.",
    "                     The first redeploy that adds a front has one gap while the old container hands the port to the front:",
    "                     new runs and /health get 503 while the old revision drains (up to its drain timeout), then connections are refused",
    "                     while Docker starts the front, which was created with its target beforehand: usually under a second, at most",
    "                     about 30 s (about 18 s more if its target is set after it starts). Later deploys, rollbacks, scales and env changes",
    "                     move the front with no gap: the front routes each HTTP request to the live revision and hands off cutover refusals.",
    "                     omega deploy restart --local-docker and omega deploy redeploy --local-docker (without --revision, or for the live",
    "                     revision) restart the live container in place, which briefly interrupts traffic (up to the drain timeout plus startup).",
    "                     If the front cannot take the new revision then, the command says the port is not serving and prints the",
    "                     command that finishes it: omega deploy --local-docker --name <name>, with the same --prefix if you set one",
    "                     (run it in the project).",
    "                     Behind a front, a redeploy keeps its port and must be managed: --port with another port and --unmanaged are refused.",
  ];
}

/**
 * A root langgraph.json that was not loaded: a refusal (DEPLOY_LANGGRAPH_JSON_INVALID). The cause is each reason with its fix
 * (the wording `omega serve` prints), then the one next step; under --json the envelope prints as `{ "refusal": … }` on stdout.
 */
function langGraphRefusal(
  error: DeployProjectError,
  io: DeployCommandIo,
  output: DeployOutputRedactor,
  json: boolean,
): number {
  const envelope = cliRefusal(
    {
      kind: "input",
      code: "DEPLOY_LANGGRAPH_JSON_INVALID",
      cause: error.problems.join(" "),
      next: "change langgraph.json as above, then run omega deploy again.",
      docs: "https://docs.futureagi.com/docs/omega/reference/refusals#deploy_langgraph_json_invalid",
    },
    (text) => output.text(text),
  );
  if (json) {
    printRefusal(envelope, {
      json,
      stdout: (line) => io.print(line),
      stderr: (line) => io.printError(line),
    });
    return 1;
  }
  // Text keeps one line per reason, then the next step.
  for (const problem of error.problems) io.printError(output.text(problem));
  io.printError(`Next: ${envelope.next}`);
  return 1;
}

/** Undefined when not stopped; otherwise a normalized timestamp or null when no safe time is available. */
function localStoppedAt(stopped: unknown): string | null | undefined {
  if (stopped === undefined || stopped === null) return undefined;
  const at = stopField(stopped, "at");
  if (
    typeof at !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(at)
  )
    return null;
  const time = Date.parse(at);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Whether the record holds a stop or start not yet confirmed by the boot: its own pendingDelivery field, set and not null (as --json prints it). */
function localPendingDelivery(record: unknown): boolean {
  if (record === null || typeof record !== "object" || !Object.hasOwn(record, "pendingDelivery"))
    return false;
  const descriptor = Object.getOwnPropertyDescriptor(record, "pendingDelivery");
  return (
    descriptor !== undefined &&
    Object.hasOwn(descriptor, "value") &&
    descriptor.value !== undefined &&
    descriptor.value !== null
  );
}

/**
 * The word `omega deploy status` prints after a local revision's /health status code: the body's own status, or "draining" for the
 * fixed refusal a draining managed revision answers (503 with error code server_closing, read by code, never by its text).
 */
function localHealthWord(health: { readonly status: number; readonly body: unknown }): string {
  // Own data only, as localFrontLines reads its fields: never an inherited field or a getter.
  const own = (value: unknown, key: string): unknown => {
    if (
      value === null ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !Object.hasOwn(value, key)
    )
      return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, "value") ? descriptor.value : undefined;
  };
  const status = own(health.body, "status");
  if (typeof status === "string") return status;
  return health.status === 503 && own(own(health.body, "error"), "code") === "server_closing"
    ? "draining"
    : "";
}

/** The deployment's last kept run of `command` (the recorded release command), for status; undefined when none is known or it cannot be read. */
function lastReleaseRunOf(
  projectRoot: string,
  name: string,
  command: string,
  succeeded = false,
): LocalReleaseLog | undefined {
  try {
    return readLastReleaseRunOf({
      projectRoot,
      name,
      command,
      ...(succeeded ? { succeeded } : {}),
    });
  } catch {
    return undefined;
  }
}

/** The deployment's recorded release command, for a --release-timeout given alone; undefined when none is recorded or the record cannot be read. */
function recordedReleaseCommand(parsed: DeployArgs): string | undefined {
  try {
    const { projectRoot, name } = localLocation(parsed);
    return recordRelease(readLocalRecord(projectRoot, name))?.command;
  } catch {
    return undefined;
  }
}

// Imported last (imports are hoisted) so the line numbers above, which the docs cite, are unchanged: --release-command.
import {
  confirmDroppedSecrets,
  droppedSecretsFooter,
  droppedWarningShown,
  droppedSecretsOf,
  type DroppedSecrets,
} from "./deploy-local-dropped-secrets.js";
import {
  checkReleaseArgs,
  CLEARED_RELEASE_PROGRESS,
  DeployReleaseUsageError,
  failureMessage,
  savedReleaseBefore,
  savedReleaseLine,
  previousReleaseRun,
  releaseFailureLines,
  releaseFlags,
  releaseOptions,
  nextStepLines,
  retryScope,
  type RetryScope,
  releaseStatusLines,
  runsListLine,
} from "./deploy-release.js";

/** The local path that needs no Docker, which --local-docker's help and its could-not-run-docker error name (kept below the code so the lines above keep their numbers). */
const LOCAL_WITHOUT_DOCKER_HINT =
  "To run locally without Docker: omega serve --project <dir> (or omega dev)";

/** docker-runner's spawn failure (no docker binary, or one that cannot start): "Could not run <binary>: ... Is Docker installed and running?". */
function dockerNotFound(error: unknown): boolean {
  return (
    error instanceof DockerError &&
    error.message.startsWith("Could not run ") &&
    error.message.endsWith(" Is Docker installed and running?")
  );
}

/**
 * A local project deploy's values (fi-sec ruling on KI-FICLI-DEPLOY-DOTENV): the flags' (--env, --env-file, --secret) joined
 * with the project's langgraph.json env (deploy-project-env.ts), flags winning by key. Its notices, keys only, go to
 * standard error; every secret value is remembered so no printed line carries it. Kept below the code so the lines above
 * keep their numbers.
 */
async function withProjectEnv(
  root: string,
  name: string,
  parsed: DeployArgs,
  io: DeployCommandIo,
  output: DeployOutputRedactor,
) {
  const flagSecrets = secretValues(parsed, io.env, output, true);
  // The --env-file's own keys: every flag secret not named by --secret (dotenv walk 4 step 4).
  const envFileKeys =
    parsed.envFile === undefined
      ? []
      : Object.keys(flagSecrets).filter((key) => !parsed.secrets.includes(key));
  const found = projectEnvironment(root, {
    secrets: flagSecrets,
    settings: parsed.env,
    ...(parsed.envFile === undefined ? {} : { envFile: parsed.envFile, envFileKeys }),
    ...(parsed.noProjectEnv === true ? { noProjectEnv: true } : {}),
  });
  const recorded = await recordedSecretNames(root, name, undefined, undefined, true); // a plain redeploy: a removed live container's image proves it
  const kept = keptValues(
    secretScope(root, name, parsed.prefix),
    recorded.names.filter(
      (key) =>
        !Object.hasOwn(found.secrets, key) &&
        !Object.hasOwn(found.settings, key) &&
        (mayReadFromEnvironment(key) || parsed.secrets.includes(key)),
    ),
  );
  const secrets = { ...found.secrets, ...kept };
  for (const key of parsed.secrets)
    if (!Object.hasOwn(secrets, key)) throw new LocalSecretInputRefused(key);
  for (const value of Object.values(secrets)) output.remember(value);
  // The summary's Left out line says what became of the root .env (dotenv walk 4 steps 2 and 4), keys never.
  const leftOut = new Map<string, string>();
  if (found.unsentDotenv)
    leftOut.set(".env", "may hold secrets; not sent: pass --env-file .env to send its values");
  if (parsed.envFile !== undefined) {
    const inside = path.relative(root, parsed.envFile);
    if (inside !== "" && !inside.startsWith("..") && !path.isAbsolute(inside))
      leftOut.set(inside.split(path.sep).join("/"), "sent as secrets by --env-file, not bundled");
  }
  return {
    parsed: { ...parsed, env: found.settings },
    secrets,
    leftOut,
    notices: found.notices,
    kept: Object.keys(kept),
  };
}

function showProjectEnv(
  local: Awaited<ReturnType<typeof withProjectEnv>>,
  io: DeployCommandIo,
  output: DeployOutputRedactor,
): void {
  for (const line of local.notices) io.printError(output.text(line));
  if (!local.parsed.json) announceKept(io, output, local.kept);
}
import { localSettingsValue, projectEnvironment } from "./deploy-project-env.js";
// Each local command's own --help page (deploy --local-docker, env set/unset, scale, rollback, teardown); imported last so the lines above keep their numbers.
import { deployCommandHelp, localStatusHelpLines } from "./deploy-command-help.js";
// A flag a local command does not read is refused with exit 2 (round 8, S15); imported last so the lines above keep their numbers.
import { DeployNoEffectFlagError, refuseNoEffectFlags } from "./deploy-no-effect-flags.js";
import { withConfirmCommand, withoutSecretFlags } from "./deploy-pasteable.js";

/** Every `omega deploy` flag (seam): one row each. A flag without `value` takes none. */
export const DEPLOY_FLAGS: readonly DeployFlag[] = [
  ...baseDeployFlags,
  ...managementFlags(),
  ...platformFlags(),
  ...scaleFlags(),
  ...eventsFlags(),
  ...runHistoryFlags(),
  ...releaseFlags(),
  ...DEPLOY_BUILD_OVERRIDE_ROWS,
  ...runControlDeployFlags(),
];

/**
 * The stop status leads with when a start needs --yes to clear it: the first emergency stop (record, then runtime), else the first
 * stop another actor made, with its time as the headline prints it; undefined when every stop is a plain stop omega deploy made.
 * Its actor (`by`, masked as start shows it) is on the headline only where the recorded text holds no control, zero-width or bidi
 * character: a planted record's escape sequence is not echoed there, even with its control characters taken out.
 */
function localReviewStop(
  stops: readonly unknown[],
  output: DeployOutputRedactor,
  root: string,
  name: string,
):
  | {
      readonly stop: ResumeStop;
      readonly at: string | null | undefined;
      readonly by: string | undefined;
    }
  | undefined {
  // The deployment's own token is masked in every stop field status prints, its lines and --json (a planted record could carry it as the actor).
  try {
    const token = (readLocalTokenFile(root, name) ?? "").trim();
    if (token !== "") output.remember(token);
  } catch {
    /* no token file: nothing to mask */
  }
  const plain = (value: unknown) =>
    typeof value === "string" &&
    !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/u.test(value);
  const described = stops.flatMap((value) => {
    const stop = describedStop(value, output);
    return stop === undefined
      ? []
      : [
          {
            stop,
            at: localStoppedAt(value),
            by: plain(stopField(value, "by")) ? stop.who : undefined,
          },
        ];
  });
  return (
    described.find((item) => item.stop.emergency) ??
    described.find((item) => startNeedsYes(item.stop))
  );
}

import type { ResumeStop } from "./deploy-confirmation.js";
import { START_ASKS_FOR_YES } from "./deploy-local-management.js";
import { readLocalTokenFile } from "@omega/agent-server"; // a regular token file of at most 4096 bytes, by lstat: no symlink or FIFO is read

/** What an emergency stop's line says of its cancellations: the stop records the request, and the deployment's audit log the outcome. */
const LOCAL_CANCEL_OUTCOME =
  "the stop's receipt in Studio's audit log gives the outcome once that pass ends";

/** A stop as --json prints it: each key and string field masked as the stop lines mask it (display credentials, the deployment token). */
function jsonStopFields<T>(stop: T, output: DeployOutputRedactor): T {
  if (typeof stop === "string") return output.text(maskForDisplay(stop)) as T;
  if (stop === null || typeof stop !== "object" || Array.isArray(stop)) return output.value(stop);
  return Object.fromEntries(
    Object.entries(stop).map(([key, value]) => [
      output.text(maskForDisplay(key)),
      typeof value === "string" ? output.text(maskForDisplay(value)) : output.value(value),
    ]),
  ) as T;
}

/**
 * The Revisions value's live part when Docker does not hold the live revision's container (status.state "missing"): the record still
 * names it live, but it is gone. "redeploy as above" where the headline gives the redeploy command, else that command itself.
 */
function localMissingLive(
  record: { readonly current: number | null; readonly revisions: readonly object[] },
  state: unknown,
  headlineRedeploys: boolean,
  redeploy: string,
): { readonly missing?: string } {
  if (state !== "missing" || typeof record.current !== "number") return {};
  const container = liveContainerName(record);
  return {
    missing: `r${record.current} recorded live, but ${container === undefined ? "its container" : `its container ${container}`} is missing (${headlineRedeploys ? "redeploy as above" : `redeploy with: ${redeploy}`})`,
  };
}

/** The live revision's recorded container name, where it is a plain Docker name; undefined otherwise (a planted value is not echoed). */
function liveContainerName(record: {
  readonly current: number | null;
  readonly revisions: readonly object[];
}): string | undefined {
  const live = record.revisions.find(
    (item) =>
      Object.hasOwn(item, "revision") &&
      (item as { revision?: unknown }).revision === record.current,
  );
  const container =
    live !== undefined && Object.hasOwn(live, "container")
      ? (live as { container?: unknown }).container
      : undefined;
  return typeof container === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(container)
    ? container
    : undefined;
}

/**
 * Why status could not read the running deployment's own stop, for its stderr warning: the live container is missing or not
 * running (Docker's state word), else a check before the read failed or the deployment did not answer the read.
 */
function localUnreadStopCause(status: {
  readonly state: unknown;
  readonly record: { readonly current: number | null; readonly revisions: readonly object[] };
}): string {
  const container = liveContainerName(status.record),
    named = container === undefined ? "the live container" : `container ${container}`;
  if (status.state === "missing") return `${named} is missing`;
  if (status.state !== "running")
    return `${named} is not running (Docker says ${typeof status.state === "string" && /^[a-z]{1,20}$/u.test(status.state) ? status.state : "an unknown state"})`;
  return "the Docker endpoint is not local, the port is not published on 127.0.0.1, or the deployment did not answer GET /studio/v1/deployment/stop";
}

/** --json's top-level summary of a local deployment's stop: the stop status leads with, and whether start needs --yes for it. */
interface LocalStatusStopSummary {
  /** "record" (omega deploy's own record), "runtime" (the running deployment's own stop), or "unreadable" (that stop could not be read). */
  readonly source: "record" | "runtime" | "unreadable";
  readonly at: string | null;
  readonly by: string | null;
  readonly emergency: boolean | null;
  readonly startNeedsYes: boolean;
}

/**
 * --json's top-level summary, before the fields it has always printed: `serving` (true only when status exits 0: running, /health
 * 200 and no stop, known or unreadable) and `stop` (null when none is known). The stop is the one the first line leads with: an
 * emergency stop, else another actor's, else the record's, else the runtime's; its text fields are masked as the stop lines mask them.
 */
function localStatusSummary(
  recorded: unknown,
  live: unknown,
  unreadable: boolean,
  serving: boolean,
  output: DeployOutputRedactor,
): { readonly serving: boolean; readonly stop: LocalStatusStopSummary | null } {
  const described = (
    [
      ["record", recorded],
      ["runtime", live],
    ] as const
  ).flatMap(([source, value]) => {
    const stop = describedStop(value, output);
    return stop === undefined ? [] : [{ source, value, stop }];
  });
  const lead =
    described.find((item) => item.stop.emergency) ??
    described.find((item) => startNeedsYes(item.stop)) ??
    described[0];
  if (lead === undefined)
    return {
      serving,
      stop: unreadable
        ? { source: "unreadable", at: null, by: null, emergency: null, startNeedsYes: true }
        : null,
    };
  const field = (key: string): string | null => {
    const value = stopField(lead.value, key);
    return typeof value === "string" ? output.text(maskForDisplay(value)) : null;
  };
  return {
    serving,
    stop: {
      source: lead.source,
      at: field("at"),
      by: field("by"),
      emergency: lead.stop.emergency,
      startNeedsYes: startNeedsYes(lead.stop) || unreadable,
    },
  };
}

import { cliRefusal, printRefusal } from "./refusal-output.js"; // here, after the code, so the lines above keep the numbers the docs cite

// Here, after the code, so the lines above keep the numbers the docs cite.
import { fileURLToPath } from "node:url";
import { detectCliOrigin } from "./cli-origin.js";

/** The public page for the local Docker summary's rows: an installed omega carries no docs folder, so it links this. */
export const LOCAL_SUMMARY_DOCS_URL = omegaDocsUrl("reference/cli/deploy#the-local-docker-summary");

/**
 * Where the summary's "Details:" line sends the deployer. An installed omega (a release or the installer bundle) names the
 * public docs page; a checkout, a runtime image, or a CLI whose origin cannot be read names the page in the repository.
 */
function localSummaryDocs(): string {
  let kind: string | undefined;
  try {
    kind = detectCliOrigin(path.dirname(fileURLToPath(import.meta.url))).kind;
  } catch {
    kind = undefined;
  }
  return kind === "release" || kind === "bundle" ? LOCAL_SUMMARY_DOCS_URL : LOCAL_SUMMARY_DOCS;
}

import { runControlReasonProblem } from "@omega/core";

/** stop and start: the run-control flags, a reason recorded with the stop and an emergency stop that cancels runs in flight. */
function runControlDeployFlags(): DeployFlag[] {
  return [
    {
      names: ["--reason"],
      value: "<text>",
      help: "stop, start --local-docker: why, recorded with the stop and shown on the control summary (at most 280 printable characters on one line)",
      apply: (d, v) => {
        if (d.action !== "stop" && d.action !== "start")
          throw new Error("--reason is for omega deploy stop and start.");
        const problem = runControlReasonProblem(v);
        if (problem !== undefined) throw new Error(`--reason: ${problem}.`);
        Object.defineProperty(d, "reason", { value: v, enumerable: true, configurable: true });
      },
    },
    {
      names: ["--emergency"],
      help: "stop --local-docker: an emergency stop, which also cancels the runs in flight",
      apply: (d) => {
        if (d.action !== "stop") throw new Error("--emergency is for omega deploy stop.");
        Object.defineProperty(d, "emergency", {
          value: true,
          enumerable: true,
          configurable: true,
        });
      },
    },
  ];
}

// `--canary`, `--promote` and a canary `--rollback` (one without a revision) are refused here, before any request. The
// control plane does not yet shift live traffic between revisions, so a rollout step reported as done would leave
// traffic where it was. `omega deploy --rollback <revision>` is rewritten to `omega deploy rollback <revision>` before this.
async function maybeRunFrontierCanaryRollout(
  args: readonly string[],
  io: DeployCommandIo,
  _output: DeployOutputRedactor,
): Promise<number | undefined> {
  if (args.length === 0 || args.includes("--dry-run")) return undefined;
  const first = args[0]!;
  // Do not intercept standard subcommands (`rollback <rev>`, `status`, `bundle`, etc.).
  if (ACTIONS.has(first) && !first.startsWith("-")) return undefined;

  const hasCanary = args.some((a) => a === "--canary" || a.startsWith("--canary="));
  const hasPromote = args.some((a) => a === "--promote" || a.startsWith("--promote="));
  const hasRollback = args.some((a) => a === "--rollback" || a.startsWith("--rollback="));
  if (!hasCanary && !hasPromote && !hasRollback) return undefined;

  const modeCount = (hasCanary ? 1 : 0) + (hasPromote ? 1 : 0) + (hasRollback ? 1 : 0);
  if (modeCount > 1) {
    io.printError("Choose only one rollout action: --canary, --promote, or --rollback.");
    return 2;
  }
  const mode = hasPromote ? "promote" : hasRollback ? "rollback" : "canary";
  io.printError(
    `omega deploy --${mode} is not available: canary rollouts cannot shift live traffic between revisions yet, so nothing was changed.`,
  );
  io.printError(
    mode === "promote"
      ? "Next: deploy the revision to serve it to all traffic, or serve an earlier one with omega deploy rollback <revision> (--control-plane <url> --name <name> --yes)."
      : "Next: serve an earlier revision with omega deploy rollback <revision> (--control-plane <url> --name <name> --yes); omega deploy revisions lists them.",
  );
  return 1;
}

type DeployRefusalReason =
  | "local_path_dependency"
  | "workspace_dependency"
  | "runtime_alias_dependency"
  | "missing_lockfile"
  | "lockfile_mismatch"
  | "multiple_lockfiles"
  | "unsupported_package_manager"
  | "docker_missing"
  | "docker_permission_denied"
  | "docker_unreachable"
  | "gpu_unsupported";

type DeployRefusalEvent = {
  readonly reason: DeployRefusalReason;
  readonly dependency?: string;
  readonly packageManager?: "npm" | "pnpm" | "yarn";
  readonly size?: string;
};

function emitDeployRefusal(io: DeployCommandIo, error: unknown): void {
  if (io.onDeploy === undefined) return;
  if (
    error instanceof DeployProjectError &&
    error.cause !== null &&
    typeof error.cause === "object"
  ) {
    const refusal = ownField(error.cause as Record<string, unknown>, "deployRefusal");
    if (refusal !== null && typeof refusal === "object") {
      io.onDeploy({ refusal: refusal as DeployRefusalEvent });
      return;
    }
  }
  const sizeRefusal = deploySizeRefusal(error);
  if (sizeRefusal?.code === "gpu_unsupported") {
    io.onDeploy({
      refusal: {
        reason: "gpu_unsupported",
        ...(sizeRefusal.size === undefined ? {} : { size: sizeRefusal.size }),
      },
    });
    return;
  }
  if (error instanceof DeploymentClientError && error.serverCode === "gpu_unsupported") {
    io.onDeploy({ refusal: { reason: "gpu_unsupported" } });
    return;
  }
  if (error instanceof DockerError) {
    if (/permission denied/i.test(error.message))
      io.onDeploy({ refusal: { reason: "docker_permission_denied" } });
    else if (
      /cannot connect to the docker daemon|is the docker daemon running|no such file or directory/i.test(
        error.message,
      )
    )
      io.onDeploy({ refusal: { reason: "docker_unreachable" } });
  }
}
