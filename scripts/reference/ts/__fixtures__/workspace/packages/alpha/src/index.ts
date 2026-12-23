/**
 * Alpha fixture module.
 *
 * Longer description of the module.
 */

import type { Box } from "./sub/index.js";
export { Box } from "./sub/index.js";
export { Renamed as Original } from "./sub/index.js";
import type { InternalResult } from "./internal.js";
export { hidden } from "./internal.js";

/** The kind of a thing. */
export enum Kind {
  /** A small thing. */
  Small = "small",
  Big = 2,
}

/** Options for {@link connect}. */
export interface ConnectOptions {
  /** Where to connect. @default "localhost" */
  host?: string;
  readonly port: number;
}

/** A child interface extending {@link ConnectOptions}. */
export interface SecureOptions extends ConnectOptions {
  /** Certificate path. */
  cert: string;
}

/** Union of ids. */
export type Id = string | number;

/** Object-shaped alias. */
export type Point = { x: number; y: number };

/**
 * Connect somewhere.
 *
 * @param opts - How to connect.
 * @param opts.host the host
 * @returns the connection id
 * @throws {Error} when the host is unreachable
 * @example
 * ```ts
 * connect({ port: 1 });
 * ```
 */
export function connect(opts: { host?: string; port: number }): string;
/** Connect by url. */
export function connect(url: string, retries?: number): string;
export function connect(a: unknown, _b?: number): string {
  return String(a);
}

/** Generic identity.
 * @typeParam T - the value type
 */
export function identity<T extends object = {}>(value: T): T {
  return value;
}

/** @deprecated Use {@link identity}. */
export const legacy = (value: Id): Id => value;

export const undocumented = 42 as const;

/** Value and type with one name. */
export const Merged = { a: 1 };
export type Merged = typeof Merged;

/** Base class. */
export class Base<T> {
  /** Static factory. */
  static create<U>(value: U): Base<U> {
    return new Base(value);
  }
  /** The stored value. */
  readonly value: T;
  protected secret = 1;
  private hiddenField = 2;
  constructor(value: T) {
    this.value = value;
  }
  /** Describe. */
  describe(): string;
  describe(prefix: string): string;
  describe(prefix?: string): string {
    return `${prefix ?? ""}${String(this.value)}`;
  }
  /** Size getter. */
  get size(): number {
    return 1;
  }
  inheritedOnly(): void {}
  /** @internal */
  internalHelper(): void {}
}

/** Child class. */
export class Child extends Base<string> implements ConnectOptions {
  port = 1;
  /** Overrides describe. */
  override describe(): string {
    return "child";
  }
}

/** Collides in case with TextPart. */
export interface TextPart {
  text: string;
}
export function textPart(text: string): TextPart {
  return { text };
}

/** @internal not public API. */
export function internalOnly(): void {}

/** An arrow function whose signature mentions no exported type. */
export const double = async (n: number) => n * 2;

/** A unique symbol used as a computed property key. */
export const BRAND: unique symbol = Symbol("brand");

/** An interface keyed by a unique symbol. */
export interface Branded {
  /** The brand marker. */
  readonly [BRAND]: true;
}

/** Inherits the computed-key member of {@link Branded}. */
export interface BrandedChild extends Branded {
  label: string;
}

/** Its inferred type names another module by path. */
export function withStatus(result: InternalResult) {
  return { ...result, done: true };
}

/** The same through a variable. */
export const statusOf = { ...({} as InternalResult), done: true };
