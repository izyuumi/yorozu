import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runnerLimits, problems } from './plugin-skips.mjs';

const ok = { version: '2026.10.5', floor: '2026.10.5', results: [{ name: 'a' }, ...runnerLimits.map(name => ({ name, skip: 'no such device' }))] };

test('passes when only the runner limits were skipped', () => assert.deepEqual(problems(ok), []));

test('any other skip fails, with or without a reason', () => {
  for (const skip of ['set YOROZU_OPENCLAW_SDK', true, '']) {
    assert.deepEqual(problems({ ...ok, results: [{ name: 'b', skip }] }), [`skipped: b (${skip})`]);
  }
});

test('an SDK other than the floor fails', () => {
  assert.equal(problems({ ...ok, version: '2026.12.24' }).length, 1);
  assert.equal(problems({ ...ok, version: undefined }).length, 1);
});

test('an empty run fails', () => assert.deepEqual(problems({ ...ok, results: [] }), ['no plugin test ran']));
