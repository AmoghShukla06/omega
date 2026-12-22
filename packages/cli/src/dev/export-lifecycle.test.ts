import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startStudioDev, type StudioDevHandle } from "./dev-start.js";
import type { StudioDevArgs } from "./dev-command.js";
import { writeStudioTokenFile } from "./token-file.js";

// Only infrastructure is mocked; real key/export creation and real start/close ownership code execute.
// Partial mock: keep the real @omega/studio constants the dev command reads at load
// (e.g. DEFAULT_STUDIO_STORE_PATH) and override only the runtime pieces below.
vi.mock("@omega/studio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/studio")>()),
  StudioWorkerHost: {
    start: async () => ({
      project: { entries: [] },
      moduleStore: () => undefined,
      tracing: () => "off",
      close: async () => undefined,
      subscribe: () => () => undefined,
    }),
  },
  StudioDevStore: { open: async () => ({ close: () => undefined }) },
  LegacyStudioRuns: { find: () => undefined },
  startStudioServer: async (options: { token: string }) => ({
    token: options.token,
    port: 4191,
    close: async () => undefined,
  }),
  studioTraceDirectory: (file: string) => path.join(path.dirname(file), "traces"),
  studioAuditLocation: (file: string) => `${file}.audit`,
  watchStudioProject: () => ({ close: () => undefined }),
  loadStudioProject: vi.fn(),
  workflowModuleSource: vi.fn(),
}));
vi.mock("./dev-port.js", () => ({
  DEFAULT_STUDIO_PORT: 4191,
  startOnFreePort: async (_request: unknown, start: (port: number) => Promise<unknown>) =>
    await start(4191),
}));
vi.mock("./dev-print.js", () => ({
  retentionFailureLine: () => "fixture",
  tracingChangeLine: () => "fixture",
}));
const roots: string[] = [];
const handles: StudioDevHandle[] = [];
afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture() {
  vi.stubEnv("OMEGA_STUDIO_TOKEN", undefined);
  const root = mkdtempSync(path.join(tmpdir(), "ref2203-d-"));
  roots.push(root);
  const file = path.join(root, "export");
  const args: StudioDevArgs = {
    projectPath: root,
    host: "127.0.0.1",
    port: 4191,
    open: false,
    newKey: false,
    storePath: path.join(root, "runs"),
    legacyStorePath: path.join(root, "legacy"),
    tokenFile: file,
    reload: "off",
    disabledRouteGroups: [],
    allowOrigins: [],
    contentLane: "off",
  };
  return { root, file, args };
}
async function start(args: StudioDevArgs) {
  const handle = await startStudioDev(args);
  handles.push(handle);
  return handle;
}

describe("omega dev: token file export lifecycle", () => {
  it("D01", async () => {
    const { args, file } = fixture();
    const first = await start(args);
    const second = await start({ ...args, newKey: true });
    await first.close();
    expect(existsSync(file), "D01 later export survives earlier close").toBe(true);
    expect(
      existsSync(file) && readFileSync(file, "utf8").trim() === second.server.token,
      "D01 later export usable",
    ).toBe(true);
    await second.close();
    expect(!existsSync(file), "D01 owner removes its export").toBe(true);
  });

  it("D02", async () => {
    const { args, file } = fixture();
    const first = await start(args);
    const replacement = randomUUID();
    writeStudioTokenFile(file, replacement);
    await first.close();
    expect(
      existsSync(file) && readFileSync(file, "utf8").trim() === replacement,
      "D02 replacement survives",
    ).toBe(true);
  });

  it("D03", async () => {
    const { args, file, root } = fixture();
    const handle = await start(args);
    const target = path.join(root, "other");
    const value = randomUUID();
    writeFileSync(target, value, { mode: 0o600 });
    rmSync(file);
    symlinkSync(target, file);
    await handle.close();
    expect(
      existsSync(file) && readFileSync(target, "utf8") === value,
      "D03 replaced symlink left untouched",
    ).toBe(true);
  });

  it("D04", async () => {
    const { args, file } = fixture();
    const handle = await start(args);
    expect(existsSync(file), "D04 normal export created").toBe(true);
    await handle.close();
    await handle.close();
    expect(!existsSync(file), "D04 normal close idempotent").toBe(true);
  });

  it("D05", async () => {
    const { args, file } = fixture();
    const handle = await start(args);
    writeFileSync(`${file}.lock`, "", { flag: "wx", mode: 0o600 });
    await handle.close();
    expect(
      existsSync(file) && existsSync(`${file}.lock`),
      "D05 uncertain export and publisher lock untouched",
    ).toBe(true);
  });

  it("D06", async () => {
    const { args, root, file } = fixture();
    const token = randomBytes(32).toString("base64url");
    vi.stubEnv("OMEGA_STUDIO_TOKEN", token);
    const { tokenFile: _export, ...withoutExport } = args;
    const handle = await start(withoutExport);
    expect(handle.server.token === token, "D06 env key reaches serving boundary").toBe(true);
    expect(
      !existsSync(file) && !existsSync(path.join(root, ".omega", "studio.key")),
      "D06 no intentional credential files written",
    ).toBe(true);
    await handle.close();
  });
});
