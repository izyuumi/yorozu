import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// What the Linux runner cannot provide. Any other skip fails the plugin job.
export const allowed = [
  'IPv6 loopback Bonjour answers multicast and QU queries',
  '--out that spells the plugin folder in another letter case is refused where the filesystem ignores case',
];

export default async function* reporter(events) {
  for await (const { type, data } of events) {
    if (type === 'test:pass' || type === 'test:fail') yield `${JSON.stringify({ name: data.name, skip: data.skip })}\n`;
  }
}

export function problems({ results, version, floor }) {
  const found = [];
  if (version !== floor) found.push(`tests ran against openclaw ${version}, but the plugin's floor is ${floor}; update .github/openclaw-sdk`);
  if (!results.length) found.push('no plugin test ran');
  for (const { name, skip } of results) {
    if (skip !== undefined && skip !== false && !allowed.includes(name)) found.push(`skipped: ${name} (${skip})`);
  }
  return found;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const { floor } = await import('../../plugins/openclaw-yorozu/scripts/check-sdk-floor.mjs');
  const json = file => JSON.parse(readFileSync(file, 'utf8'));
  const results = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const { version } = json(path.join(process.env.YOROZU_OPENCLAW_SDK, 'package.json'));
  const found = problems({ results, version, floor: floor(json(new URL('../../plugins/openclaw-yorozu/package.json', import.meta.url))) });
  for (const problem of found) console.log(`::error::${problem}`);
  if (found.length) process.exit(1);
  console.log(`openclaw ${version}: ${results.length} results, no unexpected skip`);
}
