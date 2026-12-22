/** The message of a refusal by `isRequestPath`. */
export const REQUEST_PATH_REFUSAL = 'An id in a request path must not be empty, "." or "..".';

/**
 * Whether every segment of a request path (or URL) reaches the server as written. `encodeURIComponent` leaves
 * "." and ".." unchanged and the URL parser then drops them, so the request would go to a parent route; an empty
 * id does the same. The client checks this once for every request, so a refusal is a rejected promise.
 */
export function isRequestPath(path: string): boolean {
  const end = path.search(/[?#]/);
  const segments = (end < 0 ? path : path.slice(0, end))
    .replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "")
    .split("/")
    .slice(1);
  return segments.every((segment) => {
    const plain = segment.replace(/%2e/giu, ".");
    return plain !== "" && plain !== "." && plain !== "..";
  });
}
