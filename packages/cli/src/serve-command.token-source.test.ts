// what `omega serve` tells the Studio page about its token, from the token it resolved: the --token-file
// file or OMEGA_SERVE_TOKEN when that source holds the token itself; nothing when it holds only the sha256: digest
// (the card's command would print the digest, which opens no page, so the card keeps its general words).
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mintServeToken, resolveServeToken, serveTokenDigest } from "@omega/agent-server";
import { serveTokenSourceOption } from "./serve-command.js";

let dir = "";
beforeAll(async () => { dir = await mkdtemp(path.join(tmpdir(), "omega-serve-token-source-")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

describe("the token source omega serve hands the Studio page", () => {
  it("a token file that holds the token: the file, as an absolute path", async () => {
    const file = path.join(dir, "studio.token");
    await writeFile(file, `${mintServeToken()}\n`, { mode: 0o600 });
    expect(serveTokenSourceOption(resolveServeToken({ tokenFile: file, env: {} }))).toEqual({ tokenSource: { kind: "file", file } });
  });

  it("a token file it creates: the file", () => {
    const file = path.join(dir, "created", "token");
    expect(serveTokenSourceOption(resolveServeToken({ tokenFile: file, createTokenFile: true, env: {} }))).toEqual({ tokenSource: { kind: "file", file } });
  });

  it("OMEGA_SERVE_TOKEN holding the token: the variable", () => {
    expect(serveTokenSourceOption(resolveServeToken({ env: { OMEGA_SERVE_TOKEN: mintServeToken() } }))).toEqual({ tokenSource: { kind: "env" } });
  });

  it("a source that holds only the digest: no source, so the card keeps its general words", async () => {
    const file = path.join(dir, "digest");
    await writeFile(file, `${serveTokenDigest(mintServeToken())}\n`, { mode: 0o600 });
    expect(serveTokenSourceOption(resolveServeToken({ tokenFile: file, env: {} }))).toEqual({});
    expect(serveTokenSourceOption(resolveServeToken({ env: { OMEGA_SERVE_TOKEN: serveTokenDigest(mintServeToken()) } }))).toEqual({});
  });
});
