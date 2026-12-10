'use strict';

const { isIP } = require('node:net');
const { APPS, appOptions } = require('../services/cloud/apps');
const { recordInput, propagation } = require('../services/cloud/dns');

const appActions = new Set(['apps','app','appslog','aj','ar']);
const dnsActions = new Set(['cfzone','cfquick','cfvps','cfm']);
const toolSteps = new Set(['app-contact','app-ssh','app-pass','cf-zone','cf-token','cf-input']);
const sensitiveSteps = new Set(['token','gateway-token','cf-token','app-pass']);
const tags = { queued: 'Dalam antrean', running: 'Sedang diproses', ready: 'Terverifikasi', rejected: 'Pemeriksaan gagal', review: 'Perlu pemeriksaan', released: 'Riwayat ditutup' };
const stages = { queued: 'Menunggu giliran', target: 'Periksa VPS aktif dan IPv4', preflight: 'Periksa SSH, OS, perangkat lunak, dan kapasitas',
  dns: 'Periksa DNS domain', install: 'Pasang aplikasi dan periksa layanan', verified: 'Pemeriksaan pemasangan selesai',
  interrupted: 'Bot tidak menerima status akhir', manual_check: 'Pemeriksaan dilakukan di konsol VPS', queue: 'Antrean tidak tersedia' };

function createToolUI({ cb, view, menu, own, set, confirm, prompt, date, tokenHelp }) {
  const appAccess = (cloud, user, id, needStaff) => {
    const row = cloud.commerce.myOrder(user, id);
    if (row.config.staffProvision) needStaff();
    return row;
  };
  async function status(ctx, cloud, orderId, job) {
    const { state, stage, app, result } = job;
    return view(ctx, APPS[app].icon + ' ' + APPS[app].name, [
      tags[state], stages[stage], ...(result ? [result] : []), 'Diperbarui: ' + date(job.updated_at),
      ...(state === 'review' ? ['Periksa VPS lewat konsol provider. Instalasi bisa saja masih berjalan atau baru selesai sebagian.'] : []),
      ...(state === 'rejected' ? ['Belum ada pemasangan. Periksa syarat paket, akses SSH, dan DNS jika digunakan.'] : []),
      ...(state === 'ready' && ['rdp','ptero'].includes(app) ? ['Sandi awal dikirim sekali lewat pesan pribadi. Jika tidak tiba, reset dari konsol VPS.'] : []),
    ], [
      ...(state === 'review' ? [[cb('Saya sudah periksa VPS', 'ar:' + job.id)]] : []),
      [cb('Muat ulang', 'aj:' + job.id), cb('Riwayat instalasi', 'appslog:' + orderId)],
      [cb('← VPS Saya', 'vps:' + orderId)],
    ], { compact: true });
  }
  function sshPrompt(ctx, data) {
    set(ctx, { ...data, step: 'app-ssh', returnTo: 'app:' + data.id + ':' + data.app });
    return prompt(ctx, 'Verifikasi koneksi SSH', [
      'Dari konsol VPS di provider, jalankan:',
      'ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub -E sha256',
      'Ketik username dan fingerprint pada satu baris: root SHA256:…',
      'Port 22; gunakan akun root atau akun dengan sudo tanpa sandi. Bot tidak menerima alamat server dari chat.',
    ]);
  }
  async function apps(ctx, cloud, { action, arg, id, needStaff }) {
    const user = own(ctx);
    const orderId = action === 'aj' || action === 'ar' ? cloud.apps.orderForJob(user, arg) : arg;
    const order = appAccess(cloud, user, orderId, needStaff);
    if (action === 'apps') {
      if (order.config.product === 'rdp') throw new Error('Aplikasi tambahan hanya tersedia untuk VPS dengan SSH administrator.');
      await cloud.apps.target(user, orderId);
      return view(ctx, '🧰 Aplikasi untuk VPS', ['Pemasangan opsional. Pilih aplikasi untuk melihat syarat atau kembali ke VPS.'],
        [...Object.entries(APPS).map(([key, a]) => [cb(a.icon + ' ' + a.name, 'app:' + arg + ':' + key)]),
          [cb('📋 Riwayat instalasi', 'appslog:' + arg)], [cb('Lewati · kembali ke VPS', 'vps:' + arg)]], { compact: true });
    }
    if (action === 'appslog') {
      const jobs = cloud.apps.history(user, orderId);
      return menu(ctx, '📋 Riwayat pemasangan', [jobs.length ? 'Pilih aplikasi untuk melihat status.' : 'Belum ada instalasi.'], jobs,
        j => APPS[j.app].name + ' · ' + tags[j.state], (c, j) => status(c, cloud, orderId, j), 'apps:' + orderId);
    }
    if (action === 'aj') return status(ctx, cloud, orderId, cloud.apps.details(user, orderId, arg));
    if (action === 'ar') return confirm(ctx, 'Tutup pemeriksaan instalasi?', [
      'Lanjutkan setelah memastikan proses di VPS berhenti dan mengetahui hasilnya. Perubahan pada VPS tidak dibatalkan.',
    ], c => {
      cloud.apps.release(user, orderId, arg);
      return status(c, cloud, orderId, cloud.apps.details(user, orderId, arg));
    }, 'aj:' + arg, Boolean(order.config.staffProvision));
    if (!Object.hasOwn(APPS, id)) throw new Error('Aplikasi tidak dikenal.');
    const spec = APPS[id];
    const target = await cloud.apps.target(user, orderId, id);
    const data = { id: orderId, app: id, target, staff: Boolean(order.config.staffProvision) };
    return confirm(ctx, spec.icon + ' ' + spec.name, [
      'VPS: ' + target.publicIp, spec.requirements,
      'Pemasangan mengubah VPS. Buat cadangan melalui provider sebelum melanjutkan.',
    ], c => {
      if (!spec.domain) return sshPrompt(c, data);
      set(c, { ...data, step: 'app-contact', returnTo: 'app:' + orderId + ':' + id });
      return prompt(c, 'Domain aplikasi', spec.email ? [
        'Ketik domain dan email admin pada satu baris.',
        'Contoh: panel.domain-anda.com admin@domain-anda.com',
      ] : ['Ketik hostname WHM yang sudah disetel pada VPS. Contoh: whm.domain-anda.com']);
    }, 'apps:' + orderId, data.staff);
  }

  function dnsModes(ctx, state) {
    const s = set(ctx, { ...state, step: 'cf-mode' });
    const types = state.vm ? [isIP(state.vm.publicIp) === 6 ? 'AAAA' : 'A'] : ['A','AAAA','CNAME'];
    return view(ctx, '➕ Buat subdomain Cloudflare', [
      state.zone.name, state.vm ? 'IP dari VPS: ' + state.vm.publicIp : 'Pilih jenis dan pengaturan record.',
      'DNS only untuk SSH, RDP, dan validasi sertifikat. Proxy untuk situs web.',
    ], [...types.map(type => [
      cb(type + ' · TTL 300', `cfm:${s.nonce}:${type}0`), cb(type + ' · TTL Auto', `cfm:${s.nonce}:${type}1`),
      cb(type + ' · Proxy', `cfm:${s.nonce}:${type}2`),
    ]), [cb('← Akun DNS', 'cfquick:' + state.account.id)]], { compact: true });
  }

  async function dns(ctx, cloud, { action, arg, id, s, needStaff }) {
    const user = own(ctx);
    if (action === 'cfzone') {
      set(ctx, { step: 'cf-zone', returnTo: 'dns' });
      return prompt(ctx, 'Hubungkan Cloudflare', [
        'Di Cloudflare, buka Overview domain dan salin Zone ID (32 karakter).',
        'Siapkan API token khusus zona tersebut dengan Zone:Read dan DNS:Edit. Kirim Zone ID dulu.',
      ]);
    }
    if (action === 'cfm') {
      if (s?.step !== 'cf-mode' || s.nonce !== arg || !/^(A|AAAA|CNAME)[012]$/.test(id)) throw new Error('Menu kedaluwarsa. Buka kembali.');
      if (s.staff) needStaff();
      const type = id.slice(0, -1);
      if (s.vm && isIP(s.vm.publicIp) !== (type === 'A' ? 4 : type === 'AAAA' ? 6 : 0)) throw new Error('Jenis record tidak cocok dengan VPS.');
      set(ctx, { ...s, step: 'cf-input', type, ttl: id.endsWith('0') ? 300 : 1, proxied: id.endsWith('2'),
        returnTo: c => dnsModes(c, s) });
      return prompt(ctx, 'Nama subdomain · ' + type, s.vm ? [
        'Ketik nama saja, misalnya app. Ketik @ untuk domain utama.',
      ] : ['Ketik nama dan target dipisahkan spasi. Gunakan @ untuk domain utama.',
        type === 'A' ? 'Contoh: app 192.0.2.10' : type === 'AAAA' ? 'Contoh: app 2001:db8::10' : 'Contoh: app target.domain-anda.com']);
    }
    let vm;
    let staff = false;
    if (action === 'cfvps') {
      const order = appAccess(cloud, user, arg, needStaff);
      staff = Boolean(order.config.staffProvision);
      vm = await cloud.commerce.instanceAction(user, arg, 'details');
      if (vm.status !== 'ACTIVE' || !isIP(vm.publicIp)) throw new Error('VPS belum aktif atau tidak punya IP publik.');
    }
    const selectAccount = async (c, account) => {
      const zones = await cloud.dns.zones(user, account.id);
      const choose = (cc, zone) => dnsModes(cc, { account, zone, vm, orderId: vm && arg, staff });
      if (zones.length === 1) return choose(c, zones[0]);
      return menu(c, 'Pilih zona Cloudflare', [account.name], zones, z => z.name, choose, 'dns', staff);
    };
    const accounts = cloud.accounts.all(user).filter(a => a.enabled && a.provider === 'cloudflare');
    if (action === 'cfquick' && arg) {
      const selected = accounts.find(a => a.id === arg);
      if (!selected) throw new Error('Akun Cloudflare tidak tersedia.');
      return selectAccount(ctx, selected);
    }
    return menu(ctx, 'Buat subdomain Cloudflare', [accounts.length ? 'Pilih akun Cloudflare Anda.' : 'Hubungkan Cloudflare memakai Zone ID dan token API.'], accounts,
      a => a.name, selectAccount, vm ? 'vps:' + arg : 'dns', staff, [[cb('Hubungkan dengan Zone ID', 'cfzone')]]);
  }

  async function text(ctx, cloud, s, value, remove) {
    const user = own(ctx);
    if (s.step === 'cf-zone') {
      if (!/^[a-f0-9]{32}$/i.test(value)) throw new Error('Zone ID Cloudflare harus berisi 32 karakter heksadesimal.');
      set(ctx, { step: 'cf-token', zoneId: value.toLowerCase(), returnTo: 'cfzone' });
      return prompt(ctx, '🔐 Token Cloudflare', [tokenHelp, 'Token hanya akan ditautkan ke zona ini.']);
    }
    if (s.step === 'cf-token') {
      if (ctx.state?.cloudTokenDeleteFailed) await ctx.reply('Hapus pesan token yang baru dikirim untuk kedua pihak.');
      if (!/^[\x21-\x7e]{8,512}$/.test(value)) throw new Error('Token API tidak valid.');
      const d = await cloud.accounts.validateDraft({ owner: user, actor: user, provider: 'cloudflare', token: value, zoneId: s.zoneId });
      return confirm(ctx, '🌐 Zona Cloudflare ditemukan', [
        d.info.zone.name, 'Zone ID: ' + d.info.zone.id, 'Token: ••••••••',
      ], c => {
        cloud.accounts.save(user, 'cloudflare', ('Cloudflare · ' + d.info.zone.name).replace('·', '-').slice(0, 48), d.sealed, d.info, d.id, user, d.original);
        return view(c, '✅ Cloudflare terhubung', [d.info.zone.name, 'Token disimpan terenkripsi. Coba buat record untuk memastikan izin DNS:Edit.'],
          [[cb('Buat subdomain', 'cfquick:' + d.id)], [cb('Kelola akun', 'acc:u:' + d.id)]], { compact: true });
      }, 'cfzone');
    }
    if (s.step === 'cf-input') {
      const fields = value.split(/\s+/);
      if (fields.length !== (s.vm ? 1 : 2)) throw new Error('Nama atau target belum sesuai format.');
      const input = { name: fields[0], content: s.vm?.publicIp || fields[1], type: s.type, ttl: s.ttl, proxied: s.proxied };
      const body = recordInput('cloudflare', s.zone.name, input);
      return confirm(ctx, 'Pratinjau subdomain', [
        `${body.type} · ${body.name}`, 'Target: ' + body.content,
        `TTL: ${body.ttl === 1 ? 'Otomatis' : body.ttl + ' detik'} · ${body.proxied ? 'Proxy Cloudflare' : 'DNS only'}`,
      ], async c => {
        if (s.vm) {
          const v = await cloud.commerce.instanceAction(user, s.orderId, 'details');
          if (v.id !== s.vm.id || v.publicIp !== s.vm.publicIp || v.status !== 'ACTIVE') throw new Error('VPS berubah. Buka kembali wizard DNS.');
        }
        const result = await cloud.dns.createOnce(user, user, s.account.id, s.zone.id, input);
        return view(c, result.unchanged ? 'ℹ️ Record sudah ada' : '✅ Cloudflare menerima record', [
          body.name, await propagation(body.name, body.type, body.content, body.proxied),
        ], [[cb('Buat subdomain lain', 'cfquick:' + s.account.id), cb('Kelola zona', 'zones:u:' + s.account.id)],
          ...(s.orderId ? [[cb('← VPS Saya', 'vps:' + s.orderId)]] : [])], { compact: true });
      }, c => dnsModes(c, s), s.staff);
    }
    if (s.step === 'app-contact') {
      const fields = value.split(/\s+/);
      if (fields.length !== (APPS[s.app].email ? 2 : 1)) throw new Error('Aplikasi: masukkan domain dan email jika diminta.');
      appOptions(s.app, { domain: fields[0], email: fields[1], username: 'root', pin: 'SHA256:' + 'A'.repeat(43) });
      return sshPrompt(ctx, { ...s, domain: fields[0], email: fields[1] });
    }
    if (s.step === 'app-ssh') {
      const fields = value.split(/\s+/);
      if (fields.length !== 2) throw new Error('Aplikasi: kirim username dan fingerprint SSH.');
      const options = appOptions(s.app, { ...s, username: fields[0], pin: fields[1] });
      return confirm(ctx, 'Mulai pemasangan ' + APPS[s.app].name + '?', [
        'Tujuan: ' + s.target.publicIp, ...(options.domain ? ['Domain: ' + options.domain] : []),
        'Sesudah konfirmasi, bot meminta sandi SSH dan langsung mengantrekan pemasangan.',
      ], c => {
        set(c, { ...s, ...options, step: 'app-pass', returnTo: 'apps:' + s.id });
        return prompt(c, '🔐 Sandi SSH sementara', [
          'Kirim sandi SSH. Bot mencoba menghapus pesan dan menyimpan sandi hanya di memori selama diperlukan.',
          'Gunakan sandi sementara; ganti kembali dari konsol setelah selesai. Ketik /cancel untuk membatalkan.',
        ]);
      }, 'app:' + s.id + ':' + s.app, s.staff);
    }
    if (s.step === 'app-pass') {
      if (ctx.state?.cloudTokenDeleteFailed) await ctx.reply('Hapus pesan sandi SSH yang baru dikirim untuk kedua pihak.');
      const telegram = ctx.telegram;
      const app = APPS[s.app];
      const row = await cloud.apps.start(user, s.id, s.app, s, value, (job, access) => telegram.sendMessage(user, [
        `${app.icon} ${app.name} · ${tags[job.state]}`,
        access || 'Buka riwayat instalasi untuk melihat hasil.',
      ].join('\n'), {
        protect_content: true,
        reply_markup: { inline_keyboard: [[cb('Buka status', 'aj:' + job.id)]] },
      }));
      remove();
      return status(ctx, cloud, s.id, row);
    }
  }

  return { apps, dns, text };
}

module.exports = { createToolUI, appActions, dnsActions, toolSteps, sensitiveSteps };
