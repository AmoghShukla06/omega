/** Types of cases.mjs (test support, ships nothing). */
export interface AdversaryCase {
  readonly id: string;
  readonly family: string;
  readonly seed: number;
  readonly index: number;
  readonly text: string;
  readonly needle: string;
  readonly needleStart: number;
  readonly secrets: Readonly<Record<string, string>>;
  readonly sub: string;
}
export declare const FAMILIES: readonly {
  readonly family: string;
  readonly seed: number;
  readonly n: number;
}[];
export declare function cases(
  family: string,
  seed: number,
  n: number,
): Generator<AdversaryCase, void, undefined>;
