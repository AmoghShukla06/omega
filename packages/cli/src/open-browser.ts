import { spawn } from "node:child_process";
import path from "node:path";
import { regExpTest } from "./own-fields.js";

const UNSAFE_BROWSER_URL_CONTROL_RE = /[\r\n\0]/u;

function parseSafeBrowserUrl(url: string): string | undefined {
  if (url.length === 0 || regExpTest(UNSAFE_BROWSER_URL_CONTROL_RE, url)) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True only for http(s) URLs with no embedded control characters so non-web schemes
 * (`file://`, `smb://`, `javascript:`, etc.) can never be handed to the OS opener.
 */
export function isSafeBrowserUrl(url: string): boolean {
  return parseSafeBrowserUrl(url) !== undefined;
}

function windowsBrowserHelperPath(env: Readonly<Record<string, string | undefined>>): string {
  const rawRoot = env["SystemRoot"]?.trim() || env["SYSTEMROOT"]?.trim() || "C:\\Windows";
  const systemRoot = rawRoot.replace(/[\\/]+$/u, "") || "C:\\Windows";
  return path.win32.join(systemRoot, "System32", "rundll32.exe");
}

/**
 * Open a URL in the operator's default desktop browser (best-effort, non-blocking).
 * Kept in its own zero-dependency leaf module so lightweight CLI commands (`omega login`,
 * `omega subscribe`, `omega auth`) do not pull `@omega/core` through `auth-command.ts`.
 */
export function defaultOpenBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  const normalizedUrl = parseSafeBrowserUrl(url);
  if (normalizedUrl === undefined) {
    return;
  }
  const [command, args]: readonly [string, readonly string[]] =
    platform === "darwin"
      ? ["open", [normalizedUrl]]
      : platform === "win32"
        ? [windowsBrowserHelperPath(env), ["url.dll,FileProtocolHandler", normalizedUrl]]
        : ["xdg-open", [normalizedUrl]];
  try {
    // rundll32.exe has no console window; omitting windowsHide avoids forwarding SW_HIDE to FileProtocolHandler / the launched browser window.
    const child = spawn(command, [...args], {
      stdio: "ignore",
      detached: true,
      shell: false
    });
    child.on("error", () => undefined); // if the opener is missing, the printed paste URL is the fallback
    child.unref();
  } catch {
    // Non-fatal: the flow already printed the paste-this URL.
  }
}
