// get-started/installation "What gets written where": every file the CLI, @omega/core and
// @omega/gateway write under the Omega home (~/.omega, or $OMEGA_HOME) or in another per-user place
// is in the table. The test parses packages/{cli,core,gateway}/src (tests left out) and finds each
// source that resolves the Omega home or a per-user directory: a call of connectHomeDir,
// connectBaseHomeDir, profileHome, profileHomeDir or gatewayHomeDir; OMEGA_HOME or an XDG_*_HOME
// variable; homedir() joined with ".omega"; or a path joined with ".config", ".cache", ".local",
// "Library", "LaunchAgents" or "AppData". WRITERS says, for each such source, the names it writes
// there and the other file names its code spells. The test fails when:
//   - a source resolves one of those places and has no WRITERS entry, or an entry's source does not;
//   - a source's code spells a file name (*.json, *.jsonl, *.key, *.lock, ...) that its entry does
//     not list, or an entry lists a name its code no longer spells;
//   - a written name is not in the table, or the table names a ~/.omega path nothing writes.
// Only string literals in code count, never comments. A directory name, and a name built at run
// time (a lock beside a file, a moved-aside corrupt copy, a digest), are not file-name literals, so
// they are listed by hand; the table must still show them.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { freshDir, omega } from "./omega-cli.ts";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));
const PAGE = "docs/public-docs/get-started/installation.md";
const HEADING = "### What gets written where";
const ROOTS = ["packages/cli/src", "packages/core/src", "packages/gateway/src"];
const NOT_SOURCE = /\.(?:test|spec|test-helper|fixture|story)\.tsx?$|\.d\.ts$|-test-support\.ts$/;
const HOME_CALLS = new Set(["connectHomeDir", "connectBaseHomeDir", "profileHome", "profileHomeDir", "gatewayHomeDir"]);
const HOME_VARIABLES = new Set(["OMEGA_HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]);
const PER_USER_SEGMENTS = new Set([".config", ".cache", ".local", "Library", "LaunchAgents", "AppData"]);
/** Sources that mention none of these are not parsed. */
const MENTIONS_A_HOME = /HomeDir|profileHome|OMEGA_HOME|XDG_|homedir|\.config|\.cache|\.local|Library|LaunchAgents|AppData/;
const FILE_NAME = /^[\w@][\w.@-]*\.(?:json|jsonl|key|lock|witness|plist|service|ps1|sqlite)$/;

interface Writer {
  /** What it writes under the Omega home or another per-user place, each spelled as a string literal in its code. */
  readonly writes: readonly string[];
  /** What it writes there under a name built at run time: a lock, a moved-aside corrupt copy, a digest. */
  readonly derived?: readonly string[];
  /** What it writes there under a name another source spells. */
  readonly spelledIn?: { readonly file: string; readonly names: readonly string[] };
  /** File names its code spells that it does not write there: read only, or `<workspace>/.omega/` (the table's first row). */
  readonly other?: readonly string[];
  /** It writes inside a directory this other source resolves (so the scan does not find it). */
  readonly via?: string;
}

const cli = (file: string) => `packages/cli/src/${file}`;

/** Every source that resolves the Omega home or a per-user directory, and what it writes there. Reviewed against the code. */
export const WRITERS: Readonly<Record<string, Writer>> = {
  [cli("connect/store.ts")]: { writes: ["connect.json", "connect.lock", "profiles"] },
  [cli("account/session-store.ts")]: { writes: ["account.json"] },
  [cli("providers/provider-store.ts")]: { writes: ["providers.json", "providers.lock"] },
  [cli("chat/custom-providers/path.ts")]: { writes: ["providers.json"] },
  [cli("providers/catalog-registry.ts")]: { writes: [], other: ["models-dev.json"] },
  [cli("connect/models-dev.ts")]: { writes: ["models-dev.json"], other: ["model-list.json"] },
  [cli("connect/model-list-refresh.ts")]: {
    writes: [],
    spelledIn: { file: cli("connect/models-dev.ts"), names: ["model-list.json"] }
  },
  [cli("connect/model-registry-overlay.ts")]: { writes: ["models.json"] },
  // Logging out also removes the key from the connect.json copies in backups/. It passes the store's directory to the status reader and names auth.json only in its output.
  [cli("auth-command.ts")]: {
    writes: [],
    spelledIn: { file: cli("user-data-migration.ts"), names: ["backups"] },
    other: ["auth.json"]
  },
  // Read-only readers of foreign CLI credential files (~/.codex/auth.json, ~/.local/share/opencode/auth.json,
  // ~/.gemini/oauth_creds.json, ~/.qwen/oauth_creds.json, ~/.config/github-copilot/apps.json).
  [cli("connect/foreign-readers.ts")]: { writes: [], other: ["auth.json", "oauth_creds.json", "apps.json"] },
  // Checks only whether another tool's login file exists; it never opens one and writes nothing.
  [cli("chat/reusable-login.ts")]: { writes: [], other: ["auth.json", "apps.json"] },
  // Reads providers.json to list the added providers; providers/provider-store.ts writes it.
  [cli("connect/providers.ts")]: { writes: [], other: ["providers.json"] },
  [cli("chat/config.ts")]: { writes: ["config.json"], other: ["chat.config.json"] },
  [cli("mcp-command.ts")]: { writes: ["config.json"], other: ["chat.config.json"] },
  // Reads connect.json (connectStorePath in connect/store.ts) to mask saved keys, and writes nothing.
  [cli("connect/stored-secret-values.ts")]: { writes: [] },
  // LaunchServices is read only; studio-open.html is written in the project, not the home.
  [cli("dev/dev-open.ts")]: { writes: [], other: ["com.apple.launchservices.secure.plist"] },
  [cli("update/release-source.ts")]: { writes: [], other: ["config.json"] },
  [cli("update/start-notice.ts")]: { writes: ["update-check.json"], derived: ["update-check.json.corrupt-<time>"] },
  [cli("update/auto-update.ts")]: { writes: ["auto-update.lock", "owner.json"] },
  [cli("update/package-manager-update.ts")]: { writes: ["auto-update.log"], other: ["package.json"] },
  // Reads the size of npm's cache disk (~/.npm); it writes beside the installed package, not in the home.
  [cli("update/staged-install.ts")]: { writes: [], other: ["package.json"] },
  [cli("gateway-auth-store.ts")]: { writes: ["auth.json"] },
  // omega doctor reads who may reach the gateway from these files and writes nothing.
  [cli("doctor/access-control.ts")]: { writes: [], other: ["gateway.json", "gateway-pairing.json", "gateway-identity.json"] },
  [cli("chat/project-instructions.ts")]: { writes: [], other: ["config.json"] },
  [cli("chat/saved-workflows.ts")]: { writes: [] },
  [cli("chat/skill-files.ts")]: { writes: [] },
  [cli("chat/tui/themes.ts")]: { writes: ["config.json", "tui-preferences.json"] },
  [cli("migrate/detect.ts")]: {
    writes: [],
    other: ["settings.json", "opencode.json", "mcp.json", "langgraph.json", "mem0.json", "config.json", "composio.json"]
  },
  [cli("chat/mcp-token-store.ts")]: { writes: ["mcp-tokens.json", "mcp-oauth-receipts.json"] },
  [cli("chat/mcp-secrets.ts")]: { writes: ["mcp-secrets.json"] },
  [cli("plugin-store.ts")]: {
    writes: [],
    spelledIn: { file: "packages/core/src/plugin-registry.ts", names: ["plugins.json"] },
    derived: ["plugins.json.lock"],
    other: ["package.json"]
  },
  [cli("chat/tui/preferences.ts")]: { writes: ["tui-preferences.json"] },
  [cli("chat/auto-compaction.ts")]: { writes: ["tui-preferences.json"] },
  [cli("chat/tui/keymap.ts")]: { writes: ["tui-keymap.json"] },
  [cli("chat/first-touch-hints.ts")]: { writes: ["chat-first-touch-hints.json"] },
  [cli("chat/notify-sinks.ts")]: { writes: ["notify-settings.json"], derived: ["notify-settings.json.corrupt-<time>"] },
  [cli("chat/tui/input-history-store.ts")]: { writes: ["chat-input-history.jsonl"] },
  // The unsent message of each chat session, named by a digest of the session id.
  [cli("chat/tui/composer-draft-store.ts")]: { writes: ["composer-drafts"], derived: ["<digest>.json"] },
  // Cookies and local storage of the browser tools, one file per profile name (browser.profile).
  [cli("chat/browser-profile.ts")]: { writes: ["browser-profiles"], derived: ["<profile>.json"] },
  // One file per running chat, named by its process id; the chat removes it on exit (omega sessions --live).
  [cli("chat/live-sessions.ts")]: { writes: ["live-sessions"], derived: ["<pid>.json"] },
  [cli("chat/directory-trust.ts")]: {
    writes: ["directory-trust", "decisions.json", "directory-trust.key"],
    derived: ["decisions.json.lock", "decisions.json.corrupt-<time>"]
  },
  [cli("chat/directory-trust-command.ts")]: { writes: [] },
  [cli("connect/project-provider-boundary.ts")]: { writes: ["project-providers.json"], derived: ["project-providers.json.lock"], via: cli("chat/directory-trust.ts") },
  [cli("chat/approval-rules.ts")]: { writes: ["approval-rules.key"], other: ["approval-rules.json"] },
  [cli("chat/local-diagnostics.ts")]: { writes: ["local-diagnostics.key"], other: ["local-diagnostics.json"] },
  [cli("chat/session-handoff.ts")]: { writes: ["session-handoff.key"], other: ["handoff-runs.json"] },
  [cli("chat/world-import.ts")]: { writes: ["world-import.key"], other: ["world-import-journal.json"] },
  [cli("chat/skills-signing.ts")]: { writes: ["skill-signing.key"] },
  [cli("chat/skills-registry.ts")]: { writes: ["skills-journal.key"], other: ["skills.json"] },
  [cli("chat/pair-login.ts")]: { writes: ["pairing", "pairings.json", "pairing.key"], derived: ["pairings.json.corrupt-<time>"] },
  [cli("chat/profiles.ts")]: { writes: ["profiles.json", "profiles.key", "brain"], derived: ["profiles.json.corrupt-<time>"] },
  [cli("chat/profile-surface.ts")]: { writes: [] },
  // Read the profile's token files and registry to authenticate a remote call; they write nothing in the home.
  [cli("deploy-profile-connection.ts")]: { writes: [] },
  [cli("runs-remote.ts")]: { writes: [] },
  [cli("studio-connection.ts")]: { writes: [] },
  [cli("studio-read-remote.ts")]: { writes: [] },
  [cli("threads-command.ts")]: { writes: [] },
  [cli("deploy-targets.ts")]: { writes: ["deploy-targets.json"], derived: ["deploy-targets.json.lock"] },
  [cli("user-data-migration.ts")]: {
    writes: ["state-version.json", "backups"],
    other: ["config.json", "connect.json", "chat.config.json", "memory.json", "chat-memory.json", "profiles", "brain"]
  },
  // Asks whether a project's file lies in the home, and writes nothing there.
  [cli("project-data-gate.ts")]: { writes: [] },
  [cli("user-data-migration-probe.ts")]: {
    writes: [],
    other: ["state-version.json", "memory.json", "chat-memory.json", "chat.config.json", "config.json", "connect.json"]
  },
  [cli("update/registry-rollback.ts")]: { writes: ["registry-install-history.json"] },
  [cli("telemetry/config.ts")]: { writes: ["telemetry.json"], other: ["config.json", "chat.config.json"] },
  [cli("society/brain-dir.ts")]: { writes: ["brain"] },
  [cli("chat/trajectdb-bridge.ts")]: {
    writes: ["trajectories", "users", "trajectories.jsonl"],
    derived: ["<user>-<hash>.jsonl"]
  },
  // Read-only / workspace-scoped / confinement policy readers referencing home or $OMEGA_HOME without writing there.
  [cli("chat-command.ts")]: { writes: [], other: ["trajectories.jsonl"] },
  [cli("chat-command/update-notice.ts")]: { writes: [], other: ["config.json"] },
  [cli("chat/tui/fast-boot.tsx")]: {
    writes: [],
    other: ["tui-preferences.json", "config.json", "connect.json", "managed-settings.json", "chat.config.json"]
  },
  [cli("chat/tui/provider-rebind.ts")]: { writes: [] },
  [cli("features/feature-catalog.ts")]: { writes: ["config.json", "tui-preferences.json"], other: ["chat.config.json"] },
  [cli("chat/approval-gate.ts")]: { writes: [] },
  [cli("chat/sandbox-policy.ts")]: { writes: [] },
  [cli("chat/tui/live-controller.ts")]: { writes: [], other: ["trajectories.jsonl"] },
  [cli("skill-inventory.ts")]: { writes: [] },
  "packages/core/src/sandbox-linux-mount-confinement.ts": { writes: [] },
  "packages/core/src/sandbox-shell-confinement.ts": { writes: [] },
  // Only checks where the folders Podman reads in the home folder are.
  "packages/core/src/container-runtime-trust.ts": { writes: [] },
  [cli("society/brain-store.ts")]: {
    writes: ["insights-brain.json", "verified-tree.json", "decompositions-tree.json"],
    // Only read: the chat recalls forged tools from it and writes none.
    other: ["forged-org-tools.json"],
    via: cli("society/brain-dir.ts")
  },
  [cli("capability-packs-command.ts")]: { writes: ["journal-corroboration"], derived: ["<digest>.witness"], other: ["journal.jsonl"] },
  [cli("gateway/gateway-manage.ts")]: { writes: [] },
  // The bot creates each sender's directory (0700) under `<home>/gateway` and passes the chat runner the store paths inside it; the runner writes them.
  [cli("gateway/gateway-command.ts")]: { writes: [] },
  [cli("gateway/gateway-turn-policy.ts")]: { writes: ["gateway"], other: ["chat-sessions.json", "chat-memory.json"] },
  // Read only: it names the user's git credential stores (`~/.config/git/credentials` and others) so a confined review or merge git cannot read them, and writes nothing.
  [cli("delegated-work-git-confinement.ts")]: { writes: [] },
  "packages/gateway/src/fs-stores.ts": { writes: ["gateway.json", "gateway-pairing.json", "gateway-identity.json", "gateway-salt", "gateway-dedupe.json"] },
  "packages/core/src/mcp-config.ts": { writes: [], other: ["config.json"] },
  // The key of the run, session and approval file stores, made on first use when OMEGA_STORE_KEY is not set.
  "packages/core/src/store-encryption.ts": { writes: ["store.key"] },
  "packages/core/src/harness-os/sandbox-docker/provider.ts": { writes: ["container-sandboxes"] },
  "packages/core/src/harness-os/sandbox-docker/workspace-fs.ts": {
    writes: [".omega-container-workspace-ownership"],
    via: "packages/core/src/harness-os/sandbox-docker/provider.ts"
  },
  [cli("hub/registry/config.ts")]: { writes: ["hub.json", "hub"] },
  [cli("hub/registry/blocklist.ts")]: { writes: ["blocklist.json"], via: cli("hub/registry/config.ts") },
  [cli("hub/registry/verify.ts")]: {
    writes: ["refs.json"],
    // Read from the bundle: it lands inside the per-digest copy the table's row names, not beside refs.json.
    other: ["omega.hub.json"],
    via: cli("hub/registry/config.ts")
  },
  [cli("personal-service.ts")]: {
    writes: ["LaunchAgents", "systemd"],
    derived: ["com.omega.omega-personal.plist", "omega-personal.service", "omega-personal.task.ps1"]
  }
};

/** The repository-relative path of every source file under the scanned roots. */
function sources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(path.join(REPO, dir), { withFileTypes: true })) {
      const relative = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist" && entry.name !== "__tests__") walk(relative);
      } else if (/\.tsx?$/.test(entry.name) && !NOT_SOURCE.test(entry.name)) out.push(relative);
    }
  };
  for (const root of ROOTS) walk(root);
  return out.sort();
}

interface Inspected {
  /** The code resolves the Omega home or a per-user directory. */
  readonly resolvesHome: boolean;
  /** Every string literal in the code (comments are not code). */
  readonly literals: ReadonlySet<string>;
}

/** Parse a source and read its code. Unless `parse` is set, a source that mentions no home is not parsed. */
function inspect(file: string, parse = false): Inspected {
  const text = readFileSync(path.join(REPO, file), "utf8");
  const literals = new Set<string>();
  let resolvesHome = false;
  if (!parse && !MENTIONS_A_HOME.test(text)) return { resolvesHome, literals };
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const calleeName = (node: ts.Expression): string | undefined =>
    ts.isIdentifier(node) ? node.text : ts.isPropertyAccessExpression(node) ? node.name.text : undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.add(node.text);
      if (HOME_VARIABLES.has(node.text) && ts.isElementAccessExpression(node.parent)) resolvesHome = true;
    } else if (ts.isIdentifier(node) && HOME_VARIABLES.has(node.text)) {
      resolvesHome = true;
    } else if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name !== undefined && HOME_CALLS.has(name)) resolvesHome = true;
      if (name === "join") {
        const strings = node.arguments.filter(ts.isStringLiteral).map((argument) => argument.text);
        const fromHome = node.arguments.some((argument) => ts.isCallExpression(argument) && calleeName(argument.expression) === "homedir");
        if (strings.some((segment) => PER_USER_SEGMENTS.has(segment)) || (fromHome && strings.includes(".omega"))) resolvesHome = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { resolvesHome, literals };
}

/** The table under "What gets written where": the `code` spans of its Location column, and of all its cells. */
function writtenWhereTable(): { readonly locations: readonly string[]; readonly spans: readonly string[] } {
  const lines = readFileSync(path.join(REPO, PAGE), "utf8").split("\n");
  const start = lines.indexOf(HEADING);
  assert.ok(start >= 0, `${PAGE} has no "${HEADING}" heading`);
  const end = lines.findIndex((line, index) => index > start && /^#{1,6} /.test(line));
  const rows = lines.slice(start + 1, end < 0 ? undefined : end).filter((line) => line.startsWith("|")).slice(2);
  const cells = rows.map((row) => row.split(/(?<!\\)\|/).slice(1, -1));
  const spansOf = (text: string) => [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
  return { locations: cells.flatMap((row) => spansOf(row[0] ?? "")), spans: cells.flatMap((row) => row.flatMap(spansOf)) };
}

/** The path segments of a `code` span: `~/.omega/directory-trust/decisions.json` -> ~, .omega, directory-trust, decisions.json. */
const segments = (span: string): string[] => span.split(/[/\\]/).filter((segment) => segment.length > 0);

test("the installation table lists every file written under the Omega home and in the other per-user places", () => {
  const problems: string[] = [];
  const found = new Map(sources().map((file) => [file, inspect(file)]));
  for (const [file, { resolvesHome }] of found) {
    if (resolvesHome && WRITERS[file] === undefined) {
      problems.push(`${file} resolves the Omega home or a per-user directory: add what it writes there to the table in ${PAGE} and to WRITERS`);
    }
  }
  for (const [file, writer] of Object.entries(WRITERS)) {
    if (!found.has(file)) {
      problems.push(`WRITERS names ${file}, which is not a source under ${ROOTS.join(", ")}`);
      continue;
    }
    const code = writer.via !== undefined ? inspect(file, true) : found.get(file)!;
    if (writer.via !== undefined ? WRITERS[writer.via] === undefined : !code.resolvesHome) {
      problems.push(`${file} no longer resolves the Omega home or a per-user directory, or its \`via\` has no entry: update its WRITERS entry`);
    }
    const listed = new Set([...writer.writes, ...(writer.other ?? [])]);
    for (const name of code.literals) {
      if (FILE_NAME.test(name) && !listed.has(name)) problems.push(`${file} spells "${name}": add it to its writes (and the table) or to its other names`);
    }
    for (const name of listed) if (!code.literals.has(name)) problems.push(`${file} no longer spells "${name}": update its WRITERS entry and the table`);
    if (writer.spelledIn !== undefined) {
      const elsewhere = found.has(writer.spelledIn.file) ? inspect(writer.spelledIn.file, true).literals : new Set<string>();
      for (const name of writer.spelledIn.names) if (!elsewhere.has(name)) problems.push(`${writer.spelledIn.file} no longer spells "${name}" (WRITERS ${file})`);
    }
  }

  const { locations, spans } = writtenWhereTable();
  const shown = new Set(spans.flatMap(segments));
  const written = new Set<string>();
  for (const [file, writer] of Object.entries(WRITERS)) {
    for (const name of [...writer.writes, ...(writer.spelledIn?.names ?? []), ...(writer.derived ?? [])]) {
      written.add(name);
      if (!shown.has(name)) problems.push(`"${name}" (written by ${file}) is not in the table under "${HEADING}" in ${PAGE}`);
    }
  }
  for (const location of locations.filter((span) => span.startsWith("~/.omega/"))) {
    for (const segment of segments(location).slice(2)) {
      if (!segment.includes("<") && !written.has(segment)) problems.push(`the table names \`${location}\`, but no source in WRITERS writes "${segment}"`);
    }
  }
  assert.deepEqual(problems, []);
});

// A per-user read must remain in the census, without being described as a home write.
test("Studio's opener is classified as a per-user reader and its project file is documented", () => {
  assert.deepEqual(WRITERS[cli("dev/dev-open.ts")], {
    writes: [], other: ["com.apple.launchservices.secure.plist"]
  });
  const page = readFileSync(path.join(REPO, PAGE), "utf8");
  const row = page.split("\n").find((line) => line.startsWith("| `<workspace>/.omega/`"));
  assert.ok(row, "the workspace row exists");
  assert.ok(row.includes("`omega dev`"), "Studio writes in the project, not the Omega home");
  assert.ok(row.includes("`studio-open.html`"), "the forwarding page is named in the workspace row");
  assert.ok(row.includes("`omega dev` uses the selected project's directory (`--project`)"), "the selected project is distinct from the command's directory");
  assert.ok(row.includes("`--workflow` uses the command's directory"), "workflow mode uses the command's directory");
});

test("the command the table names for a leftover personal service definition removes it", { skip: process.platform === "win32" }, (t) => {
  const row = readFileSync(path.join(REPO, PAGE), "utf8").split("\n").find((line) => line.includes("omega-personal.service"));
  const command = row?.match(/`omega (personal [^`[]+)/)?.[1];
  assert.ok(command, "the row names a command");
  const home = freshDir();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, process.platform === "darwin" ? "Library/LaunchAgents/com.omega.omega-personal.plist" : ".config/systemd/user/omega-personal.service");
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "");
  const run = omega(command.trim().split(" "), { cwd: home });
  assert.equal(run.status, 0, run.stderr);
  assert.ok(!existsSync(file), file);
});
