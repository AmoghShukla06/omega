/**
 * What to say when a settings or credential file cannot be read. The JSON parser's own message quotes the text around
 * the fault, which can be a saved value, so a file that does not parse gets a fixed text; any other error keeps its own.
 */
export function jsonReadErrorText(error: unknown): string {
  if (error instanceof SyntaxError) return "invalid JSON";
  return error instanceof Error ? error.message : String(error);
}
