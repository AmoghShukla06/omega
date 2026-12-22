import { isIPv6 } from "node:net";

/** The `--host` value as an address to bind: no surrounding space, and an IPv6 address without the brackets a URL puts around it. */
export function webBindHost(host: string): string {
  const trimmed = host.trim();
  const inner = /^\[(.*)\]$/.exec(trimmed)?.[1];
  return inner !== undefined && isIPv6(inner) ? inner : trimmed;
}

/** `<scheme>://<host>:<port>` for a bound address, with an IPv6 address in brackets. */
export function webOrigin(
  bindHost: string,
  port: number,
  scheme: "http" | "https" = "http",
): string {
  return `${scheme}://${isIPv6(bindHost) ? `[${bindHost}]` : bindHost}:${String(port)}`;
}

/** The URL a request names, or undefined when it cannot be read. Only its path and query are meant to be used. */
export function webRequestUrl(target: string | undefined): URL | undefined {
  const path = target ?? "/";
  try {
    // Joined, not resolved: a path that begins with two slashes would otherwise name another host.
    return path.startsWith("/")
      ? new URL(`http://omega.invalid${path}`)
      : new URL(path, "http://omega.invalid");
  } catch {
    return undefined;
  }
}
