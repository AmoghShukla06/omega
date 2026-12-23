// Opening Studio in the browser: one concern. The page link carries the project's key in its fragment, so the link
// is never put on a command line (another user of this machine could read it in the process list). Instead a small
// page that only forwards to the link is written to `<project>/.omega/studio-open.html` (0600, removed when omega dev
// stops, however it stops short of SIGKILL), and that file is what the browser is asked to open. `BROWSER` names the program to open it with, as many
// tools read it; `BROWSER=none` opens nothing. Otherwise: on macOS, `open -b` with the default web browser (the app
// that handles http links, so an editor that opens .html files never gets it), else plain `open`; `xdg-open` on
// Linux; `rundll32.exe url.dll,FileProtocolHandler` on Windows (direct, no `cmd.exe`).

import { spawn, spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { closeSync, constants, fchmodSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { windowsBrowserOpenCommand } from "../open-browser.js";

export const STUDIO_OPEN_FILE = path.join(".omega", "studio-open.html");

/** Removes a previous start's forwarding page, even when this start will never open a browser. */
export function removeStaleStudioOpenPage(root: string): void {
  rmSync(path.join(root, STUDIO_OPEN_FILE), { force: true });
}

/** What happened when omega dev tried to open the page. */
export type StudioOpenResult = { readonly opened: true } | { readonly opened: false; readonly reason: string };

export interface StudioOpener {
  /** Opens the page (again): the `o` key and the first start both call this. */
  open(): Promise<StudioOpenResult>;
  /** Removes the forwarding page. */
  close(): void;
}

/** The forwarding page: no script from anywhere, just this one link (HTML-escaped). */
export function forwardingPage(link: string): string {
  const safe = link.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${safe}">`,
    "<title>Opening Studio</title></head>",
    `<body><p>Opening Studio. If nothing happens, <a href="${safe}">open it here</a>.</p></body></html>`,
    ""
  ].join("\n");
}

/** The program and arguments that open `target`, or why nothing will. `macBrowser` is the default browser's bundle id. */
export function openCommand(
  target: string, env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform,
  macBrowser: () => string | undefined = defaultMacBrowser
): { readonly command: string; readonly args: readonly string[] } | { readonly none: string } {
  const browser = env.BROWSER?.trim();
  if (browser !== undefined && browser !== "") {
    return browser.toLowerCase() === "none" ? { none: "BROWSER is set to none" } : { command: browser, args: [target] };
  }
  if (platform === "darwin") {
    const bundle = macBrowser();
    return { command: "open", args: bundle === undefined ? [target] : ["-b", bundle, target] };
  }
  if (platform === "win32") return windowsBrowserOpenCommand(target, env);
  return { command: "xdg-open", args: [target] };
}

/** The bundle id of the app that handles http links on macOS (the default browser), from LaunchServices; undefined if unknown. */
export function defaultMacBrowser(): string | undefined {
  const plist = path.join(homedir(), "Library", "Preferences", "com.apple.LaunchServices", "com.apple.launchservices.secure.plist");
  const read = spawnSync("plutil", ["-convert", "json", "-o", "-", plist], { encoding: "utf8", timeout: 2_000 });
  return read.status === 0 ? httpHandler(read.stdout) : undefined;
}

/** The http handler's bundle id in LaunchServices' handler list (as `plutil -convert json` prints it). */
export function httpHandler(json: string): string | undefined {
  try {
    const handlers = (JSON.parse(json) as { LSHandlers?: unknown }).LSHandlers;
    if (!Array.isArray(handlers)) return undefined;
    const http = handlers.find((item) => (item as { LSHandlerURLScheme?: unknown } | null)?.LSHandlerURLScheme === "http") as { LSHandlerRoleAll?: unknown } | undefined;
    return typeof http?.LSHandlerRoleAll === "string" && /^[A-Za-z0-9.-]+$/.test(http.LSHandlerRoleAll) ? http.LSHandlerRoleAll : undefined;
  } catch { return undefined; }
}

/** What the opener listens to so its page never outlives the process: `process` itself outside tests. */
export interface StudioOpenerExit {
  once(event: "exit", listener: () => void): unknown;
  off(event: "exit", listener: () => void): unknown;
}

/**
 * An opener for `link`, kept for this start: the page is written once and opened as often as asked. The page is
 * removed on close, and also when the process exits by any other path (a signal that lands while the browser is
 * still being started, before close is reached), so the link it holds is never left behind.
 */
export function studioOpener(
  root: string, link: string, env: Readonly<Record<string, string | undefined>> = process.env, exit: StudioOpenerExit = process
): StudioOpener {
  const file = path.join(root, STUDIO_OPEN_FILE);
  let written = false;
  const remove = () => { if (written) rmSync(file, { force: true }); };
  const write = () => {
    mkdirSync(path.dirname(file), { recursive: true });
    rmSync(file, { force: true });
    const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try { fchmodSync(fd, 0o600); writeSync(fd, forwardingPage(link)); } finally { closeSync(fd); }
    written = true;
    exit.once("exit", remove);
  };
  return {
    open: async () => {
      const command = openCommand(pathToFileURL(file).href, env);
      if ("none" in command) return { opened: false, reason: command.none };
      try { if (!written) write(); } catch (error) { return { opened: false, reason: maskCaughtErrorText(error, `could not write ${STUDIO_OPEN_FILE}: ${(error as Error).message}`) }; }
      return run(command.command, command.args);
    },
    close: () => { exit.off("exit", remove); remove(); }
  };
}

/** Runs the opener and waits for it to hand the page over (it exits at once) or fail. */
function run(command: string, args: readonly string[]): Promise<StudioOpenResult> {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(command, [...args], { stdio: "ignore", detached: process.platform !== "win32", shell: false }); }
    catch (error) { resolve({ opened: false, reason: maskCaughtErrorText(error, `${command} could not start: ${(error as Error).message}`) }); return; }
    child.once("error", (error) => resolve({ opened: false, reason: maskCaughtErrorText(error, `${command} could not start: ${error.message}`) }));
    child.once("exit", (code) => resolve(code === 0 ? { opened: true } : { opened: false, reason: `${command} exited with ${code}` }));
    child.unref();
  });
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { maskCaughtErrorText } from "../environment-variable-name.js";
