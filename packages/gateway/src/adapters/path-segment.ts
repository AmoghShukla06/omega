/**
 * `value` as one encoded URL path segment. `encodeURIComponent` leaves "." and ".." unchanged and the URL parser
 * then drops them, so the request would go to a parent route; an empty value does the same. All three throw.
 */
export function pathSegment(value: string): string {
  if (value === "" || value === "." || value === "..")
    throw new TypeError('An id in a request path must not be empty, "." or "..".');
  return encodeURIComponent(value);
}
