'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { happyVps, probeKv } = require('./helpers/fakeRemote');
const { kvParse } = require('../services/ucinstaller/shell');
const ssh = require('../services/ucinstaller/sshManager');
const net = require('../services/ucinstaller/netProbe');
const pi = require('../services/ucinstaller/panelInstaller');
const { Job } = require('../services/ucinstaller/installationWorker');

const ADMINPW = 'Adm1n-Passw0rd!x';
const p = (o = {}) => ({ ip: '94.130.10.20', sshPort: 22, sshUser: 'root', auth: 'key', sshSecret: '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n', domain: 'panel.example.com', email: 'admin@example.com', adminUser: 'budi', adminName: { first: "O'Brien", last: 'Admin' }, adminPassword: ADMINPW, dbName: 'panel', dbUser: 'pterodactyl', timezone: 'Asia/Jakarta', ssl: true, ...o });

function vps(over = {}) {
  const f = happyVps({ probe: { panel_dir: 'no', panel_marker: 'no', mariadb: '', composer_dl: '200', ...(over.probe || {}) } });
  f.vfs['/var/www/pterodactyl/artisan'] = '';
  f.on(/PHP_MAJOR_VERSION/, { code: 0, stdout: '8.3', stderr: '' });
  f.on(/redis-cli ping/, { code: 0, stdout: 'PONG\n', stderr: '' });
  f.on(/for s in nginx php8\.3-fpm/, { code: 0, stdout: 'nginx=active\nphp8.3-fpm=active\nmariadb=active\nredis-server=active\npteroq=active', stderr: '' });
  f.on(/\/auth\/login 2>/, { code: 0, stdout: '200', stderr: '' });
  f.on(/exists=/, (c, o, self) => ({ code: 0, stdout: self.state.certIssued ? 'exists=yes\nnotAfter=x\ndays=89\nissuer=O = LE\nsan=DNS:panel.example.com \ntimer=active' : 'exists=no\ntimer=active', stderr: '' }));
  const pk = { panel_dir: 'no', panel_marker: 'no', mariadb: '', composer_dl: '200', ...(over.probe || {}) };
  f.on(/os_id=/, { code: 0, stdout: probeKv(pk), stderr: '' });
  return f;
}
async function run(params, f) {
  net.resolveDomain = async () => ({ a: ['94.130.10.20'], aaaa: [] });
  net.httpsStatus = async () => ({ ok: true, status: 200 });
  ssh.connect = async () => f;
  const job = new Job({ userId: 1, chatId: 1, kind: 'heavy', type: 'panel', vpsKey: 'x' });
  const out = await pi.install(params, job, () => {});
  if (out.result.status === 'failed') console.log('FAIL@', out.result.state[out.result.failedIndex].title, '|', out.result.error.message, '|', out.result.error.detail);
  return out;
}

test('panel sukses (Ubuntu 24.04, SSL): tidak ada rahasia di perintah, urutan benar', async () => {
  const f = vps();
  const { ctx, result } = await run(p(), f);
  assert.equal(result.status, 'success', JSON.stringify(result.state) + (result.error && result.error.message));
  const all = f.allCmdText();
  assert.ok(!all.includes(ADMINPW) && !all.includes(ctx.dbPassword));
  assert.ok(f.cmds.some(c => c.stdin === `${ADMINPW}\n`));
  assert.ok(f.cmds.some(c => c.stdin && c.stdin.includes(ctx.dbPassword) && /CREATE USER/.test(c.stdin)));
  assert.ok(!/ppa:ondrej/.test(all), '24.04 tidak butuh PPA');
  assert.ok(all.includes('releases/download/v1.15.2/panel.tar.gz'));
  assert.ok(all.includes(`--name-first='O'\\''Brien'`), 'nama dengan tanda kutip harus aman');
  const order = ['Checking VPS', 'Configuring Database', 'Downloading Panel', 'Configuring SSL', 'Configuring Environment', 'Migrating Database', 'Creating Admin', 'Testing Panel'];
  const titles = result.state.map(s => s.title);
  for (let i = 1; i < order.length; i++) assert.ok(titles.indexOf(order[i]) > titles.indexOf(order[i - 1]), order[i]);
  assert.ok(/--url='https:\/\/panel\.example\.com'/.test(all));
  assert.ok(/CACHE_DRIVER=redis/.test(all));
  assert.ok(f.vfs['/etc/nginx/sites-available/uc-panel-panel_example_com.conf'].includes('listen 443 ssl'));
  assert.ok(/PANEL INSTALLATION SUCCESS/.test(pi.successHtml(ctx)) && !pi.successHtml(ctx).includes(ADMINPW));
});

test('Ubuntu 22.04 memakai PPA ondrej', async () => {
  const f = vps({ probe: { os_ver: '22.04' } });
  const { result } = await run(p(), f);
  assert.equal(result.status, 'success');
  assert.ok(/ppa:ondrej\/php/.test(f.allCmdText()));
});

test('tanpa SSL: URL http, langkah SSL & finalisasi dilewati', async () => {
  const f = vps();
  const { result } = await run(p({ ssl: false }), f);
  assert.equal(result.status, 'success');
  assert.equal(result.state.find(s => s.id === 'ssl').status, 'skip');
  assert.ok(/--url='http:\/\/panel\.example\.com'/.test(f.allCmdText()));
});

test('Panel sudah terpasang (tanpa marker) → DITOLAK, tidak menimpa', async () => {
  const f = vps({ probe: { panel_dir: 'yes', panel_marker: 'no' } });
  const { result } = await run(p(), f);
  assert.equal(result.status, 'failed');
  assert.equal(result.state[result.failedIndex].title, 'Checking VPS');
  assert.ok(!/tar -xzf/.test(f.allCmdText()));
  assert.ok(!/composer install/.test(f.allCmdText()));
});

test('instalasi terputus (marker) boleh dilanjutkan', async () => {
  const f = vps({ probe: { panel_dir: 'yes', panel_marker: 'yes' } });
  const { result } = await run(p(), f);
  assert.equal(result.status, 'success');
});

test('Redis tidak merespons → fallback aman (warn), Panel tetap sukses', async () => {
  const f = vps();
  f.on(/redis-cli ping/, { code: 1, stdout: '', stderr: 'err' });
  const { result } = await run(p(), f);
  assert.equal(result.status, 'success');
  assert.equal(result.state.find(s => s.id === 'services').status, 'warn');
  assert.ok(!/CACHE_DRIVER=redis/.test(f.allCmdText()));
});

test('composer gagal → pesan solusi RAM', async () => {
  const f = vps();
  f.on(/composer install/, { code: 1, stdout: 'Killed', stderr: '' });
  const { result } = await run(p(), f);
  assert.equal(result.status, 'failed');
  assert.ok(/RAM/.test(result.error.fix));
});

test('evaluate panel: OS salah, port 80 dipakai apache, DNS mismatch saat SSL', () => {
  const dns = { a: ['94.130.10.20'], aaaa: [] };
  const kv = (o) => kvParse(probeKv({ panel_dir: 'no', panel_marker: 'no', composer_dl: '200', ...o }));
  assert.ok(pi.evaluate(kv({ os_ver: '20.04' }), p(), dns).blockers.some(b => b.group === 'os'));
  assert.ok(pi.evaluate(kv({ listen: '0.0.0.0:80|users:(("apache2",pid=1,fd=1));' }), p(), dns).blockers.some(b => b.group === 'port'));
  assert.ok(pi.evaluate(kv({}), p(), { a: ['1.1.1.1'], aaaa: [] }).blockers.some(b => b.group === 'dns'));
  assert.ok(!pi.evaluate(kv({}), p({ ssl: false }), { a: ['1.1.1.1'], aaaa: [] }).blockers.some(b => b.group === 'dns'));
});
