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

export function windowsBrowserOpenCommand(
  target: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): { readonly command: string; readonly args: readonly [string, string] } {
  const rawRoot = env["SystemRoot"]?.trim() || env["SYSTEMROOT"]?.trim() || "C:\\Windows";
  const systemRoot = rawRoot.replace(/[\\/]+$/u, "") || "C:\\Windows";
  return {
    command: path.win32.join(systemRoot, "System32", "rundll32.exe"),
    args: ["url.dll,FileProtocolHandler", target]
  };
}

/**
 * Resolve the OS browser launcher command and arguments for an http(s) URL without a shell.
 * Returns `undefined` when the URL is not a valid http(s) URL or contains control characters.
 */
export function browserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env
): { readonly command: string; readonly args: readonly string[] } | undefined {
  const normalizedUrl = parseSafeBrowserUrl(url);
  if (normalizedUrl === undefined) {
    return undefined;
  }
  if (platform === "darwin") {
    return { command: "open", args: [normalizedUrl] };
  }
  if (platform === "win32") {
    return windowsBrowserOpenCommand(normalizedUrl, env);
  }
  return { command: "xdg-open", args: [normalizedUrl] };
}

/**
 * Open a URL in the operator's default desktop browser and report whether the OS opener spawned.
 * Non-fatal: returns `{ opened: false, errorCode }` when the opener binary is missing or fails to spawn.
 */
export async function openBrowserWithResult(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<{ readonly opened: boolean; readonly errorCode?: string }> {
  const spec = browserOpenCommand(url, platform, env);
  if (spec === undefined) {
    return { opened: false, errorCode: "INVALID_URL" };
  }
  const { command, args } = spec;
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result: { readonly opened: boolean; readonly errorCode?: string }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      // rundll32.exe has no console window; omitting windowsHide avoids forwarding SW_HIDE to FileProtocolHandler / the launched browser window.
      const child = spawn(command, [...args], {
        stdio: "ignore",
        detached: true,
        shell: false
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        finish({
          opened: false,
          ...(typeof error.code === "string" ? { errorCode: error.code } : {})
        });
      });
      child.once("spawn", () => {
        child.unref();
        finish({ opened: true });
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      finish({ opened: false, ...(typeof code === "string" ? { errorCode: code } : {}) });
    }
  });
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
  void openBrowserWithResult(url, platform, env);
}
