import { readFileSync } from 'node:fs';
import path from 'node:path';

export const runnerLimits = [
  'IPv6 loopback Bonjour answers multicast and QU queries',
  '--out that spells the plugin folder in another letter case is refused where the filesystem ignores case',
];

export const sdkTests = [
  "with the Hermes backend off, /backend hermes reaches the agent verbatim and /help gets OpenClaw's command reply",
  'real plugin registers v4 browser through the relay, resumes after restart, and enforces role/revocation',
  'conversation owner registry (real SDK inbound lifecycle)',
  'runRelayHost over a real Noise device session',
  'LA-2i L1 [behaviour] registration remains usable during store retry',
  'LA-2i L5 [behaviour] legacy report and step push during held seeded restore (main parity)',
  'verified npm tarball reaches installer and traversal anywhere in the tar fails closed',
];

export default async function* reporter(events) {
  for await (const { type, data } of events) {
    if (type === 'test:pass' || type === 'test:fail') yield `${JSON.stringify({ name: data.name, passed: type === 'test:pass', skip: data.skip, todo: data.todo, xfail: data.expectFailure })}\n`;
  }
}

export function problems({ results, version, floor }) {
  const found = [];
  if (version !== floor) found.push(`tests ran against openclaw ${version}, but the plugin's floor is ${floor}; update .github/vendor/openclaw-sdk`);
  for (const name of sdkTests) {
    const runs = results.filter(result => result.name === name);
    if (runs.length !== 1 || !runs[0].passed || runs[0].todo !== undefined || runs[0].xfail !== undefined) found.push(`did not run and pass once: ${name}`);
  }
  for (const { name, skip } of results) {
    if (skip !== undefined && skip !== false && !runnerLimits.includes(name)) found.push(`skipped: ${name} (${skip})`);
  }
  return found;
}

if (import.meta.main) {
  const { floor } = await import('../../plugins/openclaw-yorozu/scripts/check-sdk-floor.mjs');
  const json = file => JSON.parse(readFileSync(file, 'utf8'));
  const results = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const { version } = json(path.join(process.env.YOROZU_OPENCLAW_SDK, 'package.json'));
  const found = problems({ results, version, floor: floor(json(new URL('../../plugins/openclaw-yorozu/package.json', import.meta.url))) });
  for (const problem of found) console.log(`::error::${problem}`);
  if (found.length) process.exit(1);
  console.log(`openclaw ${version}: ${results.length} results, no unexpected skip`);
}
