import assert from 'node:assert/strict';
import { test } from 'node:test';
import { problems, runnerLimits, sdkTests } from './plugin-skips.mjs';

const ran = sdkTests.map(name => ({ name, passed: true }));
const ok = { version: '2026.10.5', floor: '2026.10.5', results: [...ran, ...runnerLimits.map(name => ({ name, passed: true, skip: 'no such device' }))] };

test('passes when every SDK test ran and only the runner limits were skipped', () => assert.deepEqual(problems(ok), []));

test('any other skip fails, with or without a reason', () => {
  for (const skip of ['set YOROZU_OPENCLAW_SDK', true, '']) {
    assert.deepEqual(problems({ ...ok, results: [...ran, { name: 'b', passed: true, skip }] }), [`skipped: b (${skip})`]);
  }
});

test('an SDK other than the floor fails', () => {
  assert.equal(problems({ ...ok, version: '2026.12.24' }).length, 1);
  assert.equal(problems({ ...ok, version: undefined }).length, 1);
});

test('an SDK test that is missing, repeated, failed, todo or expected to fail fails', () => {
  const [first, ...rest] = ran;
  const wanted = [`did not run and pass once: ${first.name}`];
  for (const replaced of [[], [first, first], [{ ...first, passed: false }], [{ ...first, todo: 'flaky' }], [{ ...first, xfail: true }]]) {
    assert.deepEqual(problems({ ...ok, results: [...replaced, ...rest] }), wanted);
  }
  assert.equal(problems({ ...ok, results: [] }).length, sdkTests.length);
});
