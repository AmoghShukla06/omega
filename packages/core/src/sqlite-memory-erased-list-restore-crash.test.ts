import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SqliteMemoryStore } from "./index.js";

// Erased-list review r2 (i): a restore whose bundle names an erased id keeps that id's text out of the log, the snapshot entries and the
// links in the SAME transaction that writes them. A process that dies right after the restore's COMMIT must not leave the text durable,
// and a later startup repair is not the answer. The child below is killed with a real SIGKILL right after its Nth COMMIT since the restore
// began, for each N up to the restore's last commit. The names are synthetic.

const CANARY_LOG = "ERASURE_CANARY_R2_LOG";
const CANARY_LINK = "ERASURE_CANARY_R2_LINK";

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

const childScript = (replaceOperations: boolean) => `
  import { writeFileSync } from "node:fs";
  import { DatabaseSync } from "node:sqlite";
  const { SqliteMemoryStore } = await import(process.argv[1]);
  const [, , dbPath, bundlePath, killAt] = process.argv;
  const store = await SqliteMemoryStore.open(dbPath);
  const base = { scope: "agent", kind: "semantic", agentId: "a1", tags: [], importance: 0.5 };
  const keep = await store.put({ ...base, content: "Bo keeps a plain note" });
  const ana = await store.put({ ...base, content: "Ana keeps ${CANARY_LOG}" });
  const link = await store.createLink({ sourceId: keep.id, targetId: ana.id, kind: "supports", label: "${CANARY_LINK}" });
  await store.delete(ana.id); // a plain delete: the log still holds the record
  const bundle = JSON.parse(JSON.stringify(await store.exportSnapshot()));
  await store.delete(ana.id, { redactContent: true }); // the erase of an id with no live record lists it
  await store.redactMemoryOperations(ana.id, { includeLinks: true });
  writeFileSync(bundlePath, JSON.stringify({ ...bundle, links: [{ ...link, id: "link-erased" }, ...bundle.links] }));
  const given = JSON.parse(JSON.stringify({ ...bundle, links: [{ ...link, id: "link-erased" }, ...bundle.links] }));
  let commits = 0;
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (/^\\s*COMMIT/i.test(String(sql)) && ++commits === Number(killAt)) process.kill(process.pid, "SIGKILL"); // a real SIGKILL right after the commit returned
    return result;
  };
  await store.restoreSnapshot(given, { replaceOperations: ${replaceOperations}, allowFingerprintMismatch: true });
  DatabaseSync.prototype.exec = exec;
  process.stdout.write("RESTORED " + commits + "\\n");
  store.close();
`;

async function runChild(replaceOperations: boolean, killAt: number, dbPath: string, bundlePath: string): Promise<{ signal: string | null; code: number | null; stdout: string; stderr: string }> {
  const here = dirname(fileURLToPath(import.meta.url));
  const child = spawn(process.execPath, ["--input-type=module", "-e", childScript(replaceOperations), join(here, "..", "dist", "index.js"), dbPath, bundlePath, String(killAt)], { stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.on("data", (chunk) => { stdout += String(chunk); });
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  return new Promise((resolve) => child.on("exit", (code, signal) => resolve({ signal, code, stdout, stderr })));
}

describe("SqliteMemoryStore restore keeps an erased id's text out in the restore transaction (erased-list r2, i)", () => {
  for (const replaceOperations of [false, true]) {
    it(`leaves no erased text durable after a SIGKILL following any commit of a restore (replaceOperations ${replaceOperations})`, { timeout: 180_000 }, async () => { // v3.8h: the C4 change reverted (lead steer, fi-security C4 ruling): RED at 85a9be6d. OPEN, packages/memory/src (writer H2, review R-3): after a plain delete the erase guard places no id, so the ERASE leaves the record's own entries; the restore lands none (v3.8h R-9 fix)
      const root = await mkdtemp(join(tmpdir(), "omega-sqlite-restore-crash-"));
      try {
        let finished = false;
        for (let killAt = 1; killAt <= 6 && !finished; killAt += 1) {
          const dir = join(root, `n${killAt}`), bundleDir = join(root, `b${killAt}`);
          await mkdir(dir, { recursive: true });
          await mkdir(bundleDir, { recursive: true });
          const dbPath = join(dir, "mem.db");
          const outcome = await runChild(replaceOperations, killAt, dbPath, join(bundleDir, "bundle.json"));
          if (outcome.signal === null) {
            expect(outcome.code, outcome.stderr).toBe(0);
            expect(outcome.stdout).toMatch(/RESTORED \d+/);
            finished = true;
          } else {
            expect(outcome.signal).toBe("SIGKILL");
          }
          // as the process left them: the committed bytes of the log and the snapshot entries are in the database or its WAL (the link label shows through the reopened store below: a main-file page the restore's own checkpoint overwrites may still hold it)
          expect([killAt, await filesContaining(dir, CANARY_LOG)]).toEqual([killAt, []]);
          const reopened = await SqliteMemoryStore.open(dbPath);
          const held = JSON.stringify([await reopened.listOperations({ limit: 1000 }), await reopened.listLinks(), await reopened.exportSnapshot(), await reopened.list()]);
          expect([killAt, held.includes(CANARY_LOG), held.includes(CANARY_LINK)]).toEqual([killAt, false, false]);
          reopened.close();
          expect([killAt, await filesContaining(dir, CANARY_LOG), await filesContaining(dir, CANARY_LINK)]).toEqual([killAt, [], []]);
        }
        expect(finished).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
