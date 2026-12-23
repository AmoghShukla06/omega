/**
 * `value` as one encoded URL path segment. `encodeURIComponent` leaves "." and ".." unchanged and the URL parser
 * then drops them, so the request would go to a parent route (an index instead of one of its documents); an empty
 * value does the same. All three throw a `TypeError` naming `label`.
 */
export function pathSegment(value: string, label: string): string {
  if (value === "" || value === "." || value === "..")
    throw new TypeError(
      `${label} must not be empty, "." or "..": it is sent as one URL path segment.`,
    );
  return encodeURIComponent(value);
}
