import { existsSync, readFileSync, statSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { type Socket } from "node:net";
import path from "node:path";
import { inflateRawSync } from "node:zlib";

import { ownField } from "../internal/own-fields.js";
import {
  CQL_OPCODE,
  CqlFrameParser,
  decodeCqlAuthenticateBody,
  decodeCqlResult,
  encodeCqlAuthResponseBody,
  encodeCqlFrame,
  encodeCqlQueryBody,
  encodeCqlStartupBody,
  type CqlResponseFrame,
  type CqlResult,
} from "./memory-cassandra-frames.js";
import {
  connectMemorySocket,
  decodeUrlCredential,
  parseBooleanQueryParam,
  resolveMemoryTls,
  type MemoryTlsOptions,
  type ResolvedMemoryTls,
} from "./memory-tls.js";

/**
 * A MINIMAL CQL v4 CLIENT for the Cassandra memory backend — the RESP2/OP_MSG decision at a third
 * wire protocol: Cassandra speaks the CQL native protocol over TCP or TLS, not HTTP, so "injectable
 * fetch" becomes an injectable STATEMENT transport with a default built on `node:net` / `node:tls`.
 * Zero new dependencies to audit and version; the `cassandra-driver` SDK tree is exactly what the
 * product boundary refuses to hand every consumer of this package.
 *
 * What this deliberately is: enough of protocol v4 to run the driver's statement set (DDL,
 * INSERT/SELECT/DELETE with positional values) against any server that answers a v4 STARTUP —
 * Cassandra 3.x through 5.x, over plaintext TCP or certificate-verifying TLS (including mTLS
 * via `ca`/`cert`/`key` for managed clusters such as Astra). Frames are length-prefixed and replies
 * carry the request's stream id, so pipelining is safe by construction rather than by reply-order
 * convention (the MongoDB client's property, not RESP's).
 *
 * Stated limits, decided rather than discovered: no PREPARE (unprepared QUERY only — the all-text
 * schema makes re-parse cheap and deletes the statement-cache lifecycle), no paging (a paged
 * response THROWS, see the frames module), no compression, no topology discovery or
 * reconnection — a dropped connection rejects every in-flight statement and stays down, exactly
 * the RESP and OP_MSG clients' stance. Consistency is fixed at ONE: the deployment shape every
 * memory driver states is single-writer against a reachable server, and a cluster wanting QUORUM
 * injects its own {@link CassandraCqlClient}; the interface is the entire contract. Auth is
 * SASL PLAIN (PasswordAuthenticator) when credentials are given.
 */

/** The injectable transport: one CQL statement in (positional text values), one result out. */
export interface CassandraCqlClient {
  execute(query: string, values?: readonly (string | null)[]): Promise<CqlResult>;
  close?(): Promise<void>;
}

/** Options for the default CQL connection of the Cassandra store. */
export interface CassandraClientOptions {
  /**
   * Optional Cassandra connection URL (`cassandra://`, `cassandras://`, `cql://`, or `cqls://`).
   * `cassandras://` and `cqls://` (or `?tls=true`) enable certificate-verifying TLS automatically.
   * Explicit option fields override URL values.
   */
  readonly url?: string;
  /**
   * Server host.
   *
   * @default "127.0.0.1"
   */
  readonly host?: string;
  /**
   * Server port.
   *
   * @default 9042
   */
  readonly port?: number;
  /** User name for SASL PLAIN authentication, sent when the server asks for authentication. */
  readonly username?: string;
  /**
   * Password for SASL PLAIN authentication, used with `username`. When the server asks for authentication and
   * either is missing, the connection fails.
   */
  readonly password?: string;
  /**
   * Encrypt the connection with TLS (`node:tls`). Pass `true` for default CA verification, an
   * object with `ca` / `cert` / `key` / `passphrase` / `servername` / `rejectUnauthorized` /
   * `minVersion`, or `false` to explicitly disable TLS.
   */
  readonly tls?: boolean | MemoryTlsOptions;
  /**
   * Path to a DataStax Astra DB Secure Connect Bundle (either a `.zip` archive or an extracted
   * directory containing `config.json`, `ca.crt`, `cert`, and `key`). When set, the client fetches
   * Astra's mTLS `/metadata` endpoint and connects to `contact_info.sni_proxy_address` using a
   * contact point host ID as TLS SNI while verifying the server certificate against `config.host`.
   */
  readonly secureConnectBundle?: string;
}

interface ResolvedCassandraTarget {
  readonly host: string;
  readonly port: number;
  readonly username?: string;
  readonly password?: string;
  readonly tls?: ResolvedMemoryTls;
  readonly secureConnectBundle?: string;
}

interface AstraBundleFiles {
  readonly config: {
    readonly host: string;
    readonly port: number;
    readonly keyspace?: string;
  };
  readonly ca: Buffer;
  readonly cert: Buffer;
  readonly key: Buffer;
}

interface AstraResolvedEndpoint {
  readonly sniProxyHost: string;
  readonly sniProxyPort: number;
  readonly contactPointHostId: string;
  readonly verifyHostname: string;
  readonly ca: Buffer;
  readonly cert: Buffer;
  readonly key: Buffer;
}

const ASTRA_BUNDLE_MAX_ENTRY_BYTES = 1024 * 1024;
const ASTRA_BUNDLE_MAX_ENTRIES = 64;
const ASTRA_BUNDLE_WANTED_FILES = new Set(["config.json", "ca.crt", "cert", "key"]);
const ASTRA_METADATA_TIMEOUT_MS = 15_000;
const ASTRA_METADATA_MAX_BYTES = 1024 * 1024;

function readZipEntries(zipBytes: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBytes.length - 65_557);
  for (let i = zipBytes.length - 22; i >= minOffset; i -= 1) {
    if (zipBytes.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("cassandra: invalid secureConnectBundle zip archive (missing EOCD)");
  }
  const cdOffset = zipBytes.readUInt32LE(eocdOffset + 16);
  const cdCount = zipBytes.readUInt16LE(eocdOffset + 10);
  if (cdCount > ASTRA_BUNDLE_MAX_ENTRIES) {
    throw new Error(
      `cassandra: secureConnectBundle zip archive exceeds ${ASTRA_BUNDLE_MAX_ENTRIES} entries`,
    );
  }
  let cursor = cdOffset;
  for (let n = 0; n < cdCount; n += 1) {
    if (cursor + 46 > zipBytes.length || zipBytes.readUInt32LE(cursor) !== 0x02014b50) break;
    const method = zipBytes.readUInt16LE(cursor + 10);
    const compSize = zipBytes.readUInt32LE(cursor + 20);
    const nameLen = zipBytes.readUInt16LE(cursor + 28);
    const extraLen = zipBytes.readUInt16LE(cursor + 30);
    const commentLen = zipBytes.readUInt16LE(cursor + 32);
    const localOffset = zipBytes.readUInt32LE(cursor + 42);
    if (cursor + 46 + nameLen > zipBytes.length) break;
    const name = zipBytes.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith("/")) continue;
    const baseName = path.posix.basename(name);
    if (!ASTRA_BUNDLE_WANTED_FILES.has(baseName)) continue;
    if (entries.has(baseName)) {
      throw new Error(
        `cassandra: duplicate secureConnectBundle zip entry ${JSON.stringify(baseName)}`,
      );
    }
    if (localOffset + 30 > zipBytes.length || zipBytes.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(
        `cassandra: invalid secureConnectBundle zip entry header for ${JSON.stringify(name)}`,
      );
    }
    const localNameLen = zipBytes.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compSize > zipBytes.length) {
      throw new Error(`cassandra: truncated secureConnectBundle zip entry ${JSON.stringify(name)}`);
    }
    if (method === 0 && compSize > ASTRA_BUNDLE_MAX_ENTRY_BYTES) {
      throw new Error(
        `cassandra: secureConnectBundle zip entry ${JSON.stringify(baseName)} exceeds ${ASTRA_BUNDLE_MAX_ENTRY_BYTES} bytes`,
      );
    }
    const slice = zipBytes.subarray(dataStart, dataStart + compSize);
    const data =
      method === 0
        ? Buffer.from(slice)
        : method === 8
          ? inflateRawSync(slice, { maxOutputLength: ASTRA_BUNDLE_MAX_ENTRY_BYTES })
          : undefined;
    if (data !== undefined) {
      entries.set(baseName, data);
    }
  }
  return entries;
}

function loadAstraBundleFiles(bundlePath: string): AstraBundleFiles {
  if (!existsSync(bundlePath)) {
    throw new Error(`cassandra: secureConnectBundle not found at ${bundlePath}`);
  }
  const st = statSync(bundlePath);
  const zipEntries = st.isDirectory() ? undefined : readZipEntries(readFileSync(bundlePath));
  const readEntry = (name: string): Buffer | undefined => {
    if (zipEntries !== undefined) {
      return zipEntries.get(name);
    }
    const full = path.join(bundlePath, name);
    return existsSync(full) ? readFileSync(full) : undefined;
  };
  const configBuf = readEntry("config.json");
  const ca = readEntry("ca.crt");
  const cert = readEntry("cert");
  const key = readEntry("key");
  if (!configBuf || !ca || !cert || !key) {
    throw new Error(
      "cassandra: secureConnectBundle must contain config.json, ca.crt, cert, and key",
    );
  }
  const parsed = JSON.parse(configBuf.toString("utf8")) as Record<string, unknown>;
  const rawHost = ownField(parsed, "host");
  const host = typeof rawHost === "string" ? rawHost.trim() : "";
  const rawPort = ownField(parsed, "port");
  const port =
    typeof rawPort === "number" ? rawPort : typeof rawPort === "string" ? Number(rawPort) : 29043;
  const rawKeyspace = ownField(parsed, "keyspace");
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error("cassandra: secureConnectBundle config.json is missing valid host/port");
  }
  return {
    config: {
      host,
      port,
      ...(typeof rawKeyspace === "string" ? { keyspace: rawKeyspace } : {}),
    },
    ca,
    cert,
    key,
  };
}

function parseHostPort(raw: string): { readonly host: string; readonly port: number } {
  const trimmed = raw.trim();
  const idx = trimmed.lastIndexOf(":");
  if (idx <= 0) {
    throw new Error(`cassandra: invalid Astra sni_proxy_address ${JSON.stringify(raw)}`);
  }
  const host = trimmed.slice(0, idx).replace(/^\[|\]$/g, "");
  const port = Number(trimmed.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`cassandra: invalid Astra sni_proxy_address ${JSON.stringify(raw)}`);
  }
  return { host, port };
}

async function resolveAstraEndpointFromBundle(bundlePath: string): Promise<AstraResolvedEndpoint> {
  const bundle = loadAstraBundleFiles(bundlePath);
  const metadata = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const req = httpsRequest(
      {
        host: bundle.config.host,
        port: bundle.config.port,
        path: "/metadata",
        method: "GET",
        ca: bundle.ca,
        cert: bundle.cert,
        key: bundle.key,
        rejectUnauthorized: true,
        servername: bundle.config.host,
        timeout: ASTRA_METADATA_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("error", (err) => reject(err));
        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.length;
          if (totalBytes > ASTRA_METADATA_MAX_BYTES) {
            req.destroy(new Error("cassandra: Astra metadata response exceeded maximum size"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(`cassandra: Astra metadata service returned HTTP ${res.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(body) as Record<string, unknown>);
          } catch (err) {
            reject(
              new Error(
                `cassandra: Astra metadata service returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(
        new Error(
          `cassandra: Astra metadata request timed out after ${ASTRA_METADATA_TIMEOUT_MS}ms`,
        ),
      );
    });
    req.on("error", (err) => reject(err));
    req.end();
  });
  const contactInfo = ownField(metadata, "contact_info");
  if (!contactInfo || typeof contactInfo !== "object" || Array.isArray(contactInfo)) {
    throw new Error("cassandra: Astra metadata response missing contact_info");
  }
  const ci = contactInfo as Record<string, unknown>;
  const sniProxyRaw = ownField(ci, "sni_proxy_address");
  const contactPoints = ownField(ci, "contact_points");
  if (
    typeof sniProxyRaw !== "string" ||
    !Array.isArray(contactPoints) ||
    contactPoints.length === 0 ||
    typeof contactPoints[0] !== "string"
  ) {
    throw new Error(
      "cassandra: Astra metadata contact_info missing sni_proxy_address or contact_points",
    );
  }
  const contactPointHostId = contactPoints[0].trim();
  if (contactPointHostId.length === 0) {
    throw new Error("cassandra: Astra metadata contact_info has an empty contact_points entry");
  }
  const { host: sniProxyHost, port: sniProxyPort } = parseHostPort(sniProxyRaw);
  return {
    sniProxyHost,
    sniProxyPort,
    contactPointHostId,
    verifyHostname: bundle.config.host,
    ca: bundle.ca,
    cert: bundle.cert,
    key: bundle.key,
  };
}

function resolveCassandraTarget(options: CassandraClientOptions): ResolvedCassandraTarget {
  const rawUrl = ownField(options, "url");
  let urlHost: string | undefined;
  let urlPort: number | undefined;
  let urlUsername: string | undefined;
  let urlPassword: string | undefined;
  let urlTls = false;

  if (rawUrl !== undefined) {
    const parsed = new URL(rawUrl);
    if (
      parsed.protocol !== "cassandra:" &&
      parsed.protocol !== "cassandras:" &&
      parsed.protocol !== "cql:" &&
      parsed.protocol !== "cqls:"
    ) {
      throw new Error(
        `cassandra: unsupported URL scheme ${JSON.stringify(parsed.protocol)} (expected cassandra://, cassandras://, cql://, or cqls://)`,
      );
    }
    urlHost = parsed.hostname || undefined;
    urlPort = parsed.port ? Number(parsed.port) : undefined;
    urlUsername = decodeUrlCredential(parsed.username);
    urlPassword = decodeUrlCredential(parsed.password);
    const queryTls =
      parseBooleanQueryParam(parsed.searchParams.get("tls")) ??
      parseBooleanQueryParam(parsed.searchParams.get("ssl"));
    const tlsScheme = parsed.protocol === "cassandras:" || parsed.protocol === "cqls:";
    urlTls = tlsScheme ? queryTls !== false : queryTls === true;
  }

  const host = ownField(options, "host") ?? urlHost ?? "127.0.0.1";
  const port = ownField(options, "port") ?? urlPort ?? 9042;
  const username = ownField(options, "username") ?? urlUsername;
  const password = ownField(options, "password") ?? urlPassword;
  const tls = resolveMemoryTls(ownField(options, "tls"), urlTls);
  const secureConnectBundle = ownField(options, "secureConnectBundle");

  return {
    host,
    port,
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined ? { password } : {}),
    ...(tls !== undefined ? { tls } : {}),
    ...(secureConnectBundle !== undefined ? { secureConnectBundle } : {}),
  };
}

/** The default transport: `node:net` / `node:tls`, lazy connect, STARTUP (+AUTH) before the first statement. */
export function createCassandraCqlClient(options: CassandraClientOptions = {}): CassandraCqlClient {
  const target = resolveCassandraTarget(options);
  const parser = new CqlFrameParser();
  const waiters = new Map<
    number,
    { resolve: (frame: CqlResponseFrame) => void; reject: (error: Error) => void }
  >();
  let nextStream = 0;
  let socket: Socket | undefined;
  let connecting: Promise<Socket> | undefined;
  let closed = false;

  const failAll = (error: Error): void => {
    for (const waiter of waiters.values()) {
      waiter.reject(error);
    }
    waiters.clear();
  };

  const connect = (): Promise<Socket> => {
    connecting ??= (async (): Promise<Socket> => {
      let connectHost = target.host;
      let connectPort = target.port;
      let connectTls = target.tls;
      if (target.secureConnectBundle !== undefined) {
        const astra = await resolveAstraEndpointFromBundle(target.secureConnectBundle);
        connectHost = astra.sniProxyHost;
        connectPort = astra.sniProxyPort;
        connectTls = {
          ca: astra.ca,
          cert: astra.cert,
          key: astra.key,
          servername: astra.contactPointHostId,
          verifyHostname: astra.verifyHostname,
          rejectUnauthorized: true,
        };
      }
      return await new Promise<Socket>((resolve, reject) => {
        const created = connectMemorySocket({
          host: connectHost,
          port: connectPort,
          ...(connectTls !== undefined ? { tls: connectTls } : {}),
          onData: (chunk: Buffer) => {
            let frames: CqlResponseFrame[];
            try {
              frames = parser.push(chunk);
            } catch (error) {
              failAll(error instanceof Error ? error : new Error(String(error)));
              created.destroy();
              return;
            }
            for (const frame of frames) {
              const waiter = waiters.get(frame.stream);
              if (waiter === undefined) {
                continue; // stream -1 events (never REGISTERed for) or a desync; drop rather than crash
              }
              waiters.delete(frame.stream);
              waiter.resolve(frame);
            }
          },
          onError: (error: Error) => {
            failAll(error);
            reject(error);
          },
          onClose: () => {
            if (!closed) {
              failAll(new Error("cassandra: connection closed"));
            }
          },
          onReady: (ready: Socket) => {
            socket = ready;
            resolve(ready);
          },
        });
      });
    })();
    return connecting;
  };

  const send = async (opcode: number, body: Buffer): Promise<CqlResponseFrame> => {
    const active = socket ?? (await connect());
    nextStream = nextStream >= 32_000 ? 1 : nextStream + 1;
    const stream = nextStream;
    return new Promise<CqlResponseFrame>((resolve, reject) => {
      waiters.set(stream, { resolve, reject });
      active.write(encodeCqlFrame(opcode, stream, body));
    });
  };

  /** A refused handshake leaves a connection no statement can use. Reject what is pending with the
   * handshake's own error, then drop the socket so it cannot hold the event loop open. */
  const abandon = (error: unknown): void => {
    failAll(error instanceof Error ? error : new Error(String(error)));
    closed = true;
    socket?.destroy();
    socket = undefined;
  };

  /** STARTUP, then AUTH_RESPONSE when the server asks for credentials. Throws on any refusal. */
  const startup = async (): Promise<void> => {
    const greeted = await send(CQL_OPCODE.STARTUP, encodeCqlStartupBody());
    if (greeted.opcode === CQL_OPCODE.READY) {
      return;
    }
    if (greeted.opcode === CQL_OPCODE.AUTHENTICATE) {
      const authenticator = decodeCqlAuthenticateBody(greeted);
      const username = ownField(target, "username");
      const password = ownField(target, "password");
      if (username === undefined || password === undefined) {
        throw new Error(
          `cassandra: server demands authentication (${authenticator}) and no credentials were given`,
        );
      }
      const answered = await send(
        CQL_OPCODE.AUTH_RESPONSE,
        encodeCqlAuthResponseBody(username, password),
      );
      if (answered.opcode === CQL_OPCODE.AUTH_SUCCESS) {
        return;
      }
      if (answered.opcode === CQL_OPCODE.ERROR) {
        decodeCqlResult(answered); // throws the server's own error message
      }
      // SASL PLAIN never challenges; a challenge means a non-password authenticator is installed.
      throw new Error(
        `cassandra: authentication with ${authenticator} did not complete (opcode 0x${answered.opcode.toString(16)})`,
      );
    }
    if (greeted.opcode === CQL_OPCODE.ERROR) {
      decodeCqlResult(greeted); // throws — e.g. a protocol-version refusal names itself here
    }
    throw new Error(`cassandra: unexpected STARTUP reply opcode 0x${greeted.opcode.toString(16)}`);
  };

  let handshake: Promise<void> | undefined;
  const ensureHandshake = (): Promise<void> => {
    handshake ??= startup().catch((error: unknown) => {
      abandon(error);
      throw error;
    });
    return handshake;
  };

  return {
    async execute(query: string, values: readonly (string | null)[] = []): Promise<CqlResult> {
      await ensureHandshake();
      return decodeCqlResult(await send(CQL_OPCODE.QUERY, encodeCqlQueryBody(query, values)));
    },
    async close(): Promise<void> {
      closed = true;
      socket?.end();
      socket?.destroy();
      socket = undefined;
    },
  };
}
