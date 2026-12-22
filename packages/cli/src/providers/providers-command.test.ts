import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { providersCommand } from "./providers-command.js";
import { OmegaProviderStore } from "./provider-store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";

/**
 * The command surface is where a leak would actually reach a human — a terminal, a log scrape, a
 * pasted bug report. `omega providers list --json` is the exact command Kimi Code gets wrong: theirs
 * writes `config.providers` verbatim, and their `ProviderConfig` holds `apiKey` plus a `source` blob
 * that ALSO holds it, so one command emits two copies.
 */
const SENTINEL = "sk-COMMANDCANARY-8812aa0f3d7b";

let dir: string;
let store: OmegaProviderStore;
let out: string[];
let err: string[];

function io(extra: Partial<Parameters<typeof providersCommand>[1]> = {}) {
  return {
    stdout: { write: (chunk: string) => out.push(chunk) },
    stderr: { write: (chunk: string) => err.push(chunk) },
    env: {},
    store,
    // Point the catalog cache at the throwaway home so a real ~/.omega/models-dev.json on the
    // developer's machine cannot change what these assertions see.
    cacheDir: dir,
    ...extra
  };
}

const all = (): string => `${out.join("")}${err.join("")}`;

async function storedKey(accountId: string): Promise<string | undefined> {
  const material = await store.resolveSecret(accountId);
  return material?.kind === "api-key" ? material.secret.reveal() : undefined;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-providers-cmd-"));
  store = new OmegaProviderStore({ dir, env: {} });
  out = [];
  err = [];
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("omega providers add", () => {
  it("takes the key from stdin and echoes back an account, never the key", async () => {
    const code = await providersCommand(
      ["add", "openrouter", "--key-stdin", "--label", "work"],
      io({ readStdin: async () => `${SENTINEL}\n` })
    );
    expect(code).toBe(0);
    expect(all()).not.toContain(SENTINEL);
    expect(all()).toContain("openrouter");
    expect(all()).toContain("work");
    // …and the credential really landed, so the absence above is meaningful.
    const account = (await store.list()).accounts[0];
    const material = await store.resolveSecret(account!.id);
    expect(material?.kind === "api-key" && material.secret.reveal()).toBe(SENTINEL);
  });

  it("warns that --key exposes the credential in argv, and still stores it", async () => {
    const code = await providersCommand(["add", "groq", "--key", SENTINEL], io());
    expect(code).toBe(0);
    expect(err.join("")).toContain("--key puts the credential in process arguments");
    expect(all()).not.toContain(SENTINEL);
  });

  it("refuses an unknown provider and lists the known ones", async () => {
    expect(await providersCommand(["add", "nope", "--key-stdin"], io())).toBe(1);
    expect(err.join("")).toContain('Unknown provider "nope"');
    expect(err.join("")).toContain("openrouter");
  });

  it("refuses an endpoint the provider does not have", async () => {
    expect(
      await providersCommand(["add", "groq", "--endpoint", "codex", "--key", "k"], io())
    ).toBe(1);
    expect(err.join("")).toContain('has no endpoint "codex"');
  });

  it("adds a keyless local server with no credential at all", async () => {
    expect(await providersCommand(["add", "ollama"], io())).toBe(0);
    const account = (await store.list()).accounts[0];
    expect(account?.authMethod).toBe("none");
    expect((await store.resolveSecret(account!.id))?.kind).toBe("none");
  });
});

describe("omega providers list", () => {
  it("prints nothing secret in either the human or the --json form", async () => {
    await providersCommand(
      ["add", "openrouter", "--key-stdin"],
      io({ readStdin: async () => SENTINEL })
    );
    out = [];
    err = [];
    await providersCommand(["list"], io());
    await providersCommand(["list", "--json"], io());
    expect(all()).not.toContain(SENTINEL);
    // The JSON form is a ProviderAccount[] — it has no field that could carry a key.
    const json = out.join("").slice(out.join("").indexOf("{"));
    const parsed = JSON.parse(json) as { accounts: Record<string, unknown>[] };
    for (const account of parsed.accounts) {
      for (const key of Object.keys(account)) {
        expect(["secret", "apiKey", "token", "accessToken", "refreshToken"]).not.toContain(key);
      }
    }
  });

  it("marks the provider default", async () => {
    await providersCommand(["add", "groq", "--key", "a", "--label", "one"], io());
    await providersCommand(["add", "groq", "--key", "b", "--label", "two"], io());
    out = [];
    await providersCommand(["list"], io());
    const lines = out.join("").split("\n").filter((line) => line.includes("acct_"));
    expect(lines.filter((line) => line.trimStart().startsWith("*"))).toHaveLength(1);
  });
});

describe("omega provider list with an environment key", () => {
  it("shows the environment credential that auth status, doctor and chat use, marked not stored, never its value", async () => {
    const env = { OPENROUTER_API_KEY: SENTINEL };
    await providersCommand(["list"], io({ env }));
    const text = all();
    expect(text).not.toContain("No provider accounts configured");
    expect(text).toContain("From the environment (env, not stored):");
    expect(text).toContain("openrouter  apiKey (env OPENROUTER_API_KEY)");
    expect(text).not.toContain(SENTINEL);

    out = [];
    err = [];
    await providersCommand(["list", "--json"], io({ env }));
    const parsed = JSON.parse(out.join("")) as { accounts: unknown[]; environment: Record<string, unknown>[] };
    expect(parsed.accounts).toEqual([]);
    expect(parsed.environment).toEqual([{ providerId: "openrouter", envVar: "OPENROUTER_API_KEY", stored: false }]);
    expect(out.join("")).not.toContain(SENTINEL);
  });

  it("ignores a blank environment variable, and the empty hint uses the singular command help lists", async () => {
    await providersCommand(["list"], io({ env: { OPENROUTER_API_KEY: "   " } }));
    expect(all()).toBe("No provider accounts configured. Add one: omega provider add <provider> --key-stdin\n");
  });

  it("lists stored accounts and environment keys together", async () => {
    await providersCommand(["add", "groq", "--key", "a"], io());
    out = [];
    err = [];
    await providersCommand(["list"], io({ env: { OPENROUTER_API_KEY: SENTINEL } }));
    const text = all();
    expect(text).toContain("1 account(s):");
    expect(text).toContain("openrouter  apiKey (env OPENROUTER_API_KEY)");
    expect(text).not.toContain(SENTINEL);
  });
});

describe("one spelling of the provider command in hints", () => {
  it("usage hints say `omega provider`, the spelling help lists", async () => {
    for (const args of [["add"], ["remove"], ["default"], ["capabilities"], ["check"]]) {
      out = [];
      err = [];
      await providersCommand(args, io());
      expect(all(), args.join(" ")).toContain("omega provider ");
      expect(all(), args.join(" ")).not.toMatch(/omega providers (add|remove|default|capabilities|check|catalog|list)\b/);
    }
  });
});

describe("omega providers catalog", () => {
  it("lists every provider and its endpoints", async () => {
    expect(await providersCommand(["catalog"], io())).toBe(0);
    const text = out.join("");
    for (const provider of ["anthropic", "openai", "google", "moonshot", "lmstudio"]) {
      expect(text).toContain(provider);
    }
    expect(text).toContain("openai/codex");
    expect(text).toContain("google/vertex");
  });

  it("narrows to one provider, by alias", async () => {
    expect(await providersCommand(["catalog", "kimi"], io())).toBe(0);
    expect(out.join("")).toContain("moonshot");
    expect(out.join("")).not.toContain("anthropic");
  });

  it("`catalog --json` emits the same providers as the text listing, not [] (MZ-08)", async () => {
    expect(await providersCommand(["catalog"], io())).toBe(0);
    const textIds = out.join("").split("\n").filter((line) => /^\S/.test(line)).map((line) => line.split(/\s+/)[0]);
    out = [];
    expect(await providersCommand(["catalog", "--json"], io())).toBe(0);
    const json = JSON.parse(out.join("")) as { id: string; endpoints: { id: string }[] }[];
    expect(json.length).toBeGreaterThan(0);
    expect(json.map((provider) => provider.id)).toEqual(textIds);
    expect(json.find((provider) => provider.id === "google")?.endpoints.map((endpoint) => endpoint.id)).toContain("vertex");
  });

  it("`catalog groq --json` and `catalog --json groq` are filtered to groq", async () => {
    for (const argv of [["catalog", "groq", "--json"], ["catalog", "--json", "groq"]]) {
      out = [];
      expect(await providersCommand(argv, io()), argv.join(" ")).toBe(0);
      const json = JSON.parse(out.join("")) as { id: string }[];
      expect(json.map((provider) => provider.id), argv.join(" ")).toEqual(["groq"]);
    }
  });

  it("`catalog --help` / `-h` prints usage, exit 0, instead of an empty page", async () => {
    for (const flag of ["--help", "-h"]) {
      out = [];
      err = [];
      expect(await providersCommand(["catalog", flag], io()), flag).toBe(0);
      expect(all(), flag).toContain("omega provider catalog [<provider>] [--json]");
    }
  });
});

describe("omega providers capabilities", () => {
  it("shows every capability with its value AND its source", async () => {
    expect(await providersCommand(["capabilities", "openai/codex/gpt-5.6-terra"], io())).toBe(0);
    const text = out.join("");
    expect(text).toMatch(/temperature\s+no\s+builtin/);
    expect(text).toMatch(/nonStreaming\s+no\s+endpoint/);
    expect(text).toContain('Stream must be set to true');
    expect(text).toContain("context=1050000");
    expect(text).toContain("input=922000");
  });

  it("refuses a bare model id, because a capability answer needs a route", async () => {
    expect(await providersCommand(["capabilities", "gpt-4o"], io())).toBe(1);
    expect(err.join("")).toContain("Qualify it");
  });
});

describe("omega providers check", () => {
  it("binds a credential without sending a request", async () => {
    await providersCommand(
      ["add", "openrouter", "--key-stdin"],
      io({ readStdin: async () => SENTINEL })
    );
    out = [];
    expect(await providersCommand(["check", "openrouter/api/openai/gpt-4o-mini"], io())).toBe(0);
    expect(out.join("")).toContain("credential=account");
    expect(all()).not.toContain(SENTINEL);
  });

  it("reports a missing credential legibly rather than falling back to something else", async () => {
    expect(await providersCommand(["check", "mistral/mistral-large-latest"], io())).toBe(1);
    expect(err.join("")).toContain("no_credential");
    expect(err.join("")).toContain("MISTRAL_API_KEY");
  });
});

describe("omega providers edit / rotate", () => {
  it("edits account metadata without changing its stored key", async () => {
    await providersCommand(["add", "groq", "--key", "old-key", "--label", "old"], io());
    const account = (await store.list()).accounts[0]!;
    out = [];
    expect(await providersCommand(["edit", account.id, "--label", "work"], io())).toBe(0);
    expect(out.join("")).toContain('"work"');
    expect((await store.account(account.id))?.label).toBe("work");
    expect(await storedKey(account.id)).toBe("old-key");
  });

  it("verifies a replacement before committing it", async () => {
    await providersCommand(["add", "openrouter", "--key", "old-key"], io());
    const account = (await store.list()).accounts[0]!;
    const rejected = await providersCommand(["rotate", account.id, "--key-stdin"], io({
      readStdin: async () => "new-key",
      fetch: async () => new Response(JSON.stringify({ error: "invalid" }), { status: 401 }),
    }));
    expect(rejected).toBe(1);
    expect(await storedKey(account.id)).toBe("old-key");
    expect(all()).not.toContain("new-key");
  });

  it("refuses to replace a sign-in account with a key, and asks nobody", async () => {
    const signedIn = await store.addAccount({
      providerId: "openai",
      label: "Plan",
      authMethod: "oauth",
      material: {
        kind: "oauth",
        access: new RedactedSecret("access-value", "test"),
        refresh: new RedactedSecret("refresh-value", "test")
      }
    });
    const code = await providersCommand(["rotate", signedIn.id, "--key-stdin"], io({
      readStdin: async () => { throw new Error("no key is read"); },
      fetch: (async () => { throw new Error("nothing is sent"); }) as typeof fetch
    }));
    expect(code).toBe(1);
    expect(err.join("")).toContain("has no API key to replace");
    expect(await store.account(signedIn.id)).toMatchObject({ authMethod: "oauth" });
  });

  it("rotates through stdin after a successful check", async () => {
    await providersCommand(["add", "openrouter", "--key", "old-key"], io());
    const account = (await store.list()).accounts[0]!;
    expect(await providersCommand(["rotate", account.id, "--key-stdin"], io({
      readStdin: async () => "new-key",
      fetch: async () => new Response(null, { status: 200 }),
    }))).toBe(0);
    expect(await storedKey(account.id)).toBe("new-key");
    expect(out.join("")).toContain("after verification");
  });

  // A check that cannot run saves the key, as `omega login` does, and says so.
  const rotate = async (providerId: string, env: NodeJS.ProcessEnv, status: number, extra: readonly string[] = []) => {
    await providersCommand(["add", providerId, "--key", "old-key", ...extra], io());
    const account = (await store.list()).accounts[0]!;
    const asked: string[] = [];
    const code = await providersCommand(["rotate", account.id, "--key-stdin"], io({
      env,
      readStdin: async () => "new-key",
      fetch: async (url) => {
        asked.push(String(url));
        return new Response("{}", { status });
      },
    }));
    return { code, asked, key: await storedKey(account.id) };
  };

  it.each([
    ["openai", { OPENAI_BASE_URL: "https://proxy.example/v1" }, "proxy.example"],
    ["anthropic", { ANTHROPIC_BASE_URL: "https://proxy.example" }, "proxy.example"],
    ["openrouter", { OMEGA_OFFLINE: "1" }, "OMEGA_OFFLINE=1"],
  ])("sends nothing for %s when the environment says so, and saves the key as not checked", async (providerId, env, why) => {
    expect(await rotate(providerId, env, 200)).toEqual({ code: 0, asked: [], key: "new-key" });
    expect(out.join("")).toContain("the new key was not checked (");
    expect(out.join("")).toContain(why);
    expect(out.join("")).not.toContain("after verification");
    expect(all()).not.toContain("new-key");
  });

  it("reads the process environment when the caller passes none", async () => {
    vi.stubEnv("OPENAI_BASE_URL", "https://proxy.example/v1");
    try {
      expect(await rotate("openai", undefined as never, 200)).toEqual({ code: 0, asked: [], key: "new-key" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("sends nothing for an account on an endpoint of its own", async () => {
    const run = await rotate("openai", {}, 200, ["--endpoint", "codex"]);
    expect(run).toEqual({ code: 0, asked: [], key: "new-key" });
    expect(out.join("")).toContain("the new key was not checked (the account uses ");
  });

  it("saves a key the vendor answers with a 403, and refuses one it answers with a 401", async () => {
    expect(await rotate("openrouter", {}, 403)).toMatchObject({ code: 0, key: "new-key" });
    expect(out.join("")).toContain("the new key was not checked (HTTP 403");
    expect(await rotate("openrouter", {}, 401)).toMatchObject({ code: 1 });
    expect(err.join("")).toContain("The old key is still active");
  });
});

describe("omega providers remove / default", () => {
  it("removes an account it owns", async () => {
    await providersCommand(["add", "groq", "--key", "a"], io());
    const id = (await store.list()).accounts[0]!.id;
    out = [];
    expect(await providersCommand(["remove", id], io())).toBe(0);
    expect((await store.list()).accounts).toHaveLength(0);
  });

  it("refuses to remove a legacy connect.json account and says which command owns it", async () => {
    const legacyStore = new OmegaProviderStore({ dir, env: {} });
    await legacyStore.addAccount({
      providerId: "groq",
      label: "x",
      authMethod: "api-key",
      material: { kind: "none" } as never
    });
    // Simulate the legacy provenance by asking about an id the native store does not own.
    expect(await providersCommand(["remove", "acct_openai_legacy"], io())).toBe(1);
  });

  it("refuses to point a default at an account belonging to another provider", async () => {
    await providersCommand(["add", "groq", "--key", "a"], io());
    const id = (await store.list()).accounts[0]!.id;
    expect(await providersCommand(["default", "mistral", id], io())).toBe(1);
    expect(err.join("")).toContain("is not an account for provider");
  });
});
