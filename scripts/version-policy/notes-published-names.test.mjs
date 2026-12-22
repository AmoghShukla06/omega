import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDistribution } from "../release/coordinates.mjs";
import { planRelease, releaseNotes } from "./release-plan.mjs";
import { notesNameMapper } from "./lib/notes-names.mjs";
import { changelogEntries } from "./lib/changelog.mjs";
import { commitTree } from "./lib/tree.mjs";
import { changeset, commit, demoRepoFiles, fixtureRepo, writeFiles } from "./test-fixtures.mjs";

const dist = loadDistribution();
const date = "2027-03-01";
const item = (summary, upgrade = null) => ({ file: ".changeset/names.md", label: "Added", packages: { "@omega/core": "minor" }, summary, upgrade });

// These assertions run unchanged against the parent generator for red-first evidence.
test("release notes map exact shipped names, CLI coordinates, subpaths and links", () => {
  const links = [];
  const notes = releaseNotes({ version: "1.0.0", date }, [item('Install `npm i @omega/core`; import from "@omega/core/testing"; use @omega/cli.', 'Read [@omega/core](docs/core.md).')], [], (target) => { links.push(target); return `https://example.invalid/${target}`; });
  assert.ok(notes.includes('npm i @future-agi/omega-core'));
  assert.ok(notes.includes('from "@future-agi/omega-core/testing"'));
  assert.ok(notes.includes('use @future-agi/omega.'));
  assert.ok(notes.includes('[@future-agi/omega-core](https://example.invalid/docs/core.md)'));
  assert.ok(notes.includes('(@future-agi/omega-core)'));
  assert.deepEqual(links, ['docs/core.md']);
  assert.ok(!notes.includes('@omega/'));
});

test("notes fail closed for every unmapped token with the changeset or changelog source", () => {
  const groups = [{ title: 'CHANGELOG.md', dir: '', entries: [{ topic: null, first: 'Missing @omega/another-held.', text: '- Missing @omega/another-held.' }] }];
  assert.throws(() => releaseNotes({ version: '1.0.0' }, [item('Use @omega/not-published and @omega/core-extra and @omega/core.bad and @omega/*.')], groups), (error) => {
    for (const name of ['@omega/not-published', '@omega/core-extra', '@omega/core.bad', '@omega/*', '@omega/another-held']) assert.ok(error.message.includes(name), name);
    assert.ok(error.message.includes('.changeset/names.md'));
    assert.ok(error.message.includes('CHANGELOG.md'));
    return true;
  });
});

test("plan uses its selected tree's distribution; header stays outside changelog entries and notes", (t) => {
  const header = '`@omega/*` workspace names publish to npm as `@future-agi/*`.';
  const body = '# Changelog\n<!-- page: type=meta status=ready -->\n\n' + header + '\n\nIntro remains.\n\n## Unreleased\n\n### Breaking\n\n- Import from `@omega/core/testing`.\n';
  const repo = fixtureRepo({ ...demoRepoFiles(), 'release/distribution.json': { ...dist, names: { ...dist.names, npm: '@fixture/kit' } }, 'CHANGELOG.md': body,
    '.changeset/names.md': changeset({ '@omega/cli': 'minor' }, 'Added: Install `npx @omega/cli`.') });
  t.after(repo.cleanup);
  const result = planRelease({ root: repo.dir, date });
  assert.ok(result.notes.includes('@fixture/kit-core/testing'));
  assert.ok(result.notes.includes('npx @fixture/kit'));
  assert.ok(!result.notes.includes(header));
  assert.deepEqual(changelogEntries(body), changelogEntries(body.replace(header + '\n\n', '')));
  writeFiles(repo.dir, { 'release/distribution.json': { ...dist, names: { ...dist.names, npm: '@other/kit' } } });
  commit(repo.dir);
  const historical = planRelease({ tree: commitTree(repo.dir, repo.base), date });
  assert.ok(historical.notes.includes('@fixture/kit-core/testing'));
  assert.ok(!historical.notes.includes('@other/kit'));
});

for (const marker of ["*", "**", "***", "_", "__"]) {
  test(`balanced ${marker} emphasis preserves known names and Markdown links`, () => {
    const summary = `Use ${marker}@omega/core${marker}. Read [${marker}@omega/cli${marker}](docs/cli.md).`;
    const notes = releaseNotes({ version: "1.0.0" }, [item(summary)], [], (target) => `https://example.invalid/${target}`);
    assert.ok(notes.includes(`Use ${marker}@future-agi/omega-core${marker}.`));
    assert.ok(notes.includes(`[${marker}@future-agi/omega${marker}](https://example.invalid/docs/cli.md)`));
    assert.ok(!notes.includes("@omega/"));
  });
}

for (const summary of [
  "Use **the @omega/core**.",
  "Use *the @omega/core*.",
  "Use _the @omega/core_.",
  "Use __the @omega/core__.",
  "Use ***the @omega/core***.",
  "Read [**the @omega/core**](docs/core.md).",
  "Read *[the @omega/core](docs/core.md)*.",
  "Use **outer _the @omega/core_**.",
  "Use _outer **the @omega/core**_.",
  "Use *outer **the @omega/core***.",
  "Use **outer *the @omega/core***.",
  "Use **earlier** and **the @omega/core**.",
  "Use **the @omega/core.**",
  "Use (**the @omega/core**), then `@omega/core`; done!"
]) {
  test(`multiword and nested emphasis preserves published names: ${summary}`, () => {
    const notes = releaseNotes({ version: "1.0.0" }, [item(summary)]);
    assert.ok(notes.includes(summary.replaceAll("@omega/core", "@future-agi/omega-core")));
    assert.ok(!notes.includes("@omega/"));
  });
}

for (const summary of [
  "Use ***the @omega/core** and more*.",
  "Use ***the @omega/core* and more**.",
  "Use ___the @omega/core__ and more_.",
  "Use ___the @omega/core_ and more__.",
  "Read [***the @omega/core** and more*](docs/core.md).",
  "Read [___the @omega/core_ and more__](docs/core.md).",
  "Use ***the @omega/core** and @omega/core*.",
  "Use ***the @omega/core* and @omega/core**.",
  "Use ___the @omega/core__ and @omega/core_.",
  "Use ___the @omega/core_ and @omega/core__."
]) {
  test(`partial combined emphasis closure preserves published names: ${summary}`, () => {
    const notes = releaseNotes({ version: "1.0.0" }, [item(summary)]);
    assert.ok(notes.includes(summary.replaceAll("@omega/core", "@future-agi/omega-core")));
    assert.ok(!notes.includes("@omega/"));
  });
}

for (const token of ["@omega/unknown", "@omega/*", "@omega/", "@omega/managed-client", "@omega/corex", "@omega/core-x"]) {
  for (const summary of [
    `Use ***the ${token}** and more*.`,
    `Use ***the ${token}* and more**.`,
    `Use ___the ${token}__ and more_.`,
    `Use ___the ${token}_ and more__.`
  ]) {
    test(`partial combined emphasis keeps unknown and unshipped names fail-closed: ${summary}`, () => {
      assert.throws(() => releaseNotes({ version: "1.0.0" }, [item(summary)]), (error) => {
        // A wildcard adjacent to closing stars can leave a bare scope; neither resolves.
        assert.ok(error.message.includes(token === "@omega/*" ? "@omega/" : token));
        assert.ok(error.message.includes("release notes have no published npm name"));
        assert.ok(error.message.includes(".changeset/names.md"));
        return true;
      });
    });
  }
}

for (const token of ["@omega/unknown", "@omega/*", "@omega/", "@omega/managed-client", "@omega/corex", "@omega/core-x"]) {
  for (const summary of [`Use ${token}.`, `Use **the ${token}**.`, `Use **outer _the ${token}_**.`, `Read [*the ${token}*](docs/core.md).`]) {
    test(`emphasis never turns an unknown or unshipped name into a known prefix: ${summary}`, () => {
      assert.throws(() => releaseNotes({ version: "1.0.0" }, [item(summary)]), (error) => {
        assert.ok(error.message.includes(token));
        assert.ok(error.message.includes(".changeset/names.md"));
        return true;
      });
    });
  }
}

for (const token of ["@omega/*", "@omega/", "@omega/core-extra", "@omega/core.bad", "**@omega/***", "**@omega/core-extra**", "**@omega/core.bad**"]) {
  test(`Markdown handling keeps invalid package tokens fail-closed: ${token}`, () => {
    assert.throws(() => releaseNotes({ version: "1.0.0" }, [item(`Use ${token}.`)]), (error) => {
      assert.ok(error.message.includes("@omega/"));
      assert.ok(error.message.includes(".changeset/names.md"));
      return true;
    });
  });
}

for (const token of ["@omega/core*", "@omega/core**", "**@omega/core***", "`**@omega/core**`", "`literal **@omega/core**`", "\\**@omega/core**", "word_@omega/core_", "@omega/core**suffix"]) {
  test(`token-rule mapping preserves literal Markdown and suffixes: ${token}`, () => {
    const summary = `Use ${token}.`;
    const notes = releaseNotes({ version: "1.0.0" }, [item(summary)]);
    assert.ok(notes.includes(summary.replaceAll("@omega/core", "@future-agi/omega-core")));
    assert.ok(!notes.includes("@omega/"));
    const mapper = notesNameMapper(dist);
    assert.equal(mapper.map(summary, ".changeset/names.md"), summary.replaceAll("@omega/core", "@future-agi/omega-core"));
    mapper.finish();
  });
}

test("an unshipped private package is never assigned an invented public name", () => {
  const unpublished = { ...dist, ship: { ...dist.ship, libraries: ['@omega/core'] } };
  assert.throws(() => releaseNotes({ version: '1.0.0' }, [item('Use @omega/memory.')], [], null, unpublished), /@omega\/memory.*\.changeset\/names\.md|\.changeset\/names\.md.*@omega\/memory/s);
});

// R5: literal Markdown markers never change the maximal package-name token.
for (const summary of [
  "Use **the _literal @omega/core**.",
  "Use _the **literal @omega/core_.",
  "Use a `backtick then **the @omega/core**."
]) {
  test(`R5 unmatched literal markers preserve published names: ${summary}`, () => {
    const notes = releaseNotes({ version: "1.0.0" }, [item(summary)]);
    assert.ok(notes.includes(summary.replaceAll("@omega/core", "@future-agi/omega-core")));
    assert.ok(!notes.includes("@omega/"));
  });
}

for (const name of ["@omega/cli.bad", "@omega/cli_", "@omega/CLI", "@omega/", "@other/cli"]) {
  test(`R5 mapper rejects a ship-map name outside the token grammar: ${name}`, () => {
    const invalid = { ...dist, ship: { ...dist.ship, cli: name } };
    assert.throws(() => notesNameMapper(invalid), /release notes ship map names must match/);
  });
}

for (const token of ["@omega/managed-client", "@omega/unshipped", "@omega/core.bad", "@omega/core_bad", "@omega/core-x", "@omega/corex", "@omega/", "@omega/*"]) {
  test(`maximal name lookup refuses unknown or unshipped mentions: ${token}`, () => {
    assert.throws(() => releaseNotes({ version: "1.0.0" }, [item(`Use ${token}.`)]), (error) => {
      assert.ok(error.message.includes(token));
      assert.ok(error.message.includes(".changeset/names.md"));
      return true;
    });
  });
}

for (const suffix of ["*", "**", "_", "]", ")", "`", ".", ",", ";", ":", "._._", "__..", "/testing", "@1.2.3", "#anchor"]) {
  test(`maximal token replacement preserves every following byte: ${suffix}`, () => {
    const mapper = notesNameMapper(dist);
    const text = `Before @omega/core${suffix} after`;
    assert.equal(mapper.map(text, ".changeset/names.md"), `Before @future-agi/omega-core${suffix} after`);
    mapper.finish();
  });
}

for (const token of ["**@omega/core**", "@omega/core."]) {
  test(`token-rule boundary maps shipped names: ${token}`, () => {
    const mapper = notesNameMapper(dist);
    assert.equal(mapper.map(token, ".changeset/names.md"), token.replace("@omega/core", "@future-agi/omega-core"));
    mapper.finish();
  });
}
