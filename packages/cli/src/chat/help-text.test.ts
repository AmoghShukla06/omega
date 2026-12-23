import { describe, expect, it } from "vitest";
import { CHAT_HELP_MAX_LINE, CHAT_HELP_MAX_LINES, CHAT_MODEL_CHOICE_HELP, chatHelpText } from "./help-text.js";
import { chatProviderBackendChoices } from "./provider-catalog.js";
import { DEFAULT_CHAT_MAX_RETRIES } from "./retry-policy.js";
import { unsupportedChatSpendFlags } from "./spend-cap-guard.js";

/** Every flag `omega chat` accepts: the CLI reference is generated from this screen, so none may drop out. */
const CHAT_FLAGS = [
  "--backend", "--model", "--session", "--continue", "--image", "--attach", "--workspace", "--project", "--workspace-id", "--user", "--user-id", "--initiator", "--memory-store",
  "--session-store", "--no-learning", "--learning off", "--rsi", "--forge-tools", "--forge-tools-in-process",
  "--no-forge-tools", "--forge-governed", "--forged-tool-store", "--no-learned-skills", "--token-budget", "--cost-budget-usd", "--max-turns", "--timeout",
  "--dangerously-allow-all-tools", "--yolo", "--full-access", "--json", "--plain", "--tui", "--no-tui", "--classic",
  "--fullscreen", "--demo", "--onboarding", "--getstarted", "--no-onboarding", "--trust-directory",
  "--workspace-server", "--local", "--in-process"
];

describe("chat help text", () => {
  it("documents every flag, every backend and where to start", () => {
    const text = chatHelpText();

    expect(text).toContain("omega chat [--backend <backend>]");
    // The help must name EVERY backend the flag accepts — generated from the same catalog, so this
    // can never silently drift again (it used to omit ~10 Connect vendors).
    for (const backend of chatProviderBackendChoices()) {
      expect(text).toContain(backend);
    }
    for (const flag of CHAT_FLAGS) {
      expect(text, `help must document ${flag}`).toContain(flag);
    }
    expect(text).toContain("Model backend; `/models --json` lists them, with no secrets. Accepted:");
    expect(text).toContain("--continue[=title]");
    expect(text.replace(/\n\s+/gu, " ")).toContain("Last-active session, or a title match; at a terminal, else a \"<prompt>\".");
    // The old copy promised "default 8; explicit maximum 256" for a flag `omega chat` never even
    // parsed. Chat now honours the flag; the documented default must match what the runtime does.
    expect(text).toContain("whole number >= 1");
    expect(text).toContain("Default: no cap");
    expect(text).not.toContain("default 8; explicit maximum 256");
    expect(text).toContain("In chat: `@path` adds a file as context; `!command` runs a shell line in the sandbox (`!help`).");
    expect(text).toContain("Ctrl-C stops the active turn and keeps the session; a second Ctrl-C at an idle prompt exits.");
    expect(text).toContain("ssh -N -L 8787:127.0.0.1:8787 user@host");
    expect(text).toContain("npm i -g @future-agi/omega@latest");
    // Vocabulary sweep: internal jargon stays out of the --help display copy (command NAMES may remain).
    expect(text).not.toMatch(/receipt/i);
    expect(text).not.toContain("posture");
    expect(text).not.toContain("organism");
    // Flag names may carry the word; the prose around them may not.
    expect(text.replace(/[\w|-]*society[\w|-]*/giu, "")).not.toMatch(/society/i);
    expect(text.endsWith("\n")).toBe(true);
  });
});

// TUI-B09 verify, HIGH 4: the --backend note said every other backend "fails closed without a credential from
// `omega login`", but an API-key variable (`--backend openai` with OPENAI_API_KEY), ~/.omega/<vendor>.key or, for
// vertex, a service-account key works without it, and the gateway needs an endpoint rather than a login.
describe("chatHelpText — what each backend needs", () => {
  it("names every way a backend gets its credential, not only omega login", () => {
    const flat = chatHelpText().replace(/\n\s+/gu, " ");
    expect(flat).not.toContain("without a credential from `omega login`");
    expect(flat).toContain("echo answers offline;");
    expect(flat).toContain("ollama and lmstudio are local model servers and need no key;");
    expect(flat).toContain(
      "gateway needs OMEGA_MODEL_BASE_URL, vertex a service account, and any other `omega login`, its API-key variable or ~/.omega/<vendor>.key."
    );
  });
});

describe("chatHelpText — the top of the page (WOW-6)", () => {
  it("opens with a Start here block", () => {
    const text = chatHelpText();
    expect(text).toContain("Start here");
    expect(text).toContain("/getstarted                    connect a model");
    expect(text).not.toContain("reuses a Codex login");
    expect(text.indexOf("Start here")).toBeLessThan(text.indexOf("--backend <b>"));
  });
});

// TUI-B09 (X19, audit FR-10): `omega chat --help` was 135 terminal lines, opening on an "Operator reference" with
// the release command path, and listed some sixty slash commands in prose.
describe("chatHelpText — no release jargon (TUI-B09)", () => {
  it("has no operator reference, release path, command guide loop or slash-command lists", () => {
    const text = chatHelpText();
    for (const gone of [
      "Operator reference",
      "Release v1 path",
      "Command guide loop",
      "/release",
      "Backend-heavy app/cloud delivery",
      "Start with `/home`, `/now`, `/quickstart`",
      "Use `/components --json`",
      "operational parity with modern terminal agents",
      "Transparency + rollback"
    ]) {
      expect(text, gone).not.toContain(gone);
    }
  });

  // The approved answer-display and check-call disclosures brought the help to 85 lines; listing every accepted flag brings it to 117.
  // Keep every flag and the 100-column option/prose bound, without hiding the cost disclosure.
  it("keeps the disclosed help bounded, with no option or prose line wider than 100 columns", () => {
    const lines = chatHelpText().trimEnd().split("\n");
    expect(lines.length).toBeLessThanOrEqual(CHAT_HELP_MAX_LINES);
    expect(CHAT_HELP_MAX_LINE).toBe(100);
    const usage = (line: string) => line.startsWith("omega chat ") || line.startsWith("           [");
    // The event protocol's help entry wraps like its neighbours and directly follows --json.
    const flags = lines.flatMap((line, index) => /^ {2}--/u.test(line) ? [index] : []);
    const events = lines.findIndex((line) => /^ {2}--events\s/u.test(line));
    expect(events).toBeGreaterThan(0);
    expect(lines[flags[flags.indexOf(events) - 1]!]).toMatch(/^ {2}--json\s/u);
    const entry = [lines[events]!.replace(/^ {2}--events\s+/u, "")];
    for (let next = events + 1; next < lines.length && /^ {23}\S/u.test(lines[next]!); next += 1) entry.push(lines[next]!.trim());
    expect(entry.join(" ")).toBe("with --json: one JSON line per event as it happens (model text, tool calls, approvals, turns) instead of one per turn");
    const wide = lines.filter((line) => !usage(line) && !CHAT_MODEL_CHOICE_HELP.includes(line) && line.length > CHAT_HELP_MAX_LINE);
    expect(wide).toEqual([]);
    expect(lines.filter((line) => /^ {2}--backend <b>/u.test(line))).toHaveLength(1);
  });
});

describe("CLI-2 launch guidance within B09's unchanged help bounds", () => {
  it("names browser approval, its headless refusal and full-access precedence", () => {
    const flat = chatHelpText().replace(/\n\s+/gu, " ");
    expect(flat).toContain("--browser-approve");
    expect(flat).toContain("Ask for every browser action, reads included.");
    expect(flat).toContain("No terminal: decline; full access: approve.");
  });
  it("keeps every workspace transport, address precedence and conditional key rule", () => {
    const flat = chatHelpText().replace(/\n\s+/gu, " ");
    expect(flat).toContain("--workspace-transport local|daemon|remote|workspace");
    expect(flat).toContain("Other values refused.");
    expect(flat).toContain("--workspace-server > --url > --server > --server-url > env > http://127.0.0.1:8787");
    expect(flat).toContain("--url/--server/--server-url and --api-key need daemon|remote|workspace; otherwise refused.");
    expect(flat).toContain("code-worker-only flags need omega code-worker chat");
  });
});

// Nothing ships hidden: every flag the chat launch accepts is named in `omega chat --help`, aliases included. The
// only exceptions are listed below, each with a reason the test checks against the code.
const ALIASES: Readonly<Record<string, string>> = {
  "--workspace-id": "--project", "--learning": "--no-learning", "--yolo": "--dangerously-allow-all-tools",
  "--full-access": "--dangerously-allow-all-tools", "--classic": "--no-tui", "--getstarted": "--onboarding",
  "--in-process": "--local", "--agent-id": "--workspace-agent", "--title": "--workspace-title",
  "--conversation-id": "--workspace-conversation", "--workspace-api-key-env": "--workspace-api-key",
  "--server": "--url", "--server-url": "--url", "--tui-workspace-transport": "--workspace-transport",
  "--workspace-server-url": "--workspace-server", "--workspace-server-api-key-env": "--workspace-api-key",
  "--server-api-key-env": "--workspace-api-key", "--api-key": "--workspace-api-key", "--user-id": "--user",
  "--reasoning-effort": "--effort"
};
/** Accepted by the launch check, then refused before any session starts by chat/spend-cap-guard.ts (exit 1, naming code-worker). */
const REFUSED = ["--spend-default-ceiling", "--spend-max-tokens", "--spend-max-usd", "--spend-warn"];
/** Accepted and not listed as an option row, with why. */
const UNLISTED: Readonly<Record<string, string>> = {
  "--help": "asks for this screen, so the screen does not list it"
};
/** Read only by `omega code-worker chat` (code-worker-chat-runtime.ts); `omega chat` refuses them and names that command. */
const CODE_WORKER_ONLY = [
  "--executed-verify", "--executed-verify-retries", "--adversarial-verify-retries", "--inherit-env",
  "--save-interactive-session", "--resume-interactive-session", "--session-id"
];

/** The `--flags` the help names, as whole tokens (`--title` is not found inside `--workspace-title`). */
const shownFlags = (): Set<string> => new Set(chatHelpText().match(/(?<![\w-])--[a-z0-9][a-z0-9-]*/gu));

describe("chat help covers every accepted flag", () => {
  it("names each flag in CHAT_TUI_KNOWN_FLAGS itself, apart from the refused and unlisted ones", async () => {
    const { CHAT_TUI_KNOWN_FLAGS } = await import("../chat-command/tui-routing.js");
    const shown = shownFlags();
    const missing = CHAT_TUI_KNOWN_FLAGS.filter((flag) => !REFUSED.includes(flag) && !(flag in UNLISTED) && !shown.has(flag));
    expect(missing, "add a help line or name the alias on its flag's line").toEqual([]);
  });

  it("names every alias and its flag in help", () => {
    const shown = shownFlags();
    expect(Object.entries(ALIASES).filter(([alias, primary]) => !shown.has(alias) || !shown.has(primary))).toEqual([]);
  });

  it("the refused flags are the ones the spend guard refuses", () => {
    for (const flag of REFUSED) expect(unsupportedChatSpendFlags([flag]), flag).toEqual([flag]);
  });

  it("does not offer the flags only omega code-worker chat reads, and the launch check does not accept them", async () => {
    const { CHAT_TUI_KNOWN_FLAGS } = await import("../chat-command/tui-routing.js");
    const shown = shownFlags();
    expect(CODE_WORKER_ONLY.filter((flag) => shown.has(flag))).toEqual([]);
    expect(CODE_WORKER_ONLY.filter((flag) => CHAT_TUI_KNOWN_FLAGS.includes(flag))).toEqual([]);
  });

  it("names --brain-dir with its default and --solo's precedence (society/brain-dir.ts)", () => {
    const flat = chatHelpText().replace(/\n\s+/gu, " ");
    expect(flat).toContain("--brain-dir <p>");
    expect(flat).toContain("OMEGA_BRAIN_DIR or ~/.omega/brain");
    expect(flat).toContain("--solo wins");
  });

  it("states the real --max-retries default, the core transport default", () => {
    expect(DEFAULT_CHAT_MAX_RETRIES).toBe(3);
    const flat = chatHelpText().replace(/\n\s+/gu, " ");
    expect(flat).toContain(`Default ${DEFAULT_CHAT_MAX_RETRIES}; 0 turns retries off.`);
    expect(flat).not.toContain("Default 2;");
  });
});
