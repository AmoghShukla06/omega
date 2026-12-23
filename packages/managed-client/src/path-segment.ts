/**
 * One encoded URL path segment: the encoder every request path in this package uses. `encodeURIComponent` leaves "."
 * and ".." unchanged and the URL parser then drops them, so the request would go to a parent route; an empty value
 * does the same. Those and blank values throw a `RangeError` before any request is sent.
 */
export function seg(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "." || trimmed === "..")
    throw new RangeError(`Invalid path segment: ${JSON.stringify(value)}.`);
  return encodeURIComponent(value);
}
