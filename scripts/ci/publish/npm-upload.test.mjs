// The npm upload against a stand-in for npm, GitHub's OIDC address and Sigstore on this machine.
// Run: npm ci --ignore-scripts --prefix scripts/ci/publish && node --test scripts/ci/publish/npm-upload.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { REPO_ROOT } from "./lib.mjs";
import { exchangeToken, packageDocument, redact, upload } from "./npm-upload.mjs";

const NAME = "@example/omega-core";
const QUICK = { retries: 2, factor: 1, minTimeout: 1, maxTimeout: 1 };
// Values that must never be printed. Built here, so no scanner reads a credential in this file.
const REQUEST_TOKEN = ["runner", "request", "secret"].join("-");
const jwt = (audience) =>
  ["header", "payload", "signature"]
    .map((part) =>
      Buffer.from(JSON.stringify({ part, sub: "repo:example/omega", aud: audience })).toString(
        "base64url",
      ),
    )
    .join(".");
const NPM_TOKEN = ["npm", "standInPublishCredential"].join("_");

const RUN = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REF: "refs/heads/main",
  GITHUB_REPOSITORY: "example/omega",
  GITHUB_REPOSITORY_ID: "11",
  GITHUB_REPOSITORY_OWNER_ID: "22",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_RUN_ID: "33",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_SHA: "a".repeat(40),
  GITHUB_WORKFLOW_REF: "example/omega/.github/workflows/publish.yml@refs/heads/main",
  RUNNER_ENVIRONMENT: "github-hosted",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN,
};

const installed = existsSync(join(REPO_ROOT, "scripts/ci/publish/node_modules/libnpmpublish"));
const needsLibrary = {
  skip:
    !installed &&
    !process.env.CI &&
    "run npm ci --ignore-scripts --prefix scripts/ci/publish first",
};

let server;
let registry;
let requests;
let answers;
let dir;
let tarball;
let integrity;

/** The stand-in's answer when a test sets none: everything works. */
function standard({ method, url, body }) {
  if (url.pathname === "/oidc") return [200, { value: jwt(url.searchParams.get("audience")) }];
  if (url.pathname.startsWith("/-/npm/v1/oidc/token/exchange/package/"))
    return [201, { token: NPM_TOKEN }];
  if (url.pathname === "/api/v2/signingCert") {
    const pem = [
      "-----BEGIN CERTIFICATE-----",
      Buffer.from("stand-in").toString("base64"),
      "-----END CERTIFICATE-----",
    ].join("\n");
    return [201, { signedCertificateEmbeddedSct: { chain: { certificates: [pem] } } }];
  }
  if (url.pathname === "/api/v1/log/entries") {
    const entry = {
      body: Buffer.from(body).toString("base64"),
      integratedTime: 1,
      logID: "00",
      logIndex: 7,
      verification: { signedEntryTimestamp: "AA==" },
    };
    return [201, { entry }];
  }
  if (method === "PUT") return [200, { ok: true }];
  return [404, { error: "Not found" }];
}

before(async () => {
  server = createServer((request, response) => {
    const chunks = [];
    request
      .on("data", (chunk) => chunks.push(chunk))
      .on("end", () => {
        const seen = {
          method: request.method,
          url: new URL(request.url, registry),
          path: request.url,
          authorization: request.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        };
        requests.push(seen);
        const answer =
          answers[request.method === "PUT" ? "PUT" : seen.url.pathname.split("/package/")[0]] ??
          standard;
        if (answer === "cut") return request.socket.destroy();
        const [status, body] = typeof answer === "function" ? answer(seen) : answer;
        response.writeHead(status, {
          "content-type": "application/json",
          ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
        });
        response.end(typeof body === "string" ? body : JSON.stringify(body));
      });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  registry = `http://127.0.0.1:${server.address().port}/`;
  // libnpmpublish and sigstore read the runner's variables from the process, as in the publish job.
  for (const name of Object.keys(process.env))
    if (/^(GITHUB|RUNNER|ACTIONS)_/.test(name)) delete process.env[name];
  Object.assign(process.env, RUN, {
    ACTIONS_ID_TOKEN_REQUEST_URL: `${registry}oidc?api-version=2.0`,
  });

  dir = mkdtempSync(join(tmpdir(), "omega-npm-upload-test-"));
  mkdirSync(join(dir, "package"));
  const manifest = {
    name: NAME,
    version: "1.2.3",
    description: "A stand-in",
    bin: "cli.js",
    repository: "github:example/omega",
    publishConfig: { registry: "https://registry.npmjs.org/" },
  };
  writeFileSync(join(dir, "package", "package.json"), JSON.stringify(manifest));
  writeFileSync(join(dir, "package", "cli.js"), "#!/usr/bin/env node\n");
  writeFileSync(join(dir, "package", "README.md"), "# Stand-in\n");
  tarball = join(dir, "example-omega-core-1.2.3.tgz");
  execFileSync("tar", ["-czf", tarball, "-C", dir, "package"]);
  integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
});

after(() => {
  server.close();
  server.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  requests = [];
  answers = {};
});

const publish = () =>
  upload(tarball, integrity, {
    registry,
    retry: QUICK,
    sigstore: { fulcioURL: registry.slice(0, -1), rekorURL: registry.slice(0, -1) },
  });
const uploads = () => requests.filter((item) => item.method === "PUT");

/** The message `run` fails with, checked to hold no credential in any form it was sent in. */
async function failure(run) {
  const error = await run().then(
    () => assert.fail("it did not fail"),
    (reason) => reason,
  );
  const printed = `${error.message}\n${error.stack}`;
  for (const secret of [REQUEST_TOKEN, NPM_TOKEN, jwt("sigstore"), jwt("npm:127.0.0.1")])
    assert.ok(!printed.includes(secret), `the message shows a credential: ${printed}`);
  return error.message;
}

test("the exchange asks GitHub for a token for npm and npm for a credential for one package", async () => {
  assert.equal(await exchangeToken(NAME, { registry, retry: QUICK }), NPM_TOKEN);
  assert.deepEqual(
    requests.map(({ method, path, authorization }) => ({ method, path, authorization })),
    [
      {
        method: "GET",
        path: "/oidc?api-version=2.0&audience=npm%3A127.0.0.1",
        authorization: `Bearer ${REQUEST_TOKEN}`,
      },
      {
        method: "POST",
        path: "/-/npm/v1/oidc/token/exchange/package/@example%2fomega-core",
        authorization: `Bearer ${jwt("npm:127.0.0.1")}`,
      },
    ],
  );
});

test("the exchange fails when GitHub or npm gives no token, and never repeats one", async () => {
  const run = () => failure(() => exchangeToken(NAME, { registry, retry: QUICK }));
  const exchange = "/-/npm/v1/oidc/token/exchange";
  answers = { "/oidc": [403, { message: `no permission for ${REQUEST_TOKEN}` }] };
  assert.match(
    await run(),
    /no publish credential for @example\/omega-core: GitHub gave no OIDC token \(HTTP 403\)/,
  );
  answers = { "/oidc": [200, {}] };
  assert.match(await run(), /GitHub gave no OIDC token/);
  answers = {
    [exchange]: (seen) => [404, { message: `package not found, sent ${seen.authorization}` }],
  };
  assert.match(
    await run(),
    /npm refused the exchange: HTTP 404 package not found, sent Bearer \[redacted\].*publish\.yml and the environment npm-publish/,
  );
  answers = { [exchange]: [201, { token: "" }] };
  assert.match(await run(), /has no token/);
  answers = { [exchange]: [200, "<html>"] };
  assert.match(await run(), /has no token/);
  answers = { [exchange]: "cut" };
  assert.match(await run(), /no publish credential/);
  requests = [];
  answers = { [exchange]: [500, {}] };
  assert.match(await run(), /HTTP 500/);
  assert.equal(
    requests.filter((item) => item.method === "POST").length,
    1,
    "a refused exchange is not tried again",
  );
});

test("npm's document: a package, no package, and every unclear answer refused", async () => {
  const read = () => packageDocument(NAME, { registry, retry: QUICK });
  const path = "/@example%2fomega-core";
  const document = { name: NAME, versions: { "1.0.0": {} } };
  answers = { [path]: [200, document] };
  assert.deepEqual(await read(), document);
  assert.equal(requests[0].authorization, undefined, "the question is anonymous");
  answers = { [path]: [404, { error: "Not found" }] };
  assert.equal(await read(), null);
  for (const [answer, why] of [
    [[401, {}], /HTTP 401/],
    [[403, {}], /HTTP 403/],
    [[429, {}], /HTTP 429/],
    [[500, {}], /HTTP 500/],
    [[200, "<html>"], /not this package's document/],
    [[200, { name: "other", versions: {} }], /not this package's document/],
    [[200, { name: NAME }], /not this package's document/],
    ["cut", /could not tell/],
  ]) {
    answers = { [path]: answer };
    assert.match(await failure(read), why);
    assert.match(await failure(read), /could not tell what npm holds of @example\/omega-core/);
  }
  let tries = 0;
  answers = { [path]: () => ((tries += 1) < 3 ? [503, {}] : [200, document]) };
  assert.deepEqual(await read(), document, "a registry that recovers is read");
});

test(
  "an upload sends the manifest, the bytes, public access, the latest tag and the provenance statement",
  needsLibrary,
  async () => {
    const result = await publish();
    assert.deepEqual(result, {
      name: NAME,
      version: "1.2.3",
      transparencyLogUrl: "https://search.sigstore.dev/?logIndex=7",
    });
    assert.equal(uploads().length, 1);
    const [sent] = uploads();
    assert.equal(sent.path, "/@example%2fomega-core");
    assert.equal(sent.authorization, `Bearer ${NPM_TOKEN}`);
    const body = JSON.parse(sent.body);
    assert.equal(body.access, "public");
    assert.deepEqual(body["dist-tags"], { latest: "1.2.3" });
    const version = body.versions["1.2.3"];
    assert.equal(version.dist.integrity, integrity);
    assert.equal(
      version.dist.shasum,
      createHash("sha1").update(readFileSync(tarball)).digest("hex"),
    );
    assert.equal(version.readme, "# Stand-in\n");
    assert.deepEqual(version.bin, { "omega-core": "cli.js" });
    assert.equal(
      version._npmVersion,
      `libnpmpublish/${JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/publish/package.json"), "utf8")).dependencies.libnpmpublish}`,
    );
    assert.equal(
      body._attachments[`${NAME}-1.2.3.tgz`].data,
      readFileSync(tarball).toString("base64"),
    );

    const provenance = JSON.parse(body._attachments[`${NAME}-1.2.3.sigstore`].data);
    const statement = JSON.parse(
      Buffer.from(provenance.dsseEnvelope.payload, "base64").toString("utf8"),
    );
    assert.deepEqual(statement.subject, [
      {
        name: "pkg:npm/%40example/omega-core@1.2.3",
        digest: { sha512: Buffer.from(integrity.slice(7), "base64").toString("hex") },
      },
    ]);
    assert.equal(statement.predicateType, "https://slsa.dev/provenance/v1");
    const { buildDefinition, runDetails } = statement.predicate;
    assert.deepEqual(buildDefinition.externalParameters.workflow, {
      ref: "refs/heads/main",
      repository: "https://github.com/example/omega",
      path: ".github/workflows/publish.yml",
    });
    assert.deepEqual(buildDefinition.internalParameters.github, {
      event_name: "push",
      repository_id: "11",
      repository_owner_id: "22",
    });
    assert.deepEqual(buildDefinition.resolvedDependencies, [
      {
        uri: "git+https://github.com/example/omega@refs/heads/main",
        digest: { gitCommit: RUN.GITHUB_SHA },
      },
    ]);
    assert.equal(runDetails.builder.id, "https://github.com/actions/runner/github-hosted");
    assert.deepEqual(
      requests
        .filter((item) => item.url.pathname === "/oidc")
        .map((item) => item.url.searchParams.get("audience")),
      ["npm:127.0.0.1", "sigstore"],
    );
  },
);

test("a refused upload fails with npm's reason and no credential", needsLibrary, async () => {
  for (const [answer, why, tries] of [
    [[401, { error: `bad token ${NPM_TOKEN}` }], /was not published: E401/, 1],
    [
      (seen) => [
        403,
        {
          error: `You cannot publish over the previously published versions: 1.2.3. ${seen.authorization}`,
        },
      ],
      /E403.*cannot publish over/,
      1,
    ],
    [[409, { error: "conflict" }], /E409.*conflict/, 1],
    [[429, { error: "slow down" }], /E429/, 3],
    [[500, { error: "broken" }], /E500/, 3],
    ["cut", /was not published/, 3],
  ]) {
    requests = [];
    answers = { PUT: answer };
    assert.match(await failure(publish), why);
    assert.equal(uploads().length, tries, `${why} after ${tries} tries`);
  }
});

test(
  "nothing is uploaded when the bytes are not the plan's, npm gives no credential or Sigstore does not sign",
  needsLibrary,
  async () => {
    assert.match(
      await failure(() => upload(tarball, "sha512-other", { registry })),
      /not the plan's sha512-other/,
    );
    assert.equal(requests.length, 0);
    answers = { "/-/npm/v1/oidc/token/exchange": [401, { message: "no trusted publisher" }] };
    assert.match(await failure(publish), /HTTP 401 no trusted publisher/);
    answers = { "/api/v2/signingCert": (seen) => [400, { message: `bad request ${seen.body}` }] };
    assert.match(await failure(publish), /was not published/);
    answers = { "/api/v1/log/entries": [500, {}] };
    assert.match(await failure(publish), /was not published/);
    assert.equal(uploads().length, 0);
  },
);

test("a message loses given secrets, npm tokens and JWTs", () => {
  assert.equal(
    redact(`a ${REQUEST_TOKEN} b ${NPM_TOKEN} c ${jwt("x")} d`, [REQUEST_TOKEN, undefined, ""]),
    "a [redacted] b [redacted] c [redacted] d",
  );
  assert.equal(redact("npm refused npm_config"), "npm refused npm_config");
});

test("what publish.yml installs is one exact dependency, locked by integrity, without the npm program", () => {
  const read = (file) =>
    JSON.parse(readFileSync(join(REPO_ROOT, "scripts/ci/publish", file), "utf8"));
  const dependencies = Object.entries(read("package.json").dependencies);
  assert.deepEqual(
    dependencies.map(([name]) => name),
    ["libnpmpublish"],
  );
  assert.match(dependencies[0][1], /^\d+\.\d+\.\d+$/);
  const packages = Object.entries(read("package-lock.json").packages).filter(([path]) => path);
  assert.ok(packages.length > 0);
  for (const [path, item] of packages) {
    assert.match(item.resolved, /^https:\/\/registry\.npmjs\.org\//, path);
    assert.match(item.integrity, /^sha512-/, path);
    assert.ok(!item.hasInstallScript, `${path} has an install script`);
    assert.ok(
      !["npm", "promzard", "init-package-json"].includes(path.split("node_modules/").pop()),
      path,
    );
  }
});
