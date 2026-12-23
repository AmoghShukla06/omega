import { type ChildProcess, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, expect, it } from "vitest";
import { changeStudioPrices, StudioPriceBook } from "./price-book.js";
import { priceRoutes } from "./routes.js";

// Two `omega dev` processes on one project share prices.json. Each child here is one of them: it answers the price
// routes and waits between reading the file and replacing it, so changes that are not kept apart always overlap.

const root = mkdtempSync(path.join(tmpdir(), "omega-studio-price-lock-"));
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PROCESSES = 3;
const PRICES_EACH = 4;
const CHILD = `
  import fs from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import { Readable } from "node:stream";
  const [name, location, routesUrl, bookUrl] = process.argv.slice(1);
  const { renameSync } = fs;
  fs.renameSync = (from, to) => {
    if (String(to).endsWith("prices.json")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    renameSync(from, to);
  };
  syncBuiltinESMExports();
  const { priceRoutes } = await import(routesUrl);
  const { StudioPriceBook } = await import(bookUrl);
  const prices = StudioPriceBook.forStore(location);
  const call = async (method, model, body) => {
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), { headers: {} });
    const { handle } = priceRoutes.find((route) => route.method === method);
    await handle({ req, params: { model: encodeURIComponent(model) }, state: { maxBodyBytes: 1000, calls: { prices } }, reply: { json() {} } });
  };
  process.once("message", async () => {
    try {
      for (let n = 0; n < ${PRICES_EACH}; n += 1) {
        await call("PUT", name + ":" + n, { inputPerMillionUsd: 1, outputPerMillionUsd: 2 });
        if (n % 2 === 1) await call("DELETE", name + ":" + n);
      }
      process.send("done");
    } catch (error) { process.send(String(error)); }
  });
  process.send("ready");
`;

const message = (child: ChildProcess) =>
  new Promise<unknown>((resolve) => child.once("message", resolve));

it("keeps every price that several processes set or remove at the same moment", async () => {
  const names = Array.from({ length: PROCESSES }, (_, index) => `process-${index}`);
  for (const name of names) {
    children.push(
      spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "--no-warnings",
          "--input-type=module",
          "-e",
          CHILD,
          name,
          path.join(root, "studio.sqlite"),
          new URL("./routes.ts", import.meta.url).href,
          new URL("./price-book.ts", import.meta.url).href,
        ],
        {
          cwd: fileURLToPath(new URL("../..", import.meta.url)),
          stdio: ["ignore", "inherit", "inherit", "ipc"],
        },
      ),
    );
  }
  await Promise.all(children.map(message));
  const done = children.map(message);
  for (const child of children) child.send("go");
  expect(await Promise.all(done)).toEqual(names.map(() => "done"));
  const kept = names.flatMap((name) => [`${name}:0`, `${name}:2`]);
  const saved = JSON.parse(readFileSync(path.join(root, "prices.json"), "utf8"));
  expect(Object.keys(saved.prices).sort()).toEqual(kept);
  expect(readdirSync(root)).toEqual(["prices.json"]);
}, 120_000);

it("takes over the lock of a process that stopped", async () => {
  const child = spawn(process.execPath, ["-e", ""]);
  await new Promise((resolve) => child.once("exit", resolve));
  const lock = path.join(root, "prices.json.lock");
  writeFileSync(lock, JSON.stringify({ pid: child.pid, token: "left behind" }));
  const prices = StudioPriceBook.forStore(path.join(root, "studio.sqlite"));
  const rates = { inputPerMillionUsd: 3, outputPerMillionUsd: 4 };
  await changeStudioPrices(prices, () => prices.set("test:after", rates));
  expect(prices.priceOf("test:after")).toEqual(rates);
  expect(existsSync(lock)).toBe(false);
});

it("answers 503 and changes nothing while another process keeps the lock", async () => {
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  children.push(holder);
  const file = path.join(root, "prices.json");
  const lock = `${file}.lock`;
  writeFileSync(lock, JSON.stringify({ pid: holder.pid, token: "held" }));
  const prices = StudioPriceBook.forStore(path.join(root, "studio.sqlite"));
  const rates = { inputPerMillionUsd: 5, outputPerMillionUsd: 6 };
  const before = readFileSync(file, "utf8");
  await expect(
    changeStudioPrices(prices, () => prices.set("test:refused", rates), 50),
  ).rejects.toMatchObject({ code: "storage_unavailable", status: 503 });
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(existsSync(lock)).toBe(true);
  rmSync(lock);
  await changeStudioPrices(prices, () => prices.set("test:refused", rates));
  expect(prices.priceOf("test:refused")).toEqual(rates);
});

async function request(prices: StudioPriceBook, method: string, model: string, body?: unknown) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const context = {
    req: Object.assign(Readable.from(chunks), { headers: {} }),
    params: { model: encodeURIComponent(model) },
    state: { maxBodyBytes: 1000, calls: { prices } },
    reply: { json: () => undefined },
  };
  const route = priceRoutes.find((candidate) => candidate.method === method);
  await route?.handle(context as never);
}

it("refuses a wrong price, and a price never set, without waiting for another process or creating a folder", async () => {
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
  children.push(holder);
  const lock = path.join(root, "prices.json.lock");
  writeFileSync(lock, JSON.stringify({ pid: holder.pid, token: "held" }));
  const held = StudioPriceBook.forStore(path.join(root, "studio.sqlite"));
  const missing = path.join(root, "not-there");
  const none = StudioPriceBook.forStore(path.join(missing, "studio.sqlite"));
  for (const prices of [held, none]) {
    // Waiting for the lock would end in a 503.
    await expect(
      request(prices, "PUT", "test:wrong", { inputPerMillionUsd: -1, outputPerMillionUsd: 1 }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(request(prices, "DELETE", "test:never-set")).rejects.toMatchObject({
      status: 404,
    });
  }
  expect(existsSync(missing)).toBe(false);
  rmSync(lock);
}, 60_000);

it("keeps a price another process saved with the same file size and time", async () => {
  const file = path.join(root, "prices.json");
  const rates = { inputPerMillionUsd: 1, outputPerMillionUsd: 2 };
  const at = new Date("2026-01-01T00:00:00.000Z");
  const save = (model: string) => {
    writeFileSync(file, JSON.stringify({ prices: { [model]: rates } }));
    utimesSync(file, at, at);
    return statSync(file).size;
  };
  const size = save("test:one");
  const prices = StudioPriceBook.forStore(path.join(root, "studio.sqlite"));
  expect(prices.priceOf("test:one")).toEqual(rates);
  expect(save("test:two")).toBe(size);
  await changeStudioPrices(prices, () => prices.set("test:new", rates));
  const saved = JSON.parse(readFileSync(file, "utf8"));
  expect(Object.keys(saved.prices).sort()).toEqual(["test:new", "test:two"]);
});
