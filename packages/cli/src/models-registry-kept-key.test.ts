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

describe("the entry's key was stored for another models.json", () => {
  const states: [string, (file: string, key: string) => void, string, boolean][] = [
    ["still uses it", (file, key) => writeFileSync(file, naming(key)), "still uses it", false],
    [
      "names another key",
      (file) => writeFileSync(file, naming("other")),
      "no longer uses it",
      true,
    ],
    ["is gone", () => undefined, "is not there any more", true],
    [
      "has a syntax error",
      (file) => writeFileSync(file, "{ not json"),
      "could not be read, so it may still be in use",
      false,
    ],
    [
      "became models.yaml",
      (file, key) =>
        writeFileSync(
          path.join(path.dirname(file), "models.yaml"),
          `providers:\n  one:\n    baseUrl: ${BASE_URL}\n    auth:\n      credential: ${JSON.stringify(key)}\n`,
        ),
      "still uses it",
      false,
    ],
  ];

  for (const flag of ["--global", "--project"]) {
    it.each(states)(`${flag}: the line says that the file %s`, async (_, write, says, command) => {
      const other = path.join(root, "other", "models.json");
      mkdirSync(path.dirname(other));
      const key = await storedFor(other);
      write(other, key);
      writeFileSync(flag === "--global" ? ownFile() : projectFile(), naming(key));
      const { code, out } = await providers(["remove", "one", flag]);
      expect(code).toBe(0);
      const how = command ? `; omega providers remove ${key} deletes it` : "";
      expect(out).toContain(`(account ${key}): it was stored for ${other}, which ${says}${how}.`);
      expect(await accounts()).toEqual([key]);
    });
  }

  it.skipIf(process.getuid?.() === 0)("does not call a folder it may not open empty", async () => {
    const folder = path.join(root, "other");
    mkdirSync(folder);
    const key = await storedFor(path.join(folder, "models.json"));
    writeFileSync(path.join(folder, "models.json"), naming(key));
    writeFileSync(ownFile(), naming(key));
    chmodSync(folder, 0o000);
    const { out } = await providers(["remove", "one"]);
    chmodSync(folder, 0o700);
    expect(out).toContain("could not be read, so it may still be in use.");
  });

  it("prints a path with control characters as plain text", async () => {
    const key = await storedFor(path.join(root, "a\u001b[31m\u202eb\nc", "models.json"));
    writeFileSync(ownFile(), naming(key));
    const { out } = await providers(["remove", "one"]);
    expect(out).toContain(`${path.join(root, "a [31m b c", "models.json")}, which is not there`);
  });
});

describe("the key file is locked or broken", () => {
  const LOCKED = "Timed out after 10000ms waiting for the lock providers.json.lock.";
  class LockedStore extends OmegaProviderStore {
    override async removeAccount(): Promise<boolean> {
      throw new Error(LOCKED);
    }
  }
  const spoil = () => writeFileSync(store.file, "{ not json", { mode: 0o600 });
  const UNREADABLE = "the key file could not be read, so it may still be stored: ";

  it("remove says that the key is still stored, and how to delete it", async () => {
    const key = await storedFor(ownFile());
    writeFileSync(ownFile(), naming(key));
    const locked = new LockedStore({ env });
    const { code, out, err } = await providers(["remove", "one"], { store: locked });
    expect(code).toBe(1);
    expect(out).toContain("Removed provider one");
    expect(out).not.toContain("its stored key was deleted");
    expect(err).toBe(
      `  The stored key of the entry was not deleted (account ${key}): it is still stored, because it could not be deleted (${LOCKED}); omega providers remove ${key} deletes it.\n`,
    );
    expect(await accounts()).toEqual([key]);
  });

  it("remove says that the key may still be stored when the file does not read", async () => {
    const key = await storedFor(ownFile());
    writeFileSync(ownFile(), naming(key));
    spoil();
    const plain = await providers(["remove", "one"]);
    expect(plain.code).toBe(1);
    expect(plain.err).toContain(`(account ${key}): ${UNREADABLE}`);
    writeFileSync(ownFile(), naming(key));
    const json = await providers(["remove", "one", "--json"]);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({
      modelRegistry: {
        action: "provider-remove",
        removedCredential: false,
        keptCredential: key,
        credentialError: expect.stringContaining("not valid JSON"),
      },
    });
  });

  it("a project's entry is removed all the same: its key was never to go", async () => {
    const key = await storedFor(ownFile());
    writeFileSync(projectFile(), naming(key));
    spoil();
    const { code, err } = await providers(["remove", "one", "--project"]);
    expect(code).toBe(0);
    expect(err).toContain(`(account ${key}): ${UNREADABLE}`);
  });

  it("add --replace says it too, also in JSON when the discovery fails", async () => {
    const key = await storedFor(ownFile());
    const args = ["add", "--openai-compatible", BASE_URL, "--id", "one", "--keyless", "--replace"];
    const locked = new LockedStore({ env });
    writeFileSync(ownFile(), naming(key));
    const plain = await providers(args, { store: locked });
    expect(plain.code).toBe(0);
    expect(plain.err).toContain(`(account ${key}): it is still stored, because`);
    writeFileSync(ownFile(), naming(key));
    const json = await providers([...args, "--discover", "--json"], {
      store: locked,
      fetch: async () => new Response("no", { status: 500 }),
    });
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out)).toMatchObject({
      modelRegistry: { keptCredential: key, credentialError: LOCKED, discover: { ok: false } },
    });
  });

  it("a new key that could not be deleted again after a failed save is named", async () => {
    const locked = new LockedStore({ env });
    // The save is refused because the header carries a key in plain text.
    const { code, err } = await providers(
      [
        ...["add", "--openai-compatible", BASE_URL, "--id", "one", "--key-stdin"],
        ...["--header", `Authorization=Bearer ${KEY}`],
      ],
      { store: locked, readStdin: async () => KEY },
    );
    expect(code).toBe(1);
    const [key] = await accounts();
    expect(err).toContain("The new key is still stored, because it could not be deleted");
    expect(err).toContain(`omega providers remove ${key} deletes it.`);
    expect(err).not.toContain(KEY);
  });
});
