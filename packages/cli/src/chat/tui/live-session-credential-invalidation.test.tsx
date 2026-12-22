import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import React from "react";
import { render } from "ink-testing-library";
import { afterEach, describe, expect, it, vi } from "vitest";
import { repairProjectChatBackendOnLogout } from "../config.js";
import {
  currentHeldSecretValues,
  knownSecretValues,
  registerHeldSecretValues,
  stringifyRedacted,
} from "../../connect/known-secret-values.js";
import { RedactedSecret } from "../../connect/redacted-secret.js";
import { OmegaConnectStore } from "../../connect/store.js";
import { OmegaProviderStore } from "../../providers/provider-store.js";
import { ChatApp } from "./App.js";
import { createStreamTerminalSanitizer, safeTuiText } from "./error-safety.js";
import {
  checkLiveCredentialBeforeTurn,
  resolveLiveCredentialSnapshot,
} from "./live-credential-guard.js";
import { resolveTuiSlash, TUI_NATIVE_COMMANDS } from "./slash.js";
import { SLASH_ENTER_GUARDED } from "./slash-menu-enter.js";
import type { ChatTuiController, TuiEventHandlers } from "./types.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createStubController(
  invalidateCredentials: ChatTuiController["invalidateCredentials"],
): ChatTuiController {
  let handlers: TuiEventHandlers | undefined;
  return {
    start: async (h) => {
      handlers = h;
      h.onStatus({
        vendor: "openai",
        model: "gpt-4o",
        providerId: "gpt-4o",
        busy: false,
        statusLabel: "ready",
        sessionReady: true,
      });
    },
    submit: () => {},
    interrupt: () => {},
    approve: () => {},
    selectModel: () => {},
    switchModel: async () => ({
      ok: true,
      vendor: "openai",
      model: "gpt-4o",
      providerId: "gpt-4o",
      liveRebound: true,
    }),
    invalidateCredentials,
    stop: () => {
      handlers?.onExit();
    },
  };
}

async function flushAsync(ms = 60): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

describe("live session credential invalidation, redaction, and logout hardening", () => {
  it("collects provider-store secrets into knownSecretValues and masks them in persisted and live output", async () => {
    const omegaHome = makeTempDir("omega-pr-c-secrets-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const providerStore = new OmegaProviderStore({ env });
    const unusualKey = "plain-cohere-token-without-prefix-994411";

    await providerStore.addAccount({
      providerId: "cohere",
      label: "work",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret(unusualKey) },
    });

    const known = await knownSecretValues(env);
    expect(known).toContain(unusualKey);
    expect(currentHeldSecretValues()).toContain(unusualKey);

    const persisted = stringifyRedacted({ reply: `Used ${unusualKey} for call` }, known);
    expect(persisted).not.toContain(unusualKey);

    expect(safeTuiText(`Echoing ${unusualKey} live`)).not.toContain(unusualKey);

    // Chunked streaming must also mask the secret when split across delta boundaries.
    const sanitizer = createStreamTerminalSanitizer();
    const part1 = sanitizer.push("Key is plain-cohere-token-");
    const part2 = sanitizer.push("without-prefix-994411 ok.");
    const tail = sanitizer.flush();
    const combined = `${part1}${part2}${tail}`;
    expect(combined).not.toContain(unusualKey);
    expect(combined).toContain("[redacted-key]");
    expect(combined).toContain("ok.");

    // Pasted key registered mid-session stays masked in live output even before disk reload.
    const pastedKey = "pasted-live-token-xyz987654";
    registerHeldSecretValues([pastedKey]);
    expect(safeTuiText(`Live reply: ${pastedKey}`)).not.toContain(pastedKey);
  });

  it("detects removed and rotated credentials before the next turn", async () => {
    const omegaHome = makeTempDir("omega-pr-c-guard-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const store = new OmegaConnectStore({ env });

    const initialKey = ["sk", "initial", "key", "1111111111111111"].join("-");
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(initialKey),
    });

    const snap1 = await resolveLiveCredentialSnapshot("openai", env);
    expect(snap1.present).toBe(true);
    expect(snap1.fingerprint).not.toContain(initialKey);

    const unchanged = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: snap1,
      env,
    });
    expect(unchanged.status).toBe("unchanged");

    const rotatedKey = ["sk", "rotated", "key", "2222222222222222"].join("-");
    await store.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(rotatedKey),
    });
    const rotated = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: snap1,
      env,
    });
    expect(rotated.status).toBe("changed");

    await store.clearCredential("openai");
    const removed = await checkLiveCredentialBeforeTurn({
      vendor: "openai",
      previousSnapshot: rotated.status === "changed" ? rotated.snapshot : snap1,
      env,
    });
    expect(removed.status).toBe("removed");
  });

  it("clears stale project chat.config.json backend and model pins on logout", () => {
    const workspace = makeTempDir("omega-pr-c-proj-");
    const omegaDir = path.join(workspace, ".omega");
    mkdirSync(omegaDir, { recursive: true });
    const projectConfigFile = path.join(omegaDir, "chat.config.json");
    writeFileSync(
      projectConfigFile,
      JSON.stringify({ backend: "anthropic", model: "claude-sonnet-4-5", verbose: true }, null, 2),
    );

    expect(repairProjectChatBackendOnLogout(workspace, "openai")).toBe(false);
    expect(repairProjectChatBackendOnLogout(workspace, "anthropic")).toBe(true);

    const after = JSON.parse(readFileSync(projectConfigFile, "utf8")) as Record<string, unknown>;
    expect(after.backend).toBeUndefined();
    expect(after.model).toBeUndefined();
    expect(after.verbose).toBe(true);
  });

  it("routes /signout identically to /logout and guards both in the slash menu", () => {
    expect(resolveTuiSlash("/signout")).toEqual({ kind: "logout" });
    expect(resolveTuiSlash("/signout gpt")).toEqual({ kind: "logout", requested: "gpt" });
    expect(SLASH_ENTER_GUARDED.has("/logout")).toBe(true);
    expect(SLASH_ENTER_GUARDED.has("/signout")).toBe(true);
    const logoutEntry = TUI_NATIVE_COMMANDS.find((entry) => entry.name === "/logout");
    expect(logoutEntry?.aliases).toContain("/signout");
    expect(logoutEntry?.summary.toLowerCase()).toContain("delete");
  });

  it("asks to confirm before deleting stored credentials and cancels on bare Enter", async () => {
    const omegaHome = makeTempDir("omega-pr-c-confirm-");
    const workspace = makeTempDir("omega-pr-c-confirm-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const connectStore = new OmegaConnectStore({ env });
    const confirmKey = ["sk", "confirm", "guard", "1234567890abcdef"].join("-");
    await connectStore.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(confirmKey),
    });

    const invalidate = vi.fn(async () => ({
      invalidatedActive: true,
      note: "active session credentials cleared — use /login or /model to connect a provider.",
    }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: {
          vendor: "openai",
          model: "gpt-4o",
          providerId: "gpt-4o",
          busy: false,
          statusLabel: "ready",
        },
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout" }],
      }),
    );

    await flushAsync(150);
    expect(inst.lastFrame()).toContain("Confirm sign-out");
    // Credential is still on disk before confirmation.
    expect((await connectStore.load()).credentials.openai).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();

    // Bare Enter cancels instead of deleting the key.
    inst.stdin.write("\r");
    await flushAsync(100);
    expect((await connectStore.load()).credentials.openai).toBeDefined();
    expect(invalidate).not.toHaveBeenCalled();
    inst.unmount();
  });

  it("resolves vendor aliases on /logout, clears project config, and invalidates live credentials on confirmation", async () => {
    const omegaHome = makeTempDir("omega-pr-c-alias-");
    const workspace = makeTempDir("omega-pr-c-alias-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const connectStore = new OmegaConnectStore({ env });
    const aliasKey = ["sk", "alias", "logout", "1234567890abcdef"].join("-");
    await connectStore.setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret(aliasKey),
    });
    mkdirSync(path.join(workspace, ".omega"), { recursive: true });
    const projCfg = path.join(workspace, ".omega", "chat.config.json");
    writeFileSync(projCfg, JSON.stringify({ backend: "openai", model: "gpt-4o" }));

    const invalidate = vi.fn(async () => ({
      invalidatedActive: true,
      note: "active session credentials cleared — use /login or /model to connect a provider.",
    }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: {
          vendor: "openai",
          model: "gpt-4o",
          providerId: "gpt-4o",
          busy: false,
          statusLabel: "ready",
        },
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout gpt" }],
      }),
    );

    await flushAsync(150);
    expect(inst.lastFrame()).toContain("openai credential");
    inst.stdin.write("y");
    await flushAsync(180);

    expect((await connectStore.load()).credentials.openai).toBeUndefined();
    expect(invalidate).toHaveBeenCalledWith(["openai"]);
    const updatedProj = JSON.parse(readFileSync(projCfg, "utf8")) as Record<string, unknown>;
    expect(updatedProj.backend).toBeUndefined();
    expect(existsSync(projCfg)).toBe(true);
    inst.unmount();
  });

  it("removes providers.json and custom provider accounts on /logout all --yes even when connect.json is empty", async () => {
    const omegaHome = makeTempDir("omega-pr-c-all-");
    const workspace = makeTempDir("omega-pr-c-all-ws-");
    const env: NodeJS.ProcessEnv = { OMEGA_HOME: omegaHome };
    const providerStore = new OmegaProviderStore({ env });
    await providerStore.addAccount({
      providerId: "acme-custom",
      label: "custom-key",
      authMethod: "api-key",
      material: { kind: "api-key", secret: new RedactedSecret("custom-provider-key-99887766") },
    });

    const invalidate = vi.fn(async () => ({ invalidatedActive: true }));
    const inst = render(
      React.createElement(ChatApp, {
        controller: createStubController(invalidate),
        initialStatus: {
          vendor: "acme-custom",
          model: "acme-1",
          providerId: "acme-1",
          busy: false,
          statusLabel: "ready",
        },
        workspaceRoot: workspace,
        env,
        initialSubmits: [{ text: "/logout all --yes" }],
      }),
    );

    await flushAsync(180);
    const remaining = (await providerStore.list()).accounts.filter(
      (a) => a.provenance !== "connect-v1",
    );
    expect(remaining).toHaveLength(0);
    expect(invalidate).toHaveBeenCalled();
    expect(inst.lastFrame()).not.toContain("Not logged in to any stored provider");
    inst.unmount();
  });
});
