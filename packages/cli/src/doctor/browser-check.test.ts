import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BROWSER_INSTALL_COMMAND, BROWSER_PLAYWRIGHT_VERSION, checkBrowser } from "./checks.js";
import { collectDoctorChecks, doctorBrowserProbe, runDoctorCommand } from "./doctor-command.js";

// The doctor asks the browser tools themselves (browserToolsReadiness); here they answer with a fixed machine.
const READY = {
  playwrightVersion: "1.65.1",
  chromiumExecutable: "/cache/ms-playwright/chromium-1259/chrome",
};
const readiness = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("@omega/browser-tools-provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@omega/browser-tools-provider")>()),
  browserToolsReadiness: (options: unknown) => {
    readiness.calls.push(options);
    return {
      playwrightVersion: "1.65.1",
      chromiumExecutable: "/cache/ms-playwright/chromium-1259/chrome",
    };
  },
}));

const repoFile = (rel: string) =>
  readFileSync(new URL(`../../../../${rel}`, import.meta.url), "utf8");

describe("browser tools readiness", () => {
  it("pins the Playwright version the browser tools are built against", () => {
    const pkg = JSON.parse(repoFile("packages/browser-tools-provider/package.json")) as {
      dependencies: Record<string, string>;
    };
    expect(BROWSER_PLAYWRIGHT_VERSION).toBe(pkg.dependencies["playwright"]);
    expect(BROWSER_INSTALL_COMMAND).toBe(
      `npx -y playwright@${BROWSER_PLAYWRIGHT_VERSION} install chromium`,
    );
  });

  it("the published CLI installs playwright (optional dependency, not an optional peer)", () => {
    const bundle = repoFile("packages/cli/scripts/bundle.mjs");
    expect(bundle).toContain("optionalDependencies: { playwright: browserToolsPlaywright }");
    expect(bundle).not.toMatch(/peerDependencies:\s*\{\s*playwright/);
  });

  it("reports ready with playwright and its Chromium", () => {
    const row = checkBrowser({
      playwrightVersion: "1.65.1",
      chromiumExecutable: "/home/u/.cache/ms-playwright/chromium-1/chrome",
    });
    expect(row).toMatchObject({ id: "browser", group: "core", status: "ok" });
    expect(row.measured).toMatch(/^ready: .*ms-playwright/);
  });

  it("names the pinned install command when Chromium is missing", () => {
    const row = checkBrowser({ playwrightVersion: "1.65.1" });
    expect(row.measured).toMatch(/^not ready: /);
    expect(row.measured).toContain(BROWSER_INSTALL_COMMAND);
  });

  it("says the package is missing when it is, with the command that installs it", () => {
    const row = checkBrowser({ systemBrowser: "/usr/bin/chromium" });
    expect(row.measured).toContain("the browser tools cannot load the playwright package");
    expect(row.measured).toContain(`npm i -g playwright@${BROWSER_PLAYWRIGHT_VERSION}`);
  });

  it("accepts a system browser when Playwright's Chromium is absent", () => {
    expect(
      checkBrowser({ playwrightVersion: "1.65.1", systemBrowser: "/usr/bin/chromium" }).measured,
    ).toMatch(/^ready: .*\/usr\/bin\/chromium/);
  });

  it("is optional: never a warning, so the doctor's footer and exit code do not change", () => {
    for (const probe of [undefined, {}, { playwrightVersion: "1.65.1" }])
      expect(checkBrowser(probe).status).toBe("ok");
  });

  it("asks the browser tools what they would use, unless OMEGA_DOCTOR_BROWSER_PROBE=off", async () => {
    readiness.calls.length = 0;
    const env = { PATH: "" } as NodeJS.ProcessEnv;
    expect(await doctorBrowserProbe(env)).toEqual(READY);
    expect(readiness.calls).toEqual([{ env }]);
    expect(
      await doctorBrowserProbe({ OMEGA_DOCTOR_BROWSER_PROBE: "off" } as NodeJS.ProcessEnv),
    ).toBeUndefined();
    expect(readiness.calls).toHaveLength(1);
  });

  it("omega doctor --json carries the browser row the probe measured; collectDoctorChecks without a probe says not checked", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-doctor-browser-"));
    const workspace = mkdtempSync(path.join(tmpdir(), "omega-doctor-browser-ws-"));
    try {
      let out = "";
      const code = await runDoctorCommand(["--json"], {
        env: { OMEGA_HOME: home, HOME: home, PATH: "" } as NodeJS.ProcessEnv,
        workspace,
        stdout: {
          write(value: string) {
            out += value;
            return true;
          },
        },
      });
      expect(code).toBe(0);
      const report = JSON.parse(out) as {
        checks: Array<{ id: string; status: string; measured: string }>;
      };
      expect(report.checks.find((check) => check.id === "browser")).toMatchObject({
        status: "ok",
        measured: `ready: playwright 1.65.1 · ${READY.chromiumExecutable}`,
      });
      const bare = collectDoctorChecks(
        { OMEGA_HOME: home, HOME: home, PATH: "" } as NodeJS.ProcessEnv,
        workspace,
      ).results.find((r) => r.id === "browser");
      expect(bare?.measured).toBe("not checked");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
