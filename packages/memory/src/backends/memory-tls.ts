import { createConnection, isIP, type Socket } from "node:net";
import {
  checkServerIdentity as tlsCheckServerIdentity,
  connect as tlsConnect,
  type ConnectionOptions as TlsConnectionOptions,
  type TLSSocket,
} from "node:tls";
import { ownField } from "../internal/own-fields.js";

/**
 * Shared TLS configuration for Omega's built-in wire-protocol memory clients
 * (Redis, FalkorDB, MongoDB, Cassandra, and Memgraph).
 *
 * Certificate verification is ON by default (`rejectUnauthorized: true`).
 */
export interface MemoryTlsOptions {
  /** Custom CA certificate(s) in PEM format (string, Buffer, or array of either). */
  readonly ca?: string | Buffer | ReadonlyArray<string | Buffer>;
  /** Client certificate(s) in PEM format for mutual TLS (mTLS). */
  readonly cert?: string | Buffer | ReadonlyArray<string | Buffer>;
  /** Client private key(s) in PEM format for mutual TLS (mTLS). */
  readonly key?: string | Buffer | ReadonlyArray<string | Buffer>;
  /** Passphrase for an encrypted client private key. */
  readonly passphrase?: string;
  /** TLS Server Name Indication (SNI). Defaults to the target hostname when it is not an IP literal. */
  readonly servername?: string;
  /**
   * Verify the server certificate against trusted CAs.
   *
   * @default true
   */
  readonly rejectUnauthorized?: boolean;
  /** Minimum TLS protocol version (e.g. `"TLSv1.2"` or `"TLSv1.3"`). */
  readonly minVersion?: "TLSv1.2" | "TLSv1.3";
  /** Optional ALPN protocol list negotiated during the TLS handshake. */
  readonly ALPNProtocols?: readonly string[];
}

/** Resolved TLS parameters ready to pass to `node:tls`. `undefined` means plain TCP. */
export interface ResolvedMemoryTls {
  readonly ca?: string | Buffer | Array<string | Buffer>;
  readonly cert?: string | Buffer | Array<string | Buffer>;
  readonly key?: string | Buffer | Array<string | Buffer>;
  readonly passphrase?: string;
  readonly servername?: string;
  /** Optional hostname to verify the server certificate against when TLS SNI differs (e.g. Astra SNI proxy). */
  readonly verifyHostname?: string;
  readonly rejectUnauthorized: boolean;
  readonly minVersion?: "TLSv1.2" | "TLSv1.3";
  readonly ALPNProtocols?: string[];
}

function clonePemInput(
  value: string | Buffer | ReadonlyArray<string | Buffer> | undefined,
): string | Buffer | Array<string | Buffer> | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? [...value] : (value as string | Buffer);
}

/** Parse a boolean query parameter (`true`/`1`/`yes` vs `false`/`0`/`no`). */
export function parseBooleanQueryParam(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return undefined;
}

/**
 * Combine an explicit `tls` option with URL-implied TLS settings.
 * Explicit `tls: false` disables TLS even when the URL query/scheme enabled it; explicit object
 * fields override URL defaults while keeping `rejectUnauthorized: true` by default.
 */
export function resolveMemoryTls(
  tls: boolean | MemoryTlsOptions | undefined,
  impliedByUrl: boolean,
  urlRejectUnauthorized?: boolean,
): ResolvedMemoryTls | undefined {
  if (tls === false) {
    return undefined;
  }
  if (tls === undefined) {
    if (!impliedByUrl) {
      return undefined;
    }
    return { rejectUnauthorized: urlRejectUnauthorized ?? true };
  }
  if (tls === true) {
    return { rejectUnauthorized: urlRejectUnauthorized ?? true };
  }
  const ca = clonePemInput(ownField(tls, "ca"));
  const cert = clonePemInput(ownField(tls, "cert"));
  const key = clonePemInput(ownField(tls, "key"));
  const passphrase = ownField(tls, "passphrase");
  const servername = ownField(tls, "servername");
  const rejectUnauthorized = ownField(tls, "rejectUnauthorized") ?? urlRejectUnauthorized ?? true;
  const minVersion = ownField(tls, "minVersion");
  const alpn = ownField(tls, "ALPNProtocols");
  return {
    ...(ca !== undefined ? { ca } : {}),
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(passphrase !== undefined ? { passphrase } : {}),
    ...(servername !== undefined ? { servername } : {}),
    rejectUnauthorized,
    ...(minVersion !== undefined ? { minVersion } : {}),
    ...(alpn !== undefined ? { ALPNProtocols: [...alpn] } : {}),
  };
}

/**
 * Open either a plain TCP socket (`node:net`) or a certificate-verifying TLS socket (`node:tls`),
 * invoking `onReady` only once the transport (including TLS handshake when enabled) is ready.
 */
export function connectMemorySocket(params: {
  readonly host: string;
  readonly port: number;
  readonly tls?: ResolvedMemoryTls;
  readonly onReady: (socket: Socket) => void;
  readonly onError: (error: Error) => void;
  readonly onClose: () => void;
  readonly onData?: (chunk: Buffer) => void;
}): Socket | TLSSocket {
  const { host, port, tls, onReady, onError, onClose, onData } = params;
  let created: Socket | TLSSocket;
  if (tls !== undefined) {
    const servername = tls.servername ?? (isIP(host) === 0 ? host : undefined);
    const tlsOptions: TlsConnectionOptions = {
      host,
      port,
      rejectUnauthorized: tls.rejectUnauthorized,
      ...(servername !== undefined ? { servername } : {}),
      ...(tls.ca !== undefined ? { ca: tls.ca } : {}),
      ...(tls.cert !== undefined ? { cert: tls.cert } : {}),
      ...(tls.key !== undefined ? { key: tls.key } : {}),
      ...(tls.passphrase !== undefined ? { passphrase: tls.passphrase } : {}),
      ...(tls.minVersion !== undefined ? { minVersion: tls.minVersion } : {}),
      ...(tls.ALPNProtocols !== undefined ? { ALPNProtocols: tls.ALPNProtocols } : {}),
      ...(tls.verifyHostname !== undefined
        ? {
            checkServerIdentity: (
              _host: string,
              cert: Parameters<typeof tlsCheckServerIdentity>[1],
            ) => tlsCheckServerIdentity(tls.verifyHostname!, cert),
          }
        : {}),
    };
    created = tlsConnect(tlsOptions);
  } else {
    created = createConnection({ host, port });
  }

  if (onData !== undefined) {
    created.on("data", onData);
  }
  created.on("error", onError);
  created.on("close", onClose);
  created.once(tls !== undefined ? "secureConnect" : "connect", () => {
    onReady(created);
  });
  return created;
}

/** Safely decode a percent-encoded URL userinfo component, returning `undefined` when empty. */
export function decodeUrlCredential(raw: string): string | undefined {
  if (raw.length === 0) return undefined;
  return decodeURIComponent(raw);
}
