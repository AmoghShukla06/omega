import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * A key can come in just as one view closes and the next one opens: Esc closes an approval card and Enter follows a few
 * milliseconds later. Node announces waiting keys once. When the closing view dropped the read that was due, the next
 * view was never told, and the chat took no key any more, Ctrl+C included.
 */
const HEAD = `
import { writeSync } from "node:fs";
import { createElement, useEffect, useState } from "react";
import { render, useInput } from "ink";
const View = () => {
  useInput((key) => { writeSync(1, "KEY " + key + ";"); });
  return null;
};
setInterval(() => {}, 1000);
setTimeout(() => writeSync(1, "READY;"), 300);
`;
const APPS = {
  "views of one app": `${HEAD}
const App = () => {
  const [turn, setTurn] = useState(0);
  useEffect(() => { setImmediate(() => setTurn(turn + 1)); }, [turn]);
  return createElement(View, { key: turn });
};
render(createElement(App));
`,
  "one app after another": `${HEAD}
let app = render(createElement(View));
const emit = process.stdin.emit;
process.stdin.emit = function (name, ...rest) {
  const heard = emit.call(this, name, ...rest);
  if (name === "readable") setImmediate(() => {
    app.unmount();
    app = render(createElement(View));
  });
  return heard;
};
`,
};
const DRIVER = `
import os, pty, select, subprocess, sys, time
master, slave = pty.openpty()
app = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
seen = b""
def until(mark, seconds):
  global seen
  end = time.monotonic() + seconds
  while mark not in seen and time.monotonic() < end:
    if select.select([master], [], [], 0.05)[0]:
      seen += os.read(master, 65536)
try:
  until(b"READY;", 50)
  for key in b"abcdefghij":
    os.write(master, bytes([key]))
    until(b"KEY %c;" % key, 5)
finally:
  app.kill()
print(seen.decode("utf-8", "replace"))
`;

describe.skipIf(process.platform === "win32")("a key that comes in while the view changes", () => {
  it.each(Object.entries(APPS))(
    "reaches the next view: %s",
    async (_name, app) => {
      const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
      const command = [process.execPath, "--input-type=module", "-e", app];
      const { stdout } = await promisify(execFile)("python3", ["-I", "-c", DRIVER, ...command], {
        cwd,
        timeout: 110_000,
      });
      expect((stdout.match(/KEY [^;]*;/g) ?? []).join("")).toBe(
        [..."abcdefghij"].map((key) => `KEY ${key};`).join(""),
      );
    },
    120_000,
  );
});
