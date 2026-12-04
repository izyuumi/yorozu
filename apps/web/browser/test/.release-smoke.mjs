import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, devices, webkit } from 'playwright-core';

const url = new URL(process.env.YOROZU_RELEASE_SMOKE_ORIGIN);
const state = process.env.YOROZU_RELEASE_SMOKE_STATE;
if (!state?.startsWith('/tmp/yorozu-release-smoke-')) throw new Error('Missing disposable state directory');
const profile = await mkdtemp(state + '/webkit-profile-');
const expectedRelay = new URL(process.env.YOROZU_RELEASE_SMOKE_RELAY);
const external = new Set();
const connects = new Set();
let context, host;
const hostFile = fileURLToPath(new URL('../../../../plugins/openclaw-yorozu/test/.release-smoke-host.mjs', import.meta.url));
async function bootHost() {
  host = spawn(process.execPath, [hostFile], { stdio: ['ignore', 'ignore', 'inherit'] });
  assert.ok(host.pid, 'isolated host starts as a child');
  for (let i = 0; i < 120; i++) {
    const receipt = await read('status.json');
    if (receipt.pid === host.pid && receipt.ready) return;
    if (host.exitCode !== null) throw new Error('isolated host exited during startup');
    await delay(100);
  }
  throw new Error('isolated host did not connect');
}
async function stopHost() {
  if (!host || host.exitCode !== null || host.signalCode !== null) return;
  const ending = once(host, 'exit', {signal: AbortSignal.timeout(8000)});
  host.kill('SIGTERM');
  const [code, signal] = await ending;
  assert.equal(signal, null);
  assert.equal(code, 0);
}
const found = (page, text) => page.getByText(text, { exact: true }).first().waitFor({ timeout: 20000 });
const read = async name => {
  const file = state + '/' + name;
  for (let i = 0; i < 200; i++) {
    try { await access(file); return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; await delay(100); }
  }
  throw new Error('Disposable runner failed to mint an invitation');
};
const launch = async () => {
  const ip = process.env.YOROZU_LOCAL_DNS_CACHE_TEST_IP;
  if (ip && (url.origin !== "https://app.yorozu.yumi.to" || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip))) throw new Error("Unexpected origin/DNS answer");
  context = await (ip ? chromium : webkit).launchPersistentContext(profile, {
    ...devices['iPhone 15'], headless: true,
    executablePath: ip ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : process.env.YOROZU_WEBKIT_EXECUTABLE,
    ...(ip && {chromiumSandbox: true,args: ['--host-resolver-rules=MAP '+url.hostname+' '+ip]}),
  });
  const page = context.pages()[0] ?? await context.newPage();
  page.on('request', request => {
    const u = new URL(request.url());
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== url.origin) external.add(u.origin);
  });
  page.on('websocket', socket => connects.add(new URL(socket.url()).origin));
  return page;
};
try {
  await bootHost();
  const initialPid = host.pid;
  await writeFile(state + '/mint', '', { mode: 0o600 });
  const invite = await read('invite.json');
  assert.equal(new URL(invite.link).origin, url.origin);
  assert.ok(invite.expiresAt > Date.now());
  let page = await launch();
  const response = await page.goto(invite.link);
  assert.equal(response.status(), 200);
  const headers = response.headers();
  assert.match(headers['content-security-policy'], new RegExp('connect-src ' + expectedRelay.origin.replaceAll('.', '\\.') + ';'));
  assert.equal(headers['referrer-policy'], 'no-referrer');
  await found(page, 'Pairing link ready.');
  assert.equal(new URL(page.url()).hash, '');
  await page.getByRole('button', { name:'Continue', exact:true }).click();
  await found(page, invite.fingerprint);
  await page.getByRole('button', { name:'Pair', exact:true }).click();
  await found(page, 'Connected');
  await found(page, 'Synthetic line 65');
  await page.getByRole('button', { name:'Load earlier messages', exact:true }).click();
  await found(page, 'Synthetic line 1');
  await page.getByLabel('Message', { exact:true }).fill('Release verification only');
  await page.getByRole('button', { name:'Send', exact:true }).click();
  await found(page, 'Preview received: Release verification only');
  const saved = await page.evaluate(async () => {
    const db = await new Promise(resolve => {
      const req = indexedDB.open('yorozu-pairing');
      req.onsuccess = () => resolve(req.result);
    });
    const device = await new Promise(resolve => {
      const req = db.transaction('devices').objectStore('devices').get('current');
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    return { nonExtractable: device.identity.signingPrivate.extractable === false,
      ephemeralNoise: !('noisePrivate' in device.identity), noInvite: !('secret' in device) && !('token' in device) };
  });
  assert.deepEqual(saved, { nonExtractable:true, ephemeralNoise:true, noInvite:true });
  assert.equal((await read('status.json')).paired, 1);
  await context.close();
  page = await launch();
  await page.goto(url.origin);
  await found(page, 'Connected');
  await found(page, 'Preview received: Release verification only');
  assert.equal((await read('status.json')).paired, 1);
  await stopHost();
  await found(page, 'Mac is offline');
  await bootHost();
  assert.notEqual(host.pid, initialPid);
  await found(page, 'Connected');
  await found(page, 'Preview received: Release verification only');
  assert.equal((await read('status.json')).paired, 1);
  await page.getByLabel('Message', { exact:true }).fill('Send after host restart');
  await page.getByRole('button', { name:'Send', exact:true }).click();
  await found(page, 'Preview received: Send after host restart');
  await writeFile(state + '/revoke', '', {mode:0o600});
  await found(page, 'This browser was removed from your Mac');
  await found(page, 'Connect to your Mac');
  assert.equal((await read('status.json')).paired, 0);
  assert.deepEqual([...external], []);
  assert.deepEqual([...connects], [expectedRelay.origin]);
  console.log('PASS: mobile '+(process.env.YOROZU_LOCAL_DNS_CACHE_TEST_IP ? 'Chromium' : 'WebKit')+' v4 fingerprint, paginated chat history, send/reply, key persistence, full browser and isolated host process restart, server-side revocation, exact CSP and no external HTTP assets.');
} finally {
  await context?.close();
  await stopHost();
  await rm(profile, { recursive: true, force: true });
  await rm(state + '/fixture-state.json', { force: true });
}
