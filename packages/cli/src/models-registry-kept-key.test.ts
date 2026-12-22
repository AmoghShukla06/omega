import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetModelRegistryCache } from "./connect/model-registry-overlay.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { providersRegistryCommand } from "./models-registry-command.js";
import { OmegaProviderStore } from "./providers/provider-store.js";

const KEY = ["sk", "test", "made", "up"].join("-");
const BASE_URL = "https://one.example.test/v1";

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;
let store: OmegaProviderStore;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-kept-key-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(path.join(project, ".omega"), { recursive: true });
  env = { OMEGA_HOME: home, PATH: process.env.PATH ?? "" };
  store = new OmegaProviderStore({ env });
  resetModelRegistryCache();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  resetModelRegistryCache();
});

async function providers(args: string[], extra: Record<string, unknown> = {}) {
  let out = "";
  let err = "";
  const code = await providersRegistryCommand(args, {
    stdout: { write: (text: string) => void (out += text) },
    stderr: { write: (text: string) => void (err += text) },
    env,
    cwd: project,
    store,
    ...extra,
  });
  return { code, out, err };
}

/** A key stored for the provider `one` of the models.json at `overlayPath`. */
async function storedFor(overlayPath: string): Promise<string> {
  const account = await store.addAccount({
    providerId: "one",
    label: "one key",
    authMethod: "api-key",
    material: { kind: "api-key", secret: new RedactedSecret(KEY, "one-api-key") },
    meta: { overlayPath, layer: "global" },
  });
  return account.id;
}

const naming = (credential: string) =>
  JSON.stringify({ providers: { one: { baseUrl: BASE_URL, auth: { credential } } } });
const ownFile = () => path.join(home, "models.json");
const projectFile = () => path.join(project, ".omega", "models.json");
const accounts = async () => (await store.list()).accounts.map(({ id }) => id);

describe("a project's entry is removed while your own models.json cannot be read", () => {
  const broken: [string, () => void][] = [
    ["has a syntax error", () => writeFileSync(ownFile(), "{ not json")],
    ["is there twice", () => writeFileSync(path.join(home, "models.yaml"), "version: 1\n")],
  ];
  if (process.getuid?.() !== 0)
    broken.push(["may not be opened", () => chmodSync(ownFile(), 0o000)]);

  it.each(broken)(
    "says so and names no command to delete the key: the file %s",
    async (_, spoil) => {
      const key = await storedFor(ownFile());
      writeFileSync(ownFile(), naming(key));
      writeFileSync(projectFile(), naming(key));
      spoil();
      const result = await providers(["remove", "one", "--project"]);
      expect(result.code).toBe(0);
      expect(result.out).toContain(
        `kept (account ${key}): your own ${ownFile()} could not be read, so your own provider one may still use it (omega models validate).`,
      );
      expect(result.out + result.err).not.toContain("omega providers remove");
      expect(JSON.parse(readFileSync(projectFile(), "utf8"))).toEqual({ version: 1 });
      expect(await accounts()).toEqual([key]);
    },
  );
});
