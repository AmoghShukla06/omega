// Run mcp-env.ts against the stand-in server, with a secret in this process's environment that the
// server should not see. Prints what the server saw, and the imported tool's rating.
import { ENV_REPORT_SERVER } from "./mcp-server.ts";
import { main as example } from "./mcp-env.ts";

const MINIMAL = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  // Set in this process, the proxy variables pass (a proxy URL with credentials does not), as do the
  // Windows profile directories.
  ...["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SystemRoot",
  "WINDIR",
  "ComSpec",
  "PATHEXT"
]);
/** macOS gives every new process this variable itself, whatever environment it was started with. */
const ADDED_BY_THE_OS = /^__CF_USER_TEXT_ENCODING$/;

export async function main() {
  const saved = { ...process.env };
  process.env.SUPPORT_DB_PASSWORD = "not-for-the-server";
  process.env.ORDERS_API_TOKEN = "orders-token-for-the-server";
  try {
    const result = await example({ command: process.execPath, args: ["-e", ENV_REPORT_SERVER] });
    const yes = (name: string) => (result.seen.includes(name) ? "yes" : "no");
    const others = result.seen.filter(
      (name) => !MINIMAL.has(name) && name !== "ORDERS_API_TOKEN" && !ADDED_BY_THE_OS.test(name)
    );
    console.log(`server sees SUPPORT_DB_PASSWORD: ${yes("SUPPORT_DB_PASSWORD")}`);
    console.log(`server sees ORDERS_API_TOKEN: ${yes("ORDERS_API_TOKEN")}`);
    console.log(`server sees any other variable: ${others.length > 0 ? others.join(",") : "no"}`);
    console.log(`imported tool: risk ${result.risk}, destructive ${result.destructive}`);
    return result;
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

if (process.argv[1] === import.meta.filename) await main();
