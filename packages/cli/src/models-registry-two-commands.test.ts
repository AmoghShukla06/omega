import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withFileLock } from "./connect/core-file-lock.js";
import {
  openOverlayForEdit,
  resetModelRegistryCache,
  writeOverlay,
  type ModelRegistryOverlayDocument,
} from "./connect/model-registry-overlay.js";
import { modelsRegistryCommand, providersRegistryCommand } from "./models-registry-command.js";
import { OmegaProviderStore } from "./providers/provider-store.js";

const beforeLock = vi.hoisted(() => ({ run: undefined as (() => void) | undefined }));
vi.mock("./connect/core-file-lock.js", async (original) => {
  const real = await original<typeof import("./connect/core-file-lock.js")>();
  const withFileLock: typeof real.withFileLock = async (...input) => {
    beforeLock.run?.();
    return await real.withFileLock(...input);
  };
  return { ...real, withFileLock };
});

const KEY = "sk-test-two-commands-0123456789abcdef";
const URL_ONE = "https://one.example.test/v1";

let root: string;
let home: string;
let project: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "omega-two-commands-"));
  home = path.join(root, "home");
  project = path.join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  env = { OMEGA_HOME: home, PATH: process.env.PATH ?? "" };
  resetModelRegistryCache();
});

afterEach(() => {
  chmodSync(home, 0o700);
  rmSync(root, { recursive: true, force: true });
  resetModelRegistryCache();
});

type Command = typeof modelsRegistryCommand;

async function run(command: Command, args: string[], extra: Record<string, unknown> = {}) {
  let text = "";
  const write = (chunk: string) => {
    text += chunk;
  };
  const io = { stdout: { write }, stderr: { write }, env, cwd: project, ...extra };
  return { code: await command(args, io), text };
}
const models = (args: string[], extra?: Record<string, unknown>) =>
  run(modelsRegistryCommand, args, extra);
const providers = (args: string[], extra?: Record<string, unknown>) =>
  run(providersRegistryCommand, args, extra);

const saved = (): ModelRegistryOverlayDocument => {
  const opened = openOverlayForEdit("global", { env, projectRoot: project });
  if (!opened.ok) throw new Error(opened.errors.join());
  return opened.overlay.doc;
};
const addOne = (...more: string[]) => ["add", "--openai-compatible", URL_ONE, "--id", ...more];

/** A key store that starts a second command once the first one has read models.json and before it writes it. */
class SecondCommandStore extends OmegaProviderStore {
  second: ReturnType<typeof run> | undefined;
  constructor(private readonly start: () => ReturnType<typeof run>) {
    super({ env });
  }
  override async addAccount(...input: Parameters<OmegaProviderStore["addAccount"]>) {
    this.second = this.start();
    return await super.addAccount(...input);
  }
}

describe.each(["models.json", "models.yaml"])("two commands changing %s at once", (name) => {
  const COMMENT = "# written by hand\n";
  beforeEach(() => {
    if (name === "models.yaml") writeFileSync(path.join(home, name), `${COMMENT}version: 1\n`);
  });
  afterEach(() => {
    const text = readFileSync(path.join(home, name), "utf8");
    expect(text.startsWith(COMMENT)).toBe(name === "models.yaml");
  });

  it("keeps the provider of one and the model of the other", async () => {
    const store = new SecondCommandStore(() => models(["add", "gpt-9", "--provider", "openai"]));
    const first = await providers(addOne("one", "--key-stdin"), {
      store,
      readStdin: async () => KEY,
    });
    const second = await store.second!;
    expect([first.code, second.code]).toEqual([0, 0]);
    expect(Object.keys(saved().providers ?? {})).toEqual(["one"]);
    expect(saved().models).toEqual([{ id: "gpt-9", provider: "openai" }]);
  });

  it("saves nothing once another command took over its lock and saved", async () => {
    class SlowStore extends OmegaProviderStore {
      override async addAccount(...input: Parameters<OmegaProviderStore["addAccount"]>) {
        const account = await super.addAccount(...input);
        const old = new Date(Date.now() - 60_000);
        utimesSync(path.join(home, "models.json.lock"), old, old);
        expect((await models(["add", "gpt-9", "--provider", "openai"])).code).toBe(0);
        return account;
      }
    }
    const first = await providers(addOne("one", "--key-stdin"), {
      store: new SlowStore({ env }),
      readStdin: async () => KEY,
    });
    expect(first.code).toBe(1);
    expect(first.text).toContain(`${name} changed while this command ran. Run it again`);
    expect(saved().models).toEqual([{ id: "gpt-9", provider: "openai" }]);
    expect(saved().providers).toBeUndefined();
    expect((await new OmegaProviderStore({ env }).list()).accounts).toEqual([]);
  });

  it("does not bring back a provider the other one removed", async () => {
    const plain = new OmegaProviderStore({ env });
    await providers(addOne("gone", "--key-stdin"), { store: plain, readStdin: async () => KEY });
    const store = new SecondCommandStore(() => providers(["remove", "gone"], { store: plain }));
    await providers(addOne("one", "--key-stdin"), { store, readStdin: async () => KEY });
    expect((await store.second!).code).toBe(0);
    expect(Object.keys(saved().providers ?? {})).toEqual(["one"]);
    expect((await plain.list()).accounts.map(({ providerId }) => providerId)).toEqual(["one"]);
  });

  it("keeps a change made while a key is typed", async () => {
    const first = await providers(addOne("one", "--key-stdin"), {
      readStdin: async () => {
        expect((await models(["hide", "openai/gpt-4o"])).code).toBe(0);
        return KEY;
      },
    });
    expect(first.code).toBe(0);
    expect(saved().hide).toEqual(["openai/gpt-4o"]);
    expect(Object.keys(saved().providers ?? {})).toEqual(["one"]);
  });

  it("stores no key when the other one took the id while the key was typed", async () => {
    const first = await providers(addOne("one", "--key-stdin"), {
      readStdin: async () => {
        expect((await providers(addOne("one", "--auth-env", "ONE_KEY"))).code).toBe(0);
        return KEY;
      },
    });
    expect(first.code).toBe(2);
    expect(first.text).toContain("pass --replace to redefine it");
    expect(saved().providers?.one?.auth).toEqual({ env: "ONE_KEY" });
    expect((await new OmegaProviderStore({ env }).list()).accounts).toEqual([]);
  });

  it("files no models for a provider removed while they were being read", async () => {
    await providers(addOne("one", "--keyless"));
    const found = await providers(["discover", "one"], {
      fetch: async () => {
        expect((await providers(["remove", "one"])).code).toBe(0);
        return new Response(JSON.stringify({ object: "list", data: [{ id: "m-1" }] }), {
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(found.code).toBe(1);
    expect(found.text).toContain("one was changed or removed");
    expect(saved().providers ?? {}).toEqual({});
    expect(saved().models ?? []).toEqual([]);
  });

  it("loses no change of six processes", async () => {
    const dist = path.resolve(import.meta.dirname, "..", "dist", "models-registry-command.js");
    const script = `
      const { modelsRegistryCommand } = await import(${JSON.stringify(pathToFileURL(dist).href)});
      const quiet = { write() {} };
      for (let n = 0; n < 8; n += 1) {
        const args = ["add", "m-" + process.argv[1] + "-" + n, "--provider", "openai"];
        const code = await modelsRegistryCommand(args, { stdout: quiet });
        if (code !== 0) process.exit(code);
      }
    `;
    const codes = await Promise.all(
      Array.from(
        { length: 6 },
        (_, index) =>
          new Promise((resolve) => {
            const args = ["--input-type=module", "-e", script, String(index)];
            spawn(process.execPath, args, { env, cwd: project, stdio: "ignore" }).on(
              "close",
              resolve,
            );
          }),
      ),
    );
    expect(codes).toEqual([0, 0, 0, 0, 0, 0]);
    expect(saved().models).toHaveLength(48);
    expect(readdirSync(home).filter((name) => name.includes(".lock"))).toEqual([]);
  }, 60_000);
});

describe("a file that is not the one that was read", () => {
  const open = () => {
    const opened = openOverlayForEdit("global", { env, projectRoot: project });
    if (!opened.ok) throw new Error(opened.errors.join());
    opened.overlay.doc = { ...opened.overlay.doc, hide: ["mine"] };
    return opened.overlay;
  };
  const JSON_FILE = JSON.stringify({ hide: ["a"] });
  it.each([
    ["another value", "models.json", JSON_FILE, "models.json", JSON.stringify({ hide: ["b"] })],
    ["another comment", "models.yaml", "hide: [a]\n", "models.yaml", "hide: [a] # mine\n"],
    ["a first file", undefined, "", "models.json", JSON_FILE],
    ["a second file", "models.json", JSON_FILE, "models.yaml", "hide: [b]\n"],
  ])("is not written over: %s", (_what, name, text, other, now) => {
    if (name !== undefined) writeFileSync(path.join(home, name), text);
    const overlay = open();
    writeFileSync(path.join(home, other), now);
    const before = readdirSync(home);
    expect(writeOverlay(overlay)).toMatchObject({
      ok: false,
      errors: [expect.stringContaining("changed while this command ran. Run it again")],
    });
    expect(readdirSync(home)).toEqual(before);
    expect(readFileSync(path.join(home, other), "utf8")).toBe(now);
  });

  it("does not come back after it was removed, and one overlay can be saved twice", () => {
    writeFileSync(path.join(home, "models.json"), JSON_FILE);
    const overlay = open();
    expect(writeOverlay(overlay).ok).toBe(true);
    overlay.doc = { ...overlay.doc, hide: ["mine", "too"] };
    expect(writeOverlay(overlay).ok).toBe(true);
    expect(saved().hide).toEqual(["mine", "too"]);
    rmSync(path.join(home, "models.json"));
    expect(writeOverlay(overlay).ok).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  });
});

describe("the lock on models.json", () => {
  it.skipIf(process.getuid?.() === 0)("says so when the folder takes no lock", async () => {
    writeFileSync(path.join(home, "models.json"), JSON.stringify({ hide: ["a"] }));
    chmodSync(home, 0o500);
    const result = await models(["hide", "b"]);
    expect(result.code).toBe(1);
    expect(result.text).toBe(`Not saved: could not lock the model registry in ${home}: EACCES\n`);
    expect(saved().hide).toEqual(["a"]);
  });

  it("makes the folder again when a refused command removed it first", async () => {
    const folder = path.join(project, ".omega");
    let removals = 2;
    beforeLock.run = () => {
      if (removals > 0) rmdirSync(folder);
      removals -= 1;
    };
    try {
      const result = await models(["hide", "a", "--project"]);
      expect(result.text).not.toContain("could not lock");
      expect(result.code).toBe(0);
    } finally {
      beforeLock.run = undefined;
    }
    expect(readdirSync(folder)).toContain("models.json");
  });

  it("leaves no folder in a project for a refused change, a dry run or a question", async () => {
    const list = path.join(root, "list.json");
    writeFileSync(list, JSON.stringify({ object: "list", data: [{ id: "m-1" }] }));
    const refused = ["compaction", "--auto-compact", "500", "--project"];
    expect((await models(refused)).code).toBe(2);
    const dryRun = ["import", list, "--format", "openai", "--provider", "openai", "--dry-run"];
    expect((await models([...dryRun, "--project"])).code).toBe(0);
    expect((await models(["compaction", "--project"])).code).toBe(0);
    expect(existsSync(path.join(project, ".omega"))).toBe(false);
  });
});

describe("omega providers edit", () => {
  it("waits for a command that is saving and keeps its change", async () => {
    expect((await providers(addOne("one", "--keyless"))).code).toBe(0);
    const file = path.join(home, "models.json");
    let edit: ReturnType<typeof run> | undefined;
    await withFileLock(`${file}.lock`, async () => {
      const read = saved();
      edit = providers(["edit", "one", "--label", "One"]);
      await new Promise((resolve) => setTimeout(resolve, 200));
      writeFileSync(file, JSON.stringify({ ...read, hide: ["openai/gpt-4o"] }));
    });
    expect((await edit)?.code).toBe(0);
    expect(saved()).toMatchObject({
      hide: ["openai/gpt-4o"],
      providers: { one: { label: "One" } },
    });
  });

  it("changes one line of a models.yaml", async () => {
    const text = (label: string) => `# the lab's box
version: 1
providers:
  lab:
    baseUrl: http://127.0.0.1:9/v1
    capabilities: { temperature: false } # it takes no temperature
    label: ${label} # shown in the list
`;
    const file = path.join(home, "models.yaml");
    writeFileSync(file, text("Lab"));
    const result = await providers(["edit", "lab", "--label", "Bench"]);
    expect(result).toMatchObject({ code: 0 });
    expect(readFileSync(file, "utf8")).toBe(text("Bench"));
  });
});
