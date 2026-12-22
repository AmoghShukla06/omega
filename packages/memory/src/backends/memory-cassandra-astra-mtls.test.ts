import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer as createTlsServer } from "node:tls";
import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { createCassandraCqlClient } from "./memory-cassandra-client.js";

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(
  entries: ReadonlyArray<{
    readonly name: string;
    readonly data: Buffer;
    readonly deflate?: boolean;
  }>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const method = entry.deflate ? 8 : 0;
    const payload = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const checksum = crc32(entry.data);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function generateSelfSignedMtlsFixtures(
  dir: string,
  serverSan = "DNS:localhost,IP:127.0.0.1",
  serverCn = "localhost",
) {
  const caKey = path.join(dir, "ca.key");
  const caCert = path.join(dir, "ca.crt");
  const srvKey = path.join(dir, "srv.key");
  const srvCsr = path.join(dir, "srv.csr");
  const srvCert = path.join(dir, "srv.crt");
  const cliKey = path.join(dir, "key");
  const cliCsr = path.join(dir, "cli.csr");
  const cliCert = path.join(dir, "cert");
  const extFile = path.join(dir, "srv.ext");
  writeFileSync(extFile, `subjectAltName=${serverSan}\n`, "utf8");

  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      caKey,
      "-out",
      caCert,
      "-days",
      "1",
      "-subj",
      "/CN=AstraTestCA",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      srvKey,
      "-out",
      srvCsr,
      "-subj",
      `/CN=${serverCn}`,
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      srvCsr,
      "-CA",
      caCert,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-out",
      srvCert,
      "-days",
      "1",
      "-extfile",
      extFile,
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      cliKey,
      "-out",
      cliCsr,
      "-subj",
      "/CN=astra-client",
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "x509",
      "-req",
      "-in",
      cliCsr,
      "-CA",
      caCert,
      "-CAkey",
      caKey,
      "-CAcreateserial",
      "-out",
      cliCert,
      "-days",
      "1",
    ],
    { stdio: "ignore" },
  );

  return {
    ca: readFileSync(caCert),
    srvKey: readFileSync(srvKey),
    srvCert: readFileSync(srvCert),
    cliKey: readFileSync(cliKey),
    cliCert: readFileSync(cliCert),
  };
}

function createMockCqlTlsServer(certs: {
  readonly ca: Buffer;
  readonly srvKey: Buffer;
  readonly srvCert: Buffer;
}) {
  let observedSni: string | undefined;
  let clientAuthorized = false;
  const server = createTlsServer(
    {
      key: certs.srvKey,
      cert: certs.srvCert,
      ca: certs.ca,
      requestCert: true,
      rejectUnauthorized: true,
    },
    (sock) => {
      observedSni = sock.servername ?? undefined;
      clientAuthorized = sock.authorized;
      sock.on("data", (chunk: Buffer) => {
        const stream = chunk.readInt16BE(2);
        const opcode = chunk[4];
        if (opcode === 0x01) {
          const ready = Buffer.alloc(9);
          ready[0] = 0x84;
          ready.writeInt16BE(stream, 2);
          ready[4] = 0x02;
          ready.writeInt32BE(0, 5);
          sock.write(ready);
        } else if (opcode === 0x07) {
          const body = Buffer.alloc(4);
          body.writeInt32BE(1, 0);
          const frame = Buffer.alloc(9 + body.length);
          frame[0] = 0x84;
          frame.writeInt16BE(stream, 2);
          frame[4] = 0x08;
          frame.writeInt32BE(body.length, 5);
          body.copy(frame, 9);
          sock.write(frame);
        }
      });
    },
  );
  return {
    server,
    getObservedSni: () => observedSni,
    wasClientAuthorized: () => clientAuthorized,
  };
}

describe("DataStax Astra secureConnectBundle mTLS metadata + SNI host_id routing", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("fetches /metadata over mTLS from an extracted bundle directory, connects to sni_proxy_address with contact point host_id SNI, and completes CQL STARTUP", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-astra-mtls-dir-"));
    tempDirs.push(dir);
    const certs = generateSelfSignedMtlsFixtures(dir);
    const contactPointHostId = "c5b9f3a0-1111-2222-3333-444455556666";
    let metadataRequests = 0;

    const cql = createMockCqlTlsServer(certs);
    await new Promise<void>((resolve) => cql.server.listen(0, "127.0.0.1", resolve));
    const cqlPort = (cql.server.address() as { port: number }).port;

    const metaServer = createHttpsServer(
      {
        key: certs.srvKey,
        cert: certs.srvCert,
        ca: certs.ca,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        if (req.url === "/metadata") {
          metadataRequests += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              version: 1,
              region: "us-east1",
              contact_info: {
                type: "sni_proxy",
                sni_proxy_address: `127.0.0.1:${cqlPort}`,
                contact_points: [contactPointHostId],
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    await new Promise<void>((resolve) => metaServer.listen(0, "127.0.0.1", resolve));
    const metaPort = (metaServer.address() as { port: number }).port;

    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ host: "localhost", port: metaPort, keyspace: "omega_test" }),
      "utf8",
    );

    try {
      const client = createCassandraCqlClient({ secureConnectBundle: dir });
      const res = await client.execute("SELECT now() FROM system.local");
      expect(res.rows ?? []).toEqual([]);
      expect(metadataRequests).toBe(1);
      expect(cql.getObservedSni()).toBe(contactPointHostId);
      expect(cql.wasClientAuthorized()).toBe(true);
      await client.close?.();
    } finally {
      cql.server.close();
      metaServer.close();
    }
  });

  it("parses a .zip secureConnectBundle (both deflated and stored entries) and completes mTLS + SNI CQL STARTUP", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-astra-mtls-zip-"));
    tempDirs.push(dir);
    const certs = generateSelfSignedMtlsFixtures(dir);
    const contactPointHostId = "d7a2e4b1-2222-3333-4444-555566667777";
    let metadataRequests = 0;

    const cql = createMockCqlTlsServer(certs);
    await new Promise<void>((resolve) => cql.server.listen(0, "127.0.0.1", resolve));
    const cqlPort = (cql.server.address() as { port: number }).port;

    const metaServer = createHttpsServer(
      {
        key: certs.srvKey,
        cert: certs.srvCert,
        ca: certs.ca,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        if (req.url === "/metadata") {
          metadataRequests += 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              version: 1,
              region: "us-east1",
              contact_info: {
                type: "sni_proxy",
                sni_proxy_address: `127.0.0.1:${cqlPort}`,
                contact_points: [contactPointHostId],
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    await new Promise<void>((resolve) => metaServer.listen(0, "127.0.0.1", resolve));
    const metaPort = (metaServer.address() as { port: number }).port;

    const zipPath = path.join(dir, "secure-connect-test.zip");
    const zipBytes = buildZipBuffer([
      {
        name: "bundle/config.json",
        data: Buffer.from(
          JSON.stringify({ host: "localhost", port: metaPort, keyspace: "omega_zip" }),
          "utf8",
        ),
        deflate: true,
      },
      { name: "bundle/ca.crt", data: certs.ca, deflate: true },
      { name: "bundle/cert", data: certs.cliCert, deflate: false },
      { name: "bundle/key", data: certs.cliKey, deflate: true },
    ]);
    writeFileSync(zipPath, zipBytes);

    try {
      const client = createCassandraCqlClient({ secureConnectBundle: zipPath });
      const res = await client.execute("SELECT now() FROM system.local");
      expect(res.rows ?? []).toEqual([]);
      expect(metadataRequests).toBe(1);
      expect(cql.getObservedSni()).toBe(contactPointHostId);
      expect(cql.wasClientAuthorized()).toBe(true);
      await client.close?.();
    } finally {
      cql.server.close();
      metaServer.close();
    }
  });

  it("verifies the SNI proxy server certificate against config.host and rejects a mismatched certificate", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-astra-mtls-mismatch-"));
    tempDirs.push(dir);
    const certs = generateSelfSignedMtlsFixtures(dir);

    // Issue a second server cert signed by the SAME trusted CA, but for a different hostname.
    const wrongKey = path.join(dir, "wrong.key");
    const wrongCsr = path.join(dir, "wrong.csr");
    const wrongCert = path.join(dir, "wrong.crt");
    const wrongExt = path.join(dir, "wrong.ext");
    writeFileSync(wrongExt, "subjectAltName=DNS:wrong-cluster.example.invalid\n", "utf8");
    execFileSync(
      "openssl",
      [
        "req",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        wrongKey,
        "-out",
        wrongCsr,
        "-subj",
        "/CN=wrong-cluster.example.invalid",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "openssl",
      [
        "x509",
        "-req",
        "-in",
        wrongCsr,
        "-CA",
        path.join(dir, "ca.crt"),
        "-CAkey",
        path.join(dir, "ca.key"),
        "-CAcreateserial",
        "-out",
        wrongCert,
        "-days",
        "1",
        "-extfile",
        wrongExt,
      ],
      { stdio: "ignore" },
    );

    const cql = createMockCqlTlsServer({
      ca: certs.ca,
      srvKey: readFileSync(wrongKey),
      srvCert: readFileSync(wrongCert),
    });
    await new Promise<void>((resolve) => cql.server.listen(0, "127.0.0.1", resolve));
    const cqlPort = (cql.server.address() as { port: number }).port;

    const metaServer = createHttpsServer(
      {
        key: certs.srvKey,
        cert: certs.srvCert,
        ca: certs.ca,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (req, res) => {
        if (req.url === "/metadata") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              version: 1,
              contact_info: {
                sni_proxy_address: `127.0.0.1:${cqlPort}`,
                contact_points: ["a1b2c3d4-0000-0000-0000-000000000001"],
              },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      },
    );
    await new Promise<void>((resolve) => metaServer.listen(0, "127.0.0.1", resolve));
    const metaPort = (metaServer.address() as { port: number }).port;

    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ host: "localhost", port: metaPort }),
      "utf8",
    );

    try {
      const client = createCassandraCqlClient({ secureConnectBundle: dir });
      await expect(client.execute("SELECT now() FROM system.local")).rejects.toThrow(
        /Hostname\/IP does not match certificate/i,
      );
      await client.close?.();
    } finally {
      cql.server.close();
      metaServer.close();
    }
  });

  it("rejects missing, invalid, or incomplete secureConnectBundle inputs and failing metadata responses", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-astra-mtls-invalid-"));
    tempDirs.push(dir);

    const missingClient = createCassandraCqlClient({
      secureConnectBundle: path.join(dir, "does-not-exist.zip"),
    });
    await expect(missingClient.execute("SELECT now() FROM system.local")).rejects.toThrow(
      /secureConnectBundle not found/i,
    );

    const badZipPath = path.join(dir, "corrupt.zip");
    writeFileSync(badZipPath, "not-a-zip");
    const badZipClient = createCassandraCqlClient({ secureConnectBundle: badZipPath });
    await expect(badZipClient.execute("SELECT now() FROM system.local")).rejects.toThrow(
      /invalid secureConnectBundle zip archive/i,
    );

    const emptyDir = mkdtempSync(path.join(dir, "empty-"));
    const incompleteClient = createCassandraCqlClient({ secureConnectBundle: emptyDir });
    await expect(incompleteClient.execute("SELECT now() FROM system.local")).rejects.toThrow(
      /must contain config\.json, ca\.crt, cert, and key/i,
    );

    const certs = generateSelfSignedMtlsFixtures(dir);
    const metaServer = createHttpsServer(
      {
        key: certs.srvKey,
        cert: certs.srvCert,
        ca: certs.ca,
        requestCert: true,
        rejectUnauthorized: true,
      },
      (_req, res) => {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unavailable" }));
      },
    );
    await new Promise<void>((resolve) => metaServer.listen(0, "127.0.0.1", resolve));
    const metaPort = (metaServer.address() as { port: number }).port;
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({ host: "localhost", port: metaPort }),
      "utf8",
    );

    try {
      const failedMetaClient = createCassandraCqlClient({ secureConnectBundle: dir });
      await expect(failedMetaClient.execute("SELECT now() FROM system.local")).rejects.toThrow(
        /HTTP 503/i,
      );
    } finally {
      metaServer.close();
    }
  });

  it("rejects zip bundles exceeding 64 entries, oversized stored entries, or duplicate wanted names", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-astra-mtls-zipcap-"));
    tempDirs.push(dir);

    const tooManyPath = path.join(dir, "too-many.zip");
    const manyEntries = Array.from({ length: 65 }, (_, i) => ({
      name: `extra-${i}.txt`,
      data: Buffer.from("x", "utf8"),
      deflate: false,
    }));
    writeFileSync(tooManyPath, buildZipBuffer(manyEntries));
    const tooManyClient = createCassandraCqlClient({ secureConnectBundle: tooManyPath });
    await expect(tooManyClient.execute("SELECT now() FROM system.local")).rejects.toThrow(
      /exceeds 64 entries/i,
    );

    const oversizedStoredPath = path.join(dir, "oversized-stored.zip");
    writeFileSync(
      oversizedStoredPath,
      buildZipBuffer([
        { name: "config.json", data: Buffer.alloc(1024 * 1024 + 1, 0x61), deflate: false },
        { name: "ca.crt", data: Buffer.from("ca"), deflate: false },
        { name: "cert", data: Buffer.from("cert"), deflate: false },
        { name: "key", data: Buffer.from("key"), deflate: false },
      ]),
    );
    const oversizedClient = createCassandraCqlClient({ secureConnectBundle: oversizedStoredPath });
    await expect(oversizedClient.execute("SELECT now() FROM system.local")).rejects.toThrow(
      /exceeds 1048576 bytes/i,
    );

    const duplicatePath = path.join(dir, "duplicate-wanted.zip");
    writeFileSync(
      duplicatePath,
      buildZipBuffer([
        {
          name: "a/config.json",
          data: Buffer.from('{"host":"localhost","port":29043}'),
          deflate: false,
        },
        {
          name: "b/config.json",
          data: Buffer.from('{"host":"localhost","port":29043}'),
          deflate: false,
        },
        { name: "ca.crt", data: Buffer.from("ca"), deflate: false },
        { name: "cert", data: Buffer.from("cert"), deflate: false },
        { name: "key", data: Buffer.from("key"), deflate: false },
      ]),
    );
    const duplicateClient = createCassandraCqlClient({ secureConnectBundle: duplicatePath });
    await expect(duplicateClient.execute("SELECT now() FROM system.local")).rejects.toThrow(
      /duplicate secureConnectBundle zip entry/i,
    );
  });
});
