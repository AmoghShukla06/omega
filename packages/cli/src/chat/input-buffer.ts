export function hasTrailingLineContinuation(line: string): boolean {
  const match = /(\\+)\s*$/.exec(line);
  return match !== null && match[1]!.length % 2 === 1;
}

export function stripTrailingLineContinuation(line: string): string {
  return line.replace(/\\\s*$/, "");
}

export function hasOpenCodeFence(lines: readonly string[]): boolean {
  let open: { readonly marker: "`" | "~"; readonly length: number } | undefined;
  for (const line of lines) {
    const match = /^\s*(`{3,}|~{3,})/.exec(line);
    if (match === null) {
      continue;
    }
    const fence = match[1]!;
    const marker = fence[0] as "`" | "~";
    if (open === undefined) {
      open = { marker, length: fence.length };
      continue;
    }
    if (open.marker === marker && fence.length >= open.length) {
      open = undefined;
    }
  }
  return open !== undefined;
}

export async function* assembleMultilineInputLines(lines: AsyncIterable<string>): AsyncIterable<string> {
  let buffer: string[] = [];
  for await (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    const block = /\n[^]/.test(line);
    if (block && buffer.length === 0) {
      yield line; // One submission that already holds its line breaks (a paste, $EDITOR) needs no assembling.
      continue;
    }
    buffer.push(...(block ? line.split("\n") : [line]));
    if (hasOpenCodeFence(buffer)) {
      continue;
    }
    const lastIndex = buffer.length - 1;
    const lastLine = buffer[lastIndex] ?? "";
    if (hasTrailingLineContinuation(lastLine)) {
      buffer[lastIndex] = stripTrailingLineContinuation(lastLine);
      continue;
    }
    yield buffer.join("\n");
    buffer = [];
  }
  if (buffer.length > 0) {
    yield buffer.join("\n");
  }
}
