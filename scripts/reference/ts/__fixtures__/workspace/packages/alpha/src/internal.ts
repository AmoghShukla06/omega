export const hidden = "h";

/** Names a type of another module without importing it. */
export interface InternalResult {
  options?: import("./sub/index.js").Box<string>;
}
