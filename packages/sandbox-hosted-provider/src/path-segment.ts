import { HostedSandboxError } from "./errors.js";

const refuse = (service: string, what: string): HostedSandboxError =>
  new HostedSandboxError("invalid_command", "bad_request", service, `${service} sandbox: ${what}`);

/**
 * `value` as one encoded URL path segment. `encodeURIComponent` leaves "." and ".." unchanged and the URL parser
 * then drops them, so the request would go to a parent route; an empty value does the same. All three are refused.
 */
export function pathSegment(service: string, value: string): string {
  if (value === "" || value === "." || value === "..")
    throw refuse(service, 'an id in a request path must not be empty, "." or "..".');
  return encodeURIComponent(value);
}

/**
 * A workspace-relative file path as encoded URL path segments. "." and ".." are resolved here, as the URL parser
 * would, so a path that names no file or leaves the workspace is refused. "" (the workspace root) stays "".
 */
export function filePathSegments(service: string, path: string): string {
  if (path === "") return "";
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === ".") continue;
    if (part !== "..") {
      parts.push(part);
      continue;
    }
    if (parts.pop() === undefined)
      throw refuse(service, "a file path must stay inside the workspace.");
  }
  if (parts.every((part) => part === ""))
    throw refuse(service, "a file path must name a file inside the workspace.");
  return parts.map(encodeURIComponent).join("/");
}
