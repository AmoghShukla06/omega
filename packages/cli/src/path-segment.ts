import { OmegaCliUsageError } from "./cli-strict-flags.js";

/**
 * Whether `value` can be sent as one whole URL path segment. `encodeURIComponent` leaves "." and ".."
 * unchanged and the URL parser then drops them, so the request would go to a parent route; an empty
 * value does the same.
 */
export function isPathSegment(value: string): boolean {
  return value !== "" && value !== "." && value !== "..";
}

/** `value` as one encoded URL path segment. An empty value, "." and ".." are a usage error. */
export function pathSegment(value: string): string {
  if (!isPathSegment(value))
    throw new OmegaCliUsageError('An id in a request path must not be empty, "." or "..".');
  return encodeURIComponent(value);
}
