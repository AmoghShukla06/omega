/** An existing keyfile that other users can read, or that another user owns, is refused (POSIX only). */
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore } from "./stores/memory.js";

const posix = process.platform !== "win32" && typeof process.getuid === "function";
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-file-key-perm-"));
  dirs.push(dir);
  return dir;
}
const base = { kind: "note" as const, scope: "workspace" as const, workspaceId: "ws", tags: [], importance: 0.5 };

describe.skipIf(!posix)("keyfile permission and ownership guard", () => {
  it.each(["644", "640", "604", "660"])("refuses a keyfile with mode %s, names the fix, and names no path", async (octal) => {
    const mode = Number.parseInt(octal, 8);
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    await chmod(`${file}.key`, mode);
    const error = await new FileMemoryStore(file).list().then(() => undefined, (caught: unknown) => caught as Error);
    expect(error).toMatchObject({ name: "MemoryFileKeyError", code: "key_invalid" });
    expect(error!.message).toContain("chmod 600");
    expect(error!.message).not.toContain(dir);
    expect(error!.message).not.toContain(".key");
  });

  it("refuses a configured keyFile that is group readable", async () => {
    const dir = await tmp();
    const keyFile = path.join(dir, "store.key");
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file, { encryption: { keyFile } }).put({ ...base, content: "x" });
    await chmod(keyFile, 0o640);
    await expect(new FileMemoryStore(file, { encryption: { keyFile } }).list()).rejects.toMatchObject({ code: "key_invalid" });
  });

  it("refuses a keyfile owned by another user", async () => {
    const dir = await tmp();
    const file = path.join(dir, "memory.json");
    await new FileMemoryStore(file).put({ ...base, content: "x" });
    vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
    const error = await new FileMemoryStore(file).list().then(() => undefined, (caught: unknown) => caught as Error);
    expect(error).toMatchObject({ name: "MemoryFileKeyError", code: "key_invalid" });
    expect(error!.message).toContain("chmod 600");
    expect(error!.message).not.toContain(dir);
  });

  it("accepts a keyfile with mode 0600 owned by the process user", async () => {
    const file = path.join(await tmp(), "memory.json");
    const saved = await new FileMemoryStore(file).put({ ...base, content: "x" });
    expect((await new FileMemoryStore(file).get(saved.id))?.content).toBe("x");
  });
});

it("does not reject Windows key metadata with POSIX permission bits", async () => {
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  const file = path.join(await tmp(), "memory.json");
  try {
    const saved = await new FileMemoryStore(file).put({ ...base, content: "x" });
    await chmod(`${file}.key`, 0o644);
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: "win32" });
    expect((await new FileMemoryStore(file).get(saved.id))?.content).toBe("x");
  } finally {
    Object.defineProperty(process, "platform", platformDescriptor);
  }
});
