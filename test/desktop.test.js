'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'apx-desktop-test-'));
process.env.DB_DIR = tmp;
const installer = require('../services/windowsInstaller');
const { renderProgress, progressSender } = require('../services/desktopProgress');
const credentials = require('../services/windowsCredentials');
const { address, installAccess } = require('../services/windowsAccess');
const db = require('../services/database');
const payments = require('../services/payments');
const { windowsVersionKeyboard } = require('../utils/keyboard');
const windowsUI = require('../commands/windows');
const panelUI = require('../commands/panel');
const settings = require('../settings');
const { Telegram } = require('telegraf');
const { after } = require('node:test');

after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test('admins configure the role by Telegram ID and Windows failure neither debits nor refunds their wallet', async t => {
  const actor = 810001;
  const staffIds = settings.adminIds;
  settings.adminIds = [actor];
  const install = installer.runInstall;
  let launches = 0;
  installer.runInstall = async () => { launches++; return { ok: false }; };
  t.after(() => { settings.adminIds = staffIds; installer.runInstall = install; });
  assert.equal(await db.isAdmin(actor), true);
  assert((await db.getAdminIds()).includes(actor));
  assert.equal(await db.isOwner(actor), false);
  assert.equal((await payments.approveStaffProvision({ telegramId: actor + 1, type: 'windows_install' })).ok, false);
  assert.equal((await payments.approveStaffProvision({ telegramId: actor, type: 'premium' })).ok, false);
  await db.createUser({ telegramId: actor, username: 'admin-fixture' });
  await db.addBalance(actor, 100000, { type: 'deposit', note: 'Fixture' });
  const balance = await db.getBalance(actor);
  assert.equal(balance, 100000);
  await db.setSession(actor, { step: 'win_waiting_confirm', winVersion: '2022', winUsername: 'LocalUser', winPassword: 'fixture-password',
    sshAuth: 'password', sshSecret: 'fixture-ssh', sshHost: '192.0.2.50', sshPort: 22, sshUser: 'ubuntu' });
  const screens = [];
  const ctx = { from: { id: actor }, chat: { type: 'private' }, answerCbQuery: async value => screens.push(value),
    editMessageText: async body => screens.push(body),
    telegram: { sendPhoto: async (_, media, opts) => { screens.push(opts.caption); return { message_id: 1 }; } } };
  await windowsUI.payWithBalance(ctx);
  assert(screens.some(v => /Rp0 di bot/.test(v)));
  assert.equal(launches, 0);
  await Promise.all([windowsUI.payAsStaff(ctx), windowsUI.payAsStaff(ctx)]);
  assert.equal(launches, 1);
  const [order] = await db.getUserOrders(actor);
  assert.equal(order.method, 'staff');
  assert.equal(order.status, 'staff_approved');
  assert.equal(order.total, 0);
  assert.equal(order.paidAt, undefined);
  assert.equal((await db.getUserWindowsInstalls(actor))[0].refundedAt, undefined);
  assert.equal(await db.getBalance(actor), balance);
  assert(screens.some(v => /Instalasi admin disetujui/.test(v)));
  assert(!screens.some(v => /Pembayaran diterima/.test(v)));
});

test('Game Panel waiver needs a private staff confirmation and a stale QRIS button cannot charge the admin', async () => {
  const actor = 810002;
  await db.addAdmin({ telegramId: actor });
  await db.setSession(actor, { step: 'input_username', packageId: 'premium', pendingPaymentAmount: 18000, nodeId: 7 });
  const messages = [];
  const ctx = { from: { id: actor }, chat: { type: 'private' }, answerCbQuery: async text => messages.push(text),
    editMessageText: async (text, options) => messages.push({ text, options }) };
  await panelUI.payWithQris(ctx);
  assert.equal((await db.getSession(actor)).step, 'panel_staff_approval');
  assert.equal((await db.getUserOrders(actor)).length, 0);
  await panelUI.payAsStaff({ ...ctx, chat: { type: 'group' } });
  assert.equal((await db.getUserOrders(actor)).length, 0);
  await Promise.all([panelUI.payAsStaff(ctx), panelUI.payAsStaff(ctx)]);
  const orders = await db.getUserOrders(actor);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].status, 'staff_approved');
  assert.equal(orders[0].total, 0);
  assert.equal((await db.getSession(actor)).staffProvision, true);
  await db.removeAdmin(actor);
  await db.setSession(actor, { ...await db.getSession(actor), step: 'confirm' });
  await panelUI.confirmCreate(ctx);
  assert.match(messages.at(-1), /Akses khusus/);
});

function remote({ kvm = true, major = 29, stable = true } = {}) {
  const commands = [];
  const ssh = { async execCommand(cmd) {
    commands.push(cmd);
    const stdout = cmd === 'whoami' ? 'root' :
      cmd.includes('test -e /dev/kvm') ? kvm ? 'yes' : 'no' :
      cmd === 'command -v docker || true' ? '/usr/bin/docker' :
      cmd === 'systemctl is-active docker' ? 'active' :
      cmd.includes('docker version') ? major + '.0.0' :
      cmd.startsWith('docker ps --') ? stable ? 'Up 20 seconds' : '' : '';
    return { stdout, code: 0, stderr: '' };
  }, dispose() {} };
  return { openSsh: async () => ssh, commands, wait: async () => {} };
}

test('Windows private install keeps edition, publishes loopback TCP only, and distinguishes boot from completed setup', async () => {
  const fixture = remote();
  const steps = [];
  const result = await installer.runInstall({
    sshConfig: {}, containerName: 'demo', version: '2025', privateConsole: true, winPassword: 'FixturePassword123',
    webPort: 8007, rdpPort: 3390,
  }, async (_, stage) => { if (stage) steps.push(stage); }, fixture);
  assert.equal(result.ok, true);
  assert.equal(result.versionLabel, 'Windows Server 2025');
  assert.deepEqual(steps, ['connect','virtual','docker','ports','image','launch','boot']);
  const run = fixture.commands.find(cmd => cmd.startsWith('docker run'));
  assert.match(run, /VERSION=2025/);
  assert.match(run, /-p 127\.0\.0\.1:8007:8006\/tcp/);
  assert.match(run, /-p 127\.0\.0\.1:3390:3389\/tcp/);
  assert.doesNotMatch(run, /3389\/udp/);
  assert.match(run, /--device=\/dev\/kvm/);
});

test('Windows progress never reaches boot if KVM disappears, private publishing is unsupported, or container crashes', async () => {
  for (const config of [{ kvm: false }, { major: 27 }, { stable: false }]) {
    const fixture = remote(config);
    const steps = [];
    const result = await installer.runInstall({ sshConfig: {}, containerName: 'demo', version: '11l', privateConsole: true },
      async (_, stage) => steps.push(stage), fixture);
    assert.equal(result.ok, false);
    assert(!steps.includes('boot'));
    if (config.kvm === false || config.major === 27) assert(!fixture.commands.some(cmd => cmd.startsWith('docker run')));
  }
});

test('stage artwork changes in a single Telegram media message and survives unavailable media edits', async () => {
  const queued = renderProgress('windows', 'queued', 'Windows 11 Pro');
  const boot = renderProgress('windows', 'boot', 'Windows 11 Pro');
  assert.equal(queued.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert(!queued.equals(boot));
  const calls = [];
  const telegram = {
    async sendPhoto(id, media, opts) { calls.push({ id, media, opts }); return { message_id: 420 }; },
    async editMessageMedia(...params) { calls.push(params); if (calls.length === 3) throw new Error('media unavailable'); },
    async sendMessage(id, body, opts) { calls.push({ id, body, opts }); return { message_id: 421 }; },
  };
  const update = progressSender(telegram, 7, 'windows', 'Windows 11 Pro');
  await update('queued');
  await update('image');
  await update('boot');
  assert.equal(calls[0].opts.protect_content, true);
  assert.equal(calls[1][1], 420);
  assert.match(calls[1][3].caption, /Mengunduh image Docker/);
  assert.match(calls[3].body, /RDP belum diverifikasi siap/);
});

test('Telegram client uploads both the initial and updated stage as multipart media', async t => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.url.split('/').at(-1), content: req.headers['content-type'], payload: Buffer.concat(chunks) });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, result: { message_id: 18 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const tg = new Telegram('123:fixture', { apiRoot: 'http://127.0.0.1:' + server.address().port });
  const update = progressSender(tg, 7, 'windows', 'Windows Server 2025');
  assert.equal(await update('queued'), true);
  assert.equal(await update('image'), true);
  assert.deepEqual(requests.map(r => r.method), ['sendPhoto','editMessageMedia']);
  assert(requests.every(r => r.content.includes('multipart/form-data') && r.payload.includes(Buffer.from('89504e470d0a1a0a','hex'))));
  assert.match(requests[1].payload.toString('utf8'), /attach:\/\//);
});

test('all existing Windows editions remain selectable, and tunnel instructions use validated host input', () => {
  const listed = [0,1,2].flatMap(page => windowsVersionKeyboard(page).reply_markup.inline_keyboard.flat())
    .filter(button => button.callback_data.startsWith('win_ver_')).map(button => button.callback_data.slice(8));
  assert.deepEqual(listed.sort(), Object.keys(installer.VERSIONS).sort());
  assert.equal(address({ sshHost: 'demo; false', sshUser: 'root', sshPort: 22 }), null);
  const access = installAccess({ sshHost: '192.0.2.50', sshPort: 2222, sshUser: 'ubuntu', privateConsole: true }, { webPort: 8007, rdpPort: 3390 });
  assert.match(access, /127\.0\.0\.1:18006:127\.0\.0\.1:8007/);
  assert.match(access, /-p 2222 ubuntu@192\.0\.2\.50/);
  assert.match(access, /127\.0\.0\.1:13389/);
});

test('purchased Windows setup decrypts once, publishes private progress, and does not mark guest ready', async t => {
  const actor = 11844;
  const meta = { privateConsole: true, credentialId: randomUUID(), sshHost: '192.0.2.50', sshPort: 2222,
    sshUser: 'ubuntu', sshAuth: 'password', winVersion: '2022', winUsername: 'TestUser' };
  const sshSecret = 'fixture-ssh-do-not-show';
  const password = 'fixture-desktop-secret';
  meta.sshSecretEnvelope = credentials.seal(meta, 'sshSecret', sshSecret);
  meta.winPasswordEnvelope = credentials.seal(meta, 'winPassword', password);
  assert(!JSON.stringify(meta).includes(sshSecret));
  assert.throws(() => credentials.open({ ...meta, credentialId: randomUUID() }, 'sshSecret'));
  assert.equal(fs.statSync(path.join(tmp, '.windows-key')).mode & 0o777, 0o600);
  const order = await db.createOrder({ type: 'windows_install', telegramId: actor, status: 'paid', method: 'balance',
    amount: 25000, total: 25000, paidAt: new Date().toISOString(), meta });
  const original = installer.runInstall;
  t.after(() => { installer.runInstall = original; });
  let installs = 0;
  installer.runInstall = async (config, progress) => {
    installs++;
    assert.equal(config.sshConfig.password, sshSecret);
    assert.equal(config.winPassword, password);
    assert.equal(config.privateConsole, true);
    await progress('internal', 'image');
    return { ok: true, username: 'TestUser', password, webPort: 8007, rdpPort: 3389 };
  };
  const captions = [];
  const texts = [];
  const telegram = {
    async sendPhoto(id, media, opts) { assert.equal(id, actor); captions.push(opts.caption); return { message_id: 1 }; },
    async editMessageMedia(id, message, inline, data) { assert.equal(id, actor); captions.push(data.caption); },
    async sendMessage(id, body, opts) { assert.equal(id, actor); assert(opts.protect_content); texts.push(body); },
  };
  await Promise.all([payments.fulfillOrder(order,telegram),payments.fulfillOrder(order,telegram)]);
  await payments.fulfillOrder(order,telegram);
  assert.equal(installs, 1);
  const record = (await db.getUserWindowsInstalls(actor))[0];
  assert.equal(record.progressStage, 'boot');
  assert.deepEqual(captions.map(line => line.split('\n')[0]), ['Pembayaran diterima','Mengunduh image Docker','Pemasang Windows berjalan']);
  assert(captions.every(body => !body.includes(sshSecret) && !body.includes(password)));
  assert.equal(texts.filter(body => body.includes(password)).length, 1);
  assert.equal((await db.getOrder(order.id)).meta.sshSecretEnvelope, undefined);
  const denied = [];
  await windowsUI.showInstallProgress({ from: { id: actor + 1 }, answerCbQuery: async () => {}, reply: async value => denied.push(value) },order.id);
  assert.deepEqual(denied, ['Pesanan tidak ditemukan.']);
});
