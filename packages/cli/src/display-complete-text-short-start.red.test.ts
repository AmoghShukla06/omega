// a complete (uncut) text that ends in a 1- or 2-character start of a remembered value keeps those characters.
// displayText masks a trailing start of a registered or remembered value from DISPLAY_CUT_PREFIX_MIN (3) characters; the
// output mask stream's end rule (output-mask-stream.ts flush) masks any start after a non-letter, so a deploy token that
// begins with "a" turned "thread_a" into "thread_[redacted]" (1 random UUID in 16: the intermittent
// deploy-cron-update-run.test.ts failure). A start of 3 or more characters and a whole value stay masked.
// Values are synthetic.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deployCommand } from "./deploy-command.js";
import { DISPLAY_CUT_PREFIX_MIN, displayText } from "./display-cut.js";

const TOKEN = "a6008464-fd2b-4a14-b59a-006dafdf2797"; // gitleaks:allow -- fixture, a UUID that starts with "a"
const directories: string[] = [], servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe("a complete text's short trailing start of a remembered value", () => {
  it("keeps a 1-character start (the masker refuses to mask a 1-character value)", () => {
    expect(DISPLAY_CUT_PREFIX_MIN).toBe(3);
    expect(displayText("  Thread          thread_a", { remembered: [TOKEN] })).toBe("  Thread          thread_a");
    expect(displayText("a", { remembered: [TOKEN] })).toBe("a");
  });
  it("keeps a 2-character start", () => {
    expect(displayText("id a6", { remembered: [TOKEN] })).toBe("id a6");
  });
  it("masks a start of 3 or more characters and the whole value", () => {
    expect(displayText("id a60", { remembered: [TOKEN] })).toBe("id [redacted]");
    expect(displayText("id a6008464-fd2b", { remembered: [TOKEN] })).toBe("id [redacted]");
    expect(displayText(`id ${TOKEN}`, { remembered: [TOKEN] })).toBe("id [redacted]");
    expect(displayText(`id ${TOKEN}a`, { remembered: [TOKEN] })).not.toContain(TOKEN.slice(0, 3));
  });
  it("prints the thread id of a cron run when the deployment token starts with the id's last character", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-ref531-")); directories.push(dir);
    const tokenFile = path.join(dir, "token"); await writeFile(tokenFile, `${TOKEN}\n`, { mode: 0o600 });
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const info = req.url === "/studio/v1/info";
        res.writeHead(info ? 200 : 202, { "content-type": "application/json" });
        res.end(JSON.stringify(info ? { server: { name: "omega serve" } } : { id: "run_a", threadId: "thread_a", status: "running" }));
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); servers.push(server);
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const out: string[] = [], err: string[] = [];
    const code = await deployCommand(["cron", "run", "cron_a", "--url", url, "--token-file", tokenFile],
      { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv });
    expect({ code, out, err }).toEqual({ code: 0, out: [`Started run run_a on ${url}.`, "  Thread          thread_a"], err: [] });
  });
});
