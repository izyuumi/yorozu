import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { always, lanes, queue, problems as check } from './check-results.mjs';

const script = fileURLToPath(new URL('./check-results.mjs', import.meta.url));
const selector = fileURLToPath(new URL('./check-paths.mjs', import.meta.url));
const workflow = readFileSync(new URL('../workflows/checks.yml', import.meta.url), 'utf8');
const outputs = [...new Set(Object.values(lanes))];
const problems = needs => check(needs, 'pull_request');
const run = (needs, event = 'pull_request') => spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...process.env, GITHUB_EVENT_NAME: event, NEEDS: needs } });

function fixture(...selected) {
  const chosen = Object.fromEntries(outputs.map(name => [name, String(selected.includes(name))]));
  return {
    ...Object.fromEntries(queue.map(job => [job, { result: 'skipped', outputs: {} }])),
    ...Object.fromEntries(always.map(job => [job, { result: 'success', outputs: {} }])),
    ...Object.fromEntries(Object.entries(lanes).map(([job, output]) => [job, { result: chosen[output] === 'true' ? 'success' : 'skipped', outputs: {} }])),
    changes: { result: 'success', outputs: chosen },
  };
}

test('all selected jobs succeeded passes, with and without unselected lanes', () => {
  assert.deepEqual(problems(fixture(...outputs)), []);
  assert.deepEqual(problems(fixture('relay', 'windows_core')), []);
  assert.deepEqual(problems(fixture()), []);
});

test('a selected job that skipped, was cancelled, failed or has no result fails', () => {
  for (const [job, output] of Object.entries(lanes)) {
    for (const result of ['skipped', 'cancelled', 'failure', '', undefined]) {
      const needs = fixture(output);
      needs[job].result = result;
      assert.equal(problems(needs).length, 1, `${job} ${result}`);
      assert.match(problems(needs)[0], new RegExp(`^${job}: `));
    }
  }
});

test('a job missing from needs fails, selected or not', () => {
  for (const job of [...always, ...Object.keys(lanes), ...queue]) {
    for (const needs of [fixture(), fixture(...outputs)]) {
      delete needs[job];
      assert.ok(problems(needs).some(problem => problem.startsWith(`${job}: `)), job);
    }
  }
});

test('an unselected lane that did not skip fails', () => {
  for (const result of ['success', 'failure', 'cancelled']) {
    const needs = fixture('relay');
    needs.app.result = result;
    assert.deepEqual(problems(needs), [`app: expected skipped, got ${result}`]);
  }
});

test('a selector that did not succeed fails even when every lane skipped', () => {
  for (const result of ['failure', 'cancelled', 'skipped']) {
    const needs = fixture();
    needs.changes.result = result;
    assert.deepEqual(problems(needs), [`changes: expected success, got ${result}`]);
  }
});

test('a selector output that is missing or not true or false fails', () => {
  for (const output of outputs) {
    for (const value of [undefined, '', 'TRUE', 'yes']) {
      const needs = fixture();
      needs.changes.outputs[output] = value;
      assert.ok(problems(needs).some(problem => problem.includes(`selector output ${output}`)), `${output} ${value}`);
    }
  }
});

test('release-guards runs for every pull request, so a skip fails', () => {
  const needs = fixture();
  needs['release-guards'].result = 'skipped';
  assert.deepEqual(problems(needs), ['release-guards: expected success, got skipped']);
});

test('a job this script does not know fails', () => {
  assert.deepEqual(problems({ ...fixture(), extra: { result: 'success' } }), ['extra: not listed in check-results.mjs']);
});

test('the command exits 0 only for a good result and 1 for a bad, empty or malformed one', () => {
  assert.equal(run(JSON.stringify(fixture('relay'))).status, 0);
  const bad = fixture('app');
  bad.app.result = 'skipped';
  const failed = run(JSON.stringify(bad));
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /::error::app: expected success, got skipped/);
  for (const needs of ['', '{}', 'null', '[]', 'not json']) assert.notEqual(run(needs).status, 0, needs);
});

test('the command still checks when it is run through a symlink', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yorozu-check-results-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, 'link.mjs');
  symlinkSync(script, link);
  assert.equal(spawnSync(process.execPath, [link], { env: { ...process.env, GITHUB_EVENT_NAME: 'pull_request', NEEDS: '{}' } }).status, 1);
});

test('checks.yml, the selector and this script name the same jobs and lanes', () => {
  const blocks = Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n(?=  [^\s#])/).slice(1)
    .map(block => [block.match(/^  ([\w-]+):\n/)[1], block]));
  const condition = job => blocks[job].match(/^    if: (.*)$/m)?.[1];
  assert.match(workflow, /^  merge_group:\n    types: \[checks_requested\]$/m);
  assert.deepEqual(Object.keys(blocks).filter(job => job !== 'all-checks').sort(), [...always, ...Object.keys(lanes), ...queue].sort());
  for (const job of always) assert.equal(condition(job), "github.event_name != 'workflow_dispatch'", job);
  for (const job of queue) {
    const simulator = ['verify-ios', 'verify-ios-locale'].includes(job);
    assert.equal(condition(job), simulator ? "github.event_name != 'pull_request'" : "github.event_name == 'merge_group'", job);
  }
  for (const job of ['app', 'relay']) assert.doesNotMatch(blocks[job], /^    name:/m, job);
  assert.match(blocks.typecheck, /uses: \.\/\.github\/workflows\/plugin-typecheck\.yml/);
  for (const [job, output] of Object.entries(lanes)) {
    assert.equal(condition(job), `needs.changes.outputs.${output} == 'true'`, job);
    assert.match(blocks[job], /^    needs: changes$/m, job);
  }

  assert.equal(blocks['all-checks'].replace(/checkout@.*/, 'checkout').trimEnd(), `  all-checks:
    name: \${{ github.event_name == 'workflow_dispatch' && 'manual-all-checks' || 'all-checks' }}
    needs: [${[...always, ...Object.keys(lanes), ...queue].join(', ')}]
    if: always() && github.event_name != 'workflow_dispatch'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout
        with: { sparse-checkout: .github/scripts }
      - name: Every selected job ran and succeeded
        env:
          NEEDS: \${{ toJSON(needs) }}
        run: node .github/scripts/check-results.mjs`);
  assert.doesNotMatch(workflow, /^defaults:/m);
  assert.doesNotMatch(workflow, /continue-on-error/);

  const steps = blocks.changes.slice(blocks.changes.indexOf('    steps:\n')).split(/\n(?=      - )/).slice(1);
  assert.match(steps[0], /actions\/checkout@/);
  assert.match(steps[1], /^      - id: diff\n[^]*run: node \.github\/scripts\/check-paths\.mjs >> "\$GITHUB_OUTPUT"$/);
  const declared = [...blocks.changes.matchAll(/^      (\w+): \$\{\{ steps\.diff\.outputs\.(\w+) \}\}$/gm)];
  for (const [, name, source] of declared) assert.equal(name, source);
  assert.deepEqual(declared.map(([, name]) => name).sort(), [...outputs].sort());
  const printed = execFileSync(process.execPath, [selector], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: process.env.PATH } });
  assert.deepEqual(printed.trim().split('\n').map(line => line.split('=')[0]).sort(), [...outputs].sort());
});

test('merge groups require every job and reject even a matching false selector and skip', () => {
  const needs = fixture(...outputs);
  for (const job of queue) needs[job].result = 'success';
  assert.equal(run(JSON.stringify(needs), 'merge_group').status, 0);
  for (const job of Object.keys(needs)) {
    for (const result of ['failure', 'cancelled', 'skipped', undefined]) {
      const bad = { ...needs, [job]: { ...needs[job], result } };
      assert.ok(check(bad, 'merge_group').some(error => error.startsWith(job + ':')), job);
    }
  }
  needs.app.result = 'failure';
  const failed = run(JSON.stringify(needs), 'merge_group');
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /app: expected success, got failure/);
  needs.changes.outputs.app = 'false';
  needs.app.result = 'skipped';
  assert.match(check(needs, 'merge_group')[0], /app: merge group requires/);
  assert.notEqual(run(JSON.stringify(fixture()), 'push').status, 0);
});
