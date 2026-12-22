/**
 * Whether `value` can be sent as one whole URL path segment. `encodeURIComponent` leaves "." and ".."
 * unchanged and the URL parser then drops them, so the request would go to a parent route; an empty
 * value does the same.
 */
export function isPathSegment(value: string): boolean {
  return value !== "" && value !== "." && value !== "..";
}

/** `value` as one encoded URL path segment. Throws a `TypeError` naming `label` when it is empty, "." or "..". */
export function pathSegment(value: string, label: string): string {
  if (!isPathSegment(value))
    throw new TypeError(
      `${label} must not be empty, "." or "..": it is sent as one URL path segment.`,
    );
  return encodeURIComponent(value);
}

/**
 * `projects/<project>/locations/<location>` for a Vertex AI URL, each one path segment. A domain-scoped project id
 * keeps its ":" (`example.com:my-project`).
 */
export function vertexPath(project: string, location: string): string {
  return `projects/${pathSegment(project, "project").replaceAll("%3A", ":")}/locations/${pathSegment(location, "location")}`;
}
