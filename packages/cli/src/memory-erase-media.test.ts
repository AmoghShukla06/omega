import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryCommand } from "./memory-command.js";

const MEMORY = ".omega/memory.json";
const CHAT = ".omega/chat-memory.json";
const PDF = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length 58>>stream
BT /F1 12 Tf 20 100 Td (The badge number is 4417.) Tj ET
endstream endobj
5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj
trailer<</Root 1 0 R>>
%%EOF
`;
const home = process.cwd();
let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-erase-media-")));
  vi.stubEnv("OMEGA_HOME", path.join(dir, "home"));
  vi.stubEnv("OMEGA_CHAT_STATE_DIR", undefined);
  for (const key of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY"])
    vi.stubEnv(key, undefined);
  await mkdir(path.join(dir, "project"));
  process.chdir(path.join(dir, "project"));
  await writeFile("badge.pdf", PDF);
});

afterEach(async () => {
  process.chdir(home);
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

async function run(...args: string[]) {
  let stdout = "";
  const write = (chunk: string) => {
    stdout += chunk;
    return true;
  };
  const code = await memoryCommand(args, { stdin: process.stdin, stdout: { write } });
  return { code, stdout };
}

const ingest = (...args: string[]) => run("ingest", "badge.pdf", "--workspace", "w-1", ...args);
const erase = (...args: string[]) => run("erase", "--workspace-id", "w-1", ...args);

/** The one saved original in the vault. */
async function original(): Promise<string> {
  const names = await readdir(".omega/media-vault", { recursive: true });
  const blobs = names.filter((name) => name.endsWith(".blob"));
  expect(blobs).toHaveLength(1);
  return path.join(".omega/media-vault", blobs[0]!);
}

const live = async (file: string) =>
  await new FileMemoryStore(file).list(undefined, { allTenants: true });

async function receipts(): Promise<Array<Record<string, unknown>>> {
  const names = await readdir(".omega/erase-receipts");
  return await Promise.all(
    names.map(
      async (name) =>
        JSON.parse(await readFile(path.join(".omega/erase-receipts", name), "utf8")) as Record<
          string,
          unknown
        >,
    ),
  );
}

describe("omega memory erase and the original file of an ingest", () => {
  it("erases the file with the one memory that uses it", async () => {
    await ingest();
    const file = await original();
    expect(await readFile(file, "utf8")).toBe(PDF);

    const preview = await erase("--dry-run");
    expect(preview.stdout).toContain(`original file ${file} would be erased`);
    expect(await readFile(file, "utf8")).toBe(PDF);

    const erased = await erase();
    expect(erased.code).toBe(0);
    const folder = `${path.dirname(file)}/`;
    expect(erased.stdout).toContain(`original file in ${folder} erased`);
    expect(erased.stdout).toContain("1 erased, 1 verified");
    expect(await readdir(path.dirname(file))).toEqual([]);
    // The file's name is the plain hash of its content, so neither the screen nor the receipt of an erased file holds it.
    expect(erased.stdout + JSON.stringify(await receipts())).not.toContain(
      path.basename(file, ".blob"),
    );
    expect(await receipts()).toMatchObject([
      { verified: true, mediaFiles: [{ folder: path.dirname(file), files: 1, erased: true }] },
    ]);
    expect((await run("erase", "--verify-receipts")).code).toBe(0);
  });

  it("erases the file after the same document was ingested again, which leaves an old id in its list", async () => {
    await ingest();
    await ingest();
    const file = await original();
    expect(await live(CHAT)).toHaveLength(1);
    expect(
      JSON.parse(await readFile(file.replace(/blob$/u, "meta.json"), "utf8")).recordIds,
    ).toHaveLength(2);
    expect((await erase()).code).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it("keeps and names a file that a memory in another store uses, then erases it with that memory", async () => {
    await ingest("--store", MEMORY);
    await ingest("--store", CHAT);
    const file = await original();
    const [other] = await live(CHAT);
    const reason = `memory ${other!.id} still uses it`;

    expect((await erase("--store", MEMORY, "--dry-run")).stdout).toContain(
      `original file ${file} NOT erased: ${reason}`,
    );
    const first = await erase("--store", MEMORY);
    expect(first.code).toBe(3);
    expect(first.stdout).toContain(`original file ${file} NOT erased: ${reason}`);
    expect(first.stdout).toContain("1 erased, 0 verified");
    expect(first.stdout).not.toContain("verified ✓");
    expect(first.stdout).toContain("not erased here: the original files named above");
    expect(await readFile(file, "utf8")).toBe(PDF);
    expect(await receipts()).toMatchObject([
      {
        deleted: true,
        verified: false,
        mediaFiles: [{ folder: path.dirname(file), files: 1, erased: false, reason }],
      },
    ]);
    expect((await run("erase", "--verify-receipts")).code).toBe(3);

    const second = await erase("--json");
    expect(second.code).toBe(0);
    expect(JSON.parse(second.stdout)).toMatchObject({
      erased: 1,
      verified: 1,
      mediaFiles: [{ folder: path.dirname(file), files: 1, erased: true }],
    });
    expect(existsSync(file)).toBe(false);
  });

  it("counts the kept files by folder in a receipt and in --json, and names none of them", async () => {
    await writeFile("second.pdf", PDF.replace("4417", "5528"));
    for (const store of [MEMORY, CHAT]) {
      await ingest("--store", store);
      await run("ingest", "second.pdf", "--workspace", "w-1", "--store", store);
    }
    const names = await readdir(".omega/media-vault", { recursive: true });
    const blobs = names.filter((name) => name.endsWith(".blob"));
    expect(blobs).toHaveLength(2);
    const folder = path.join(".omega/media-vault", path.dirname(blobs[0]!));
    const answers = [
      await erase("--store", MEMORY, "--dry-run", "--json"),
      await erase("--store", MEMORY, "--json"),
    ];
    expect(answers.map(({ code }) => code)).toEqual([0, 3]);
    const stored = await receipts();
    expect(stored).toHaveLength(2);
    for (const receipt of stored)
      expect(receipt).toMatchObject({
        verified: false,
        mediaFiles: [{ folder, files: 1, erased: false }],
      });
    for (const blob of blobs) {
      const hash = path.basename(blob, ".blob");
      expect(JSON.stringify(stored) + answers.map(({ stdout }) => stdout).join("")).not.toContain(
        hash,
      );
    }
    // Two files of one memory that are kept for one reason are one entry.
    for (const name of names.filter((entry) => entry.endsWith(".meta.json"))) {
      const meta = path.join(".omega/media-vault", name);
      const ids = (await live(CHAT)).map(({ id }) => id);
      await writeFile(meta, JSON.stringify({ recordIds: [...ids, "mem_elsewhere"] }));
    }
    expect((await erase()).code).toBe(3);
    const both = (await receipts()).filter((receipt) =>
      JSON.stringify(receipt).includes("no store read here"),
    );
    expect(both).toHaveLength(2);
    for (const receipt of both)
      expect(receipt).toMatchObject({ mediaFiles: [{ folder, files: 2, erased: false }] });
  });

  it("keeps a file that lists a memory no store here holds", async () => {
    await ingest("--store", path.join(dir, "elsewhere.json"));
    await ingest();
    const file = await original();
    const erased = await erase();
    expect(erased.code).toBe(3);
    expect(erased.stdout).toContain(
      `original file ${file} NOT erased: it lists a memory that no store read here holds`,
    );
    expect(await readFile(file, "utf8")).toBe(PDF);
  });

  it("finds the vault beside a store in another directory", async () => {
    await ingest();
    const file = path.resolve(await original());
    process.chdir(dir);
    const erased = await erase("--store", path.join(dir, "project", CHAT));
    expect(erased.code).toBe(0);
    expect(erased.stdout).toContain("erased\n1 erased, 1 verified");
    expect(existsSync(file)).toBe(false);
  });

  it("does not write or delete through a link", async () => {
    const outside = path.join(dir, "outside");
    const vaultLink = async (file: string) => {
      await rename(".omega/media-vault", outside);
      await symlink(outside, ".omega/media-vault");
      return path.join(outside, path.relative(".omega/media-vault", file));
    };
    const folderLink = async (file: string) => {
      await rename(path.dirname(file), outside);
      await symlink(outside, path.dirname(file));
      return path.join(outside, path.basename(file));
    };
    const fileLink = async (file: string) => {
      await rename(file, outside);
      await symlink(outside, file);
      return outside;
    };
    const hardLink = async (file: string) => {
      await link(file, outside);
      return outside;
    };
    for (const place of [vaultLink, folderLink, fileLink, hardLink]) {
      await ingest();
      const file = await original();
      const target = await place(file);
      const erased = await erase();
      expect(erased.code).toBe(3);
      expect(erased.stdout).toMatch(
        /original file \S+ NOT erased: (it is reached through a link|another file name shares its content)/u,
      );
      expect(await readFile(target, "utf8")).toBe(PDF);
      expect(await live(CHAT)).toEqual([]);
      await rm(".omega", { recursive: true });
      await rm(outside, { recursive: true });
    }
  });

  it("keeps a file whose list of memories cannot be read, and still writes the receipt", async () => {
    await ingest();
    const file = await original();
    expect(path.basename(file)).toBe(`${createHash("sha256").update(PDF).digest("hex")}.blob`);
    await writeFile(file.replace(/blob$/u, "meta.json"), "{");
    const erased = await erase();
    expect(erased.code).toBe(3);
    expect(erased.stdout).toContain("NOT erased: the list of memories that use it cannot be read");
    expect(await receipts()).toMatchObject([{ deleted: true, verified: false }]);
  });

  it("says nothing about original files when there is none", async () => {
    await run(
      "put",
      "--content",
      "The badge number is 4417.",
      "--importance",
      "0.6",
      "--scope",
      "workspace",
      "--workspace-id",
      "w-1",
    );
    const erased = await erase("--json");
    expect(erased.code).toBe(0);
    expect(erased.stdout).not.toContain("mediaFiles");
    expect(existsSync(".omega/media-vault")).toBe(false);
  });
});

describe("omega memory delete --erase and the original file of an ingest", () => {
  const remove = (id: string, ...args: string[]) =>
    run("delete", id, "--erase", "--receipt-out", "receipt.json", ...args);
  const receipt = async () =>
    JSON.parse(await readFile("receipt.json", "utf8")) as Record<string, unknown>;

  it("erases the file with the one memory that uses it", async () => {
    await ingest();
    const file = await original();
    const [record] = await live(CHAT);
    const deleted = await remove(record!.id, "--store", CHAT);
    expect(deleted.code).toBe(0);
    expect(deleted.stdout).toContain("verified ✓");
    expect(deleted.stdout).toContain(`original file in ${path.dirname(file)}/ erased`);
    expect(await readdir(path.dirname(file))).toEqual([]);
    expect(await receipt()).toMatchObject({
      verified: true,
      mediaFiles: [{ folder: path.dirname(file), files: 1, erased: true }],
    });
    expect(JSON.stringify(await receipt())).not.toContain(path.basename(file, ".blob"));
  });

  it("reads verified=false while the file is kept, on a second run too, and erases it with its last memory", async () => {
    await ingest("--store", MEMORY);
    await ingest("--store", CHAT);
    const file = await original();
    const [first] = await live(MEMORY);
    const [last] = await live(CHAT);
    const reason = `memory ${last!.id} still uses it`;
    const kept = {
      verified: false,
      mediaFiles: [{ folder: path.dirname(file), files: 1, erased: false, reason }],
    };

    const deleted = await remove(first!.id);
    expect(deleted.code).toBe(3);
    expect(deleted.stdout).toContain(`original file ${file} NOT erased: ${reason}`);
    expect(deleted.stdout).toContain("VERIFY FAILED");
    expect(await receipt()).toMatchObject({ deleted: true, ...kept });
    expect(JSON.stringify(await receipt())).not.toContain(path.basename(file, ".blob"));

    const again = await remove(first!.id);
    expect(again.code).toBe(3);
    expect(again.stdout).toContain("not found (already absent) · VERIFY FAILED");
    expect(again.stdout).not.toContain("verified erased");
    expect(await receipt()).toMatchObject({ deleted: false, ...kept });
    expect(await readFile(file, "utf8")).toBe(PDF);

    const both = await remove(last!.id, "--store", CHAT);
    expect(both.code).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect((await remove(first!.id)).code).toBe(0);
  });

  it("does not call an id erased from the wrong store verified while its memory uses the file", async () => {
    await ingest();
    const file = await original();
    const [record] = await live(CHAT);
    const deleted = await remove(record!.id, "--store", MEMORY);
    expect(deleted.code).toBe(3);
    expect(await receipt()).toMatchObject({ found: false, verified: false });
    expect(await readFile(file, "utf8")).toBe(PDF);
  });

  it("does not delete through a link", async () => {
    await ingest();
    const file = await original();
    const outside = path.join(dir, "outside");
    await rename(file, outside);
    await symlink(outside, file);
    const [record] = await live(CHAT);
    const deleted = await remove(record!.id, "--store", CHAT);
    expect(deleted.code).toBe(3);
    expect(deleted.stdout).toContain("NOT erased: it is reached through a link");
    expect(await readFile(outside, "utf8")).toBe(PDF);
  });

  it("leaves and does not name the file when the tenant may not delete the memory", async () => {
    await ingest();
    const file = await original();
    const [record] = await live(CHAT);
    for (const id of [record!.id, "mem_unknown"]) {
      const refused = await remove(id, "--store", CHAT, "--workspace-id", "w-2");
      expect(refused.code).toBe(1);
      expect(refused.stdout).not.toContain("original file");
      expect(await receipt()).not.toHaveProperty("mediaFiles");
    }
    expect(await readFile(file, "utf8")).toBe(PDF);
    expect((await remove(record!.id, "--store", CHAT, "--workspace-id", "w-1")).code).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it("leaves the file with a plain delete", async () => {
    await ingest();
    const file = await original();
    const [record] = await live(CHAT);
    expect((await run("delete", record!.id, "--store", CHAT)).code).toBe(0);
    expect(await readFile(file, "utf8")).toBe(PDF);
  });
});
