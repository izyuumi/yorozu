import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-paths.mjs', import.meta.url));
const names = ['app', 'verify_ios', 'relay', 'mcp', 'web', 'plugin', 'windows_core'];
const selected = (...yes) => Object.fromEntries(names.map(name => [name, yes.includes(name)]));

function fixture(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yorozu-check-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } }).trim();
  git('init', '-b', 'main');
  const write = (name, body) => {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), body);
  };
  const commit = (message, files) => {
    for (const [name, body] of Object.entries(files)) write(name, body);
    git('add', '-A');
    git('commit', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const base = commit('base', { 'README.md': 'initial' });
  const merge = (head, extra = {}) => {
    git('checkout', 'main');
    git('merge', '--no-ff', '--no-commit', head);
    return commit('synthetic merge', extra);
  };
  const run = (BASE, PR_HEAD, overrides = {}) => {
    const output = execFileSync(process.execPath, [script], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, BASE, PR_HEAD, GITHUB_SHA: git('rev-parse', 'HEAD'), GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/23/merge', ...overrides } });
    const lines = output.trim().split('\n');
    assert.equal(lines.length, names.length);
    return Object.fromEntries(lines.map(line => {
      const [name, value] = line.split('=');
      assert.ok(names.includes(name));
      assert.match(value, /^(true|false)$/);
      return [name, value === 'true'];
    }));
  };
  return { git, base, commit, merge, run };
}

test('stale event base does not select unrelated work already on merge first parent', t => {
  const { git, base, commit, merge, run } = fixture(t);
  const current = commit('new main work', {
    'apps/ios/source.swift': 'ios', 'apps/web/site.ts': 'web', 'apps/relay/src/server.ts': 'relay',
    'plugins/openclaw-yorozu/src/host.ts': 'plugin', '.github/workflows/checks.yml': 'workflow',
  });
  git('checkout', '-b', 'pr', base);
  const head = commit('windows fix', { 'apps/windows/core/src/lib.rs': 'windows' });
  merge(head);
  assert.equal(git('rev-parse', 'HEAD^1'), current);
  assert.deepEqual(run(base, head), selected('windows_core'));
  assert.deepEqual(run(current, head), selected('windows_core'));
});

test('tests the actual merge tree, including newly introduced merge resolution changes', t => {
  const { git, base, commit, merge, run } = fixture(t);
  commit('main change', { 'docs/main.md': 'main' });
  git('checkout', '-b', 'pr', base);
  const head = commit('windows fix', { 'apps/windows/core/src/lib.rs': 'windows' });
  merge(head, { 'apps/ios/Sources/Client/App.swift': 'merge resolution' });
  assert.deepEqual(run(base, head), selected('app', 'mcp', 'windows_core'));
});

test('actual conflict resolution is selected from the merge tree', t => {
  const { git, base, commit, run } = fixture(t);
  const file = 'apps/relay/src/merge.ts';
  const common = commit('common source', { [file]: 'common' });
  commit('main change', { [file]: 'main' });
  git('checkout', '-b', 'pr', common);
  const head = commit('conflicting PR change', { [file]: 'PR', 'apps/windows/core/src/lib.rs': 'windows' });
  git('checkout', 'main');
  assert.throws(() => git('merge', '--no-ff', '--no-commit', head));
  commit('resolved merge', { [file]: 'resolution' });
  assert.equal(git('rev-parse', 'HEAD^2'), head);
  assert.deepEqual(run(base, head), selected('relay', 'plugin', 'windows_core'));
});

test('check path policy changes trigger every check', t => {
  const { git, base, commit, merge, run } = fixture(t);
  for (const [index, file] of ['.github/workflows/checks.yml', '.github/scripts/check-paths.mjs', '.github/scripts/check-paths.test.mjs', '.github/scripts/check-results.mjs', '.github/scripts/check-results.test.mjs'].entries()) {
    git('checkout', '-b', `pr-${index}`, base);
    const head = commit('policy change', { [file]: 'change' });
    git('checkout', 'main');
    git('reset', '--hard', base);
    merge(head);
    assert.deepEqual(run(base, head), selected(...names));
  }
});

test('valid PR with a path renamed out of a relevant tree still selects the original check', t => {
  const { git, base, commit, merge, run } = fixture(t);
  const current = commit('relay source', { 'apps/relay/src/foo.ts': 'content' });
  git('checkout', '-b', 'pr', current);
  git('mv', 'apps/relay/src/foo.ts', 'foo.ts');
  const head = commit('move relay source', {});
  merge(head);
  assert.deepEqual(run(base, head), selected('relay', 'plugin', 'windows_core'));
});

test('unverified checkout or metadata selects all checks', t => {
  const { git, base, commit, merge, run } = fixture(t);
  git('checkout', '-b', 'unrelated', base);
  const unrelated = commit('not an ancestor', { 'unrelated.md': 'unrelated' });
  git('checkout', '-b', 'pr', base);
  const head = commit('windows fix', { 'apps/windows/core/src/lib.rs': 'windows' });
  assert.deepEqual(run(base, head), selected(...names));
  merge(head);
  assert.deepEqual(run(base, unrelated), selected(...names));
  assert.deepEqual(run(unrelated, head), selected(...names));
  assert.deepEqual(run('', head), selected(...names));
  assert.deepEqual(run('0'.repeat(40), head), selected(...names));
  assert.deepEqual(run(base, head, { GITHUB_SHA: head }), selected(...names));
  assert.deepEqual(run(base, head, { GITHUB_REF: 'refs/heads/main' }), selected(...names));
  assert.deepEqual(run(base, head, { GITHUB_EVENT_NAME: 'push' }), selected(...names));
});

test('normal PR selects all and only the original affected path categories', t => {
  const { git, base, commit, merge, run } = fixture(t);
  git('checkout', '-b', 'pr', base);
  const head = commit('plugin, wire fixtures and ownership changes', {
    'plugins/openclaw-yorozu/src/host.ts': 'plugin',
    'packages/YorozuWire/Tests/YorozuWireTests/Fixtures/wire.json': 'fixture',
    '.claude/skills/verify-yorozu/test/ownership.test.ts': 'ownership',
  });
  merge(head);
  assert.deepEqual(run(base, head), selected('app', 'verify_ios', 'relay', 'mcp', 'plugin', 'windows_core'));
});

const shared = [
  'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'tsconfig.base.json',
  'mise.toml', '.tool-versions', '.node-version', '.nvmrc', '.npmrc',
];

for (const [file, expected] of [
  ...shared.map(file => [file, names]),
  ['scripts/voice_asset_pack.sh', ['app']],
  ['LICENSE', ['plugin']],
  ['.github/openclaw-sdk/package-lock.json', ['plugin']],
  ['.github/scripts/plugin-skips.mjs', ['plugin']],
  ['apps/web/browser/src/connection.mjs', ['web', 'plugin']],
  ['apps/relay/src/index.ts', ['relay', 'plugin', 'windows_core']],
  ['plugins/openclaw-yorozu/test/fixtures/genui-wire.json', ['app', 'mcp', 'plugin', 'windows_core']],
  ['packages/YorozuVoice/Sources/VoiceText/VoiceCatalog.swift', ['app', 'mcp']],
  ['docs/setup.md', ['mcp', 'web']],
  ['README.md', ['mcp', 'web']],
  ['plugins/openclaw-yorozu/README.md', ['app', 'mcp', 'web', 'plugin']],
  ['apps/ios/Resources/Localizable.xcstrings', ['app', 'mcp', 'windows_core']],
  ['packages/YorozuWire/Tests/YorozuWireTests/Fixtures/push-preview.json', ['app', 'plugin', 'windows_core']],
]) {
  test(`${file} selects its consumers`, t => {
    const { git, base, commit, merge, run } = fixture(t);
    git('checkout', '-b', 'pr', base);
    const head = commit('shared input change', { [file]: 'broken' });
    merge(head);
    assert.deepEqual(run(base, head), selected(...expected));
  });
}

const browserInputs = [
  'apps/windows/conformance/host/**', 'apps/relay/src/**', 'apps/relay/package.json', 'plugins/openclaw-yorozu/src/**',
  'packages/YorozuWire/Tests/YorozuWireTests/Fixtures/**',
];

for (const [workflow, inputs] of [
  ['formal', shared],
  ['browser-client', [...shared, ...browserInputs]],
]) {
  test(`${workflow} covers shared inputs on pull requests`, () => {
    const yaml = readFileSync(new URL(`../workflows/${workflow}.yml`, import.meta.url), 'utf8');
    const paths = yaml.match(/^  pull_request:\n    paths:\n((?:      - .+\n)+)/m)[1].split('\n');
    for (const file of inputs) assert.ok(paths.includes(`      - '${file}'`), file);
  });
}

test('same docs tree selects only MCP and web on a PR and every lane in the queue', t => {
  const { git, base, commit, merge, run } = fixture(t);
  git('checkout', '-b', 'pr');
  const head = commit('docs', { 'docs/release.md': 'update' });
  merge(head);
  assert.deepEqual(run(base, head), selected('mcp', 'web'));
  assert.deepEqual(run(base, head, { GITHUB_EVENT_NAME: 'merge_group' }), selected(...names));
});
