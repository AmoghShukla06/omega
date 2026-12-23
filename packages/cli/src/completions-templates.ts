/**
 * W4-10 — shell-completion templates. ONE concern: turn a declarative command registry into
 * bash / zsh / fish completion scripts (pure string generators, no IO). The registry below is the
 * single source of truth for the completable command surface; a companion drift test
 * (`completions-command.test.ts`) asserts its command set is exactly the top-level commands the CLI
 * dispatches in `main()`, so a new `omega <command>` can never silently ship without a completion.
 * `withheld` names count toward that set (main() dispatches them, to a refusal) but are never generated.
 * `--continue` completion is DYNAMIC: the generated scripts call `omega completions __continue`,
 * which reads recent session titles from the per-session store (session-store-v2 index). Everything
 * here stays static/pure — the dynamic values are resolved by the command at completion time.
 */

import { chatProviderBackendChoices } from "./chat/provider-catalog.js";

/** A single flag on a command. `dynamic` marks a value source the generated script fetches live. */
export interface CompletionFlagSpec {
  readonly name: string;
  readonly summary: string;
  /** Live value source the shell fetches (only `continue-sessions` today), or a static value list. */
  readonly dynamic?: "continue-sessions";
  readonly values?: readonly string[];
}

export interface CompletionSubcommandSpec {
  readonly name: string;
  readonly summary: string;
}

export interface CompletionCommandSpec {
  readonly name: string;
  readonly summary: string;
  /** Alternate spellings the CLI dispatches to the same handler (counted by the drift test). */
  readonly aliases?: readonly string[];
  readonly subcommands?: readonly CompletionSubcommandSpec[];
  readonly flags?: readonly CompletionFlagSpec[];
}

export interface CompletionSpec {
  readonly commands: readonly CompletionCommandSpec[];
  /**
   * Commands main() dispatches only to a refusal ("not included in the public CLI"). They count toward
   * the drift test's token set (the CLI does dispatch them) but no generated script offers them.
   */
  readonly withheld?: readonly string[];
}

/**
 * Every `omega chat --backend` value the chat provider catalog resolves (local echo/gateway/vertex plus
 * each Connect vendor), read from that catalog so the completion cannot fall behind it. The four
 * long-standing values keep their leading position; the rest follow in catalog order.
 */
const LEADING_CHAT_BACKENDS = ["echo", "anthropic", "openai", "gateway"] as const;
const CHAT_BACKEND_VALUES: readonly string[] = [
  ...LEADING_CHAT_BACKENDS.filter((backend) => chatProviderBackendChoices().includes(backend)),
  ...chatProviderBackendChoices().filter((backend) => !(LEADING_CHAT_BACKENDS as readonly string[]).includes(backend))
];

const CHAT_FLAGS: readonly CompletionFlagSpec[] = [
  { name: "--continue", summary: "resume a saved session (newest, or by title)", dynamic: "continue-sessions" },
  { name: "--session", summary: "open a specific session id" },
  { name: "--model", summary: "model id for this session" },
  { name: "--backend", summary: "model backend", values: CHAT_BACKEND_VALUES },
  { name: "--workspace", summary: "workspace directory" },
  { name: "--worktree", summary: "start in a git worktree of this repo (.omega/worktrees/<name>)" },
  { name: "--json", summary: "machine-readable output" },
  { name: "--no-auto-compact", summary: "leave transcript folding to /compact for this chat" },
  { name: "--no-tui", summary: "use the plain line-mode chat" },
  { name: "--classic", summary: "use the classic chat renderer" },
  { name: "--cost-budget-usd", summary: "advisory warning budget in USD (does not stop lead)" },
  { name: "--max-budget-usd", summary: "hard USD spend cap across lead, delegates, verifiers and retries" },
  { name: "--token-budget", summary: "advisory token warning budget (does not stop lead)" },
  { name: "--input-format", summary: "piped input format: text or jsonl", values: ["text", "jsonl"] },
  { name: "--output-schema", summary: "JSON Schema file to validate the final answer" },
  { name: "--full-access", summary: "grant full tool access (careful)" }
];

/**
 * The completable command surface. Common commands first, each with a true one-line summary; the
 * high-traffic ones carry subcommands/flags. `aliases` mirror the CLI's alternate dispatch spellings
 * so the drift test's union check stays exact.
 */
export const COMPLETION_SPEC: CompletionSpec = {
  commands: [
    { name: "chat", summary: "start the terminal chat experience", flags: CHAT_FLAGS },
    { name: "sessions", summary: "import other coding-agent CLI sessions, or list running chats", subcommands: [
      { name: "import", summary: "import local sessions (--from claude-code|codex)" },
      { name: "inspect", summary: "show the latest prompt and reply of a running chat" },
      { name: "message", summary: "send a message to a running chat" }
    ], flags: [
      { name: "--live", summary: "list the chat sessions running on this machine" }
    ] },
    { name: "setup", summary: "connect a model (guided first-run)", aliases: ["connect", "onboarding", "onboard"] },
    { name: "account", summary: "sign in to a deployment (org, memory, billing)", subcommands: [
      { name: "login", summary: "email one-time code or --password" },
      { name: "status", summary: "re-attach and print what the server says is true" },
      { name: "whoami", summary: "who you are and which org layer you are on" },
      { name: "models", summary: "the org's model roster with published rates" },
      { name: "run", summary: "run a turn on the server under this attachment" },
      { name: "watch", summary: "pick a running turn back up by conversation id" },
      { name: "usage", summary: "this period's spend on the attached ledger" },
      { name: "org", summary: "manage organization members (list, invite, role, remove)" },
      { name: "logout", summary: "forget the session on this machine" }
    ] },
    { name: "login", summary: "store a model API key", flags: [
      { name: "--api-key", summary: "store an API key (masked prompt, or --key <value>; stdin is not read)" },
      { name: "--reuse", summary: "reuse an existing stored key" },
      { name: "--oauth", summary: "sign in via OAuth" }
    ] },
    { name: "auth", summary: "manage stored model credentials", subcommands: [
      { name: "login", summary: "store credentials" },
      { name: "status", summary: "show configured credentials (no secrets)" },
      { name: "logout", summary: "remove stored credentials" }
    ] },
    { name: "providers", aliases: ["provider"], summary: "model providers, accounts and capabilities", subcommands: [
      { name: "list", summary: "configured provider accounts (never prints a key)" },
      { name: "catalog", summary: "every provider, endpoint and model Omega can route to" },
      { name: "add", summary: "add a provider account (--key-stdin)" },
      { name: "edit", summary: "change an account label or endpoint in place" },
      { name: "rotate", summary: "check and replace an account's stored API key" },
      { name: "remove", summary: "remove a provider account" },
      { name: "default", summary: "set a provider's default account" },
      { name: "capabilities", summary: "what a route supports, and why we believe it" },
      { name: "check", summary: "resolve a model reference without sending a request" }
    ], flags: [
      { name: "--json", summary: "machine-readable output" },
      { name: "--key-stdin", summary: "read the API key from stdin (keeps it out of argv)" },
      { name: "--label", summary: "human-readable account name" },
      { name: "--endpoint", summary: "pin the account to one endpoint" },
      { name: "--default", summary: "make this the provider's default account" }
    ] },
    { name: "doctor", summary: "diagnose your environment", flags: [
      { name: "--fix", summary: "apply safe fixes" },
      { name: "--online", summary: "verify configured provider API keys online" },
      { name: "--server", summary: "check a Studio server instead of this machine" },
      { name: "--token-file", summary: "file holding the server's bearer token" },
      { name: "--timeout", summary: "seconds for the reachability check, then for the route probes" },
      { name: "--json", summary: "machine-readable report" }
    ] },
    { name: "init", summary: "scaffold an agent project (spec, workflow, eval)", flags: [
      { name: "--name", summary: "human-readable agent name" },
      { name: "--id", summary: "agent id (default: derived from the name)" },
      { name: "--model", summary: "default model id" },
      { name: "--brief", summary: "one-line agent brief" },
      { name: "--category", summary: "brief category", values: ["personal", "enterprise", "realtime", "engineering", "research"] },
      { name: "--sandbox", summary: "tool sandbox for the scaffold", values: ["local", "docker", "auto", "none"] },
      { name: "--dir", summary: "target directory (default: the positional dir, else .)" },
      { name: "--force", summary: "overwrite existing scaffold files" },
      { name: "--json", summary: "machine-readable output" }
    ] },
    { name: "run", summary: "run an agent spec", flags: [
      { name: "--spec", summary: "path to the agent spec" },
      { name: "--input", summary: "run input" },
      { name: "--policy", summary: "contract policy", values: ["development", "release", "enterprise"] },
      { name: "--durable", summary: "persist the run" },
      { name: "--json", summary: "machine-readable run receipt (with --durable only)" }
    ] },
    { name: "validate", summary: "validate an agent spec", flags: [
      { name: "--spec", summary: "path to the agent spec" },
      { name: "--json", summary: "machine-readable output" }
    ] },
    { name: "contract", summary: "compute an agent contract" },
    { name: "worker", summary: "drain the durable run worker" },
    { name: "mcp", summary: "manage MCP servers", subcommands: [
      { name: "list", summary: "list configured servers" },
      { name: "get", summary: "show one server" },
      { name: "add", summary: "add a server" },
      { name: "add-json", summary: "add a server from JSON" },
      { name: "remove", summary: "remove a server" },
      { name: "enable", summary: "enable a server for chat" },
      { name: "disable", summary: "disable a server (config kept)" },
      { name: "test", summary: "probe a server (transport/auth/latency)" },
      { name: "trust", summary: "accept a tool a server changed" },
      { name: "login", summary: "OAuth login for a server" },
      { name: "logout", summary: "remove a server login" },
      { name: "serve", summary: "serve an agent to MCP clients" }
    ] },
    { name: "memory", summary: "inspect and edit governed memory", subcommands: [
      { name: "put", summary: "store a memory" },
      { name: "project", summary: "show project memory" },
      { name: "snapshot", summary: "export/review/apply snapshots" },
      { name: "export", summary: "seal the store into a portable bundle" },
      { name: "import", summary: "verify and import a portable bundle" },
      { name: "consolidation", summary: "consolidation rollback tools" }
    ] },
    { name: "model", summary: "model catalog, smoke tests, routing", aliases: ["models"], subcommands: [
      { name: "list", summary: "list known models" },
      { name: "get", summary: "show one model" },
      { name: "smoke", summary: "smoke-test a provider" },
      { name: "conformance", summary: "provider conformance kit" }
    ] },
    { name: "web", summary: "local web chat GUI", aliases: ["gui", "web-chat"], flags: [
      { name: "--backend", summary: "model backend", values: ["echo", "gateway"] },
      { name: "--port", summary: "port to bind" }
    ] },
    { name: "update", summary: "update omega to the latest release", aliases: ["upgrade"], subcommands: [
      { name: "rollback", summary: "put back the version the last update replaced" }
    ], flags: [
      { name: "--check", summary: "check without installing" },
      { name: "--yes", summary: "download, verify and install the newer release" },
      { name: "--json", summary: "machine-readable output" }
    ] },
    { name: "completions", summary: "print a shell completion script", aliases: ["completion"], subcommands: [
      { name: "bash", summary: "bash completion script" },
      { name: "zsh", summary: "zsh completion script" },
      { name: "fish", summary: "fish completion script" },
      { name: "install", summary: "show install instructions" }
    ] },
    { name: "help", summary: "show command help", flags: [{ name: "--all", summary: "the full every-flag reference" }] },
    { name: "version", summary: "print the installed version" },
    { name: "permissions", summary: "review and approve tool permissions", subcommands: [
      { name: "list", summary: "list permission requests" },
      { name: "grants", summary: "list durable grants" },
      { name: "watch", summary: "watch and approve interactively" },
      { name: "approve", summary: "approve one request" }
    ] },
    { name: "personal", summary: "personal service health and recovery", subcommands: [
      { name: "health", summary: "report health" },
      { name: "recover", summary: "recover interrupted runs" },
      { name: "status", summary: "show status" },
      { name: "service", summary: "manage the generated service artifact" }
    ] },
    { name: "society", summary: "run a society of agents" },
    { name: "subagent", summary: "run and replay subagent sessions" },
    { name: "skill", summary: "manage skills", aliases: ["skills"] },
    { name: "hooks", summary: "add, test and import lifecycle hooks", subcommands: [
      { name: "add", summary: "add a command hook to .omega/hooks.json" },
      { name: "test", summary: "run matching hooks with a sample payload and show the decision" },
      { name: "import", summary: "import Claude Code command hooks" }
    ] },
    { name: "config", summary: "reset and undo saved feature settings", subcommands: [
      { name: "reset", summary: "reset one setting or all of them" },
      { name: "undo", summary: "undo the last reset" }
    ] },
    { name: "receipt", summary: "create and verify signed change receipts", aliases: ["receipts"], subcommands: [
      { name: "verify", summary: "verify a receipt file" }
    ] },
    { name: "context", summary: "capture and diff run contexts", aliases: ["contexts"] },
    { name: "prompt", summary: "version and render prompts", aliases: ["prompts"], subcommands: [
      { name: "version", summary: "store a new prompt version" },
      { name: "from-spec", summary: "capture an agent spec's instructions as a prompt version" },
      { name: "list", summary: "prompt versions in the local store, or the prompts on a Studio server" },
      { name: "get", summary: "one prompt version, from the local store or a Studio server" },
      { name: "render", summary: "render a prompt version with values" },
      { name: "diff", summary: "compare two prompt versions" },
      { name: "push", summary: "send local prompt versions to a Studio server" },
      { name: "pull", summary: "copy a Studio server's prompt versions into the local store" }
    ] },
    { name: "release", summary: "build and promote releases", aliases: ["releases"] },
    { name: "deployment", summary: "check deployment health", aliases: ["deployments"] },
    { name: "dev", summary: "open local Studio for a project", aliases: ["studio"] },
    { name: "agents", summary: "run Omega Agents on a workspace task", subcommands: [
      { name: "run", summary: "run one bounded task with an explicit model and workspace" }
    ] },
    { name: "serve", summary: "serve a Studio project in production (bearer token, /health, drain)" },
    { name: "deploy", summary: "bundle and deploy a Studio project", flags: [
      { name: "--env-name", summary: "select a local Docker deployment environment" }
    ], subcommands: [
      { name: "bundle", summary: "write the project's deterministic bundle" },
      { name: "status", summary: "a local Docker deployment's revision and health" },
      { name: "teardown", summary: "remove a local Docker deployment" },
      { name: "restart", summary: "start a control-plane deployment's live revision again" },
      { name: "redeploy", summary: "serve a control-plane deployment's revision again (an older one is a rollback)" },
      { name: "env", summary: "list, pull, set or unset the settings of a live deployment by name" },
      { name: "scale", summary: "set a deployment's replica range or size, or read its scaling events" },
      { name: "sizes", summary: "list a control plane's deployment sizes" },
      { name: "github", summary: "connect, check or disconnect a GitHub source, or rotate its webhook secret" },
      { name: "domains", summary: "list, add, verify or remove a deployment's custom domains" },
      { name: "alerts", summary: "list, create or delete a deployment's alert rules; list notification targets" },
      { name: "sbom", summary: "a deployed revision's SBOM (CycloneDX 1.5)" },
      { name: "vulnerabilities", summary: "a deployed revision's report-only vulnerability findings" },
      { name: "run-limits", summary: "show or set a deployment's run-admission limits" },
      { name: "events", summary: "a deployment's audit trail from its control plane" },
      { name: "run-history", summary: "a deployment's ended runs, newest first, from its control plane's run index" }
    ] },
    { name: "framework", summary: "bundle and check framework apps", aliases: ["frameworks"] },
    { name: "prototype", summary: "no-UI prototype readiness", aliases: ["prototypes"] },
    { name: "first-run", summary: "first-run setup status and evidence", aliases: ["firstrun"] },
    { name: "ide", summary: "connect to a running editor or run ACP", subcommands: [
      { name: "status", summary: "show editor bridge status and active context" },
      { name: "connect", summary: "connect to a running local editor bridge" },
      { name: "context", summary: "read active file, selection, and diagnostics" },
      { name: "diff", summary: "open an inline diff review in the connected editor" },
      { name: "disconnect", summary: "disconnect the saved editor bridge descriptor" },
      { name: "acp", summary: "start the ACP stdio server" }
    ] },
    { name: "acp", summary: "start the bundled Agent Client Protocol stdio server" },
    { name: "plugins", summary: "third-party plugins (declared, sandboxed)", aliases: ["plugin"], subcommands: [
      { name: "list", summary: "list installed plugins" },
      { name: "add", summary: "install a plugin from a manifest directory" },
      { name: "inspect", summary: "show one plugin" },
      { name: "enable", summary: "enable a plugin" },
      { name: "disable", summary: "disable a plugin" },
      { name: "remove", summary: "uninstall a plugin" }
    ] },
    { name: "hub", summary: "Omega Hub entries: copy, run, check", subcommands: [
      { name: "list", summary: "list hub entries" },
      { name: "search", summary: "search hub entries" },
      { name: "show", summary: "show one entry" },
      { name: "add", summary: "copy an entry into this project" },
      { name: "run", summary: "run an entry, keyless or live" },
      { name: "new", summary: "scaffold or remix an entry" },
      { name: "check", summary: "run the hub rules CI runs" },
      { name: "index", summary: "write the hub catalog" }
    ] },
    { name: "speech-provider", summary: "check speech providers", aliases: ["speech-providers", "speech"] },
    { name: "trace", summary: "inspect and review traces", aliases: ["traces"], subcommands: [
      { name: "list", summary: "traces in a trace file, or runs on a Studio server" },
      { name: "get", summary: "one trace's events, or a Studio run's spans or trace tree" },
      { name: "export", summary: "a trace as JSONL or OTLP/JSON, or a Studio run's trace tree" },
      { name: "ship", summary: "send Studio runs' traces to an OTLP/HTTP collector" },
      { name: "communication-review", summary: "review multi-agent communication in a trace" },
      { name: "communication-summary", summary: "summarize multi-agent communication in a trace" }
    ] },
    { name: "proof", summary: "validate and save proof receipts", aliases: ["proofs"] },
    { name: "portable", summary: "portable replay proofs", aliases: ["pcl"] },
    { name: "realtime", summary: "realtime voice sessions" },
    { name: "os", summary: "the OS control plane" },
    { name: "runtime-adapter", summary: "runtime adapters", aliases: ["runtime-adapters"] },
    { name: "runtime-session", summary: "runtime sessions", aliases: ["runtime-sessions"] },
    { name: "worker-runtime", summary: "worker runtime contracts", aliases: ["worker-runtimes", "worker-engine"] },
    { name: "code-worker", summary: "the coding worker", aliases: ["codeworker", "coder"] },
    { name: "workers", summary: "worker recovery" },
    { name: "orchestrate", summary: "orchestrate multi-agent missions", aliases: ["orchestration"] },
    { name: "audit", summary: "read the authorization audit log" },
    { name: "living-agents", summary: "long-lived agents" },
    { name: "experiment", summary: "run experiments", subcommands: [
      { name: "run", summary: "score variants from JSON files" },
      { name: "list", summary: "experiments on the Studio server" },
      { name: "get", summary: "one experiment and its results" },
      { name: "compare", summary: "an experiment against a baseline" },
      { name: "inspect", summary: "inspect examples and regressions" },
      { name: "start", summary: "start an experiment on a dataset" }
    ] },
    { name: "evaluators", summary: "local judge registry and the Studio evaluator registry", subcommands: [
      { name: "add", summary: "save a judge spec under a name" },
      { name: "list", summary: "saved judges" },
      { name: "show", summary: "one saved judge" },
      { name: "remove", summary: "delete a saved judge" },
      { name: "apply", summary: "attach judges to an eval suite" },
      { name: "push", summary: "publish a judge to the Studio registry" },
      { name: "pull", summary: "fetch a judge version from the Studio registry" }
    ] },
    { name: "threads", summary: "Studio threads", subcommands: [
      { name: "list", summary: "threads on the Studio server" },
      { name: "get", summary: "one Studio thread" },
      { name: "count", summary: "how many threads the Studio server has" },
      { name: "state", summary: "a thread's current state" },
      { name: "history", summary: "a thread's checkpoints, newest first" },
      { name: "create", summary: "create a thread" },
      { name: "update", summary: "replace a thread's metadata" },
      { name: "delete", summary: "delete a thread and its runs" },
      { name: "prune", summary: "delete threads by id or age" },
      { name: "copy", summary: "copy a thread" }
    ] },
    { name: "crons", summary: "Studio crons", subcommands: [
      { name: "list", summary: "crons on the Studio server" },
      { name: "search", summary: "crons that match an entry or thread, a page at a time" },
      { name: "count", summary: "how many crons match" }
    ] },
    { name: "assistants", summary: "Studio assistants", subcommands: [
      { name: "list", summary: "assistants of every entry, or of one" },
      { name: "search", summary: "assistants that match a name or metadata, sorted and paged" },
      { name: "count", summary: "how many assistants match" }
    ] },
    { name: "team", summary: "team of agents on a Studio or Omega server", subcommands: [
      { name: "add", summary: "put an agent the entry carries on its team" },
      { name: "list", summary: "the agents an entry carries and whether each is on its team" },
      { name: "stop-reply", summary: "stop one agent reply while it is still answering" }
    ] },
    { name: "prices", summary: "Studio model prices", subcommands: [
      { name: "list", summary: "model prices Studio uses, built in and yours" },
      { name: "set", summary: "set your price for a model" },
      { name: "rm", summary: "remove your price for a model" }
    ] },
    { name: "store", summary: "a server's keyed store, read-only", subcommands: [
      { name: "namespaces", summary: "namespaces in the store, a page at a time" },
      { name: "get", summary: "one item by namespace and key" },
      { name: "search", summary: "items under a namespace prefix, by text or value filter" }
    ] },
    { name: "interrupts", summary: "Studio pauses that wait on a person", subcommands: [
      { name: "list", summary: "interrupts on the Studio server, pending by default" },
      { name: "get", summary: "one interrupt: its question, decisions and answer schema" },
      { name: "resolve", summary: "approve, reject, continue or answer one interrupt" }
    ] },
    { name: "approvals", summary: "Studio approvals: one record for every pause that waits on a yes", subcommands: [
      { name: "list", summary: "approvals on the Studio server, pending by default, a page at a time" },
      { name: "get", summary: "one approval: what it asks, its risk, the decisions it takes and who may decide" },
      { name: "decide", summary: "approve, deny, edit, respond, answer or continue one approval" }
    ] },
    { name: "profiles", summary: "local named profiles and connection metadata", subcommands: [
      { name: "list", summary: "profiles and the active marker" },
      { name: "show", summary: "one profile" },
      { name: "create", summary: "create a named tenant" },
      { name: "use", summary: "select the profile for the next launch" },
      { name: "connection", summary: "set, show or clear connection metadata" }
    ] },
    { name: "datasets", summary: "Studio datasets", subcommands: [
      { name: "list", summary: "datasets on the Studio server" },
      { name: "get", summary: "one dataset and its rows" },
      { name: "export", summary: "rows as JSONL, CSV or LangSmith JSONL to a new file" },
      { name: "import", summary: "add rows from a JSONL or CSV file or a LangSmith export, safe to re-run" },
      { name: "delete", summary: "delete a dataset" },
      { name: "rows", summary: "add, update or remove one row, or keep a run step as a row" }
    ] },
    { name: "sandbox", summary: "Omega-owned hosted sandboxes", subcommands: [
      { name: "list", summary: "Omega-owned E2B and Daytona sandboxes" },
      { name: "tunnel", summary: "the public URL for one sandbox port" },
      { name: "stop", summary: "stop an Omega-owned sandbox" }
    ] },
    { name: "export", summary: "export a workspace agent as a runnable project" },
    { name: "project", summary: "move local chat state between workspaces", subcommands: [
      { name: "export", summary: "write chat sessions and safe chat settings to an archive" },
      { name: "import", summary: "bring an archive into the current workspace" }
    ] },
    { name: "credits", summary: "view account credit balance and usage" },
    { name: "evolve", summary: "inspect and apply harness evolution proposals" },
    { name: "experiments", summary: "run and inspect Studio experiments" },
    { name: "features", summary: "list and toggle feature flags", aliases: ["feature"] },
    { name: "fleet", summary: "manage deployed agent fleets" },
    { name: "logout", summary: "sign out and clear stored credentials" },
    { name: "migrate", summary: "migrate local Omega user data" },
    { name: "subscribe", summary: "manage subscription plans" },
    { name: "telemetry", summary: "inspect or configure CLI telemetry" },
    { name: "theme", summary: "select the terminal color theme" },
    { name: "whoami", summary: "show the active authenticated identity" },
    { name: "channels", summary: "chat channel app manifests (Slack, Teams)" },
    { name: "attribute", summary: "attribution analysis" },
    { name: "gaia", summary: "GAIA benchmark" },
    { name: "gateway", summary: "the gateway service" },
    { name: "agent-mailbox", summary: "agent-to-agent mailbox", aliases: ["mailbox", "mailboxes", "agent-bus"] },
    { name: "delegated-work", summary: "delegated work sessions", aliases: ["delegated"] },
    { name: "learn", summary: "model-learning dataset pipeline (cohort, export, gate, loop)" },
    { name: "learning", summary: "governed learning items from eval and trace feedback" },
    { name: "schema", summary: "generate schemas and bindings" },
    { name: "blueprint", summary: "agent blueprints" },
    { name: "capability-packs", summary: "capability packs", aliases: ["skillpacks"] },
    { name: "workflow", summary: "validate and run workflows" },
    { name: "a2a", summary: "agent-to-agent protocol" },
    { name: "eval", summary: "evaluate an agent spec" },
    { name: "simulate", summary: "simulate scenarios" },
    { name: "optimize", summary: "optimize an agent" },
    { name: "bench", summary: "run benchmarks" },
    { name: "durable-task", summary: "durable scheduled tasks", aliases: ["durable-tasks"] },
    { name: "runs", summary: "list, pause, resume and cancel durable runs, or follow Studio runs", subcommands: [
      { name: "list", summary: "durable runs in a run store, or Studio runs (--filter selects them by expression)" },
      { name: "get", summary: "one durable run" },
      { name: "search", summary: "runs in a run store by question, or on a Studio server by query (status:failed since:7d cost>1)" },
      { name: "pause", summary: "pause a queued or waiting run" },
      { name: "resume", summary: "re-queue a paused run for the next worker" },
      { name: "cancel", summary: "cancel a run" },
      { name: "create", summary: "start a background run on the Studio server" },
      { name: "join", summary: "wait for a Studio run to stop" },
      { name: "stream", summary: "print a Studio run's events" },
      { name: "rerun", summary: "run a Studio run again from its own input" },
      { name: "watch", summary: "follow every run on a Studio server, with a --fail-on CI gate" },
      { name: "diff", summary: "compare two Studio runs step by step" },
      { name: "compare", summary: "replay a Studio run on other models and diff the results, with a CI exit code" },
      { name: "memory", summary: "list, add, update or remove a Studio run's memory records" },
      { name: "feedback", summary: "add, list or remove feedback on a Studio run" },
      { name: "evaluate", summary: "score a finished Studio run with registry evaluators" },
      { name: "evaluations", summary: "list a Studio run's evaluations" },
      { name: "to-dataset", summary: "add a Studio run step to a dataset as a row" },
      { name: "state", summary: "print a Studio run's state, now or at a checkpoint" },
      { name: "checkpoints", summary: "list a Studio run's state history" },
      { name: "fork", summary: "start a new run from a checkpoint of a Studio run" },
      { name: "cost", summary: "what a window of Studio runs cost, with a budget gate" },
      { name: "stats", summary: "latency, error rate and tokens of a window of Studio runs, with CI gates" }
    ] }
  ],
  // Nothing at the top level is withheld: `omega serve` serves a Studio project (serve-command.ts).
  withheld: []
};

export const COMPLETION_SHELLS = ["bash", "zsh", "fish"] as const;
export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

export function isCompletionShell(value: string): value is CompletionShell {
  return (COMPLETION_SHELLS as readonly string[]).includes(value);
}

/** The `--backend` values the bash/zsh `--backend` branch offers (the chat flag's own list). */
const BACKEND_WORDS = CHAT_BACKEND_VALUES.join(" ");

/** Every command spelling the CLI accepts (canonical + aliases) — the drift test's expected set. */
export function completionCommandTokens(spec: CompletionSpec = COMPLETION_SPEC): Set<string> {
  const tokens = new Set<string>();
  for (const command of spec.commands) {
    tokens.add(command.name);
    for (const alias of command.aliases ?? []) {
      tokens.add(alias);
    }
  }
  for (const withheld of spec.withheld ?? []) {
    tokens.add(withheld);
  }
  return tokens;
}

const CONTINUE_HELPER = "omega completions __continue";

/**
 * Recent session titles for `--continue` completion — deduped (first wins), blank-dropped, capped.
 * Pure so it is unit-tested directly; the command feeds it summaries from the session store.
 */
export function continueCompletionValues(
  titles: readonly (string | undefined)[],
  limit = 40
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of titles) {
    const title = raw?.trim();
    if (title === undefined || title.length === 0 || seen.has(title)) {
      continue;
    }
    seen.add(title);
    out.push(title);
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

// --- generators -------------------------------------------------------------

export function generateBashCompletion(spec: CompletionSpec = COMPLETION_SPEC): string {
  const commands = spec.commands.map((c) => c.name).join(" ");
  const arms: string[] = [];
  for (const command of spec.commands) {
    const subs = (command.subcommands ?? []).map((s) => s.name);
    const flags = (command.flags ?? []).map((f) => f.name);
    if (subs.length === 0 && flags.length === 0) {
      continue;
    }
    const lines: string[] = [`    ${command.name})`];
    if (subs.length > 0) {
      lines.push(`      if [ "$COMP_CWORD" -eq 2 ]; then COMPREPLY=( $(compgen -W "${[...subs, ...flags].join(" ")}" -- "$cur") ); return 0; fi`);
    }
    if (flags.length > 0) {
      lines.push(`      COMPREPLY=( $(compgen -W "${flags.join(" ")}" -- "$cur") )`);
    }
    lines.push("      return 0");
    lines.push("      ;;");
    arms.push(lines.join("\n"));
  }
  return `# omega bash completion — generated by \`omega completions bash\`
_omega_complete() {
  local cur prev
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"
  local commands="${commands}"

  if [ "$COMP_CWORD" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    return 0
  fi

  if [ "$prev" = "--continue" ]; then
    local IFS=$'\\n'
    COMPREPLY=( $(compgen -W "$(${CONTINUE_HELPER} 2>/dev/null)" -- "$cur") )
    return 0
  fi
  if [ "$prev" = "--backend" ]; then
    COMPREPLY=( $(compgen -W "${BACKEND_WORDS}" -- "$cur") )
    return 0
  fi

  case "\${COMP_WORDS[1]}" in
${arms.join("\n")}
  esac
  return 0
}
complete -F _omega_complete omega
`;
}

function zshDescribe(name: string, summary: string): string {
  const safe = summary.replace(/:/g, " ").replace(/'/g, "");
  return `    '${name}:${safe}'`;
}

export function generateZshCompletion(spec: CompletionSpec = COMPLETION_SPEC): string {
  const cmdLines = spec.commands.map((c) => zshDescribe(c.name, c.summary)).join("\n");
  const arms: string[] = [];
  for (const command of spec.commands) {
    const subs = command.subcommands ?? [];
    const flags = (command.flags ?? []).map((f) => f.name);
    if (subs.length === 0 && flags.length === 0) {
      continue;
    }
    const lines: string[] = [`    ${command.name})`];
    if (subs.length > 0) {
      lines.push("      if (( CURRENT == 3 )); then");
      lines.push("        local -a _subs");
      lines.push("        _subs=(");
      lines.push(subs.map((s) => `      ${zshDescribe(s.name, s.summary)}`).join("\n"));
      lines.push("        )");
      lines.push("        _describe -t subcommands 'subcommand' _subs");
      if (flags.length > 0) {
        lines.push(`      else`);
        lines.push(`        compadd -- ${flags.join(" ")}`);
        lines.push(`      fi`);
      } else {
        lines.push(`      fi`);
      }
    } else if (flags.length > 0) {
      lines.push(`      compadd -- ${flags.join(" ")}`);
    }
    lines.push("      ;;");
    arms.push(lines.join("\n"));
  }
  return `#compdef omega
# omega zsh completion — generated by \`omega completions zsh\`
_omega() {
  local -a _cmds
  _cmds=(
${cmdLines}
  )
  if (( CURRENT == 2 )); then
    _describe -t commands 'omega command' _cmds
    return
  fi
  if [[ \${words[CURRENT-1]} == --continue ]]; then
    local -a _sessions
    _sessions=(\${(f)"$(${CONTINUE_HELPER} 2>/dev/null)"})
    compadd -a _sessions
    return
  fi
  if [[ \${words[CURRENT-1]} == --backend ]]; then
    compadd ${BACKEND_WORDS}
    return
  fi
  case \${words[2]} in
${arms.join("\n")}
  esac
}
_omega "$@"
`;
}

function fishDesc(summary: string): string {
  return summary.replace(/'/g, "");
}

function fishFlagLine(command: string, flag: CompletionFlagSpec): string {
  const long = flag.name.replace(/^--/, "");
  const base = `complete -c omega -f -n '__fish_seen_subcommand_from ${command}' -l ${long} -d '${fishDesc(flag.summary)}'`;
  if (flag.dynamic === "continue-sessions") {
    return `${base} -x -a '(${CONTINUE_HELPER})'`;
  }
  if (flag.values && flag.values.length > 0) {
    return `${base} -x -a '${flag.values.join(" ")}'`;
  }
  return base;
}

export function generateFishCompletion(spec: CompletionSpec = COMPLETION_SPEC): string {
  const lines: string[] = ["# omega fish completion — generated by `omega completions fish`"];
  for (const command of spec.commands) {
    lines.push(`complete -c omega -f -n '__fish_use_subcommand' -a ${command.name} -d '${fishDesc(command.summary)}'`);
  }
  for (const command of spec.commands) {
    for (const sub of command.subcommands ?? []) {
      lines.push(`complete -c omega -f -n '__fish_seen_subcommand_from ${command.name}' -a ${sub.name} -d '${fishDesc(sub.summary)}'`);
    }
    for (const flag of command.flags ?? []) {
      lines.push(fishFlagLine(command.name, flag));
    }
  }
  return `${lines.join("\n")}\n`;
}

export function generateCompletionScript(shell: CompletionShell, spec: CompletionSpec = COMPLETION_SPEC): string {
  switch (shell) {
    case "bash":
      return generateBashCompletion(spec);
    case "zsh":
      return generateZshCompletion(spec);
    case "fish":
      return generateFishCompletion(spec);
  }
}
