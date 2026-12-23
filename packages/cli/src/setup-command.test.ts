import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { chatCommand } from "./chat-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { DEFAULT_MODELS } from "./connect/backend.js";
import { CONNECT_OAUTH_VENDORS } from "./connect/providers.js";
import { OmegaConnectStore } from "./connect/store.js";
import { setupCommand } from "./setup-command.js";
import type { SandboxNetworkNoneHostInput } from "@omega/core";

const RESTRICTED_SETUP_HOST: SandboxNetworkNoneHostInput = {
  platform: "linux",
  probeNamespace: () => ({
    ok: false,
    reason: "unshare: Operation not permitted",
    restriction: { sysctl: "kernel.apparmor_restrict_unprivileged_userns", value: "1", allow: "0" }
  }),
  probeEgressNamespace: () => ({
    ok: false,
    reason: "no ip executable to bring up the namespace loopback",
    missingIp: true
  }),
  probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" })
};
const EGRESS_SETUP_HOST: SandboxNetworkNoneHostInput = {
  platform: "linux",
  probeEgressNamespace: () => ({
    ok: true,
    executable: "/usr/bin/unshare",
    args: ["--user", "--map-root-user", "--net", "--pid", "--fork", "--kill-child", "--"],
    ip: "/usr/sbin/ip",
    setpriv: "/usr/bin/setpriv"
  }),
  probeDocker: () => { throw new Error("Docker must not be probed for local egress"); }
};
const CONFINED_SETUP_HOST: SandboxNetworkNoneHostInput = {
  platform: "darwin",
  hasExecutable: () => true,
  probeDocker: () => { throw new Error("Docker must not be probed on a confined host"); }
};

function capture(): { stdout: { write(v: string): boolean }; text: () => string } {
  const buf: string[] = [];
  return { stdout: { write: (v: string) => (buf.push(v), true) }, text: () => buf.join("") };
}

describe("omega setup project sandbox readiness", () => {
  function writeProject(workspace: string, network: "none" | "egress", completed = true, mode: "local" | "docker" = "local"): void {
    writeFileSync(path.join(workspace, "omega.agent.json"), JSON.stringify({
      id: "fixture-agent",
      model: "echo",
      sandbox: {
        mode,
        root: ".",
        network,
        ...(network === "egress" ? { egressAllowlist: ["api.example.com"] } : {})
      }
    }));
    if (completed) {
      mkdirSync(path.join(workspace, ".omega"), { recursive: true });
      writeFileSync(path.join(workspace, ".omega", "chat.config.json"), JSON.stringify({
        chat: { backend: "openrouter", model: DEFAULT_MODELS.openrouter, setup: { completedAt: "2026-12-19T00:00:00.000Z" } }
      }));
    }
  }

  it.each(["none", "egress"] as const)("does not claim ready when local network %s cannot be enforced", async (network) => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-ws-"));
    try {
      writeProject(workspace, network);
      const out = capture();
      let prompted = false;
      const code = await setupCommand([], {
        stdout: out.stdout,
        env: { OMEGA_HOME: home, OPENROUTER_API_KEY: "sk-or-v1-fake-env-key" } as NodeJS.ProcessEnv,
        store: new OmegaConnectStore({ dir: home }),
        workspaceRoot: workspace,
        isTty: true,
        prompt: async () => (prompted = true, "skip"),
        sandboxNetworkHost: RESTRICTED_SETUP_HOST
      });
      expect(code).toBe(1);
      expect(prompted).toBe(false);
      expect(out.text()).toContain("Not ready to chat");
      if (network === "none") {
        expect(out.text()).toContain("Docker");
        expect(out.text()).toContain("sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0");
        expect(out.text()).toContain('network": "full"');
      } else {
        expect(out.text()).toContain('network "egress"');
        expect(out.text()).toContain("no ip executable");
        expect(out.text()).toContain('network: "full"');
      }
      expect(out.text()).toContain("omega doctor sandbox");
      expect(out.text()).not.toContain("Ready to chat");
      expect(out.text().match(/Fix:/gu)?.length).toBe(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("keeps a local egress project ready only when its exact mechanism is enforceable", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-ws-"));
    try {
      writeProject(workspace, "egress");
      const out = capture();
      const code = await setupCommand([], {
        stdout: out.stdout,
        env: { OMEGA_HOME: home, OPENROUTER_API_KEY: "sk-or-v1-fake-env-key" } as NodeJS.ProcessEnv,
        store: new OmegaConnectStore({ dir: home }),
        workspaceRoot: workspace,
        isTty: false,
        sandboxNetworkHost: EGRESS_SETUP_HOST
      });
      expect(code).toBe(0);
      expect(out.text()).toContain("✓ Credentials ready for: openrouter");
      expect(out.text()).toContain("Ready. Model:");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("keeps a Docker project ready when Docker is usable", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-ws-"));
    try {
      writeProject(workspace, "none", true, "docker");
      const out = capture();
      const code = await setupCommand([], {
        stdout: out.stdout,
        env: { OMEGA_HOME: home, OPENROUTER_API_KEY: "sk-or-v1-fake-env-key" } as NodeJS.ProcessEnv,
        store: new OmegaConnectStore({ dir: home }),
        workspaceRoot: workspace,
        isTty: false,
        sandboxNetworkHost: {
          platform: "darwin",
          hasExecutable: () => true,
          probeDocker: () => ({ usable: true, serverVersion: "29.2.1" })
        }
      });
      expect(code).toBe(0);
      expect(out.text()).toContain("✓ Credentials ready for: openrouter");
      expect(out.text()).toContain("Ready. Model:");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("keeps an enforcing host ready for a completed project", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-home-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-sandbox-ws-"));
    try {
      writeProject(workspace, "none");
      const out = capture();
      const code = await setupCommand([], {
        stdout: out.stdout,
        env: { OMEGA_HOME: home, OPENROUTER_API_KEY: "sk-or-v1-fake-env-key" } as NodeJS.ProcessEnv,
        store: new OmegaConnectStore({ dir: home }),
        workspaceRoot: workspace,
        isTty: false,
        sandboxNetworkHost: CONFINED_SETUP_HOST
      });
      expect(code).toBe(0);
      expect(out.text()).toContain("✓ Credentials ready for: openrouter");
      expect(out.text()).toContain("Ready. Model:");
      expect(out.text()).toContain("Next: omega chat");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});

describe("omega setup (non-interactive pointer)", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-nontty-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-nontty-ws-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  it("prints a compact pointer instead of the contract sheet when there is no terminal", async () => {
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });
    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("omega setup is interactive — run it in a terminal.");
    // login reads the key only from --key (a bare value after --api-key is ignored), and a bare `omega chat` stays on echo.
    expect(text).toContain("Non-interactive: omega login <vendor> --api-key --key <key>, then omega chat --backend <vendor>.");
    expect(text).toMatch(/Local model servers, no key needed: ollama, lmstudio/u);
    expect(text.split("\n").find((line) => line.startsWith("Vendors: "))?.split("Local model servers")[0]).not.toMatch(/ollama|lmstudio/u);
    expect(text).toContain("Vendors: ");
    expect(text).toContain("Details: omega setup --json");
    // The full contract sheet stays behind --json.
    expect(text).not.toContain("chat setup contract:");
    expect(text).not.toContain("Three ways to connect");
    const lines = text.split("\n").filter((line) => line.trim().length > 0);
    expect(lines.length).toBeLessThanOrEqual(5);
  });

  it("keeps the full machine receipt behind --json", async () => {
    const out = capture();
    const code = await setupCommand(["--json"], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.text()) as { setupOnboarding: { protocol: string; supportedVendors: unknown[] } };
    expect(parsed.setupOnboarding.protocol).toBe("omega-setup-chat-onboarding/v0");
    expect(parsed.setupOnboarding.supportedVendors.length).toBeGreaterThan(0);
  });
});

describe("omega setup ends with the model and the one next command", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-ready-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-ready-ws-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  const internals = ["still needs onboarding", "not complete yet", "chat setup contract:", "/setup wizard", "/now --json", "boundary", "Headless:"];

  it("lists all supported connection methods without research-only disclaimers when nothing is configured", async () => {
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: true,
      prompt: async () => "skip"
    });
    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("No model backend is configured yet. Ways to connect:");
    expect(text).toContain(`Subscription / OAuth: ${CONNECT_OAUTH_VENDORS.join(", ")}`);
    expect(text).toContain("omega login <vendor> --oauth");
    expect(text).toContain("omega login openai --reuse");
    expect(text).toContain("omega login opencode --reuse");
    expect(text).toContain("omega login claude");
    expect(text).toContain("omega login --reuse");
    expect(text).toContain("omega login --api-key <key> --gateway-url <url>");
    expect(text).not.toMatch(/research[- ]only/iu);
    expect(text).not.toContain("API keys are the supported path");
    expect(text).not.toContain("recommended, fully supported");
  });

  it("after a stored key: a confirmation, the model and how to change it, then omega chat", async () => {
    const answers = ["openrouter", "sk-or-v1-fake-setup-key"];
    let i = 0;
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: true,
      prompt: async () => answers[i++] ?? ""
    });
    expect(code).toBe(0);
    const text = out.text();
    const tail = text.slice(text.indexOf("✓ Stored openrouter API key."));
    // Nothing after the store but the ready line: no contract sheet and no second vendor list.
    expect(tail).toBe(`✓ Stored openrouter API key.\nReady. Model: ${DEFAULT_MODELS.openrouter} (change with /model). Next: omega chat\n`);
    for (const internal of internals) expect(text).not.toContain(internal);
    expect(text.match(/\bgroq\b/gu)?.length).toBe(1); // the vendor list once, in the intro
    expect(text).not.toContain("sk-or-v1-fake-setup-key");
  });

  it("after a stored Azure key: one line says that the key was not checked", async () => {
    const answers = ["azure", "fake-unchecked-key"];
    let i = 0;
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, AZURE_OPENAI_ENDPOINT: "https://res.example.test" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: true,
      fetch: async () => { throw new Error("nothing to send"); },
      prompt: async () => answers[i++] ?? ""
    });
    expect(code).toBe(0);
    expect(out.text()).toContain("✓ Stored azure API key.\nThe azure API key was not checked: azure has no fixed address its API key can be checked at.\nReady.");
  });

  it("with a key in the environment: the same ready line, naming --backend because nothing picks the vendor yet", async () => {
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OPENROUTER_API_KEY: "sk-or-v1-fake-env-key" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: true,
      prompt: async () => { throw new Error("a ready backend must not prompt"); }
    });
    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("✓ Credentials ready for: openrouter (apiKey via OPENROUTER_API_KEY).\n");
    expect(text.endsWith(`Ready. Model: ${DEFAULT_MODELS.openrouter} (change with /model). Next: omega chat --backend openrouter\n`)).toBe(true);
    for (const internal of internals) expect(text).not.toContain(internal);
    expect(text).not.toContain("sk-or-v1-fake-env-key");
  });

  it("with a key in the environment and the vendor saved as the default: the saved model and a bare omega chat", async () => {
    writeFileSync(path.join(home, "config.json"), JSON.stringify({ backend: "openrouter", model: "meta-llama/llama-3.3-70b-instruct" }));
    const out = capture();
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OPENROUTER_API_KEY: "sk-or-v1-fake-env-key" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    });
    expect(code).toBe(0);
    expect(out.text().endsWith("Ready. Model: meta-llama/llama-3.3-70b-instruct (change with /model). Next: omega chat\n")).toBe(true);
  });

  it("keeps the setup contract behind --verbose and --json", async () => {
    const env = { OMEGA_HOME: home, OPENROUTER_API_KEY: "sk-or-v1-fake-env-key" } as NodeJS.ProcessEnv;
    const verbose = capture();
    expect(await setupCommand(["--verbose"], { stdout: verbose.stdout, env, store: new OmegaConnectStore({ dir: home }), workspaceRoot: workspace, isTty: false })).toBe(0);
    expect(verbose.text()).toContain("Ready. Model: ");
    expect(verbose.text()).toContain("chat setup contract:");
    const json = capture();
    expect(await setupCommand(["--json"], { stdout: json.stdout, env, store: new OmegaConnectStore({ dir: home }), workspaceRoot: workspace, isTty: false })).toBe(0);
    const parsed = JSON.parse(json.text()) as { setupOnboarding: { setupContract: { sequence: string[] } } };
    expect(parsed.setupOnboarding.setupContract.sequence).toContain("/now --json");
  });
});

describe("omega setup --answers rejects an unknown backend before any check or write (F-056)", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-backend-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-backend-ws-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  function io(out: ReturnType<typeof capture>, env: NodeJS.ProcessEnv = {}) {
    return {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OMEGA_PROVIDERS_FILE: path.join(home, "providers.json"), ...env } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      isTty: false
    };
  }

  it("an unknown backend exits 1 and writes no project config", async () => {
    const out = capture();
    const code = await setupCommand(
      ["--answers", JSON.stringify({ backend: "nope-vendor", model: "x" }), "--apply", "--check", "--yes", "--json"],
      io(out)
    );
    expect(code).toBe(1);
    const receipt = (JSON.parse(out.text()) as { setupBootstrap: { ok: boolean; writes: boolean; reason: string; backend: string } }).setupBootstrap;
    expect(receipt).toMatchObject({ ok: false, writes: false, reason: "unknown_backend", backend: "nope-vendor" });
    expect(existsSync(path.join(workspace, ".omega/chat.config.json"))).toBe(false);

    const text = capture();
    expect(await setupCommand(["--answers", JSON.stringify({ backend: "nope-vendor" }), "--dry-run", "--check"], io(text))).toBe(1);
    expect(text.text()).toContain("unknown backend nope-vendor");
  });

  it("the echo backend is unchanged: --apply --check --yes writes the config", async () => {
    const out = capture();
    const code = await setupCommand(
      ["--answers", JSON.stringify({ backend: "echo", model: "echo" }), "--apply", "--check", "--yes", "--json"],
      io(out)
    );
    expect(code).toBe(0);
    expect((JSON.parse(out.text()) as { setupBootstrap: { ok: boolean; writes: boolean } }).setupBootstrap).toMatchObject({ ok: true, writes: true });
    const written = JSON.parse(readFileSync(path.join(workspace, ".omega/chat.config.json"), "utf8")) as { backend?: string };
    expect(written.backend).toBe("echo");
  });

  it("a registered custom provider is not rejected as unknown", async () => {
    writeFileSync(path.join(home, "providers.json"), JSON.stringify({
      providers: [{ id: "my-llm", kind: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", apiKeyEnv: "MY_LLM_KEY", defaultModel: "m1" }]
    }));
    const out = capture();
    const code = await setupCommand(
      ["--answers", JSON.stringify({ backend: "my-llm", model: "m1" }), "--dry-run", "--check", "--json"],
      io(out)
    );
    const receipt = (JSON.parse(out.text()) as { setupBootstrap: { reason?: string } }).setupBootstrap;
    expect(receipt.reason).not.toBe("unknown_backend");
    expect(code).toBe(0);
  });
});

describe("omega setup (interactive) with a local model server", () => {
  let home: string;
  let workspace: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-local-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-local-ws-"));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  /** An Ollama stand-in: `/api/tags` lists `models`, or the connection is refused. Records every URL asked. */
  function ollamaFetch(models: readonly string[] | "refused"): { fetch: typeof fetch; urls: string[] } {
    const urls: string[] = [];
    const impl = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      if (models === "refused") throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify({ models: models.map((name) => ({ name })) }), { status: 200 });
    }) as typeof fetch;
    return { fetch: impl, urls };
  }

  it("does not ask ollama for a key it does not need: Enter asks the server, saves backend and model, and says so", async () => {
    // The wizard asked "Paste your ollama API key" and exited 1 on Enter, while `omega chat --backend ollama` needs none.
    // TUI-B06 (audit FR-04, run s31-setup-ollama): Enter then printed "Nothing stored" and saved nothing, so the
    // next `omega chat` had no model. It now asks the server and saves backend + model in <omega home>/config.json.
    const out = capture();
    const prompts: string[] = [];
    const answers = ["ollama", ""];
    const server = ollamaFetch(["stub-model:latest"]);
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OLLAMA_HOST: "127.0.0.1:18081" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: server.fetch,
      prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "")
    });
    expect(code).toBe(0);
    expect(prompts[1]).toContain("ollama is a local model server and needs no key");
    expect(server.urls).toEqual(["http://127.0.0.1:18081/api/tags"]);
    const file = path.join(home, "config.json");
    expect(out.text()).toContain("ollama is running at http://127.0.0.1:18081 (1 model installed).\n");
    expect(out.text()).toContain(`Saved: \`omega chat\` now uses ollama/stub-model:latest (${file}).\n`);
    expect(out.text()).not.toContain("Nothing stored");
    expect(out.text().slice(out.text().indexOf("ollama is running"))).not.toContain("omega login");
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ backend: "ollama", model: "stub-model:latest" });
    expect(existsSync(path.join(home, "connect.json"))).toBe(false);
  });

  it("keeps the rest of the user config, and writes under its `chat` block when it has one", async () => {
    const file = path.join(home, "config.json");
    writeFileSync(file, `${JSON.stringify({ chat: { plain: true, mcpServers: [{ name: "fs", command: "fs-mcp" }] }, other: 1 })}\n`);
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch(["qwen3:8b", "llama3.3:latest"]).fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      chat: { plain: true, mcpServers: [{ name: "fs", command: "fs-mcp" }], backend: "ollama", model: "llama3.3:latest" },
      other: 1
    });
  });

  it("a server that is not running saves nothing, names the command that starts it, and exits 1", async () => {
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch("refused").fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(1);
    expect(out.text()).toContain(
      "Ollama (local) is not running at http://localhost:11434: start it with `ollama serve`, then run `omega setup` again. Nothing saved.\n"
    );
    expect(existsSync(path.join(home, "config.json"))).toBe(false);
  });

  it("a server that answers without a model list: the model is saved unchecked, and the command says so", async () => {
    // An error or non-JSON answer to /api/tags counts as running with no list. The default model was saved and only
    // "Saved: …" was printed, so nothing said the model had not been checked against the server.
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: (async () => new Response("not json", { status: 500 })) as typeof fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(0);
    const file = path.join(home, "config.json");
    expect(out.text()).toContain(
      "ollama answered at http://localhost:11434 without a model list, so llama3.3 is saved without checking that it is installed.\n" +
      `Saved: \`omega chat\` now uses ollama/llama3.3 (${file}).\n`
    );
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ backend: "ollama", model: "llama3.3" });
  });

  it("a model named in OMEGA_OLLAMA_MODEL must be installed: otherwise nothing is saved and the installed ones are named", async () => {
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home, OMEGA_OLLAMA_MODEL: "qwen3:8b" } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch(["stub-model:latest"]).fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(1);
    expect(out.text()).toContain(
      "qwen3:8b is not installed on Ollama (local) (installed: stub-model:latest): set OMEGA_OLLAMA_MODEL to one of those, " +
      "or run `ollama pull qwen3:8b`. Nothing saved.\n"
    );
    expect(existsSync(path.join(home, "config.json"))).toBe(false);
  });

  it("says when this project's chat config chooses another backend", async () => {
    const projectFile = path.join(workspace, ".omega", "chat.config.json");
    mkdirSync(path.dirname(projectFile), { recursive: true });
    writeFileSync(projectFile, `${JSON.stringify({ chat: { backend: "groq", model: "llama-3.3-70b-versatile" } })}\n`);
    const out = capture();
    const answers = ["ollama", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      fetch: ollamaFetch(["stub-model:latest"]).fetch,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(0);
    expect(out.text()).toContain(
      `Saved ollama/stub-model:latest in ${path.join(home, "config.json")}, but ${projectFile} chooses groq/llama-3.3-70b-versatile ` +
      "for this project: `omega chat --backend ollama --model stub-model:latest` uses ollama here.\n"
    );
  });

  it("an API-key vendor still refuses an empty key", async () => {
    const out = capture();
    const answers = ["groq", ""];
    const code = await setupCommand([], {
      stdout: out.stdout,
      env: {} as NodeJS.ProcessEnv,
      store: new OmegaConnectStore({ dir: home }),
      workspaceRoot: workspace,
      prompt: async () => answers.shift() ?? ""
    });
    expect(code).toBe(1);
    expect(out.text()).toContain("No key entered; nothing stored.");
  });
});

describe("omega setup recognizes Anthropic OAuth as ready and supports interactive OAuth sign-in", () => {
  let home: string;
  let workspace: string;
  let store: OmegaConnectStore;
  const TOKEN = ["sk", "ant", "oat01", "SETUPtoken6363"].join("-");
  const KEY = "sk-ant-api03-SETUPkey6464";
  beforeEach(async () => {
    home = mkdtempSync(path.join(tmpdir(), "omega-setup-token-"));
    workspace = mkdtempSync(path.join(tmpdir(), "omega-setup-token-ws-"));
    store = new OmegaConnectStore({ dir: home });
    await store.acknowledgeTos("2026-12-15T00:00:00.000Z", "anthropic");
    await store.setCredential({
      vendor: "anthropic",
      authMode: "oauth",
      secret: new RedactedSecret(TOKEN, "anthropic-oauth"),
      source: "login",
      meta: { oauthFlow: "anthropic-pkce" }
    });
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  async function run(answers: string[], args: readonly string[] = []): Promise<{ code: number; text: string; prompts: string[] }> {
    const out = capture();
    const prompts: string[] = [];
    const code = await setupCommand(args, {
      stdout: out.stdout,
      env: { OMEGA_HOME: home } as NodeJS.ProcessEnv,
      store,
      workspaceRoot: workspace,
      prompt: async (question: string) => (prompts.push(question), answers.shift() ?? "")
    });
    return { code, text: out.text(), prompts };
  }

  it.skip("legacy Anthropic OAuth quarantine readiness behavior", async () => {
    const r = await run(["skip"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("Not used:");
    expect(r.text).toContain("omega chat --backend claude-code");
    expect(r.text).not.toContain("Credentials ready for: anthropic (oauth, stored).");
    expect(r.text).not.toContain(TOKEN);
  });

  it.skip("legacy API-key replacement over a quarantined Claude OAuth token", async () => {
    const declined = await run(["anthropic", KEY, "n"], ["--add"]);
    expect(declined.code).toBe(1);
    expect(declined.text).toContain("Not stored; the token is kept.");
    expect((await store.load()).credentials.anthropic?.authMode).toBe("oauth");

    const r = await run(["anthropic", KEY, "y"], ["--add"]);
    expect(r.code).toBe(0);
    expect(r.text).toContain("✓ Stored anthropic API key.");
    expect(r.text).not.toContain(KEY);
    const stored = (await store.load()).credentials.anthropic;
    expect(stored?.authMode).toBe("apiKey");
    expect(stored?.secret.reveal()).toBe(KEY);
    expect(JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"))).toMatchObject({ backend: "anthropic" });
  });

  it("typing 'claude oauth' or 'claude-code' in interactive setup connects local Claude Code CLI and saves claude-code as default", async () => {
    const freshHome = mkdtempSync(path.join(tmpdir(), "omega-setup-claude-code-"));
    try {
      const freshStore = new OmegaConnectStore({ dir: freshHome });
      const out = capture();
      const answers = ["claude oauth"];
      const code = await setupCommand([], {
        stdout: out.stdout,
        env: { OMEGA_HOME: freshHome } as NodeJS.ProcessEnv,
        store: freshStore,
        workspaceRoot: workspace,
        isTty: true,
        prompt: async () => answers.shift() ?? "",
        locateClaudeCode: () => ({ ok: true, path: "/usr/local/bin/claude" }),
        probeClaudeCodeAuth: async () => ({
          installed: true,
          binaryPath: "/usr/local/bin/claude",
          loggedIn: true,
          subscriptionType: "max"
        })
      });
      expect(code).toBe(0);
      expect(out.text()).toContain("Claude Code found: /usr/local/bin/claude (signed in · max)");
      expect(out.text()).toContain("Ready. Model: claude-opus-5-5");
      expect((await freshStore.load()).credentials.anthropic).toBeUndefined();
      expect(JSON.parse(readFileSync(path.join(freshHome, "config.json"), "utf8"))).toMatchObject({
        backend: "claude-code",
        model: "claude-opus-5-5"
      });
    } finally {
      rmSync(freshHome, { recursive: true, force: true });
    }
  });

  it("unknown vendor input returns exit code 2 instead of silently saying Skipped", async () => {
    const r = await run(["notavendor"], ["--add"]);
    expect(r.code).toBe(2);
    expect(r.text).toContain("Unknown vendor");
    expect(r.text).not.toContain("Skipped.");
  });

  it("interactive setup lists neutral connection options and lets Enter start OAuth on an OAuth-capable vendor", async () => {
    const freshHome = mkdtempSync(path.join(tmpdir(), "omega-setup-oauth-"));
    try {
      const freshStore = new OmegaConnectStore({ dir: freshHome });
      const out = capture();
      const answers = ["xai", "", "yes"];
      const code = await setupCommand([], {
        stdout: out.stdout,
        env: { OMEGA_HOME: freshHome } as NodeJS.ProcessEnv,
        store: freshStore,
        workspaceRoot: workspace,
        isTty: true,
        pollIntervalMs: 5,
        sleep: async () => undefined,
        prompt: async () => answers.shift() ?? "",
        fetch: (async (url: string | URL) => {
          if (String(url).includes("/device/code")) {
            return Response.json({
              device_code: "xai_setup_dev",
              user_code: "GROK-1234",
              verification_uri: "https://accounts.x.ai/oauth2/device",
              expires_in: 300,
              interval: 1
            });
          }
          return Response.json({ access_token: "xai-setup-access", refresh_token: "xai-setup-refresh", expires_in: 3600 });
        }) as unknown as typeof fetch
      });
      expect(code).toBe(0);
      expect(out.text()).not.toMatch(/research-only|API keys are the supported path|recommended, fully supported/i);
      expect(out.text()).toContain("GROK-1234");
      expect(out.text()).toContain("Ready. Model:");
      expect((await freshStore.load()).credentials.xai?.authMode).toBe("oauth");
    } finally {
      rmSync(freshHome, { recursive: true, force: true });
    }
  });

  it("omega setup --provider google --oauth forwards --client-id and --accept-subscription-terms (and --enterprise-url for Copilot)", async () => {
    const freshHome = mkdtempSync(path.join(tmpdir(), "omega-setup-oauth-flags-"));
    try {
      const freshStore = new OmegaConnectStore({ dir: freshHome });
      const out = capture();
      const seenAuthUrls: string[] = [];
      const seenTokenBodies: string[] = [];
      const code = await setupCommand(
        ["--provider", "google", "--oauth", "--client-id", "my-google-client.apps.googleusercontent.com", "--accept-subscription-terms", "--browser"],
        {
          stdout: out.stdout,
          stderr: out.stdout,
          env: { OMEGA_HOME: freshHome } as NodeJS.ProcessEnv,
          store: freshStore,
          workspaceRoot: workspace,
          isTty: true,
          prompt: async () => "",
          openBrowser: async () => undefined,
          autoCallback: (authorizeUrl) => {
            seenAuthUrls.push(authorizeUrl);
            const parsed = new URL(authorizeUrl);
            return { code: "google-auth-code", state: parsed.searchParams.get("state") ?? "" };
          },
          fetch: (async (_url: string | URL, init?: RequestInit) => {
            seenTokenBodies.push(String(init?.body ?? ""));
            return Response.json({ access_token: "google-setup-tok", refresh_token: "google-setup-ref", expires_in: 3600 });
          }) as unknown as typeof fetch
        }
      );
      expect(code, out.text()).toBe(0);
      expect(seenAuthUrls[0]).toContain("client_id=my-google-client.apps.googleusercontent.com");
      expect(seenTokenBodies[0]).toContain("client_id=my-google-client.apps.googleusercontent.com");
      expect((await freshStore.load()).credentials.google?.authMode).toBe("oauth");

      // Also verify --enterprise-url forwarding for GitHub Copilot
      const gheUrls: string[] = [];
      const gheCode = await setupCommand(
        ["--provider", "github-copilot", "--oauth", "--enterprise-url", "https://ghe.example.com", "--accept-subscription-terms", "--add"],
        {
          stdout: out.stdout,
          stderr: out.stdout,
          env: { OMEGA_HOME: freshHome } as NodeJS.ProcessEnv,
          store: freshStore,
          workspaceRoot: workspace,
          isTty: true,
          pollIntervalMs: 5,
          sleep: async () => undefined,
          prompt: async () => "",
          fetch: (async (url: string | URL) => {
            gheUrls.push(String(url));
            if (String(url).includes("/device/code")) {
              return Response.json({
                device_code: "ghe_dev",
                user_code: "GHE-9999",
                verification_uri: "https://ghe.example.com/login/device",
                expires_in: 300,
                interval: 1
              });
            }
            return Response.json({ access_token: "ghe-tok", token_type: "bearer" });
          }) as unknown as typeof fetch
        }
      );
      expect(gheCode, out.text()).toBe(0);
      expect(gheUrls[0]).toBe("https://ghe.example.com/login/device/code");
    } finally {
      rmSync(freshHome, { recursive: true, force: true });
    }
  });

  it("interactive setup honors OMEGA_OAUTH_GOOGLE_CLIENT_ID env override so Enter enters OAuth instead of refusing", async () => {
    const freshHome = mkdtempSync(path.join(tmpdir(), "omega-setup-google-env-"));
    try {
      const freshStore = new OmegaConnectStore({ dir: freshHome });
      const out = capture();
      const answers = ["google", "", "yes"];
      const seenPrompts: string[] = [];
      const code = await setupCommand(["--browser"], {
        stdout: out.stdout,
        stderr: out.stdout,
        env: { OMEGA_HOME: freshHome, OMEGA_OAUTH_GOOGLE_CLIENT_ID: "env-google-client-id" } as NodeJS.ProcessEnv,
        store: freshStore,
        workspaceRoot: workspace,
        isTty: true,
        prompt: async (q) => {
          seenPrompts.push(q);
          return answers.shift() ?? "";
        },
        openBrowser: async () => undefined,
        autoCallback: (authorizeUrl) => {
          const parsed = new URL(authorizeUrl);
          expect(parsed.searchParams.get("client_id")).toBe("env-google-client-id");
          return { code: "google-env-code", state: parsed.searchParams.get("state") ?? "" };
        },
        fetch: (async () => Response.json({ access_token: "google-env-tok", refresh_token: "google-env-ref", expires_in: 3600 })) as unknown as typeof fetch
      });
      expect(code, out.text()).toBe(0);
      expect(seenPrompts[1]).toContain("or press Enter for OAuth sign-in");
      expect((await freshStore.load()).credentials.google?.authMode).toBe("oauth");
    } finally {
      rmSync(freshHome, { recursive: true, force: true });
    }
  });
});

describe("AC3: setup then plain chat from a second directory with a clean HOME", () => {
  let cleanHome: string;
  let firstDir: string;
  let secondDir: string;
  let server: Server;
  let baseUrl: string;
  const seenAuthHeaders: string[] = [];
  const seenModels: string[] = [];
  const STORED_KEY = ["sk", "proj", "ref1556", "seconddir", "fixture123456"].join("-");

  beforeEach(async () => {
    cleanHome = mkdtempSync(path.join(tmpdir(), "omega-ref1556-home-"));
    firstDir = mkdtempSync(path.join(tmpdir(), "omega-ref1556-dir-a-"));
    secondDir = mkdtempSync(path.join(tmpdir(), "omega-ref1556-dir-b-"));
    seenAuthHeaders.length = 0;
    seenModels.length = 0;

    server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const raw = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seenAuthHeaders.push(String(req.headers.authorization ?? ""));

      if (req.method === "POST" && (url.pathname === "/v1/chat/completions" || url.pathname === "/v1/responses")) {
        const parsed = raw ? (JSON.parse(raw) as { model?: string; stream?: boolean }) : {};
        const model = String(parsed.model ?? "gpt-4o");
        seenModels.push(model);
        if (parsed.stream === true && url.pathname === "/v1/chat/completions") {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`data: ${JSON.stringify({ id: "chatcmpl_ome1556_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { role: "assistant", content: "OME1556_SECOND_DIR_LIVE_OK" }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ id: "chatcmpl_ome1556_1", object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        if (parsed.stream === true && url.pathname === "/v1/responses") {
          const completed = {
            id: "resp_ome1556_1",
            object: "response",
            status: "completed",
            model,
            output: [
              {
                id: "msg_ome1556_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text: "OME1556_SECOND_DIR_LIVE_OK" }]
              }
            ],
            usage: { input_tokens: 14, output_tokens: 6, total_tokens: 20 }
          };
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "OME1556_SECOND_DIR_LIVE_OK" })}\n\n`);
          res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\n`);
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        if (url.pathname === "/v1/responses") {
          res.end(
            JSON.stringify({
              id: "resp_ome1556_1",
              object: "response",
              status: "completed",
              model,
              output: [
                {
                  id: "msg_ome1556_1",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "OME1556_SECOND_DIR_LIVE_OK" }]
                }
              ],
              usage: { input_tokens: 14, output_tokens: 6, total_tokens: 20 }
            })
          );
          return;
        }
        res.end(
          JSON.stringify({
            id: "chatcmpl_ome1556_1",
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "OME1556_SECOND_DIR_LIVE_OK" },
                finish_reason: "stop"
              }
            ],
            usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 }
          })
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `unexpected path ${url.pathname}` } }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP server address");
    baseUrl = `http://127.0.0.1:${addr.port}/v1`;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(cleanHome, { recursive: true, force: true });
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });
  });

  it("persists the default backend during setup in dir A and uses it for plain omega chat in dir B without falling back to echo", async () => {
    const omegaHome = path.join(cleanHome, ".omega");
    const baseEnv: NodeJS.ProcessEnv = {
      HOME: cleanHome,
      USERPROFILE: cleanHome,
      OMEGA_HOME: omegaHome,
      PATH: process.env.PATH,
      OPENAI_BASE_URL: baseUrl
    };

    // 1. Run `omega setup` in firstDir with a clean HOME (no OPENAI_API_KEY in env).
    const setupOut = capture();
    const answers = ["openai", STORED_KEY];
    const setupCode = await setupCommand([], {
      stdout: setupOut.stdout,
      env: baseEnv,
      store: new OmegaConnectStore({ dir: omegaHome }),
      workspaceRoot: firstDir,
      isTty: true,
      prompt: async () => answers.shift() ?? ""
    });
    expect(setupCode).toBe(0);
    expect(setupOut.text()).toContain("✓ Stored openai API key.");

    const configPath = path.join(omegaHome, "config.json");
    expect(existsSync(configPath)).toBe(true);
    expect(JSON.parse(readFileSync(configPath, "utf8"))).toMatchObject({ backend: "openai" });

    // 2. Run plain `omega chat --json` (no --backend flag, no OPENAI_API_KEY env var) from a SECOND directory.
    const chatOut = capture();
    async function* promptStream(): AsyncIterable<string> {
      yield "Say OME1556_SECOND_DIR_LIVE_OK";
    }
    const chatCode = await chatCommand(["--json"], {
      workspace: secondDir,
      env: baseEnv,
      isTty: false,
      stdin: promptStream(),
      stdout: chatOut.stdout
    });

    expect(chatCode).toBe(0);
    expect(seenAuthHeaders).toContain(`Bearer ${STORED_KEY}`);
    expect(seenModels.length).toBeGreaterThan(0);

    const rawOut = chatOut.text().trim();
    const records = rawOut
      .split(/\r?\n/u)
      .filter((l) => l.trim().startsWith("{"))
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    const turnRecord = records.find((r) => typeof r.turn === "number" && typeof r.content === "string");
    expect(turnRecord).toBeDefined();
    const content = String(turnRecord?.content ?? "");
    expect(content).toContain("OME1556_SECOND_DIR_LIVE_OK");
    expect(content).not.toMatch(/^Echo:/u);
    const setupNotice = records.find((r) => r.setupRequired === true);
    expect(setupNotice).toBeUndefined();
    expect(rawOut).not.toContain(STORED_KEY);
  }, 15_000);
});
