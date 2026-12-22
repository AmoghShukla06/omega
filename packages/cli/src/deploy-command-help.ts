// One --help page per local command (round 7, S15): `omega deploy --local-docker --help`, `env set --help`, `env unset
// --help`, `scale --help`, `rollback --help` and `teardown --help`. Each page lists exactly the flags parseDeployArgs
// takes for that command with --local-docker, under "Flags" (deploy-r7-help.test.ts checks both ways). A flag the shared
// parser knows but the command does not read is refused with exit 2 (deploy-no-effect-flags.ts, round 8), not listed.
// Plain `omega deploy --help` stays the short page (deploy-walk-output.ts) and `--help --all` the full reference.
import { DEFAULT_RESOURCE_PREFIX, DEFAULT_RUNTIME_IMAGE } from "@omega/agent-server";
import { LOCAL_HEALTH_TIMEOUT_S } from "./deploy-command.js";

/** The flags that ask for the full reference, as `omega help` takes them; a command's page does not answer them. */
const FULL_HELP_FLAGS = ["--all", "--full", "--internal"];
const ENV_VERBS = ["list", "pull", "set", "unset"];
/** The flags that select a control plane: with one, `env set --help` and `env unset --help` print the control-plane env page. */
const CONTROL_PLANE_FLAGS = ["--control-plane", "--token-file", "--region", "--target"];

interface Page {
  readonly usage: readonly string[];
  readonly about: readonly string[];
  readonly flags: ReadonlyArray<readonly [string, string]>;
  readonly notes?: readonly string[];
  readonly remote: string;
  readonly examples: readonly string[];
}

function render(page: Page): string {
  return [
    "Usage:", ...page.usage.map((line) => `  ${line}`), "",
    ...page.about, "",
    "Flags (with --local-docker):", ...page.flags.map(([flag, help]) => `  ${flag.padEnd(Math.min(27, 96 - help.split("\n")[0]!.length))}  ${help.replaceAll("\n", `\n${" ".repeat(31)}`)}`), "",
    ...(page.notes ?? []), page.remote, "",
    "Examples:", ...page.examples.map((line) => `  ${line}`)
  ].join("\n");
}

const LOCAL_DOCKER: readonly [string, string] = ["--local-docker", "the deployment on this machine's Docker (required)"];
const PROJECT: readonly [string, string] = ["--project, -p <dir>", "the deployment's project folder (default: this directory)"];
const NAME: readonly [string, string] = ["--name <name>", "the deployment's name (default: the project's name)"];
const ENV_NAME: readonly [string, string] = ["--env-name <env>", "a named local environment of --name (or of the project)"];
const PREFIX: readonly [string, string] = ["--prefix <prefix>", `what its Docker resource names start with (default ${DEFAULT_RESOURCE_PREFIX})`];
const HEALTH = (): readonly [string, string] => ["--timeout <seconds>", `the wait for the new revision's /health (default ${LOCAL_HEALTH_TIMEOUT_S})`];
const JSON_FLAG: readonly [string, string] = ["--json", "print the result as one JSON object"];
/** The one --env-file description: the deploy, scale and rollback pages list it, and the env set page quotes it. */
const ENV_FILE_HELP = "secret values from a dotenv file (they stay out of the argument list)";
const ENV_FILE: readonly [string, string] = ["--env-file <file>", ENV_FILE_HELP];
const KEPT_SECRET_HELP = ["Secret values are kept for the deployment once a change succeeds;",
  "--secret NAME replaces a kept value."];

/** `omega deploy --local-docker --help`: a deploy of a project (or a digest-pinned image) to this machine's Docker. */
export function localDeployHelp(): string {
  return render({
    usage: [
      "omega deploy --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [flags]",
      "omega deploy --local-docker --image-uri <ref@sha256:digest> --name <name> [--env-name <env>]",
      "  [flags]"
    ],
    about: [
      "Builds the project into an image and runs it in this machine's Docker on 127.0.0.1. Each deploy",
      "is a new revision; by default the old one serves until the new one is ready. Later deploys keep",
      "--memory, --cpus and the settings set with env set; --reset-settings drops those settings",
      "(it lists them first and needs --yes).",
      ...KEPT_SECRET_HELP
    ],
    flags: [
      ["--local-docker", "build and run it in this machine's Docker (honours DOCKER_CONTEXT)"],
      ["--project, -p <dir>", "the project to deploy (default: this directory)"],
      NAME, ENV_NAME,
      ["--watch", "redeploy each project change at the same URL; Ctrl-C stops watching"],
      ["--keep-images <n>", "distinct images kept for rollback (2 to 100; default 5); this deploy only"],
      ["--env <NAME=value>", "a plain setting for the served project (repeatable)"],
      ENV_FILE,
      ["--secret <NAME>", "a secret from this shell, or its kept value (repeatable)"],
      ["--no-project-env", "do not read the langgraph.json `env`; send only the flags' values"],
      ["--no-studio", "do not serve the Studio page"],
      ["--port <n>", "the 127.0.0.1 port (default: the current one, else a free one);\nkept by env set, scale, rollback"],
      ["--prefix <prefix>", `what Docker resource names start with (default ${DEFAULT_RESOURCE_PREFIX})`],
      ["--runtime-image <ref>", `what project images build FROM (default ${DEFAULT_RUNTIME_IMAGE})`],
      ["--base-image <ref>", "what the runtime image builds FROM (default node:22-bookworm-slim)"],
      ["--rebuild-runtime", "build the runtime image from this omega even when it exists"],
      ["--install-command <cmd>", "replaces the project's build.install for this deploy only"],
      ["--build-command <cmd>", "replaces the project's build.command for this deploy only"],
      ["--image-uri <ref@sha256:...>", "run a digest-pinned serving image instead of building (needs --name)"],
      ["--memory <size>", "the container memory limit (512m, 2g); later deploys keep it"],
      ["--cpus <n>", "the CPU limit, a decimal above 0 (0.5, 2); later deploys keep it"],
      ["--drain-timeout <seconds>", "drain window when this revision is replaced (1 to 3600; default 30)"],
      ["--run-store <sqlite|postgres>", "where runs are kept (default sqlite); a deployment cannot switch"],
      ["--managed", "the default: the old revision serves until the new one is ready"],
      ["--unmanaged", "stop the old revision first; start it again if the new one fails"],
      ["--reset-settings", "drop the settings set with env set; shows them and needs --yes;\nlimits are kept"],
      ["--release-command <cmd>", "run <cmd> in the new image before it takes traffic (recorded, reused)"],
      ["--release-timeout <seconds>", "release command's limit (1..3600, default 300); not the /health wait"],
      ["--allow-secret-file <path>", "allow a project file past bundle secret scanning (repeatable)"],
      ["--no-release-command", "clear the recorded release command"],
      ["--timeout <seconds>", `wait for /health (default ${LOCAL_HEALTH_TIMEOUT_S}); not the release command's limit`],
      ["--yes", "confirm dropping a recorded secret, or the settings --reset-settings\ndrops"],
      JSON_FLAG
    ],
    notes: [
      "--release-timeout alone reruns the recorded release command with that limit and records it.",
      "--image-uri takes only --name, --env-name, --project, --prefix, --env, --env-file, --secret,",
      "--no-project-env, --port, --run-store, --timeout and --json."
    ],
    remote: "With --control-plane or --target: see omega deploy --help --all for the remote form and its flags.",
    examples: [
      "omega deploy --local-docker --name ux",
      "omega deploy --local-docker --name ux --env LOG_LEVEL=debug --secret API_KEY --memory 1g",
      "omega deploy --local-docker --release-command 'npm run migrate' --release-timeout 600"
    ]
  });
}

/** `omega deploy env set --help`: change a local deployment's settings. */
export function envSetHelp(): string {
  return render({
    usage: [
      "omega deploy env set --local-docker [--name <name>] [--env-name <env>] --yes [flags]",
      "  (NAME=value | --env NAME=value | --secret NAME)..."
    ],
    about: [
      "Starts a new revision from the live image (no rebuild) with these settings added or replaced.",
      ...KEPT_SECRET_HELP,
      "A recorded release command runs again first (--skip-release-command skips it for this change)."
    ],
    flags: [
      LOCAL_DOCKER, PROJECT, NAME, ENV_NAME, PREFIX,
      ["--env <NAME=value>", "a setting, the same as a NAME=value argument (repeatable)"],
      ["--secret <NAME>", "a new value from this shell, or the kept value (repeatable)"],
      ["--yes", "confirm the change (required)"],
      ["--skip-release-command", "skip the recorded release command for this change (it stays recorded)"],
      HEALTH(), JSON_FLAG
    ],
    notes: [
      "The release command keeps its recorded limit: --release-timeout is a deploy flag (omega deploy",
      "--local-docker), not an env set flag.",
      "A local env set does not take --env-file.",
      "With --yes alone, env set reapplies the kept secrets."
    ],
    remote: "With --control-plane: omega deploy env --control-plane --help (or omega deploy --help --all).",
    examples: [
      "omega deploy env set --local-docker --name ux FEATURE=on LOG_LEVEL=debug --yes",
      "omega deploy env set --local-docker --name ux --secret API_KEY --skip-release-command --yes"
    ]
  });
}

/** `omega deploy env unset --help`: remove settings or secrets from a local deployment. */
export function envUnsetHelp(): string {
  return render({
    usage: ["omega deploy env unset --local-docker [--name <name>] [--env-name <env>] --yes [flags]",
      "  (NAME | --secret NAME)..."],
    about: [
      "Starts a new revision from the live image (no rebuild) without the named settings or secrets.",
      "Secret values are kept for the deployment once a change succeeds;",
      "env set --secret NAME replaces a kept value.",
      "A recorded release command runs again first (--skip-release-command skips it for this change)."
    ],
    flags: [
      LOCAL_DOCKER, PROJECT, NAME, ENV_NAME, PREFIX,
      ["--secret <NAME>", "a secret to drop, the same as a NAME argument (repeatable)"],
      ["--yes", "confirm the change (required)"],
      ["--skip-release-command", "skip the recorded release command for this change (it stays recorded)"],
      HEALTH(), JSON_FLAG
    ],
    notes: [
      "unset NAME drops a setting or a secret; unset --secret NAME drops a secret.",
      "The release command keeps its recorded limit: --release-timeout is a deploy flag (omega deploy",
      "--local-docker)."
    ],
    remote: "With --control-plane: omega deploy env --control-plane --help (or omega deploy --help --all).",
    examples: [
      "omega deploy env unset --local-docker --name ux FEATURE --yes",
      "omega deploy env unset --local-docker --name ux --secret OLD_TOKEN --yes"
    ]
  });
}

/** `omega deploy scale --help`: new memory and CPU limits for a local deployment. */
export function scaleHelp(): string {
  return render({
    usage: [
      "omega deploy scale --local-docker [--name <name>] [--env-name <env>] --yes [flags]",
      "  [--memory <size>] [--cpus <n>]",
      "omega deploy scale --local-docker [--name <name>] [--env-name <env>] --replicas 1"
    ],
    about: [
      "Starts a new revision from the live revision's image with new limits; a limit not given is kept.",
      ...KEPT_SECRET_HELP, "The release command is not run."
    ],
    flags: [
      LOCAL_DOCKER, PROJECT, NAME, ENV_NAME, PREFIX,
      ["--memory <size>", "the memory limit with b, k, m or g (512m, 2g); none removes it"],
      ["--cpus <n>", "the CPU limit, a decimal above 0 (0.5, 2); none removes it"],
      ["--replicas <n>", "1 only (one container runs); use it on its own; it changes nothing"],
      ["--env <NAME=value>", "a setting, kept like one set with env set (repeatable)"],
      ENV_FILE,
      ["--secret <NAME>", "a recorded secret from this shell, or its kept value (repeatable)"],
      ["--yes", "confirm the change (required)"],
      HEALTH(), JSON_FLAG
    ],
    remote: "With --control-plane (--min, --max, --size, --events): see omega deploy --help --all.",
    examples: [
      "omega deploy scale --local-docker --name ux --memory 1g --cpus 2 --yes",
      "omega deploy sizes --local-docker --name ux"
    ]
  });
}

/** `omega deploy rollback --help`: serve an earlier revision of a local deployment again. */
export function rollbackHelp(): string {
  return render({
    usage: ["omega deploy rollback <revision> --local-docker [--name <name>] [--env-name <env>] --yes [flags]"],
    about: [
      "Serves an earlier revision's recorded image again, with its own recorded settings and limits.",
      ...KEPT_SECRET_HELP,
      "The release command is not run, and its migrations are not undone.",
      "omega deploy revisions --local-docker lists the revisions."
    ],
    flags: [
      LOCAL_DOCKER, PROJECT, NAME, ENV_NAME, PREFIX,
      ["--revision <n>", "the same as the <revision> argument (give the revision once)"],
      ["--env <NAME=value>", "only for a revision from before settings were recorded; else refused"],
      ENV_FILE,
      ["--secret <NAME>", "a recorded secret from this shell, or its kept value (repeatable)"],
      ["--yes", "confirm the rollback (required)"],
      HEALTH(), JSON_FLAG
    ],
    remote: "With --control-plane: see omega deploy --help --all for the remote form and its flags.",
    examples: [
      "omega deploy rollback 3 --local-docker --name ux --yes",
      "omega deploy rollback 3 --local-docker --name ux --secret API_KEY --yes"
    ]
  });
}

/** `omega deploy teardown --help`: remove a local deployment. */
export function teardownHelp(): string {
  return render({
    usage: ["omega deploy teardown --local-docker [--name <name>] [--env-name <env>] [flags]",
      "  (--yes | --keep-data)"],
    about: [
      "Removes the deployment's containers, images, run store, access token, kept secrets and network.",
      "Without --yes or --keep-data it shows what it would delete and asks; with --json, or in a shell",
      "that cannot answer, it refuses instead."
    ],
    flags: [
      LOCAL_DOCKER, PROJECT, NAME, ENV_NAME, PREFIX,
      ["--keep-data", "keep runs, the access token, kept secrets and images (no --yes)"],
      ["--yes", "delete all of it without asking; this is permanent"],
      JSON_FLAG
    ],
    remote: "With --control-plane: see omega deploy --help --all for the remote form and its flags.",
    examples: [
      "omega deploy teardown --local-docker --name ux --keep-data",
      "omega deploy teardown --local-docker --name ux --yes"
    ]
  });
}

export function localStatusHelpLines(): string[] {
  return [
    "  omega deploy status --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--json]",
    "                     Show a deployment's revision, container state and health.",
    "                     Without --env-name, also show the named environments of --name (or of the project).",
    "                     If only environments exist, exit 0 if all are live, or 1 otherwise.",
    "                     If a base deployment also exists, exit 0 if it and all its environments are live."
  ];
}

/**
 * The page `omega deploy <args>` with --help or -h prints, when a command has its own; undefined leaves the routing in
 * deploy-command.ts as it was (the env page, or the full reference). --all, --full and --internal ask for the reference.
 */
export function deployCommandHelp(args: readonly string[]): string | undefined {
  if (FULL_HELP_FLAGS.some((flag) => args.includes(flag))) return undefined;
  const first = args[0];
  if (first === undefined || first.startsWith("-")) return args.includes("--local-docker") ? localDeployHelp() : undefined;
  if (first === "env") {
    // A control-plane env change has its own flags: the control-plane env page (deploy-env.ts) lists them.
    if (args.some((arg) => CONTROL_PLANE_FLAGS.includes(arg) || arg.startsWith("--control-plane="))) return undefined;
    const verb = args.slice(1).find((arg) => ENV_VERBS.includes(arg));
    return verb === "set" ? envSetHelp() : verb === "unset" ? envUnsetHelp() : undefined;
  }
  return first === "scale" ? scaleHelp() : first === "rollback" ? rollbackHelp() : first === "teardown" ? teardownHelp() : undefined;
}
