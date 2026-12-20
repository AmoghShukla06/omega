import type { ChatSlashCommand } from "../chat-slash-registry.js";
import { CONNECT_OAUTH_VENDORS } from "../connect/providers.js";
import {
  backendCredentialPosture,
  type ChatBackendCredentialPosture
} from "./backend-credentials.js";
import type { ChatCommandIo } from "./types.js";
import { checkManagedLoginPolicy, inferActiveManagedLoginMethod, inferManagedLoginMethodFromArgs, loadManagedSettings } from "./managed-settings.js";
import { writeOut } from "./utils.js";
import {
  buildWorkflowCockpitSummary,
  type ChatWorkflowCockpitSummary
} from "./workflow-cockpit-summary.js";
import type { ChatWorkflowTurnReceipt } from "./workflow-turn-receipt.js";

const AUTH_PROTOCOL = "omega-chat-auth/v0";

export interface ChatAuthReceipt {
  readonly protocol: typeof AUTH_PROTOCOL;
  readonly generatedAt: string;
  readonly action: "login" | "logout";
  readonly current: {
    readonly provider: string;
    readonly model: string;
    readonly backend?: string;
    /**
     * Whether this backend holds an account credential at all (OMEGA-QA-034).
     *
     * Named `credentialPosture`, not `credentials`, on purpose: a field called `credentials` is
     * presumed by the redaction layer to CONTAIN key material, so the TUI's JSON view rendered
     * `"credentials":"[redacted]"` and hid the very posture this field exists to state. A field
     * that holds a posture must not be named as if it holds the credential — the same reason
     * `tokenBudget` is not treated as a token.
     */
    readonly credentialPosture: ChatBackendCredentialPosture;
  };
  readonly boundary: {
    readonly chatMutatesCredentials: false;
    readonly readsSecrets: false;
    readonly modelTurn: false;
    readonly restartRequired: true;
  };
  readonly requestedArgs: readonly string[];
  readonly workflow?: ChatWorkflowCockpitSummary;
  readonly commands: {
    readonly status: string;
    readonly login: string;
    readonly apiKey: readonly string[];
    /** Supported OAuth / subscription sign-ins (browser PKCE + headless device/code-paste). */
    readonly oauth: readonly string[];
    /** Future AGI AI Gateway one-key sign-in. */
    readonly gateway: string;
    /** Shell reuse of a saved Codex login; this is not an offered full-screen menu action. */
    readonly reuse: readonly string[];
    /**
     * `omega login claude`: opens the Anthropic Console to create a metered API key, then stores the key you paste.
     */
    readonly anthropicConsoleKey: string;
    /**
     * `--anthropic --reuse`: checks that Claude Code is installed and names the route that runs it with
     * your Claude subscription. It imports no login, so it is not listed under `reuse`.
     */
    readonly claudeCodeRouteCheck: string;
    /**
     * The sign-out for THIS session, or null when the running backend holds no account to sign out
     * of (OMEGA-QA-034). A string here is a command the operator can run now; null is the JSON
     * saying the same thing the text surface says, rather than offering a no-op.
     */
    readonly logout: string | null;
    readonly setup: readonly string[];
    readonly smoke: readonly string[];
    /**
     * How to restart into a credentialed backend. Empty on a credential-free backend: restarting
     * with `--backend anthropic` before signing in lands in setup-required, so listing it there
     * proposes an account that does not exist.
     */
    readonly restart: readonly string[];
  };
  /**
   * Why the credential commands above are absent for this session. Present only on a
   * credential-free backend, and worded the same way the text surface words it, so the two surfaces
   * cannot drift apart.
   */
  readonly credentialActionsUnavailable?: string;
  readonly next: readonly string[];
}

export interface AuthSlashCommandInput {
  readonly io: ChatCommandIo;
  readonly json: boolean;
  readonly workspaceRoot: string;
  readonly getProviderId: () => string;
  readonly getModel: () => string;
  readonly getBackend: () => string | undefined;
  readonly getLastWorkflowReceipt?: () => ChatWorkflowTurnReceipt | undefined;
}

export function createAuthSlashCommands<Ctx>(
  input: AuthSlashCommandInput
): { readonly login: ChatSlashCommand<Ctx>; readonly logout: ChatSlashCommand<Ctx> } {
  return {
    login: {
      name: "/login",
      aliases: ["/signin", "/auth"],
      summary: "how to connect a provider \u2014 prints the omega login commands (the full-screen terminal opens the sign-in menu)",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => {
        const parsed = parseAuthArgs(line);
        const authEnv = input.io.env ?? process.env;
        const managed = loadManagedSettings(authEnv);
        if (managed.failClosed === true) {
          const reason = `Managed settings failed closed (${managed.errors.join("; ") || "malformed admin file"}).`;
          if (input.json || parsed.json) {
            writeOut(input.io, `${JSON.stringify({ ok: false, blockedByManagedSettings: true, reason })}\n`);
          } else {
            writeOut(input.io, `Login blocked by managed settings: ${reason}\n`);
          }
          return;
        }
        const requestedProvider = parsed.args.find((arg) => !arg.startsWith("-"));
        const orgFlagIdx = parsed.args.findIndex((arg) => arg === "--org");
        const orgEq = parsed.args.find((arg) => arg.startsWith("--org="));
        const orgId = (orgEq ? orgEq.slice("--org=".length).trim() : (orgFlagIdx >= 0 ? parsed.args[orgFlagIdx + 1]?.trim() : undefined)) || authEnv["OMEGA_ORG_ID"]?.trim();
        const inferredMethod = inferManagedLoginMethodFromArgs(parsed.args) ?? inferActiveManagedLoginMethod({
          ...(requestedProvider !== undefined ? { backend: requestedProvider } : input.getBackend() !== undefined ? { backend: input.getBackend()! } : {}),
          env: authEnv
        });
        const check = checkManagedLoginPolicy(
          managed.settings,
          {
            ...(inferredMethod !== undefined ? { method: inferredMethod } : {}),
            ...(requestedProvider !== undefined ? { provider: requestedProvider } : {}),
            ...(orgId !== undefined && orgId.length > 0 ? { orgId } : {})
          }
        );
        if (!check.allowed) {
          if (input.json || parsed.json) {
            writeOut(input.io, `${JSON.stringify({ ok: false, blockedByManagedSettings: true, reason: check.reason })}\n`);
          } else {
            writeOut(input.io, `Login blocked by managed settings: ${check.reason}\n`);
          }
          return;
        }
        writeOut(input.io, formatAuthReceipt(buildAuthReceipt(input, "login", parsed.args), input.json || parsed.json));
      }
    },
    logout: {
      name: "/logout",
      aliases: ["/signout"],
      summary: "credential logout guidance for this chat process",
      acceptsArgs: true,
      source: "builtin",
      run: (line) => {
        const parsed = parseAuthArgs(line);
        writeOut(input.io, formatAuthReceipt(buildAuthReceipt(input, "logout", parsed.args), input.json || parsed.json));
      }
    }
  };
}

export function buildAuthReceipt(
  input: AuthSlashCommandInput,
  action: ChatAuthReceipt["action"],
  requestedArgs: readonly string[]
): ChatAuthReceipt {
  const backend = input.getBackend();
  const credentialPosture = backendCredentialPosture(input.getProviderId(), backend);
  const workflow = authWorkflowCockpit(input).workflow;
  return {
    protocol: AUTH_PROTOCOL,
    generatedAt: new Date().toISOString(),
    action,
    current: {
      provider: input.getProviderId(),
      model: input.getModel(),
      ...(backend !== undefined ? { backend } : {}),
      credentialPosture
    },
    boundary: {
      chatMutatesCredentials: false,
      readsSecrets: false,
      modelTurn: false,
      restartRequired: true
    },
    requestedArgs: [...requestedArgs],
    ...(workflow !== undefined ? { workflow } : {}),
    commands: {
      status: "omega auth status",
      login: requestedArgs.length > 0 ? `omega login ${formatArgs(requestedArgs)}` : "omega login",
      apiKey: [
        "omega auth login --anthropic --api-key",
        "omega auth login --openai --api-key"
      ],
      oauth: CONNECT_OAUTH_VENDORS.map((vendor) =>
        vendor === "vertex"
          ? "omega auth login --vertex --adc"
          : vendor === "snowflake-cortex"
            ? "omega auth login --snowflake-cortex --oauth --account <account>"
            : `omega auth login --${vendor} --oauth`
      ),
      gateway: "omega login --api-key <key> --gateway-url <url>",
      reuse: [
        "omega auth login --openai --reuse",
        "omega auth login --opencode --reuse",
        "omega auth login --anthropic --reuse"
      ],
      anthropicConsoleKey: "omega login claude",
      claudeCodeRouteCheck: "omega auth login --anthropic --reuse",
      // OMEGA-QA-034 — the JSON half. The text surface already refuses to prescribe a credential
      // logout on a backend with no account; the catalogue beside it still named one, so the two
      // surfaces disagreed about the same session.
      logout: credentialPosture === "credential-free"
        ? null
        : requestedArgs.length > 0 ? `omega auth logout ${formatArgs(requestedArgs)}` : "omega auth logout",
      setup: [
        "omega setup",
        "/setup wizard",
        "/setup plan"
      ],
      smoke: [
        "/setup smoke --json",
        "/setup smoke --live --json"
      ],
      restart: credentialPosture === "credential-free"
        ? []
        : [
            `omega chat --backend anthropic --workspace ${shellArg(input.workspaceRoot)}`,
            `omega chat --backend openai --workspace ${shellArg(input.workspaceRoot)}`
          ]
    },
    ...(credentialPosture === "credential-free"
      ? {
          credentialActionsUnavailable:
            `${input.getProviderId()} answers locally and holds no account, so there is no sign-in to end ` +
            "and no saved credential to restart into. Sign in first with the login commands above."
        }
      : {}),
    next: action === "login"
      ? ["omega login", "omega auth status", "/setup smoke --json", "restart chat with --backend"]
      // OMEGA-QA-034 — drop ONLY the credential revoke when this backend holds no account; the
      // other two steps stay true either way (status reports what is saved, and a restart is how a
      // different backend is picked up).
      : credentialPosture === "credential-free"
        ? ["omega auth status", "start a new chat process"]
        : ["omega auth logout", "omega auth status", "start a new chat process"]
  };
}

export function formatAuthReceipt(receipt: ChatAuthReceipt, json: boolean): string {
  if (json) {
    return `${JSON.stringify({ auth: receipt })}\n`;
  }
  // Human view: what's signed in now + the one command that changes it, run in a terminal (chat
  // never touches credentials itself). The full command matrix stays in --json.
  if (receipt.action === "logout") {
    // OMEGA-QA-034 — a local, offline backend has no account to sign out of. Naming the running
    // backend as "signed in" and prescribing a credential logout was guidance for a no-op.
    if (receipt.current.credentialPosture === "credential-free") {
      return [
        "",
        "  Log out — nothing to sign out of",
        `    Running on: ${receipt.current.provider} · model ${receipt.current.model}`,
        "    That backend answers locally and holds no account, so there is no sign-in to end.",
        `    Check saved credentials: run \`${receipt.commands.status}\` in a terminal.`,
        "    Details: /logout --json",
        ""
      ].join("\n");
    }
    return [
      "",
      "  Log out",
      `    Signed in now: ${receipt.current.provider} · model ${receipt.current.model}`,
      `    How: run \`${receipt.commands.logout ?? receipt.commands.status}\` in a terminal.`,
      "    Then start a new chat — this window keeps the old sign-in until it restarts.",
      "    Details: /logout --json",
      ""
    ].join("\n");
  }
  return [
    "",
    "  Log in — connect an AI model",
    `    Signed in now: ${receipt.current.provider} · model ${receipt.current.model}`,
    `    How: run \`${receipt.commands.login}\` in a terminal (guided), or use an API key:`,
    `      ${receipt.commands.apiKey.join("  ·  ")}`,
    "    Then restart chat — it picks up the new sign-in when it starts.",
    "    Details: /login --json",
    ""
  ].join("\n");
}

function authWorkflowCockpit(input: Pick<AuthSlashCommandInput, "getLastWorkflowReceipt">): {
  readonly workflow?: ChatWorkflowCockpitSummary;
} {
  const receipt = input.getLastWorkflowReceipt?.();
  return receipt !== undefined ? { workflow: buildWorkflowCockpitSummary(receipt) } : {};
}

function parseAuthArgs(line: string): { readonly args: readonly string[]; readonly json: boolean } {
  const args = line.trim().split(/\s+/).slice(1);
  let start = 0;
  let end = args.length;
  let json = false;
  while (start < end && args[start] === "--json") {
    json = true;
    start += 1;
  }
  while (end > start && args[end - 1] === "--json") {
    json = true;
    end -= 1;
  }
  return { args: args.slice(start, end), json };
}

function formatArgs(args: readonly string[]): string {
  return args.map(shellArg).join(" ");
}

function shellArg(value: string): string {
  if (/^[A-Za-z0-9_./:=@+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
