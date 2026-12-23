/**
 * TUI-B09 (X19; audit PWR-06 and FR-10; lead ruling 147): which commands the menus leave out on purpose.
 *
 * - Retired commands change nothing in this chat. `/`, Ctrl-P, Tab completion and `/help all` never offer
 *   them; typed (they and their aliases stay routable), each answers with one line naming the real way.
 * - Maintainer commands are for the people who ship Omega. They run when typed, and the menus list them
 *   only when OMEGA_MAINTAINER=1.
 *
 * Its English pointers remain the machine-stable fallback; the shared locale catalog can provide
 * translated human guidance when the active chat preference is non-English.
 */
import { localizedRetiredChatPointer, type ChatLocale } from "./locale.js";

/**
 * Commands that change nothing in this chat. None of them is in the command catalog (CHAT_COMMAND_PALETTE in
 * command-palette.ts), so `/`, Ctrl-P, Tab completion and `/help all` never offer them. Typed anyway (they
 * stay routable, as do their aliases), each answers with ONE line that names the real way:
 * `  <command> → <pointer>` ({@link formatRetiredChatCommandLine}). `--json` still returns the full receipt.
 */
export const CHAT_RETIRED_COMMANDS: Readonly<Record<string, string>> = {
  "/yolo": "/mode full-access lets Omega act without asking; or start it with omega chat --yolo",
  "/fewer-permission-prompts": "/approve <command> stops the prompt for that command; /mode auto-edit stops it for file edits",
  "/tui": "the full-screen layout is a launch flag: omega chat --fullscreen",
  "/focus": "the focus view needs the full-screen layout: omega chat --fullscreen; /verbose sets how much detail replies show",
  "/scroll-speed": "scroll speed is a setting of your terminal, not of Omega",
  "/experimental": "there are no feature flags to switch in chat; /config shows the settings",
  "/enable": "there are no feature flags to switch in chat; /config shows the settings",
  "/disable": "there are no feature flags to switch in chat; /config shows the settings",
  "/image": "attach an image in your message with @<path> (for example @screenshot.png) or paste from the clipboard with Ctrl+V",
  "/heapdump": "heap dumps are not taken from chat; /doctor checks the chat's health",
  "/setup-bedrock": "use omega chat --backend bedrock --model <id> with static AWS credentials or AWS_BEARER_TOKEN_BEDROCK and a region",
  "/setup-vertex": "point OMEGA_VERTEX_CREDS at a service-account key, then start omega chat --backend vertex",
  "/upgrade": "billing is not in chat; /usage shows this session's tokens and cost",
  "/usage-credits": "billing is not in chat; /usage shows this session's tokens and cost",
  "/passes": "Omega has no account passes; /usage shows this session's tokens and cost",
  "/stickers": "Omega has no account extras; /help lists what you can do",
  "/claude-api": "provider API docs are not opened from chat; /models lists your models and providers",
  "/privacy-settings": "/privacy shows what Omega stores on this machine and where",
  "/profile": "/profiles lists your profiles; /profiles use <name> switches to one",
  "/reload-plugins": "nothing is reloaded mid-session; /plugins lists the installed plugins",
  "/reload-skills": "nothing is reloaded mid-session; /skills lists the skills",
  "/chrome": "/browser shows the browser tools Omega can drive",
  "/plugin": "/plugins lists the installed plugins",
  "/color": "/theme sets the colours",
  "/keybindings": "/keymap default|vim picks the input keymap",
  "/powerup": "/quickstart shows the first-run tips",
  "/team-onboarding": "/handoff packages this session for a teammate",
  "/unarchive": "/sessions lists saved sessions; /resume <n> opens one",
  "/desktop": "there is no desktop app; /export saves this chat as markdown",
  "/teleport": "there are no hosted sessions to pull in; /resume opens a saved session",
  "/remote-control": "there is no remote control; /handoff packages this session for later",
  "/mobile": "phone chat uses a Telegram, Slack or WhatsApp gateway bot; start it with `omega gateway` after setup",
  "/remote": "a remote workspace attaches at launch: omega chat --workspace-server <url>"
};

/** The one line a retired command prints (see {@link CHAT_RETIRED_COMMANDS}), or undefined for any other command. */
export function formatRetiredChatCommandLine(
  command: string,
  invokedAs: string = command,
  locale?: ChatLocale | string
): string | undefined {
  const pointer = CHAT_RETIRED_COMMANDS[command.toLowerCase()];
  return pointer === undefined ? undefined : `  ${invokedAs} → ${localizedRetiredChatPointer(command, locale, pointer)}\n`;
}

/** The environment variable that lists the maintainer commands in `/`, Ctrl-P, completion and `/help all`. */
export const CHAT_MAINTAINER_ENV = "OMEGA_MAINTAINER";

/**
 * Release and framework commands for the people who ship Omega. They still run when
 * typed; `/`, Ctrl-P, Tab completion and `/help all` list them only when OMEGA_MAINTAINER=1.
 */
export const CHAT_MAINTAINER_COMMANDS: readonly string[] = [
  "/release",
  "/release-notes",
  "/dogfood",
  "/readiness",
  "/progress",
  "/blockers",
  "/todos",
  "/components",
  "/framework",
  "/platforms"
];

/** True when this process lists the maintainer commands: `OMEGA_MAINTAINER=1`. */
export function chatMaintainerCommandsListed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[CHAT_MAINTAINER_ENV] === "1";
}

/**
 * True for a command the menus leave out on purpose: a retired one, or a maintainer one while
 * OMEGA_MAINTAINER is not 1. Coverage reports count these as unlisted by design, not as missing.
 */
export function isUnlistedByDesignCommand(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const normalized = command.toLowerCase();
  return CHAT_RETIRED_COMMANDS[normalized] !== undefined ||
    (CHAT_MAINTAINER_COMMANDS.includes(normalized) && !chatMaintainerCommandsListed(env));
}

/**
 * OT-FIX-TUI-1-d: the same rule for a human view that names commands (a card, a shortcut, a list of next steps).
 * True when `command`, a command line such as "/release checklist --json", starts with one of the ten maintainer command
 * names (not an alias) and OMEGA_MAINTAINER is not 1, so the view leaves it out. A `--json` receipt is a machine contract and keeps every
 * command; typed, a maintainer command runs either way.
 */
export function isMaintainerCommandHidden(command: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const token = command.trim().split(/\s+/u, 1)[0]?.toLowerCase() ?? "";
  return CHAT_MAINTAINER_COMMANDS.includes(token) && !chatMaintainerCommandsListed(env);
}

/** `commands` without the ones {@link isMaintainerCommandHidden} leaves out of a human view. */
export function offeredChatCommands(commands: readonly string[], env: NodeJS.ProcessEnv = process.env): readonly string[] {
  return commands.filter((command) => !isMaintainerCommandHidden(command, env));
}

/**
 * OT-FIX-TUI-1-c: one line of a human view that lists `commands` joined by `separator` after `prefix`
 * ("    next  /a --json -> /b --json"), without the ones {@link isMaintainerCommandHidden} leaves out.
 * Returns the line in a one-item array, or an empty array (the view drops the line) when something was left out
 * and no command is left: only a pointer into the hidden command's receipt (`release.handoffPackage`) or nothing.
 * When nothing is left out (always with OMEGA_MAINTAINER=1) the line is `prefix + commands.join(separator)` exactly.
 */
export function offeredCommandLine(
  prefix: string,
  commands: readonly string[],
  separator: string,
  env: NodeJS.ProcessEnv = process.env
): readonly string[] {
  const offered = offeredChatCommands(commands, env);
  if (offered.length === commands.length) {
    return [`${prefix}${commands.join(separator)}`];
  }
  return offered.some((command) => command.trimStart().startsWith("/")) ? [`${prefix}${offered.join(separator)}`] : [];
}

/** {@link offeredCommandLine} for a list already joined by `separator` ("/test [command] -> /release checklist --json"). */
export function offeredCommandText(
  prefix: string,
  joined: string,
  separator: string,
  env: NodeJS.ProcessEnv = process.env
): readonly string[] {
  return offeredCommandLine(prefix, joined.split(separator), separator, env);
}
