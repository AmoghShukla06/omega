import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as profiles from "./chat/profiles.js";
import { deployCommand } from "./deploy-command.js";
import * as tokenReader from "./profile-token-file.js";

const root = fileURLToPath(new URL("../../../.omega/deploy-profile-exclusions/", import.meta.url));
const targetRefusal = (command: string) =>
  `omega deploy ${command} needs a deployment: --control-plane <url> --name <name>, or --url <served url> --token-file <path>.`;
const cronRefusal = targetRefusal("cron");

// Valid invocations, including confirmations, so argument validation can't hide a profile read.
// Data verbs use cron's target parser and name themselves in its refusal. GitHub and previews fall back to the profile now
// (DEPLOY_PROFILE_FALLBACK; deploy-profile-connection.test.ts pins them).
const cases = [
  { command: "deploy", args: [], refusal: "omega deploy needs a target:", code: 1 },
  { command: "rotate-token", args: ["rotate-token", "--yes"], refusal: "omega deploy rotate-token needs a control plane:", code: 1 },
  ...[
    ["create", "--schedule", "@daily", "--input", "{}"], ["list"], ["pause", "c1"], ["resume", "c1"],
    ["delete", "c1", "--yes"], ["update", "c1", "--pause"], ["run", "c1"]
  ].map(([verb, ...options]) => ({ command: `cron ${verb}`, args: ["cron", verb!, ...options], refusal: cronRefusal,
    code: verb === "update" || verb === "run" ? 2 : 1 })),
  ...[
    ["threads", "list"], ["threads", "get", "t1"], ["threads", "history", "t1"], ["threads", "export"],
    ["runs", "list"], ["runs", "get", "r1"], ["runs", "export"]
  ].map((args) => ({ command: args.slice(0, 2).join(" "), args, refusal: targetRefusal(args.slice(0, 2).join(" ")), code: 1 }))
];

let dir: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("deploy verbs excluded from active-profile fallback", () => {
  it.each(cases)("$command keeps its missing-target refusal with a configured profile", async ({ command, args, refusal, code }) => {
    await mkdir(root, { recursive: true });
    dir = await mkdtemp(join(root, "case-"));
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: join(dir, "home") };
    profiles.createProfile({ name: "active", env });
    profiles.setActiveProfile(env, "active");
    const connection = { controlPlane: "http://127.0.0.1:18431", controlPlaneTokenFile: join(profiles.profileHome(env), "management") };
    await writeFile(connection.controlPlaneTokenFile, "synthetic-profile-credential", { mode: 0o600 });
    profiles.setProfileConnection(env, "active", connection, profiles.captureProfileRequester(env));

    const argv = [...args, "--name", "sample", "--json"];
    if (command === "deploy" || command === "rotate-token") {
      const project = join(dir, "project");
      await cp(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url), project, { recursive: true });
      argv.push("--project", project);
    }
    const profile = vi.spyOn(profiles, "profileConnection");
    const readToken = vi.spyOn(tokenReader, "readProfileTokenFile");
    const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 403 }));
    const out: string[] = [], err: string[] = [];
    const exit = await deployCommand(argv, { env, print: (line) => out.push(line), printError: (line) => err.push(line) });

    // Inspect counts, not request arguments: diagnostics must never dump Authorization headers.
    expect({ lookups: profile.mock.calls.length, tokenReads: readToken.mock.calls.length, requests: transport.mock.calls.length })
      .toEqual({ lookups: 0, tokenReads: 0, requests: 0 });
    expect(exit).toBe(code);
    expect(out).toEqual([]);
    expect(err).toEqual([expect.stringContaining(refusal)]);
  });
});
