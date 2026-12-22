// The provider and account stores refuse a secret file that group/other can read. Windows has no such POSIX bits:
// Node reports 0666 (or 0444 when read-only) for every file there, so the check refused every Windows user's saved
// providers.json and account.json, and `chmod 600` could not fix it. On Windows the check is skipped, as in
// connect/store.ts; everywhere else a group/other-accessible file is still refused.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OmegaAccountStore } from "./account/session-store.js";
import { OmegaProviderStore, PROVIDER_STORE_VERSION } from "./providers/provider-store.js";

const realPlatform = Object.getOwnPropertyDescriptor(process, "platform");
const dirs: string[] = [];

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { ...realPlatform, value });
}

afterEach(async () => {
  if (realPlatform !== undefined) Object.defineProperty(process, "platform", realPlatform);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function groupReadable(name: string, content: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "secret-file-mode-"));
  dirs.push(dir);
  const file = path.join(dir, name);
  await writeFile(file, content);
  await chmod(file, 0o644);
  return dir;
}

async function refusal(action: () => Promise<unknown>): Promise<string> {
  try {
    await action();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

const providers = JSON.stringify({
  version: PROVIDER_STORE_VERSION,
  accounts: [],
  defaults: {},
  secrets: {},
});

describe.skipIf(realPlatform?.value === "win32")("secret store file mode on Windows", () => {
  it("loads providers.json on Windows even though the file reports group/other bits", async () => {
    const dir = await groupReadable("providers.json", providers);
    setPlatform("win32");
    const store = new OmegaProviderStore({ dir });
    expect(await refusal(() => store.list())).not.toMatch(/group\/other-accessible/u);
  });

  it("still refuses a group/other-accessible providers.json elsewhere", async () => {
    const dir = await groupReadable("providers.json", providers);
    setPlatform("linux");
    const store = new OmegaProviderStore({ dir });
    expect(await refusal(() => store.list())).toMatch(/group\/other-accessible/u);
  });

  it("does not refuse account.json for its mode on Windows", async () => {
    const dir = await groupReadable("account.json", "{}");
    setPlatform("win32");
    const store = new OmegaAccountStore({ dir });
    expect(await refusal(() => store.load())).not.toMatch(/group\/other-accessible/u);
  });

  it("still refuses a group/other-accessible account.json elsewhere", async () => {
    const dir = await groupReadable("account.json", "{}");
    setPlatform("darwin");
    const store = new OmegaAccountStore({ dir });
    expect(await refusal(() => store.load())).toMatch(/group\/other-accessible/u);
  });
});
