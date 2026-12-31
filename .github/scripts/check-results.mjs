import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const always = ['changes', 'release-guards'];
export const lanes = {
  app: 'app',
  plugin: 'plugin',
  'plugin-sdk-floor': 'plugin',
  relay: 'relay',
  mcp: 'mcp',
  web: 'web',
  'windows-core': 'windows_core',
  'windows-core-macos': 'windows_core',
  'verify-ios-ownership': 'verify_ios',
};

export function problems(needs) {
  const found = [];
  const expect = (job, wanted) => {
    const got = needs[job]?.result || 'no result';
    if (got !== wanted) found.push(`${job}: expected ${wanted}, got ${got}`);
  };
  for (const job of always) expect(job, 'success');
  for (const [job, output] of Object.entries(lanes)) {
    const selected = needs.changes?.outputs?.[output];
    if (selected === 'true') expect(job, 'success');
    else if (selected === 'false') expect(job, 'skipped');
    else found.push(`${job}: selector output ${output} is neither true nor false`);
  }
  for (const job of Object.keys(needs)) {
    if (!always.includes(job) && !Object.hasOwn(lanes, job)) found.push(`${job}: not listed in check-results.mjs`);
  }
  return found;
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const needs = JSON.parse(process.env.NEEDS);
  const found = problems(needs);
  for (const problem of found) console.log(`::error::${problem}`);
  if (found.length) process.exit(1);
  for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);
}
