import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { always, lanes, problems } from './check-results.mjs';

const script = fileURLToPath(new URL('./check-results.mjs', import.meta.url));
const selector = fileURLToPath(new URL('./check-paths.mjs', import.meta.url));
const workflow = readFileSync(new URL('../workflows/checks.yml', import.meta.url), 'utf8');
const outputs = [...new Set(Object.values(lanes))];
const gate = ['changes', 'app-mac', 'app-ios'];
const run = (needs, ...jobs) => spawnSync(process.execPath, [script, ...jobs], { encoding: 'utf8', env: { ...process.env, NEEDS: needs } });

function fixture(...selected) {
  const chosen = Object.fromEntries(outputs.map(name => [name, String(selected.includes(name))]));
  return {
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
  for (const job of [...always, ...Object.keys(lanes)]) {
    for (const needs of [fixture(), fixture(...outputs)]) {
      delete needs[job];
      assert.ok(problems(needs).some(problem => problem.startsWith(`${job}: `)), job);
    }
  }
});

test('an unselected lane that did not skip fails', () => {
  for (const result of ['success', 'failure', 'cancelled']) {
    const needs = fixture('relay');
    needs['app-ios'].result = result;
    assert.deepEqual(problems(needs), [`app-ios: expected skipped, got ${result}`]);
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
  assert.deepEqual(problems({ ...fixture(), extra: { result: 'success' } }), ['extra: not expected here']);
});

test('the command exits 0 only for a good result and 1 for a bad, empty or malformed one', () => {
  assert.equal(run(JSON.stringify(fixture('relay'))).status, 0);
  const bad = fixture('app');
  bad['app-ios'].result = 'skipped';
  const failed = run(JSON.stringify(bad));
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /::error::app-ios: expected success, got skipped/);
  for (const needs of ['', '{}', 'null', '[]', 'not json']) assert.notEqual(run(needs).status, 0, needs);
});

test('the required app check fails unless both builds succeeded when selected and skipped when not', () => {
  const needs = (...selected) => Object.fromEntries(Object.entries(fixture(...selected)).filter(([job]) => gate.includes(job)));
  const status = value => run(JSON.stringify(value), ...gate).status;
  assert.equal(status(needs('app')), 0);
  assert.equal(status(needs('relay')), 0);
  for (const selected of [['app'], []]) {
    for (const job of gate) {
      for (const result of ['success', 'failure', 'cancelled', 'skipped', '', undefined]) {
        const changed = needs(...selected);
        if (changed[job].result === result) continue;
        changed[job].result = result;
        assert.equal(status(changed), 1, `${job} ${result} selected=${selected}`);
      }
      const missing = needs(...selected);
      delete missing[job];
      assert.equal(status(missing), 1, `${job} missing selected=${selected}`);
    }
  }
  for (const value of [undefined, '', 'TRUE']) {
    const changed = needs();
    changed.changes.outputs.app = value;
    assert.equal(status(changed), 1, `selector ${value}`);
  }
});

test('the command still checks when it is run through a symlink', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'yorozu-check-results-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const link = path.join(dir, 'link.mjs');
  symlinkSync(script, link);
  assert.equal(spawnSync(process.execPath, [link], { env: { ...process.env, NEEDS: '{}' } }).status, 1);
});

test('checks.yml, the selector and this script name the same jobs and lanes', () => {
  const blocks = Object.fromEntries(workflow.slice(workflow.indexOf('\njobs:\n')).split(/\n(?=  [^\s#])/).slice(1)
    .map(block => [block.match(/^  ([\w-]+):\n/)[1], block]));
  const condition = job => blocks[job].match(/^    if: (.*)$/m)?.[1];
  const manual = Object.keys(blocks).filter(job => condition(job) === "github.event_name == 'workflow_dispatch'");
  assert.deepEqual(manual, ['verify-ios', 'verify-ios-locale']);
  assert.deepEqual(Object.keys(blocks).filter(job => !manual.includes(job) && job !== 'all-checks').sort(), [...always, ...Object.keys(lanes)].sort());
  for (const job of always) assert.equal(condition(job), `${job === 'app' ? 'always() && ' : ''}github.event_name == 'pull_request'`, job);
  for (const [job, output] of Object.entries(lanes)) {
    const selected = `needs.changes.outputs.${output} == 'true'`;
    assert.ok([selected, `github.event_name == 'pull_request' && ${selected}`].includes(condition(job)), job);
    assert.match(blocks[job], /^    needs: changes$/m, job);
  }

  for (const [job, name, destination, dir] of [['app-ios', 'iPhone and iPad', 'generic/platform=iOS', 'xcode-ios'], ['app-mac', 'Mac', 'platform=macOS', 'xcode-mac']]) {
    const steps = blocks[job].slice(blocks[job].indexOf('    steps:\n')).split(/\n(?=      - )/).slice(1);
    assert.equal(steps.find(step => step.startsWith(`      - name: ${name}\n`))?.trimEnd(), `      - name: ${name}
        run: |
          env -u SDKROOT xcodebuild build -workspace apps/ios/Yorozu.xcworkspace -scheme YorozuIOS \\
            -destination '${destination}' -derivedDataPath .build/${dir} \\
            -clonedSourcePackagesDirPath .build/xcode-packages -skipPackagePluginValidation -quiet \\
            CODE_SIGNING_ALLOWED=NO`);
    assert.doesNotMatch(steps.join('\n'), /^ +(- )?if:|\|\|(?! brew install mise$)/m, job);
  }

  assert.equal(blocks.app.replace(/checkout@.*/, 'checkout').trimEnd(), `  app:
    needs: [${gate.join(', ')}]
    if: always() && github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout
        with: { sparse-checkout: .github/scripts }
      - name: Both app builds ran and succeeded when selected
        env:
          NEEDS: \${{ toJSON(needs) }}
        run: node .github/scripts/check-results.mjs ${gate.join(' ')}`);
  assert.equal(blocks['all-checks'].replace(/checkout@.*/, 'checkout').trimEnd(), `  all-checks:
    needs: [${[...always, ...Object.keys(lanes)].join(', ')}]
    if: always() && github.event_name == 'pull_request'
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
