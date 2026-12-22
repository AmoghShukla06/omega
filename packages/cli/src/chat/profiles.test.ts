import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  connectBaseHomeDir,
  connectHomeDir,
  OmegaConnectStore,
  profileHomeDir,
  profileSlug,
} from "../connect/store.js";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { applyActiveProfileBudget, layerProfileBudget } from "./config.js";
import {
  assertProfileAccess,
  createProfile,
  defaultProfileRecord,
  exportProfile,
  getProfile,
  loadProfileRegistry,
  profileConnectStore,
  profileHome,
  profileMemoryNamespace,
  profilesRegistryPath,
  ProfileAccessDeniedError,
  resolveActiveProfileName,
  setActiveProfile,
  setProfileBudget,
  setProfileConnection,
  profileConnection,
  verifyProfileExport,
  type ProfileRecord,
} from "./profiles.js";

let home: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-profiles-"));
  env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const fixedNow = () => new Date("2026-07-05T12:00:00.000Z");

describe("profile registry", () => {
  it("starts empty, then persists a created tenant with an isolated namespace dir", () => {
    expect(loadProfileRegistry(env).profiles).toEqual([]);
    expect(resolveActiveProfileName(env)).toBe("default");

    const record = createProfile({ name: "Work", env, now: fixedNow, budget: { tokenBudget: 100_000 } });
    expect(record.name).toBe("work"); // slugged
    expect(record.role).toBe("tenant");
    expect(record.budget).toEqual({ tokenBudget: 100_000 });

    const registry = loadProfileRegistry(env);
    expect(registry.profiles.map((p) => p.name)).toEqual(["work"]);
    // the namespace subtree was provisioned under the base home
    expect(statSync(path.join(home, "profiles", "work")).isDirectory()).toBe(true);
    // the registry file itself lives at the BASE home (reachable from any profile)
    expect(profilesRegistryPath(env)).toBe(path.join(home, "profiles.json"));
    expect((statSync(profilesRegistryPath(env)).mode & 0o777)).toBe(0o600);
  });

  it("stores independent Studio and management paths and rejects an invalid replacement atomically", () => {
    createProfile({ name: "work", env });
    const connection = { tokenFile: path.join(home, "studio"), controlPlaneTokenFile: path.join(home, "management") };
    setProfileConnection(env, "work", connection);
    expect(profileConnection(env, "work")).toEqual(connection);
    for (const invalid of ["relative/key", "", `${home}/bad\npath`]) {
      const replacement = { ...connection, controlPlaneTokenFile: invalid };
      expect(() => setProfileConnection(env, "work", replacement)).toThrow();
      expect(profileConnection(env, "work")).toEqual(connection);
    }
  });

  it.each(["same path", "symlink", "hard link"])("rejects a %s credential alias without changing the stored connection", (kind) => {
    createProfile({ name: "work", env });
    const tokenFile = path.join(profileHome(env, "work"), "first-private-file");
    const controlPlaneTokenFile = path.join(profileHome(env, "work"), "second-private-file");
    const studioValue = "fixture-studio-only", managementValue = "fixture-management-only";
    writeFileSync(tokenFile, studioValue, { mode: 0o600 });
    writeFileSync(controlPlaneTokenFile, managementValue, { mode: 0o600 });
    const original = { tokenFile, controlPlaneTokenFile };
    setProfileConnection(env, "work", original);
    const alias = kind === "same path" ? tokenFile : path.join(profileHome(env, "work"), "private-alias");
    if (kind === "symlink") symlinkSync(tokenFile, alias);
    if (kind === "hard link") linkSync(tokenFile, alias);
    let refusal: unknown;
    try { setProfileConnection(env, "work", { tokenFile, controlPlaneTokenFile: alias }); } catch (error) { refusal = error; }
    expect(refusal instanceof Error).toBe(true);
    const message = (refusal as Error).message;
    expect(message.includes("tokenFile") && message.includes("controlPlaneTokenFile")).toBe(true);
    expect([home, path.basename(tokenFile), path.basename(alias), studioValue, managementValue].some((hidden) => message.includes(hidden))).toBe(false);
    expect(profileConnection(env, "work")).toEqual(original);
  });

  it("rejects invalid names, the reserved default, and duplicates", () => {
    expect(() => createProfile({ name: "../etc", env })).toThrow(/invalid profile name/);
    expect(() => createProfile({ name: "a/b", env })).toThrow(/invalid profile name/);
    expect(() => createProfile({ name: "default", env })).toThrow(/reserved root profile/);
    createProfile({ name: "team", env });
    expect(() => createProfile({ name: "Team", env })).toThrow(/already exists/);
  });

  it("switches the active pointer only to an existing profile", () => {
    createProfile({ name: "alpha", env });
    expect(setActiveProfile(env, "alpha").activeName).toBe("alpha");
    expect(resolveActiveProfileName(env)).toBe("alpha");
    expect(() => setActiveProfile(env, "ghost")).toThrow(/does not exist/);
    // default is always switchable
    expect(setActiveProfile(env, "default").activeName).toBe("default");
  });

  it("$OMEGA_PROFILE overrides the persisted pointer at resolution time", () => {
    createProfile({ name: "alpha", env });
    setActiveProfile(env, "alpha");
    const overridden = { ...env, OMEGA_PROFILE: "beta" } as NodeJS.ProcessEnv;
    expect(resolveActiveProfileName(overridden)).toBe("beta");
  });
});

describe("namespace scoping (connect home is profile-aware, backward-compatible)", () => {
  it("default profile scopes to the base home; a named profile scopes to a subtree", () => {
    expect(connectHomeDir(env)).toBe(connectBaseHomeDir(env));
    expect(connectHomeDir(env)).toBe(home);
    const scoped = { ...env, OMEGA_PROFILE: "work" } as NodeJS.ProcessEnv;
    expect(connectHomeDir(scoped)).toBe(path.join(home, "profiles", "work"));
    // an unsafe/traversal name is refused instead of silently routing to the default profile
    expect(() => connectHomeDir({ ...env, OMEGA_PROFILE: "../../etc" } as NodeJS.ProcessEnv)).toThrow(/OMEGA_PROFILE/);
    expect(profileSlug("../../etc")).toBeUndefined();
  });

  it("profileHome / profileMemoryNamespace derive the same subtree", () => {
    expect(profileHome(env, "work")).toBe(path.join(home, "profiles", "work"));
    expect(profileHome(env, "default")).toBe(home);
    expect(profileMemoryNamespace(env, "work")).toBe(path.join(home, "profiles", "work", "brain"));
    expect(profileHomeDir(home, "work")).toBe(path.join(home, "profiles", "work"));
  });
});

describe("credential isolation (the headline invariant)", () => {
  it("profile B cannot resolve profile A's key", async () => {
    createProfile({ name: "alpha", env });
    createProfile({ name: "beta", env });

    const storeA = profileConnectStore(env, "alpha");
    await storeA.setCredential({
      vendor: "anthropic",
      authMode: "apiKey",
      secret: new RedactedSecret("A-SECRET-KEY", "test"),
    });

    // B reads a DIFFERENT connect.json — it cannot see A's key.
    const cfgB = await profileConnectStore(env, "beta").load();
    expect(cfgB.credentials.anthropic).toBeUndefined();

    // The default (base-home) namespace is also isolated from A.
    const cfgDefault = await profileConnectStore(env, "default").load();
    expect(cfgDefault.credentials.anthropic).toBeUndefined();

    // A still resolves its own key.
    const cfgA = await profileConnectStore(env, "alpha").load();
    expect(cfgA.credentials.anthropic?.secret.reveal()).toBe("A-SECRET-KEY");

    // Structural proof: the two stores are rooted at different directories.
    expect(profileConnectStore(env, "alpha").dir).not.toBe(profileConnectStore(env, "beta").dir);
  });
});

describe("RBAC isolation gate (operator vs tenant)", () => {
  const tenant: ProfileRecord = { name: "beta", role: "tenant", createdAt: "" };
  const operator: ProfileRecord = { name: "root", role: "operator", createdAt: "" };

  it("allows same-profile access and operator cross-access; denies tenant cross-access", () => {
    expect(() => assertProfileAccess({ requester: tenant, target: "beta" })).not.toThrow();
    expect(() => assertProfileAccess({ requester: operator, target: "alpha" })).not.toThrow();
    expect(() => assertProfileAccess({ requester: defaultProfileRecord(), target: "alpha" })).not.toThrow();
    expect(() => assertProfileAccess({ requester: tenant, target: "alpha" })).toThrow(ProfileAccessDeniedError);
  });
});

describe("budgets", () => {
  it("sets and clears a normalized budget", () => {
    createProfile({ name: "alpha", env });
    expect(setProfileBudget(env, "alpha", { tokenBudget: 50_000, costBudgetUsd: 5 }).budget).toEqual({
      tokenBudget: 50_000,
      costBudgetUsd: 5,
    });
    // non-positive / non-finite are dropped
    expect(setProfileBudget(env, "alpha", { tokenBudget: -1, costBudgetUsd: Number.NaN }).budget).toBeUndefined();
    expect(() => setProfileBudget(env, "ghost", { tokenBudget: 1 })).toThrow(/does not exist/);
  });

  it("layers the profile budget UNDER the config (tighter wins)", () => {
    expect(layerProfileBudget({ tokenBudget: 200_000 }, { tokenBudget: 100_000 })).toEqual({ tokenBudget: 100_000 });
    expect(layerProfileBudget({ tokenBudget: 50_000 }, { tokenBudget: 100_000 })).toEqual({ tokenBudget: 50_000 });
    expect(layerProfileBudget({ costBudgetUsd: 3 }, { costBudgetUsd: 10 })).toEqual({ costBudgetUsd: 3 });
    expect(layerProfileBudget({ tokenBudget: 10 }, undefined)).toEqual({ tokenBudget: 10 });

    createProfile({ name: "capped", env });
    setProfileBudget(env, "capped", { costBudgetUsd: 2 });
    const scoped = { ...env, OMEGA_PROFILE: "capped" } as NodeJS.ProcessEnv;
    expect(applyActiveProfileBudget({ costBudgetUsd: 100 }, scoped)).toEqual({ costBudgetUsd: 2 });
  });
});

describe("signed export (secret-free, machine-local key)", () => {
  it("signs, verifies on this machine, and NEVER contains secret material", async () => {
    createProfile({ name: "alpha", env, now: fixedNow, budget: { tokenBudget: 100_000 } });
    await profileConnectStore(env, "alpha").setCredential({
      vendor: "openai",
      authMode: "apiKey",
      secret: new RedactedSecret("SUPER-SECRET-VALUE", "test"),
    });

    const signed = exportProfile({
      env,
      name: "alpha",
      requester: defaultProfileRecord(),
      credentials: [{ vendor: "openai", authMode: "apiKey" }],
      now: fixedNow,
    });

    expect(verifyProfileExport(signed, env)).toBe(true);
    expect(signed.manifest.credentials).toEqual([{ vendor: "openai", authMode: "apiKey" }]);
    expect(signed.manifest.memoryNamespace).toBe(path.join("profiles", "alpha", "brain"));
    // no secret leaks, anywhere in the serialized export
    expect(JSON.stringify(signed)).not.toContain("SUPER-SECRET-VALUE");
  });

  it("fails verification on tamper and on a foreign machine (no key)", () => {
    createProfile({ name: "alpha", env, now: fixedNow });
    const signed = exportProfile({
      env,
      name: "alpha",
      requester: defaultProfileRecord(),
      credentials: [],
      now: fixedNow,
    });
    const tampered = { ...signed, manifest: { ...signed.manifest, role: "operator" as const } };
    expect(verifyProfileExport(tampered, env)).toBe(false);

    const foreignHome = mkdtempSync(path.join(tmpdir(), "omega-foreign-"));
    try {
      expect(verifyProfileExport(signed, { OMEGA_HOME: foreignHome } as NodeJS.ProcessEnv)).toBe(false);
    } finally {
      rmSync(foreignHome, { recursive: true, force: true });
    }
  });

  it("enforces RBAC: a tenant cannot export another profile", () => {
    createProfile({ name: "alpha", env });
    const tenant: ProfileRecord = { name: "beta", role: "tenant", createdAt: "" };
    expect(() =>
      exportProfile({ env, name: "alpha", requester: tenant, credentials: [] })
    ).toThrow(ProfileAccessDeniedError);
  });
});

describe("durability", () => {
  it("quarantines a corrupt registry on the next save (never silently discards)", () => {
    writeFileSync(profilesRegistryPath(env), "{ this is not json", "utf8");
    expect(loadProfileRegistry(env).profiles).toEqual([]); // corrupt reads as empty

    createProfile({ name: "alpha", env }); // this save quarantines the corrupt file
    const quarantined = readdirSync(home).filter((f) => f.startsWith("profiles.json.corrupt-"));
    expect(quarantined.length).toBe(1);
    // the old bytes are preserved, the new registry is valid
    expect(readFileSync(path.join(home, quarantined[0]!), "utf8")).toContain("this is not json");
    expect(loadProfileRegistry(env).profiles.map((p) => p.name)).toEqual(["alpha"]);
  });

  it("getProfile synthesizes the default operator and finds named tenants", () => {
    expect(getProfile(env, "default")).toEqual({ name: "default", role: "operator", createdAt: "" });
    createProfile({ name: "alpha", env });
    expect(getProfile(env, "alpha")?.role).toBe("tenant");
    expect(getProfile(env, "ghost")).toBeUndefined();
    // instance identity: two scoped stores at the same path are distinct objects but equal dirs
    expect(new OmegaConnectStore({ dir: profileHome(env, "alpha") }).dir).toBe(profileHome(env, "alpha"));
  });
});
