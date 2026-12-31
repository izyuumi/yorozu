import { execFileSync } from 'node:child_process';

const paths = {
  app: /^(testdata\/|apps\/ios\/|packages\/|plugins\/|scripts\/voice_asset_pack\.sh$)/,
  verify_ios: /^(\.claude\/skills\/verify-yorozu\/(bin\/|test\/ownership\.test\.ts$)|\.github\/scripts\/verify-ios-locale\.sh$)/,
  relay: /^(apps\/relay\/|apps\/ios\/Tests\/Fixtures\/|plugins\/openclaw-yorozu\/src\/)/,
  mcp: /^(packages\/YorozuVoice\/Sources\/|apps\/mcp\/|apps\/ios\/|plugins\/openclaw-yorozu\/|docs\/|README\.md$|apps\/web\/worker\.mjs$)/,
  web: /^(docs\/|README\.md$|plugins\/openclaw-yorozu\/README\.md$|apps\/web\/|apps\/mcp\/)/,
  plugin: /^(\.github\/(openclaw-sdk\/|scripts\/plugin-skips(\.test)?\.mjs$)|apps\/relay\/(src\/|package\.json$)|apps\/web\/browser\/(src\/|package\.json$|pnpm-(lock|workspace)\.yaml$)|LICENSE$|packages\/YorozuWire\/Tests\/YorozuWireTests\/Fixtures\/|testdata\/|plugins\/openclaw-yorozu\/|apps\/ios\/Tests\/Fixtures\/)/,
  windows_core: /^(plugins\/openclaw-yorozu\/test\/fixtures\/|apps\/ios\/Resources\/Localizable\.xcstrings$|testdata\/|apps\/windows\/|packages\/YorozuWire\/Tests\/YorozuWireTests\/Fixtures\/|plugins\/openclaw-yorozu\/src\/|apps\/relay\/src\/|apps\/relay\/package\.json$)/,
};
const shared = new Set([
  'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'tsconfig.base.json',
  'mise.toml', '.tool-versions', '.node-version', '.nvmrc', '.npmrc',
]);
const policy = /^\.github\/(workflows\/checks\.yml|scripts\/check-(?:paths|results)(?:\.test)?\.mjs)$/;
const sha = /^[0-9a-f]{40}$/;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });

function changedFiles({ BASE, PR_HEAD, GITHUB_SHA, GITHUB_EVENT_NAME, GITHUB_REF }) {
  if (GITHUB_EVENT_NAME !== 'pull_request' || !/^refs\/pull\/[0-9]+\/merge$/.test(GITHUB_REF ?? '') ||
      ![BASE, PR_HEAD, GITHUB_SHA].every(value => sha.test(value ?? ''))) return null;
  if (git('rev-parse', '--verify', 'HEAD').trim() !== GITHUB_SHA) return null;
  const parents = git('show', '-s', '--format=%P', 'HEAD').trim().split(' ');
  if (parents.length !== 2 || !sha.test(parents[0]) || parents[1] !== PR_HEAD) return null;
  git('merge-base', '--is-ancestor', BASE, parents[0]);
  return git('diff', '--name-only', '--no-renames', '-z', parents[0], 'HEAD', '--').split('\0').filter(Boolean);
}

let files = null;
try {
  files = changedFiles(process.env);
} catch {
  files = null;
}
if (!files && process.env.GITHUB_EVENT_NAME !== 'merge_group') console.error('Unable to verify pull request merge ancestry; selecting every check.');
const all = !files || files.some(file => shared.has(file) || policy.test(file));
for (const [name, pattern] of Object.entries(paths)) {
  console.log(`${name}=${all || files.some(file => pattern.test(file))}`);
}
