import { describe, expect, it } from "vitest";
import { createRedactionMemo, environmentSecretValues, stringifyRedacted } from "./known-secret-values.js";

describe("environmentSecretValues: a passphrase variable is not collected as an exact value", () => {
  it("collects the same names as before passphrase joined the field-name rule", () => {
    const env = { PASSPHRASE: "password", GPG_PASSPHRASE: "hunter2hunter2", GPG_PASSPHRASE_TOKEN: "abcdefgh123", GITHUB_TOKEN: "ghx_abcdefgh" };
    expect(environmentSecretValues(env).sort()).toEqual(["abcdefgh123", "ghx_abcdefgh"]);
  });
});

describe("environmentSecretValues judges names by the seal's rule exactly", () => {
  it("does not collect separated passphrase names and keeps names whose secret overlaps passphrase", () => {
    const env = { PASS_PHRASE: "password", "PASS-PHRASE": "password1", GPG_PASS_PHRASE: "hunter2hunter2", PASSPHRASECRET: "Zq3vT8bLm2Xr7Kp1W", MY_PASSPHRASE_SECRET: "qwertyuiop12" };
    expect(environmentSecretValues(env).sort()).toEqual(["Zq3vT8bLm2Xr7Kp1W", "qwertyuiop12"]);
  });
});

describe("stringifyRedacted masks a private key a name rule or a known value left visible", () => {
  it("masks the key body in each string it writes", () => {
    const body = "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun";
    const complete = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    for (const [value, values] of [[`password=${complete}`, []], [`note=-----BEGIN PRIVATE KEY-----\n${body}`, []], [complete, ["-----BEGIN"]]] as const) {
      const written = stringifyRedacted({ note: value }, values);
      expect(written, value.slice(0, 12)).not.toContain(body.slice(0, 16));
      expect(written, value.slice(0, 12)).not.toContain(body.slice(40, 56));
    }
  });
});

describe("stringifyRedacted with a memo", () => {
  const BODY = "MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun";
  const PEM = `-----BEGIN PRIVATE KEY-----\n${BODY}\n-----END PRIVATE KEY-----`;
  const HELD = "Rm6Yt1Kd8Wq4Vb9Zx2Nc5Hs7Lp3Jf0Tg";

  it("writes exactly what it writes without one, as the document and the known values change", () => {
    const memo = createRedactionMemo();
    const log = ["plain text", `api_key=${HELD}`, `the service uses ${HELD}`, "https://user:hunter22@example.com/x", "plain text"];
    const steps: Array<readonly [unknown, readonly string[]]> = [
      [{ log }, []],
      [{ log: [...log, "next"] }, []],
      [{ log: [...log, "next"] }, [HELD]],
      [{ log: [...log, "next", PEM] }, [HELD]],
      // The key's body echoed in another field and in a member name, by strings an earlier step already masked.
      [{ log: [...log, `echo ${BODY.slice(0, 40)}`], [BODY.slice(8, 40)]: 1 }, [HELD]],
      [{ log: [...log, `echo ${BODY.slice(0, 40)}`, PEM], [BODY.slice(8, 40)]: 1 }, [HELD]],
      [{ log: [...log, `echo ${BODY.slice(0, 40)}`, PEM], [BODY.slice(8, 40)]: 1 }, [HELD, "plain text"]],
      [{ log }, []]
    ];
    for (const [index, [document, values]] of steps.entries()) {
      expect(stringifyRedacted(document, values, 2, memo), `step ${index}`).toBe(stringifyRedacted(document, values, 2));
    }
  });

  it("drops the forms of text that left the document instead of keeping them for the life of the chat", () => {
    const memo = createRedactionMemo();
    for (let write = 0; write < 200; write += 1) stringifyRedacted({ log: `${write} ${"text ".repeat(4_000)}` }, [], 2, memo);
    expect(memo.heldChars).toBeLessThan(1_200_000);
    expect([...memo.forms.keys()].reduce((sum, text) => sum + text.length, 0)).toBe(memo.heldChars);
  });
});
