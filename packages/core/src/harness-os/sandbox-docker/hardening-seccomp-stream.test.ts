import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  ContainerSandboxError,
  OMEGA_STRICT_SECCOMP_DENIED_SYSCALLS,
  buildRunArgs,
  buildStrictSeccompProfile,
  buildStrictSeccompProfileJson,
  createContainerSandboxProvider,
  isolationSummary,
  validateAppArmorProfile,
  validateSeccompProfile
} from "./index.js";
import {
  SANDBOX_SENSITIVE_VALUE_REDACTION,
  createRedactingOutputObserver,
  createStreamingSecretRedactor,
  validateSensitiveEnvironment
} from "../sandbox/sensitive-environment.js";

describe("container seccomp and AppArmor hardening", () => {
  let baseDir: string;
  const planted: string[] = [];

  beforeAll(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-seccomp-hardening-"));
  });
  afterAll(() => {
    rmSync(baseDir, { recursive: true, force: true });
  });
  afterEach(() => {
    for (const key of planted.splice(0)) {
      delete (Object.prototype as Record<string, unknown>)[key];
    }
  });

  it("generates a deterministic strict OCI seccomp profile that denies by default and never allows a denied call", () => {
    const doc = buildStrictSeccompProfile();
    expect(doc.defaultAction).toBe("SCMP_ACT_ERRNO");
    expect(doc.defaultErrnoRet).toBe(1);
    expect(doc.architectures).toEqual(["SCMP_ARCH_X86_64", "SCMP_ARCH_AARCH64"]);
    const allowed = doc.syscalls.filter((rule) => rule.action === "SCMP_ACT_ALLOW" && rule.args === undefined).flatMap((rule) => rule.names);
    for (const needed of ["read", "write", "openat", "execve", "futex", "mmap", "exit_group", "rt_sigaction", "arch_prctl"]) {
      expect(allowed).toContain(needed);
    }
    for (const dangerous of [...OMEGA_STRICT_SECCOMP_DENIED_SYSCALLS, "clone", "clone3", "fsopen", "fsmount", "fsconfig", "fspick", "move_mount", "open_tree", "mount_setattr", "syslog", "acct", "quotactl", "personality", "socket", "vhangup", "lookup_dcookie", "uselib"]) {
      expect(allowed, dangerous).not.toContain(dangerous);
    }
    // clone only without a namespace flag; clone3 is refused with ENOSYS so libc falls back to clone.
    expect(doc.syscalls).toContainEqual({ names: ["clone"], action: "SCMP_ACT_ALLOW", args: [{ index: 0, value: 0x7e02_0000, valueTwo: 0, op: "SCMP_CMP_MASKED_EQ" }] });
    expect(doc.syscalls).toContainEqual({ names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: 38 });
    expect(doc.syscalls).toContainEqual({ names: ["socket"], action: "SCMP_ACT_ALLOW", args: [{ index: 0, value: 40, op: "SCMP_CMP_NE" }] });

    const withExtra = buildStrictSeccompProfile({ extraDeniedSyscalls: ["splice", "clone", "clone3", "ptrace"] });
    const extraAllowed = withExtra.syscalls.filter((rule) => rule.action === "SCMP_ACT_ALLOW").flatMap((rule) => rule.names);
    expect(allowed).toContain("splice");
    expect(extraAllowed).not.toContain("splice");
    expect(extraAllowed).not.toContain("clone");
    expect(withExtra.syscalls).toContainEqual({ names: ["clone3"], action: "SCMP_ACT_ERRNO", errnoRet: 38 });
    expect(JSON.parse(buildStrictSeccompProfileJson())).toEqual(doc);
  });

  it("refuses unconfined and malformed seccomp/AppArmor profiles fail-closed", () => {
    for (const bad of ["unconfined", "UNCONFINED", "Unconfined", "", "  ", "/tmp/a b.json", "/tmp/a,b=c", "seccomp=unconfined", "bad\nline"]) {
      expect(() => validateSeccompProfile(bad)).toThrow(ContainerSandboxError);
      expect(() => validateAppArmorProfile(bad)).toThrow(ContainerSandboxError);
    }
    expect(() => buildStrictSeccompProfile({ extraDeniedSyscalls: ["BAD SYSCALL"] })).toThrow(ContainerSandboxError);
  });

  it("emits --security-opt seccomp and apparmor flags and surfaces them in isolationSummary", () => {
    const provider = createContainerSandboxProvider({
      baseDir,
      seccompProfile: "/etc/omega/seccomp-strict.json",
      apparmorProfile: "omega-sandbox-strict"
    });
    expect(provider.isolationPolicy.seccompProfile).toBe("/etc/omega/seccomp-strict.json");
    expect(provider.isolationPolicy.apparmorProfile).toBe("omega-sandbox-strict");

    const args = buildRunArgs(provider.isolationPolicy, {
      containerName: "sbx-seccomp",
      workspaceId: "ws-1",
      providerId: "prov-1",
      ownershipNonce: "own-1",
      launchNonce: "launch-1",
      workspaceHostRoot: baseDir,
      containerWorkdir: "/workspace",
      network: "none",
      envArgs: [],
      command: "echo",
      commandArgs: ["ok"]
    });
    expect(args.join(" ")).toContain("--security-opt no-new-privileges");
    expect(args.join(" ")).toContain("--security-opt seccomp=/etc/omega/seccomp-strict.json");
    expect(args.join(" ")).toContain("--security-opt apparmor=omega-sandbox-strict");

    const summary = isolationSummary(provider.isolationPolicy, "none");
    expect(summary.seccompProfile).toBe("/etc/omega/seccomp-strict.json");
    expect(summary.apparmorProfile).toBe("omega-sandbox-strict");
  });

  it("ignores seccompProfile and apparmorProfile planted on Object.prototype", () => {
    for (const [key, value] of [["seccompProfile", "unconfined"], ["apparmorProfile", "unconfined"]] as const) {
      Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true, enumerable: false });
      planted.push(key);
    }
    const provider = createContainerSandboxProvider({ baseDir });
    expect(Object.hasOwn(provider.isolationPolicy, "seccompProfile")).toBe(false);
    expect(Object.hasOwn(provider.isolationPolicy, "apparmorProfile")).toBe(false);
    const args = buildRunArgs(provider.isolationPolicy, {
      containerName: "sbx-ppoll",
      workspaceId: "ws-1",
      providerId: "prov-1",
      ownershipNonce: "own-1",
      launchNonce: "launch-1",
      workspaceHostRoot: baseDir,
      containerWorkdir: "/workspace",
      network: "none",
      envArgs: [],
      command: "echo",
      commandArgs: ["ok"]
    });
    expect(args.join(" ")).not.toContain("seccomp=");
    expect(args.join(" ")).not.toContain("apparmor=");
    const summary = isolationSummary(provider.isolationPolicy, "none");
    expect(Object.hasOwn(summary, "seccompProfile")).toBe(false);
    expect(Object.hasOwn(summary, "apparmorProfile")).toBe(false);
  });
});

describe("chunk-boundary-safe streaming secret redactor", () => {
  it("streams non-secret text immediately with zero buffering delay", () => {
    const secret = ["tok", "en", "_fixture_987654321"].join("");
    const redactor = createStreamingSecretRedactor([secret]);
    expect(redactor.push("hello world\n")).toBe("hello world\n");
    expect(redactor.push("line two\n")).toBe("line two\n");
    expect(redactor.flush()).toBe("");
    expect(redactor.redactedCount()).toBe(0);
  });

  it("redacts a secret split across arbitrary chunk boundaries down to 1 char per chunk", () => {
    const secret = ["sec", "ret_key_alpha_42"].join("");
    const redactor = createStreamingSecretRedactor([secret]);
    const payload = `before ${secret} middle ${secret} after`;
    const emitted: string[] = [];
    for (const ch of payload) {
      const piece = redactor.push(ch);
      // No emitted piece may ever contain any substring leak of the secret
      expect(piece).not.toContain(secret);
      if (piece.length > 0) emitted.push(piece);
    }
    const tail = redactor.flush();
    if (tail.length > 0) emitted.push(tail);
    expect(emitted.join("")).toBe(
      `before ${SANDBOX_SENSITIVE_VALUE_REDACTION} middle ${SANDBOX_SENSITIVE_VALUE_REDACTION} after`
    );
    expect(redactor.redactedCount()).toBe(2);
  });

  it("handles nested secrets where a shorter secret is a prefix of a longer secret across chunks", () => {
    const shortSecret = ["key", "_123"].join("");
    const longSecret = ["key", "_123_extended"].join("");
    const redactor = createStreamingSecretRedactor([shortSecret, longSecret]);
    const part1 = redactor.push(`x=${shortSecret}`);
    expect(part1).toBe("x=");
    const part2 = redactor.push("_extended; next=");
    expect(part2).toBe(`${SANDBOX_SENSITIVE_VALUE_REDACTION}; next=`);
    const part3 = redactor.push(`${shortSecret}!`);
    expect(part3).toBe(`${SANDBOX_SENSITIVE_VALUE_REDACTION}!`);
    expect(redactor.flush()).toBe("");
    expect(redactor.redactedCount()).toBe(2);
  });

  it("flushes partial prefix false-alarms cleanly when next chunk diverges or stream ends", () => {
    const secret = ["api", "_live_xyz99"].join("");
    const redactor = createStreamingSecretRedactor([secret]);
    expect(redactor.push("prefix api_li")).toBe("prefix ");
    expect(redactor.push("st ok\n")).toBe("api_list ok\n");
    expect(redactor.push("end api_l")).toBe("end ");
    expect(redactor.flush()).toBe("api_l");
    expect(redactor.redactedCount()).toBe(0);
  });

  it("redacts stdout and stderr independently via createRedactingOutputObserver", () => {
    const secret = ["cred", "_stream_777"].join("");
    const sensitive = validateSensitiveEnvironment({ command: "echo" }, [{ name: "APP_CRED", value: secret }]);
    const chunks: Array<{ stream: "stdout" | "stderr"; data: string }> = [];
    const handle = createRedactingOutputObserver(sensitive, (chunk) => chunks.push(chunk));

    handle.observer({ stream: "stdout", data: "out cred_str" });
    handle.observer({ stream: "stderr", data: "err cred_st" });
    handle.observer({ stream: "stdout", data: "eam_777 ok" });
    handle.observer({ stream: "stderr", data: "ream_777 fail" });
    handle.flush();

    const out = chunks.filter((c) => c.stream === "stdout").map((c) => c.data).join("");
    const err = chunks.filter((c) => c.stream === "stderr").map((c) => c.data).join("");
    expect(out).toBe(`out ${SANDBOX_SENSITIVE_VALUE_REDACTION} ok`);
    expect(err).toBe(`err ${SANDBOX_SENSITIVE_VALUE_REDACTION} fail`);
    expect(handle.redactedCount()).toBe(2);
  });
});
