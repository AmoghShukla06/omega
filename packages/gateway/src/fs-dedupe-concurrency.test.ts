import { fork, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFsGatewayDedupeStore } from "./fs-stores.js";

let home: string;
let fixture: string;
const children: ChildProcess[] = [];

// Two independent Node processes claim one message id on the current source (not dist, which may be stale).
// Process A pauses right after reading the ledger, so without the lock both would see it empty and both claim.
const claimer = `
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const [home, pause] = process.argv.slice(2);
const ledger = path.join(home, "gateway-dedupe.json");
const releaseFile = path.join(home, "release-a");
const read = fs.readFileSync;
const open = fs.openSync;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
let paused = false;
let contended = false;
fs.readFileSync = function (file, ...args) {
  const value = read.call(this, file, ...args);
  if (file === ledger && pause === "pause" && !paused) {
    paused = true;
    process.send("loaded");
    const deadline = performance.now() + 10000;
    while (!fs.existsSync(releaseFile)) {
      if (performance.now() >= deadline) throw new Error("Parent did not release claimer A");
      Atomics.wait(sleeper, 0, 0, 5);
    }
  }
  return value;
};
fs.openSync = function (file, ...args) {
  try {
    return open.call(this, file, ...args);
  } catch (error) {
    if (file === ledger + ".lock" && error.code === "EEXIST" && !contended) {
      contended = true;
      process.send("contended");
    }
    throw error;
  }
};
syncBuiltinESMExports();
const { createFsGatewayDedupeStore } = await import("./fs-stores.js");
const claimed = createFsGatewayDedupeStore({ OMEGA_HOME: home }).claim("telegram:42:10");
process.send({ claimed }, () => process.disconnect());
`;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-dedupe-race-"));
  fixture = path.join(home, "runtime");
  mkdirSync(fixture);
  writeFileSync(path.join(fixture, "package.json"), '{"type":"module"}');
  for (const name of ["fs-stores", "identity-store", "pairing"]) {
    const source = readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8");
    writeFileSync(
      path.join(fixture, `${name}.js`),
      transpileModule(source, {
        compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
      }).outputText,
    );
  }
  writeFileSync(path.join(fixture, "claimer.mjs"), claimer);
});

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;
    }),
  );
  rmSync(home, { recursive: true, force: true });
});

const isClaim = (message: unknown): message is { claimed: boolean } =>
  typeof message === "object" && message !== null && "claimed" in message;

function start(pause: boolean) {
  const child = fork(path.join(fixture, "claimer.mjs"), [home, pause ? "pause" : "run"], {
    execArgv: [],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const received: unknown[] = [];
  child.on("message", (message) => received.push(message));
  return async (match: (message: unknown) => boolean): Promise<unknown> => {
    while (!received.some(match)) {
      if (child.exitCode !== null) throw new Error(`Child exited early: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return received.find(match);
  };
}

describe("filesystem dedupe claims across processes", () => {
  it("admits a message id to exactly one of two overlapping gateway processes", async () => {
    writeFileSync(path.join(home, "gateway-dedupe.json"), '{"version":1,"rows":[]}');
    const a = start(true);
    await a((message) => message === "loaded");
    const b = start(false);
    // With the lock, B waits on A's claim; without it, B claims on the empty ledger A already read.
    await b((message) => message === "contended" || isClaim(message));
    writeFileSync(path.join(home, "release-a"), "release");
    const claims = (await Promise.all([a(isClaim), b(isClaim)])) as Array<{ claimed: boolean }>;

    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(existsSync(path.join(home, "gateway-dedupe.json.lock"))).toBe(false);
  }, 15000);
});

it("waits for an abandoned lock once, however many messages a stop releases", () => {
  const store = createFsGatewayDedupeStore({ OMEGA_HOME: home });
  const messages = ["telegram:42:10", "telegram:42:20", "telegram:42:30"];
  for (const id of messages) expect(store.claim(id)).toBe(true);
  const lock = path.join(home, "gateway-dedupe.json.lock");
  writeFileSync(lock, "abandoned");
  const at = performance.now();
  for (const id of messages) expect(() => store.release?.(id)).toThrow(/gateway dedupe store lock/);
  expect(performance.now() - at).toBeGreaterThanOrEqual(1_000);
  expect(performance.now() - at).toBeLessThan(1_900);
  rmSync(lock);
  store.release?.(messages[0]!);
  expect(messages.map((id) => store.claim(id))).toEqual([true, false, false]);
});
