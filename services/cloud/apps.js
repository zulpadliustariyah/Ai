'use strict';

const { randomBytes } = require('node:crypto');
const { Resolver } = require('node:dns/promises');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { locksApp } = require('./storage');
const { publicIPv4 } = require('./rdp');
const { shq } = require('../ucinstaller/shell');
const ssh = require('../ucinstaller/sshManager');
const panel = require('../ucinstaller/panelInstaller');
const worker = require('../ucinstaller/installationWorker');

const APPS = {
  ptero: { name: 'Panel Pterodactyl', icon: '🎮', domain: true, email: true,
    requirements: 'Ubuntu 22.04/24.04. Domain DNS only diarahkan ke IPv4 VPS; butuh port 80/443. Instal Panel; Wings dipasang terpisah.' },
  cpanel: { name: 'cPanel & WHM', icon: '🌐', domain: true,
    requirements: 'AlmaLinux 9 x86_64 baru, RAM 4 GB, ruang bebas 40 GB, hostname publik dan lisensi cPanel sendiri.' },
  hermes: { name: 'Hermes Agent', icon: '🤖',
    requirements: 'Ubuntu 24.04/Debian 12, RAM 2 GB, ruang bebas 5 GB. Konfigurasi model dilakukan sendiri lewat SSH.' },
  rdp: { name: 'Desktop Linux (Xfce/RDP)', icon: '🖥',
    requirements: 'Ubuntu 24.04/Debian 12, RAM 4 GB, ruang bebas 10 GB. Akses melalui terowongan SSH.' },
};
const scripts = Object.fromEntries(['cpanel', 'hermes', 'rdp'].map(app =>
  [app, readFileSync(path.join(__dirname, 'app-installers', app + '.sh'), 'utf8')]));
const randomPassword = () => randomBytes(21).toString('base64url') + 'A1!';
const stale = 6 * 60 * 60_000;
const queueTTL = 10 * 60_000;

function appOptions(app, { domain = '', email = '', username = '', pin = '' }) {
  if (!Object.hasOwn(APPS, app)) throw new Error('Aplikasi tidak dikenal.');
  const rule = APPS[app];
  domain = domain.trim().toLowerCase().replace(/\.$/, '');
  if (rule.domain && (!/^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain) ||
    /\.(?:local|localhost|internal|test|invalid|example|onion)$/.test(domain))) {
    throw new Error('Aplikasi: masukkan nama domain publik yang valid.');
  }
  if (rule.email && !/^[a-z0-9._%+-]{1,64}@[a-z0-9.-]{3,189}\.[a-z]{2,24}$/i.test(email)) {
    throw new Error('Aplikasi: masukkan email admin yang valid.');
  }
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(username) || !/^SHA256:[a-zA-Z0-9+/]{43}$/.test(pin)) {
    throw new Error('Aplikasi: periksa username SSH dan fingerprint Ed25519.');
  }
  return { username, pin, ...(rule.domain && { domain }), ...(rule.email && { email }) };
}

async function matchesDns(domain, ip) {
  const resolver = new Resolver({ timeout: 3000, tries: 1 });
  try {
    const ips = await resolver.resolve4(domain);
    return ips.length === 1 && ips[0] === ip;
  } catch { return false; }
}

function createApps({ store, commerce, audit, now = Date.now, queue = worker,
  connect = ssh.connect, ptero = panel, resolve = matchesDns }) {
  const liveJobs = new Set();
  const get = id => store.get('SELECT * FROM cloud_app_jobs WHERE id=?', id);
  const update = (id, state, stage, result = null) =>
    store.run('UPDATE cloud_app_jobs SET state=?,stage=?,result=?,updated_at=? WHERE id=?', state, stage, result, now(), id);
  const withAudit = (id, actor, state, stage, result) => store.tx(() => {
    update(id, state, stage, result);
    audit(actor, 'cloud.apps.' + state, id, stage);
  });
  function history(customer, orderId) {
    commerce.myOrder(customer, orderId);
    store.run(`UPDATE cloud_app_jobs SET state='review',stage='interrupted',updated_at=? WHERE order_id=?
      AND state IN ('queued','running') AND updated_at<?`, now(), orderId, now() - stale);
    return store.all('SELECT * FROM cloud_app_jobs WHERE order_id=? ORDER BY created_at DESC LIMIT 30', orderId);
  }
  function details(customer, orderId, id) {
    history(customer, orderId);
    const row = get(id);
    if (row?.order_id !== orderId) throw new Error('Aplikasi: riwayat instalasi tidak ditemukan.');
    return row;
  }
  async function target(customer, id, app) {
    const row = commerce.myOrder(customer, id);
    const link = store.get('SELECT provider_id FROM cloud_instances WHERE order_id=?', id);
    if (!link || row.state !== 'active' || (row.paid_at == null && !row.config.staffProvision)) {
      throw new Error('VPS harus aktif sebelum memasang aplikasi.');
    }
    if (row.config.product === 'rdp') throw new Error('Aplikasi tambahan hanya tersedia untuk VPS dengan akses SSH administrator. Paket RDP memakai akses terbatas.');
    const vm = await commerce.instanceAction(customer, id, 'details');
    if (vm.id !== link.provider_id || vm.status !== 'ACTIVE' || !publicIPv4(vm.publicIp)) {
      throw new Error('VPS belum aktif atau belum memiliki IPv4 publik.');
    }
    if (app && store.get(`SELECT 1 FROM cloud_app_jobs WHERE order_id=? AND provider_id=?
      AND app=? AND state='ready'`, id, vm.id, app)) throw new Error('Aplikasi ini sudah selesai dipasang pada VPS.');
    return vm;
  }
  function release(customer, orderId, id) {
    const row = details(customer, orderId, id);
    if (row.state !== 'review' || liveJobs.has(id)) throw new Error('Aplikasi masih diproses atau sudah ditutup.');
    if (row.stage === 'interrupted' && now() - row.updated_at < 60_000) throw new Error('Aplikasi: tunggu satu menit untuk menutup status yang baru dipulihkan.');
    withAudit(id, customer, 'released', 'manual_check');
  }
  async function start(customer, orderId, app, input, password, notify = async () => {}) {
    const opts = appOptions(app, input);
    if (typeof password !== 'string' || !/^[^\x00-\x1f\x7f]{1,256}$/.test(password)) throw new Error('Aplikasi: sandi SSH tidak valid.');
    if (detailsOrLock(customer, orderId)) throw new Error('Aplikasi sebelumnya masih berjalan atau perlu diperiksa.');
    // Network rechecks happen in the worker, after the UI can show progress.
    const vm = input.target;
    const link = store.get('SELECT provider_id FROM cloud_instances WHERE order_id=?', orderId);
    if (!link || vm?.id !== link.provider_id || !publicIPv4(vm.publicIp)) throw new Error('VPS berubah. Buka kembali menu aplikasi.');
    const config = { userId: customer, chatId: customer, type: 'cloud-app', kind: 'heavy', vpsKey: vm.publicIp + ':22', label: APPS[app].name };
    if (queue.canStart(config)) throw new Error('Aplikasi: VPS atau akun ini sedang menjalankan instalasi lain.');
    const job = new queue.Job(config);
    job.cancellable = false;
    const id = randomBytes(12).toString('hex');
    store.tx(() => {
      const order = commerce.myOrder(customer, orderId);
      if (order.state !== 'active' || (order.paid_at == null && !order.config.staffProvision) || order.config.product === 'rdp') {
        throw new Error('VPS tidak memenuhi syarat instalasi aplikasi.');
      }
      if (locksApp(store, orderId) || store.get(`SELECT 1 FROM warranty_claims WHERE order_id=?
        AND state IN ('approved','replacing','uncertain')`, orderId)) throw new Error('VPS sedang diproses.');
      if (store.get(`SELECT count(*) AS count FROM cloud_app_jobs j JOIN orders o ON j.order_id=o.id
        WHERE o.customer=? AND j.created_at>?`, customer, now() - queueTTL).count >= 3) {
        throw new Error('Aplikasi: batas percobaan tercapai. Coba lagi dalam 10 menit.');
      }
      store.run('INSERT INTO cloud_app_jobs VALUES (?,?,?,?,?,?,?,?,NULL)', id, orderId, vm.id, app, 'queued', 'queued', now(), now());
      audit(customer, 'cloud.apps.queued', id, app);
    });
    liveJobs.add(id);
    const args = { ip: vm.publicIp, sshPort: 22, sshUser: opts.username, auth: 'password',
      sshSecret: password, hostFingerprint: opts.pin, ...opts };
    password = undefined;
    const expiration = setTimeout(() => { delete args.sshSecret; }, queueTTL);
    expiration.unref?.();
    try {
      queue.submit(job, async active => {
        let stage = 'target';
        let remote;
        let payload;
        try {
          clearTimeout(expiration);
          if (!args.sshSecret) throw new Error();
          update(id, 'running', stage);
          const latest = await target(customer, orderId, app);
          if (latest.id !== vm.id || latest.publicIp !== vm.publicIp) throw new Error();
          stage = 'dns';
          update(id, 'running', stage);
          if (opts.domain && !await resolve(opts.domain, vm.publicIp)) throw new Error();
          stage = 'preflight';
          update(id, 'running', stage);
          let result;
          if (app === 'ptero') {
            Object.assign(args, { ssl: true, timezone: 'UTC', adminUser: 'apxowner', adminPassword: randomPassword(),
              adminName: { first: 'APXID', last: 'Owner' } });
            if ((await ptero.preflight(args)).blockers.length) throw new Error();
            stage = 'install';
            update(id, 'running', stage);
            const installed = await ptero.install(args, active, states => {
              const point = states.find(s => s.status === 'run');
              if (point) update(id, 'running', 'install', point.title);
            });
            if (installed.result.status !== 'success') throw new Error();
            result = 'https://' + opts.domain;
            payload = `${result}\nAdmin: ${args.adminUser}\nSandi: ${args.adminPassword}`;
          } else {
            remote = await connect({ host: vm.publicIp, port: 22, username: opts.username,
              password: args.sshSecret, hostFingerprint: opts.pin });
            delete args.sshSecret;
            const script = mode => `set -- ${shq(mode)} ${shq(opts.domain || '')};\n${scripts[app]}`;
            if ((await remote.run(script('check'), { timeoutMs: 20_000 })).code !== 0) throw new Error();
            stage = 'install';
            update(id, 'running', stage);
            const secret = app === 'rdp' ? randomPassword() : null;
            if ((await remote.run(script('install'), { timeoutMs: 110 * 60_000,
              ...(secret && { stdin: secret + '\n' }) })).code !== 0) throw new Error();
            if (app === 'rdp') {
              result = 'Desktop Xfce · Xorg · 127.0.0.1:13389';
              payload = `Terowongan SSH:\nssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13389:127.0.0.1:3389 ${opts.username}@${vm.publicIp}\nCocokkan fingerprint ${opts.pin}.\nBuka 127.0.0.1:13389 (Xorg).\nUser: apxrdp\nSandi: ${secret}`;
            } else if (app === 'hermes') {
              result = 'Lewat SSH administrator: sudo -u apx-hermes -H /home/apx-hermes/.local/bin/hermes setup';
            } else result = `https://${opts.domain}:2087 · periksa sertifikat WHM dan aktifkan lisensi Anda`;
          }
          withAudit(id, customer, 'ready', 'verified', result);
        } catch {
          withAudit(id, customer, stage === 'install' ? 'review' : 'rejected', stage);
        } finally {
          delete args.sshSecret;
          delete args.adminPassword;
          remote?.close();
          liveJobs.delete(id);
        }
        try { await notify(get(id), payload); } catch { /* do not log remote or Telegram output */ }
      });
    } catch {
      clearTimeout(expiration);
      delete args.sshSecret;
      liveJobs.delete(id);
      withAudit(id, customer, 'rejected', 'queue');
    }
    return get(id);
  }
  function detailsOrLock(customer, id) {
    history(customer, id);
    return locksApp(store, id);
  }
  function orderForJob(customer, id) {
    const row = store.get(`SELECT j.order_id FROM cloud_app_jobs j JOIN orders o ON j.order_id=o.id
      WHERE j.id=? AND o.customer=?`, id, customer);
    if (!row) throw new Error('Aplikasi: riwayat instalasi tidak ditemukan.');
    return row.order_id;
  }
  return { target, history, details, start, release, orderForJob };
}

module.exports = { APPS, appOptions, createApps };
