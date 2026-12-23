// A credential ref may not name NODE_V8_COVERAGE (Node hands it to every child process, so the worker env scrub cannot keep a
// credential stored there out of the project worker). The check is one shared helper applied at resolve, in every channel mount,
// so host code calling startAgentServer({ gmail | slack | teams | telegram | whatsapp }) is refused the same way as the CLI.
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RESERVED_CREDENTIAL_ENV_NAMES, isReservedCredentialEnvName } from "./channel-credential-env.js";
import { startAgentServer, type AgentServerOptions } from "../agent-server.js";

const secret = () => randomBytes(32).toString("hex");
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

const ENTRIES = {
  gmail: { deploymentId: "d", entryId: "greet", address: "agent@example.test", pushAudience: "https://deployment.example/channels/gmail/greet",
    pushServiceAccount: "push@fixture.iam.gserviceaccount.com", allowedSenders: ["ada@example.test"],
    clientIdRef: { env: "FIXTURE_ID" }, clientSecretRef: { env: "FIXTURE_SECRET" }, refreshTokenRef: { env: "FIXTURE_REFRESH" } },
  slack: { deploymentId: "d", entryId: "greet", teamId: "T1", appId: "A1", botUserId: "U1", requireMention: false, allowedChannels: [], allowedUsers: [],
    signingSecretRef: { env: "FIXTURE_SIGNING" }, botTokenRef: { env: "FIXTURE_BOT" } },
  teams: { deploymentId: "d", entryId: "greet", appId: "app", allowedTenants: ["t"], allowedUsers: ["u"], appPasswordRef: { env: "FIXTURE_PASSWORD" } },
  telegram: { deploymentId: "d", entryId: "greet", allowedChats: ["12345"], botTokenRef: { env: "FIXTURE_BOT" }, secretTokenRef: { env: "FIXTURE_SECRET" } },
  whatsapp: { deploymentId: "d", entryId: "greet", phoneNumberId: "123456789", allowedNumbers: ["15550001111"],
    verifyTokenRef: { env: "FIXTURE_VERIFY" }, appSecretRef: { env: "FIXTURE_APP" }, accessTokenRef: { env: "FIXTURE_ACCESS" } }
} as const;
// Every credential ref of every kind (lens #6700 P2-1): a guard that checks only some fields, or only the first, must fail.
const REFS = { gmail: ["clientIdRef", "clientSecretRef", "refreshTokenRef"], slack: ["signingSecretRef", "botTokenRef"], teams: ["appPasswordRef"],
  telegram: ["botTokenRef", "secretTokenRef"], whatsapp: ["verifyTokenRef", "appSecretRef", "accessTokenRef"] } as const;
const CASES = (Object.keys(REFS) as Array<keyof typeof REFS>).flatMap((kind) => REFS[kind].map((field) => [kind, field] as const));
const MESSAGES = { gmail: "Gmail", slack: "Slack", teams: "Teams", telegram: "Telegram", whatsapp: "WhatsApp" } as const;
const values = (): Record<string, string> => ({
  FIXTURE_ID: secret(), FIXTURE_SECRET: secret(), FIXTURE_REFRESH: secret(), FIXTURE_SIGNING: secret(), FIXTURE_BOT: `123456789:${secret()}`,
  FIXTURE_PASSWORD: secret(), FIXTURE_VERIFY: secret(), FIXTURE_APP: secret(), FIXTURE_ACCESS: secret()
});
async function start(kind: keyof typeof ENTRIES, name: string | undefined, field: string = REFS[kind][0]) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-reserved-env-")); cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const entry = name === undefined ? ENTRIES[kind] : { ...ENTRIES[kind], [field]: { env: name } };
  const env = { ...values(), ...(name === undefined ? {} : { [name]: secret() }) };
  const server = await startAgentServer({
    projectPath: fileURLToPath(new URL("../../../fixtures/serve-fixture", import.meta.url)), token: secret(), port: 0,
    storePath: path.join(dir, "store.sqlite"), env, [kind]: [entry]
  } as unknown as AgentServerOptions);
  cleanups.push(() => server.close());
  return server;
}

describe("reserved credential environment names at the mount layer", () => {
  it("names only NODE_V8_COVERAGE, compared case-insensitively", () => {
    expect([...RESERVED_CREDENTIAL_ENV_NAMES]).toEqual(["NODE_V8_COVERAGE"]);
    for (const name of ["NODE_V8_COVERAGE", "node_v8_coverage", "Node_V8_Coverage"]) expect(isReservedCredentialEnvName(name)).toBe(true);
    // Host code keeps its own names: the CLI's wider list (PATH, HOME, NODE_*, OMEGA_*) is not applied at the mount layer.
    for (const name of ["PATH", "HOME", "NODE_OPTIONS", "OMEGA_SERVE_TOKEN", "FIXTURE_SECRET", undefined, 7]) expect(isReservedCredentialEnvName(name)).toBe(false);
  });

  it.each(CASES)("startAgentServer refuses a %s %s naming NODE_V8_COVERAGE at resolve, with the exact fixed message", async (kind, field) => {
    for (const name of ["NODE_V8_COVERAGE", "node_v8_coverage"]) {
      const error = await start(kind, name, field).then(() => undefined, (caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(`${MESSAGES[kind]} channel operation failed`);
      expect(JSON.stringify({ message: (error as Error).message, stack: (error as Error).stack })).not.toMatch(/NODE_V8_COVERAGE/i);
    }
  }, 120_000);

  it.each(["gmail", "slack", "teams", "telegram", "whatsapp"] as const)("startAgentServer still accepts ordinary %s ref names", async (kind) => {
    const server = await start(kind, undefined);
    expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+/);
  }, 60_000);
});
