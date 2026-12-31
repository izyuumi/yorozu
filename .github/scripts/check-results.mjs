import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const always = ['changes', 'release-guards', 'app'];
export const lanes = {
  'app-mac': 'app',
  'app-ios': 'app',
  plugin: 'plugin',
  'plugin-sdk-floor': 'plugin',
  relay: 'relay',
  mcp: 'mcp',
  web: 'web',
  'windows-core': 'windows_core',
  'windows-core-macos': 'windows_core',
  'verify-ios-ownership': 'verify_ios',
};

export function problems(needs, jobs = [...always, ...Object.keys(lanes)]) {
  const found = [];
  const expect = (job, wanted) => {
    const got = needs[job]?.result || 'no result';
    if (got !== wanted) found.push(`${job}: expected ${wanted}, got ${got}`);
  };
  for (const job of jobs) {
    const output = lanes[job];
    const selected = needs.changes?.outputs?.[output];
    if (!output || selected === 'true') expect(job, 'success');
    else if (selected === 'false') expect(job, 'skipped');
    else found.push(`${job}: selector output ${output} is neither true nor false`);
  }
  for (const job of Object.keys(needs)) {
    if (!jobs.includes(job)) found.push(`${job}: not expected here`);
  }
  return found;
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const needs = JSON.parse(process.env.NEEDS);
  const jobs = process.argv.slice(2);
  const found = jobs.length ? problems(needs, jobs) : problems(needs);
  for (const problem of found) console.log(`::error::${problem}`);
  if (found.length) process.exit(1);
  for (const [job, { result }] of Object.entries(needs)) console.log(`${job}: ${result}`);
}
