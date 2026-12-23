import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

/**
 * When a stopped process runs again, Node hands over the keys typed meanwhile first, and SIGCONT up to one turn of its
 * event loop later. A key typed ahead of `fg` would so reach an approval card before the card knows that the process
 * was stopped, and count as a key on a card the person had in front of them all the time.
 */
const APP = `
import { writeSync } from "node:fs";
import { createElement } from "react";
import { render, useInput } from "ink";
const order = [];
process.on("SIGCONT", () => order.push("resumed"));
const App = () => {
  useInput((key) => {
    order.push("key " + key);
    writeSync(1, "ORDER " + order.splice(0).join(", ") + ";");
  });
  return null;
};
render(createElement(App));
setInterval(() => {}, 1000);
setTimeout(() => writeSync(1, "READY;"), 100);
`;
const DRIVER = `
import os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
chat = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
seen = b""
def until(mark, times=1):
  global seen
  end = time.monotonic() + 50
  while seen.count(mark) < times and time.monotonic() < end:
    if select.select([master], [], [], 0.05)[0]:
      seen += os.read(master, 65536)
try:
  until(b"READY;")
  for stop in range(8):
    os.kill(chat.pid, signal.SIGSTOP)
    os.waitpid(chat.pid, os.WUNTRACED)
    os.write(master, b"1")
    os.kill(chat.pid, signal.SIGCONT)
    until(b"key 1;", stop + 1)
    time.sleep(0.1)
finally:
  chat.kill()
print(seen.decode("utf-8", "replace"))
`;

describe.skipIf(process.platform === "win32")("keys typed while the chat is stopped", () => {
  it("arrive after the signal that says it runs again", async () => {
    const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const command = [process.execPath, "--input-type=module", "-e", APP];
    const { stdout } = await promisify(execFile)("python3", ["-I", "-c", DRIVER, ...command], {
      cwd,
      timeout: 110_000,
    });
    expect(stdout.match(/ORDER [^;]*;/g)).toEqual(Array(8).fill("ORDER resumed, key 1;"));
  }, 120_000);
});
