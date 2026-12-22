// Cookbook 78: Multi-provider OAuth terms gate & offline-safe credential inspection.
// Keyless and deterministic: run with `node examples/cookbook/78-subscription-oauth-setup/index.mjs`.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain, tempDir } from "../_shared/fixtures.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const CLI_ENTRY = join(REPO_ROOT, "packages/cli/dist/index.js");

function runCli(args, homeDir) {
  const env = {
    ...process.env,
    HOME: homeDir,
    OMEGA_HOME: join(homeDir, ".omega"),
    // No network: login stores the placeholder key unverified instead of checking it with the vendor.
    OMEGA_OFFLINE: "1",
    NO_COLOR: "1"
  };
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GITHUB_TOKEN", "OPENROUTER_API_KEY", "XAI_API_KEY"]) {
    delete env[key];
  }
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], { cwd: homeDir, env, encoding: "utf8" });
}

// `auth status --json` lists one entry per vendor with a `configured` flag.
function anthropicConfigured(statusJson) {
  const vendors = Array.isArray(statusJson.vendors) ? statusJson.vendors : [];
  return vendors.find((entry) => entry.vendor === "anthropic")?.configured === true;
}

export function runSubscriptionOAuthSetupDemo() {
  const homeDir = tempDir("omega-cookbook-78-");

  // 1. Inspect initial unconfigured state (zero secrets, no network).
  const initial = runCli(["auth", "status", "--json"], homeDir);
  const initialJson = JSON.parse(initial.stdout);

  // 2. Verify subscription OAuth fails closed in headless mode without explicit terms acceptance.
  const oauthGate = runCli(["login", "openai", "--oauth", "--headless"], homeDir);

  // 3. Store a placeholder BYOK credential into isolated ~/.omega/connect.json (mode 0600).
  const demoKey = "demo-anthropic-placeholder-9876";
  const stored = runCli(["login", "anthropic", "--api-key", "--key", demoKey], homeDir);
  const connectPath = join(homeDir, ".omega", "connect.json");
  const fileMode = (statSync(connectPath).mode & 0o777).toString(8).padStart(4, "0");

  // 4. Inspect redacted status output (never prints the raw secret).
  const afterLogin = runCli(["auth", "status"], homeDir);
  const rawSecretLeaked = afterLogin.stdout.includes(demoKey) || afterLogin.stderr.includes(demoKey);
  const afterLoginJson = JSON.parse(runCli(["auth", "status", "--json"], homeDir).stdout);

  // 5. Log out cleanly and confirm removal.
  const logout = runCli(["auth", "logout", "--anthropic", "--yes"], homeDir);
  const afterLogout = runCli(["auth", "status", "--json"], homeDir);
  const afterLogoutJson = JSON.parse(afterLogout.stdout);

  return {
    initialExit: initial.status,
    initialConfiguredCount: (Array.isArray(initialJson.vendors) ? initialJson.vendors : []).filter((entry) => entry.configured === true).length,
    initialHasAnthropic: anthropicConfigured(initialJson),
    oauthGateExit: oauthGate.status,
    oauthGateMentionsTerms: /accept-subscription-terms|terms/i.test(`${oauthGate.stdout}\n${oauthGate.stderr}`),
    storeExit: stored.status,
    connectFileMode: fileMode,
    statusShowsAnthropic: anthropicConfigured(afterLoginJson),
    rawSecretLeaked,
    logoutExit: logout.status,
    afterLogoutExit: afterLogout.status,
    afterLogoutHasAnthropic: anthropicConfigured(afterLogoutJson)
  };
}

if (isMain(import.meta.url)) {
  const r = runSubscriptionOAuthSetupDemo();
  console.log(`initial status exit=${r.initialExit} | oauth headless gate exit=${r.oauthGateExit} (terms-gated=${r.oauthGateMentionsTerms})`);
  console.log(`api-key store exit=${r.storeExit} | connect.json mode=${r.connectFileMode} | raw secret leaked=${r.rawSecretLeaked}`);
  console.log(`logout exit=${r.logoutExit} | anthropic credential remaining=${r.afterLogoutHasAnthropic}`);
}
