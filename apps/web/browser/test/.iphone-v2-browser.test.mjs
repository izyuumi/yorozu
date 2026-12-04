import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chromium, webkit, devices } from 'playwright-core';
import { fakeHost } from './.iphone-v2-host.ts';

test('browser pairs, survives full browser restart, chats, waits for the offline Mac, and drops a revoked pairing', { timeout: 120_000 }, async (t) => {
  const host = await fakeHost();
  t.after(() => host.close());
  const url = 'https://yorozu-iphone-preview.yumi-f4f.workers.dev';
  const connects = new Set(), errors = [];
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const profile = await mkdtemp(`${tmpdir()}/yorozu-browser-`);
  t.after(() => rm(profile, { recursive: true, force: true }));
  let context;
  t.after(() => context?.close());
  const useWebkit = process.env.YOROZU_WEBKIT === '1';
  const launch = () => (useWebkit ? webkit : chromium).launchPersistentContext(profile, useWebkit
    ? {...devices['iPhone 15'], defaultBrowserType: undefined}
    : {executablePath: process.env.YOROZU_CHROMIUM_PATH, args: ['--no-sandbox']});
  async function open() {
    const page = context.pages()[0] ?? await context.newPage();
    page.on('websocket', (ws) => connects.add(new URL(ws.url()).origin));
    page.on('console', (msg) => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', (err) => errors.push(err.message));
    await page.goto(url);
    return page;
  }
  const found = (page, text) => page.getByText(text, { exact: true }).first().waitFor({timeout: 8000});
  context = await launch();
  let page = await open();
  const link = await host.link();
  await page.goto(url + '/#pair=' + encodeURIComponent(link));
  await found(page, 'A temporary preview invitation is ready.');
  assert.equal(new URL(page.url()).hash, '', 'pairing fragment removed from browser URL');
  await page.getByRole('button', {name:'Continue'}).click();
  await page.getByRole('button', {name:'Pair', exact: true}).click();
  await found(page, 'Connected');
  assert.equal(host.devices.size, 1);
  const firstNoise = [...host.devices.values()][0];
  await page.getByLabel('Message', { exact: true }).fill('Hello from a synthetic Windows client');
  await page.getByRole('button', {name:'Send'}).click();
  await found(page, 'Preview received: Hello from a synthetic Windows client');
  assert.equal(host.messages.length, 1);
  assert.deepEqual(await page.evaluate(async () => {
    const db = await new Promise((resolve) => {
      const req = indexedDB.open('yorozu-pairing');
      req.onsuccess = () => resolve(req.result);
    });
    const device = await new Promise((resolve) => {
      const req = db.transaction('devices').objectStore('devices').get('current');
      req.onsuccess = () => resolve(req.result);
    });
    db.close();
    return {
      noisePersisted: Boolean(device.identity.noisePrivate), signingKeyExportable: device.identity.signingPrivate.extractable,
      token: Object.hasOwn(device, 'token'), secret: Object.hasOwn(device, 'secret'),
    };
  }), { noisePersisted: false, signingKeyExportable: false, token: false, secret: false });

  await context.close();
  await host.close();
  context = await launch();
  page = await open();
  await found(page, 'Mac is offline');
  await host.reconnect();
  await found(page, 'Connected');
  await found(page, 'Preview received: Hello from a synthetic Windows client');
  assert.equal(host.devices.size, 1, 'reopening the same profile does not pair a second time');
  assert.notEqual([...host.devices.values()][0], firstNoise, 'reconnect uses a new Noise key');
  await page.getByRole('button', {name:'Settings'}).click();
  await page.getByRole('dialog').waitFor();
  await page.getByRole('button', {name:'Close', exact: true}).click();
  await host.close();
  host.devices.clear();
  await host.reconnect();
  await found(page, 'This browser was removed from your Mac');
  await page.reload();
  await found(page, 'Connect to Yorozu');
  assert.deepEqual([...connects], ['wss://yorozu-browser-test-relay.yumi-f4f.workers.dev']);
  assert.ok(!errors.some(error => error.includes('Content Security Policy')));
  console.log((useWebkit ? 'WebKit iPhone emulation' : 'Chrome') + ' reached independent staging relay WSS');
});
