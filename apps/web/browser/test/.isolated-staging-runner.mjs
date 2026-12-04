import fs from 'node:fs/promises';
import { fakeHost } from './.isolated-staging-host.ts';
const dir = '/tmp/yorozu-iphone-preview';
const host = await fakeHost();
await fs.writeFile(dir + '/ready', String(process.pid), {mode:0o600});
let busy = false;
async function tick() {
  if (busy) return;
  busy = true;
  try {
    try { await fs.unlink(dir + '/mint'); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    const expiresAt = Date.now() + 10 * 60_000;
    const link = await host.link();
    await fs.writeFile(dir + '/invite.new', JSON.stringify({link, expiresAt}), {mode:0o600});
    await fs.rename(dir + '/invite.new', dir + '/invite.json');
  } finally { busy = false; }
}
const timer = setInterval(() => { void tick().catch(() => console.error('Could not mint test invite')); }, 350);
const deadline = setTimeout(stop, 60 * 60_000);
async function stop() {
  clearInterval(timer);
  clearTimeout(deadline);
  await fs.rm(dir + '/ready', {force:true});
  await fs.rm(dir + '/invite.json', {force:true});
  await host.close();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
