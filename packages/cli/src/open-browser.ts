import { spawn } from "node:child_process";
import { regExpTest } from "./own-fields.js";

const UNSAFE_BROWSER_URL_CONTROL_RE = /[\r\n\0]/u;

/**
 * True only for http(s) URLs with no embedded control characters so non-web schemes
 * (`file://`, `smb://`, `javascript:`, etc.) can never be handed to the OS opener.
 */
export function isSafeBrowserUrl(url: string): boolean {
  if (url.length === 0 || regExpTest(UNSAFE_BROWSER_URL_CONTROL_RE, url)) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Open a URL in the operator's default desktop browser (best-effort, non-blocking).
 * Kept in its own zero-dependency leaf module so lightweight CLI commands (`omega login`,
 * `omega subscribe`, `omega auth`) do not pull `@omega/core` through `auth-command.ts`.
 */
export function defaultOpenBrowser(url: string, platform: NodeJS.Platform = process.platform): void {
  if (!isSafeBrowserUrl(url)) {
    return;
  }
  const [command, args]: readonly [string, readonly string[]] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, [...args], {
      stdio: "ignore",
      detached: true,
      windowsHide: true,
      shell: false
    });
    child.on("error", () => undefined); // if the opener is missing, the printed paste URL is the fallback
    child.unref();
  } catch {
    // Non-fatal: the flow already printed the paste-this URL.
  }
}
