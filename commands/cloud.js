'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const legacy = require('../services/database');
const { system } = require('../services/cloud');
const { CloudSetupError } = require('../services/cloud/setup');
const { providers, ProviderError } = require('../services/cloud/providers');
const { TIERS, DURATIONS } = require('../services/cloud/commerce');
const { TYPES, recordInput, propagation } = require('../services/cloud/dns');
const { matchOffers, offerKey } = require('../services/cloud/experience');
const { createCareUI, careActions, ticketSteps } = require('./cloud-care');
const { productName, buyerKey, publicIPv4, supportsDesktop } = require('../services/cloud/rdp');
const { progressSender } = require('../services/desktopProgress');

const cb = (label, action) => ({ text: String(label).slice(0, 64), callback_data: `ec:${action}` });
const money = v => `Rp${Number(v).toLocaleString('id-ID')}`;
const date = v => new Date(v).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB';
const divider = '━━━━━━━━━━━━━━━━━━';
const cards = ['subslow', 'medium', 'ultra', 'panel', 'services', 'dns', 'rdp'];
const back = [cb('☁️ Cloud Store', 'home'), { text: '🏠 Home', callback_data: 'menu_home' }];
const adminSettings = { text: '← Settings Admin', callback_data: 'adm_settings' };
const descriptions = {
  invoice_creating: 'Sedang membuat invoice', invoice_unknown: 'Invoice belum terverifikasi; hubungi support.',
  pending: 'Menunggu pembayaran', paid: 'Pembayaran terverifikasi', expired: 'Invoice kedaluwarsa / dibatalkan',
  staff_approved: 'Provisioning admin disetujui',
  stock_review: 'Stok berubah. Dana tetap dicatat; hubungi support untuk opsi atau refund.',
  payment_review: 'Pembayaran perlu diperiksa admin', provisioning: 'Sedang membuat VPS', uncertain: 'Status VPS perlu diperiksa admin',
  refunded: 'Refund yang telah diselesaikan dicatat oleh admin',
  active: 'VPS tercatat', deleting: 'Sedang menghapus VPS', deleted: 'VPS dihapus', delete_review: 'Penghapusan perlu diperiksa admin',
};
const protectedView = async (ctx, text) => ctx.reply(text, { protect_content: true });
const orderFilters = { all: 'Semua', awaiting: 'Menunggu pembayaran', paid: 'Sudah dibayar', attention: 'Perlu tindakan', finished: 'Selesai / ditutup' };
const sorts = { price: 'Termurah', ram: 'RAM terbesar', cpu: 'CPU terbanyak' };

function createUI({ getSystem = system, db = legacy, now = Date.now } = {}) {
  const sessions = new Map();
  const busy = new Set();
  const getSession = user => {
    const s = sessions.get(user);
    if (s?.until > now()) return s;
    sessions.delete(user);
  };
  function set(ctx, data) {
    for (const [id, value] of sessions) if (value.until <= now()) sessions.delete(id);
    const s = { ...data, nonce: randomUUID().slice(0, 12), until: now() + 10 * 60_000 };
    sessions.set(ctx.from.id, s);
    return s;
  }
  async function view(ctx, title, lines, rows = [], options = {}) {
    const text = [title, divider, ...lines].join('\n');
    const opts = { ...options, reply_markup: { inline_keyboard: [...rows, back] } };
    if (ctx.callbackQuery?.message?.text && !options.protect_content) {
      try { return await ctx.editMessageText(text, opts); }
      catch (err) {
        if (err?.description?.includes('message is not modified')) return;
      }
    }
    return ctx.reply(text, opts);
  }
  async function card(ctx, cloud, key, title, lines, rows) {
    const opts = { caption: [title, divider, ...lines].join('\n'), reply_markup: { inline_keyboard: [...rows, back] } };
    const local = { source: path.join(__dirname, '..', 'assets', 'cloud', key + '.png') };
    try { return await ctx.replyWithPhoto(cloud?.photo?.(key) || local, opts); }
    catch { return view(ctx, title, lines, rows); }
  }
  const own = ctx => ctx.from.id;
  const isStaff = ctx => db.isAdmin(own(ctx));
  const isOwner = ctx => db.isOwner?.(own(ctx));
  const tokenHelp = 'Kirim token di chat pribadi ini. Bot akan mencoba menghapus pesannya segera. Jika masih terlihat, hapus untuk kedua pihak. Jika terkirim di grup atau chat lain, cabut dan buat token pengganti.';
  const prompt = (ctx, title, lines) => view(ctx, title, lines, [[cb('Batalkan', getSession(own(ctx))?.staff ? 'admin' : 'cancel')]]);
  function menu(ctx, title, intro, items, format, pick, returnTo, staff = false, extra = []) {
    const s = set(ctx, { step: 'picker', items, title, intro, format, pick, returnTo, staff, extra });
    return page(ctx, s, 0);
  }
  function page(ctx, s, p) {
    const pages = Math.max(1, Math.ceil(s.items.length / 6));
    if (!Number.isInteger(p) || p < 0 || p >= pages) return;
    const rows = s.items.slice(p * 6, p * 6 + 6).map((v, i) => [cb(s.format(v), `pick:${s.nonce}:${p * 6 + i}`)]);
    const nav = [];
    if (p) nav.push(cb('←', `page:${s.nonce}:${p - 1}`));
    if (p + 1 < pages) nav.push(cb('→', `page:${s.nonce}:${p + 1}`));
    if (nav.length) rows.push(nav);
    rows.push(...s.extra);
    if (s.returnTo) rows.push([cb('Kembali', s.returnTo)]);
    return view(ctx, s.title, [...s.intro, `Halaman ${p + 1}/${pages}`], rows);
  }
  function confirm(ctx, title, lines, fn, cancel, staff = false) {
    const s = set(ctx, { step: 'confirm', fn, staff });
    return view(ctx, title, lines, [[cb('✅ Konfirmasi', 'yes:' + s.nonce), cb('Batal', cancel)]]);
  }
  const careUI = createCareUI({ cb, view, menu, own, set, confirm, prompt, date, now });

  async function accountScreen(ctx, cloud, scope, id) {
    const account = cloud.accounts.get(scope, id);
    if (!account) return view(ctx, 'API & CLOUD MANAGEMENT', ['Akun tidak ditemukan.']);
    const tag = scope === 0 ? 's' : 'u';
    const fields = Object.entries(JSON.parse(account.info)).map(([k, v]) => `${k}: ${String(v).slice(0, 100)}`);
    const rows = [[cb('Uji koneksi', `health:${tag}:${id}`), cb('Ganti token', `rotate:${tag}:${id}`)],
      [cb('Ubah nama', `rename:${tag}:${id}`), cb(account.enabled ? 'Nonaktifkan' : 'Aktifkan', `toggle:${tag}:${id}`)],
      [cb('Hapus akun', `delete:${tag}:${id}`)]];
    if (['cloudflare', 'civo'].includes(account.provider)) rows.push([cb('Zona DNS', `zones:${tag}:${id}`)]);
    if (scope === 0 && account.provider === 'civo') rows.push([cb('Inventaris', 'inventory:' + id), cb('Daftar VPS', 'instances:' + id)]);
    rows.push([cb('← Daftar akun', 'accounts:' + tag)]);
    return view(ctx, providers[account.provider].label, [
      account.name, `ID: ${id}`, 'Token: ••••••••', `Status: ${account.enabled ? account.health : 'nonaktif'}`,
      `Pemeriksaan: ${date(account.checked_at)}`, ...fields,
    ], rows);
  }

  async function orderScreen(ctx, cloud, id) {
    const row = cloud.commerce.myOrder(own(ctx), id);
    const p = cloud.commerce.payment(id);
    const c = row.config;
    if (c.staffProvision && !await isStaff(ctx)) throw new Error('Akses khusus admin.');
    const w = cloud.commerce.warranty(id);
    const rows = [];
    if (row.state === 'pending') rows.push([cb('Periksa QRIS', 'pay:' + id), cb('Tampilkan QR', 'qr:' + id)]);
    if (['paid', 'staff_approved', 'stock_review'].includes(row.state)) rows.push([cb('Konfirmasi provisioning', 'provision:' + id)]);
    if (row.state === 'stock_review' && !c.staffProvision) rows.push([cb('Lihat alternatif', 'alternatives:' + id)]);
    if (row.state === 'active') rows.push(c.product === 'rdp' ?
      [cb('🖥 Akses Desktop RDP', 'rdpaccess:' + id), cb('Kelola VPS', 'vps:' + id)] : [cb('Kelola VPS', 'vps:' + id)]);
    if (w) rows.push([cb('Garansi & klaim', 'warranty:' + id)]);
    rows.push(row.paid_at ? [cb('🧾 Unduh struk', 'receipt:' + id), cb('📍 Lacak pesanan', 'timeline:' + id)] :
      [cb('📍 Lacak pesanan', 'timeline:' + id)]);
    const nickname = cloud.care?.aliases(own(ctx))[id];
    const rdpState = c.product === 'rdp' && row.state === 'active' ? cloud.rdp.status(own(ctx), id)?.state : null;
    return view(ctx, '📦 Pesanan ' + productName(c), [
      `#${id}`, c.staffProvision && row.state === 'stock_review' ? 'Stok berubah. Periksa akun atau konfigurasi di menu admin.' : descriptions[row.state] || row.state,
      ...(rdpState ? [rdpState === 'ready' ? 'Desktop: pemeriksaan koneksi lulus.' :
        rdpState === 'review' ? 'Desktop: perlu diperiksa admin.' : 'Desktop: menunggu instalasi dan pemeriksaan koneksi.'] : []),
      [c.tier, c.provider, c.region, c.os].filter(Boolean).join(' · '),
      `${c.cpu} vCPU · ${c.ram} MB · ${c.storage} GB` + (c.days ? ` · ${c.days} hari` : ''),
      nickname ? `${nickname} · ${c.hostname}` : c.hostname,
      c.staffProvision ? 'Rp0 di bot. Civo dapat menagih biaya server.' : `Harga: ${money(row.amount)}`,
      ...(p?.payable ? [`Total QRIS: ${money(p.payable)}`, `Invoice: ${date(p.expires_at)}`] : []),
      ...(row.paid_at ? [`Akhir periode: ${date(row.paid_at + c.days * 86_400_000)}`] : []),
    ], [...rows, [cb('🎫 Bantuan pesanan', 'tkcreate:' + id), cb('Layanan Saya', 'orders')]]);
  }

  function selectOffer(ctx, selection) {
    if (selection.product === 'rdp') {
      set(ctx, { step: 'rdp-key', selection, staff: Boolean(selection.staffProvision), orderId: randomUUID() });
      return prompt(ctx, '🔑 Public key untuk RDP Linux', [
        'Buat kunci di komputer Anda: ssh-keygen -t ed25519',
        'Kirim isi file .pub (satu baris yang diawali ssh-ed25519). Simpan private key di perangkat Anda.',
        'Kunci ini digunakan untuk membuka terowongan RDP.',
      ]);
    }
    set(ctx, { step: 'hostname', selection, staff: Boolean(selection.staffProvision), orderId: randomUUID() });
    return prompt(ctx, 'Masukkan hostname', ['Gunakan huruf kecil, angka, dan tanda hubung (1–32 karakter).']);
  }

  async function staffCatalog(ctx, cloud, product) {
    const uid = own(ctx);
    const accounts = await cloud.commerce.staffCatalog(uid, product);
    if (!accounts.length) return view(ctx, 'Buat layanan admin', ['Tambahkan atau aktifkan akun Civo terlebih dahulu.'],
      [[cb('Tambah Akun API', 'add:s'), cb('Kelola Akun', 'accounts:s')]]);
    return menu(ctx, 'Pilih akun Civo', ['Rp0 di bot. Civo dapat menagih biaya server.'], accounts, a => a.name, async (c, a) => {
      const stock = await cloud.commerce.staffCatalog(uid, product, a.id);
      return menu(c, 'Pilih region', [stock.length ? a.name : 'Tidak ada region dengan stok, jaringan, dan firewall yang cocok.'],
        stock, v => v.region, (c, v) => menu(c, 'Pilih OS', [v.region], v.images, i => i.name, (c, i) => {
          const sizes = v.sizes.filter(size => !(Number.isSafeInteger(i.bytes) && i.bytes > size.disk_gb * 1e9) &&
            (product === 'vps' || supportsDesktop(i, size)));
          const networks = v.networks.filter(n => v.firewalls.some(f => f.network === n.id));
          return menu(c, 'Pilih spesifikasi', [i.name], sizes, size => `${size.name} · ${size.cpu_cores} vCPU · ${size.ram_mb} MB`,
            (c, size) => menu(c, 'Pilih jaringan', [v.region], networks, n => n.name || n.id, (c, n) =>
              menu(c, 'Pilih firewall', [n.name || n.id], v.firewalls.filter(f => f.network === n.id),
                f => f.name || f.id, (c, f) => selectOffer(c, {
                  staffProvision: true, provider: 'civo', product, accountId: a.id, accountName: a.name, region: v.region,
                  image: i.id, os: i.name, size: size.name, cpu: size.cpu_cores, ram: size.ram_mb, storage: size.disk_gb,
                  network: n.id, firewall: f.id, networkName: n.name || n.id, firewallName: f.name || f.id,
                }), 'staffcat:' + product, true), 'staffcat:' + product, true), 'staffcat:' + product, true);
        }, 'staffcat:' + product, true), 'staffcat:' + product, true);
    }, 'staffcloud', true);
  }

  async function launch(ctx, cloud, row) {
    const uid = own(ctx);
    const id = row.id;
    const update = row.config.product === 'rdp' && ['paid','staff_approved','stock_review'].includes(row.state) ?
      progressSender(ctx.telegram, uid, 'linux', row.config.os) : null;
    if (update) await update('provision', { reply_markup: { inline_keyboard: [[cb('Lihat status pesanan', 'order:' + id)]] } });
    const status = await cloud.commerce.provision(uid, id);
    if (update && status.state === 'active') await update('guest', {
      reply_markup: { inline_keyboard: [[cb('Lihat status desktop', 'rdpaccess:' + id)]] },
    });
    await orderScreen(ctx, cloud, id);
    try { await deliver(ctx, cloud, id); } catch { /* can be retrieved in VPS screen */ }
  }

  async function salesScreen(ctx, cloud) {
    const cfg = cloud.configuration;
    const gateway = cfg.gatewayStatus();
    const row = (product, label) => [cb((cfg.wanted(product) ? 'Jeda ' : 'Aktifkan ') + label,
      'saleflag:' + product + ':' + (cfg.wanted(product) ? 'off' : 'on'))];
    return view(ctx, '💳 Penjualan Cloud', [
      `QRIS: ${gateway.ready ? 'Siap · ••••••••' : 'Perlu dikonfigurasi'}`,
      `VPS: ${cfg.canSell('vps') ? 'Aktif' : 'Nonaktif'} · RDP Linux: ${cfg.canSell('rdp') ? 'Aktif' : 'Nonaktif'}`,
      'Jeda penjualan menghentikan invoice baru. Pesanan yang sudah dibayar tetap dapat diproses.',
      ...(!gateway.ready ? ['Owner dapat menyiapkan kunci QRIS ApexID dari menu ini.'] : []),
    ], [
      ...(await isOwner(ctx) ? [[cb('🔑 ' + (gateway.source ? 'Ganti' : 'Setel') + ' Kunci QRIS', 'gatewaykey')]] : []),
      row('vps', 'VPS'), row('rdp', 'RDP Linux'), [cb('← API, Token & Cloud', 'admin')],
    ]);
  }

  function offerDetails(ctx, selection) {
    const s = set(ctx, { step: 'offer', selection });
    return view(ctx, 'Konfigurasi ' + productName(selection), [
      `${selection.provider.toUpperCase()} · ${selection.region} · ${selection.os}`,
      `${selection.cpu} vCPU · ${selection.ram} MB · ${selection.storage} GB · ${selection.days} hari`,
      `${selection.tier} · ${money(selection.amount)} sebelum biaya QRIS`,
      ...(selection.product === 'rdp' ? ['Desktop Ubuntu + Xfce melalui terowongan SSH.'] : []),
    ], [[cb('Lanjut beli', 'buyoffer:' + s.nonce), cb('♡ Simpan favorit', 'saveoffer:' + s.nonce)]]);
  }

  async function browseOffers(ctx, cloud, params, mode = 'browse') {
    const { tier, days, query = '', sort = 'price', product = 'vps' } = params;
    const prefix = product === 'rdp' ? 'rdpcatalog:' : 'catalog:';
    const found = await cloud.commerce.catalog(tier, days, false, product);
    const offers = matchOffers(found.items, query, sort);
    if (mode === 'compare') {
      const distinct = new Set();
      const top = [];
      for (const item of offers) {
        const key = JSON.stringify([item.region, item.size]);
        if (distinct.has(key)) continue;
        distinct.add(key);
        top.push(item);
        if (top.length === 3) break;
      }
      return menu(ctx, '⚖ Bandingkan VPS', [
        `${tier} · ${days} hari · ${sorts[sort]}`,
        ...(top.length ? top.map((v, i) => `${i + 1}. ${v.region} | ${v.cpu} vCPU | ${v.ram} MB | ${v.storage} GB | ${money(v.amount)}`) : ['Belum ada konfigurasi yang cocok.']),
      ], top, (v) => `Lihat ${v.region} · ${v.size}`, offerDetails, prefix + tier + ':' + days);
    }
    const s = set(ctx, {
      step: 'picker', items: offers, title: product === 'rdp' ? '🖥 Jelajahi RDP Linux' : '🖥 Jelajahi VPS',
      intro: [`${tier} · ${days} hari · ${sorts[sort]}`, query ? `Pencarian: ${query}` : '',
        found.disabled ? 'Penjualan VPS belum aktif.' : `${offers.length} konfigurasi cocok`].filter(Boolean),
      format: v => `${v.region} · ${v.os} · ${v.cpu}c/${v.ram}MB`,
      pick: offerDetails, returnTo: prefix + tier + ':' + days, params,
    });
    s.extra = [
      [cb('🔎 Cari', 'find:' + s.nonce), cb('↕ Urutkan', 'sort:' + s.nonce)],
      [cb('⚖ Bandingkan', 'compare:' + s.nonce), cb('♡ Favorit', 'favorites')],
      ...(query ? [[cb('Hapus pencarian', 'clearfind:' + s.nonce)]] : []),
    ];
    return page(ctx, s, 0);
  }

  function track(ctx, row) {
    const stages = [`✓ Pesanan dibuat · ${date(row.created_at)}`];
    if (row.paid_at) stages.push(`✓ Pembayaran terverifikasi · ${date(row.paid_at)}`);
    else if (row.state === 'pending') stages.push('○ Menunggu pembayaran QRIS');
    if (['provisioning','uncertain','active','deleting','deleted','delete_review'].includes(row.state)) stages.push('✓ Permintaan provisioning diproses');
    if (row.state === 'active') stages.push('✓ VPS tercatat. Lihat status provider di Kelola VPS.');
    stages.push('', descriptions[row.state] || row.state, `Pembaruan terakhir · ${date(row.updated_at)}`);
    return view(ctx, '📍 Lacak pesanan', stages, [[cb('Buka pesanan', 'order:' + row.id)]]);
  }

  async function deliver(ctx, cloud, id) {
    const secret = cloud.commerce.delivery(own(ctx), id);
    if (!secret) return;
    await protectedView(ctx, `🔐 Sandi awal VPS ${id}\n${secret}\nSimpan di pengelola sandi lalu ganti. Pesan ini dilindungi dari penerusan.`);
    cloud.commerce.clearDelivery(own(ctx), id);
  }

  async function records(ctx, cloud, scope, account, zone) {
    const list = await cloud.dns.records(scope, account.id, zone.id);
    return menu(ctx, '🌐 ' + zone.name, [`${account.name} · ${list.length} record`], list,
      r => `${r.type} · ${r.name}`, (c, r) => dnsRecord(c, cloud, scope, account, zone, r),
      `zones:${scope === 0 ? 's' : 'u'}:${account.id}`, scope === 0);
  }

  function inputRecord(ctx, cloud, scope, account, zone, record) {
    set(ctx, { step: 'record', staff: scope === 0, scope, account, zone, record });
    return prompt(ctx, record ? 'Ubah record DNS' : 'Buat record DNS', [
      'Format: subdomain | jenis | target | TTL | proxy (ya/tidak) | prioritas MX',
      'Contoh: www | A | 192.0.2.10 | 300 | tidak',
      'Gunakan @ untuk domain utama. Proxy Cloudflare: TTL 1.',
      'Jenis: ' + (account.provider === 'civo' ? 'A, CNAME, TXT, MX' : TYPES.join(', ')),
    ]);
  }

  function dnsRecord(ctx, cloud, scope, account, zone, record) {
    const staff = scope === 0;
    const s = set(ctx, { step: 'recordMenu', staff, scope, account, zone, record });
    return view(ctx, `${record.type} · ${record.name}`,
      [String(record.content).slice(0, 900), `TTL: ${record.ttl} · Proxy: ${record.proxied ? 'aktif' : 'mati'}`],
      [[cb('Ubah', 'dnsedit:' + s.nonce), cb('Hapus', 'dnsdel:' + s.nonce), cb('Cek DNS', 'dnscheck:' + s.nonce)],
        [cb('Kembali ke zona', `zones:${staff ? 's' : 'u'}:${account.id}`)]]);
  }

  async function callback(ctx) {
    const data = ctx.callbackQuery?.data;
    if (!data?.startsWith('ec:')) return false;
    if (ctx.chat?.type !== 'private' || !ctx.from) {
      await ctx.answerCbQuery('Buka chat pribadi dengan bot.');
      return true;
    }
    const uid = own(ctx);
    if (busy.has(uid)) { await ctx.answerCbQuery('Operasi masih berjalan.'); return true; }
    busy.add(uid);
    try {
      await ctx.answerCbQuery();
      const [, action, arg, id] = data.split(':');
      const staff = await isStaff(ctx);
      const s = getSession(uid);
      const needStaff = () => { if (!staff) throw new Error('Akses khusus admin.'); };
      const initialize = ['admin', 'staffcloud', 'staffcat'].includes(action);
      if (initialize) needStaff();
      const cloud = getSystem({ initialize });
      if (['cancel', 'home', 'admin'].includes(action)) sessions.delete(uid);
      if (action === 'home' || action === 'cancel') {
        await view(ctx, '☁️ APXID ENTERPRISE CLOUD', ['Pilih layanan cloud untuk melanjutkan.'], [
          [cb('🖥 VPS Cloud', 'tiers'), cb('🌐 Domain & DNS', 'dns')],
          [cb('🖥 Desktop & RDP', 'desktop')],
          [cb('📦 Layanan Saya', 'orders'), { text: '💰 Dompet', callback_data: 'menu_wallet' }],
          [cb('♡ Favorit VPS', 'favorites'), cb('🔎 Cari pesanan', 'lookup')],
          [cb('🎮 Game Panel', 'panel'), { text: '💎 Premium', callback_data: 'store_premium' }],
          [cb('☁️ Layanan Cloud', 'services'), cb('📣 Pengumuman', 'announcements')],
          [cb('🎫 Pusat Bantuan', 'helpdesk'), cb('🔔 Notifikasi Saya', 'notify')],
          ...(!cloud ? [[{ text: 'Kontak admin', callback_data: 'menu_contact' }]] : []),
        ]);
      } else if (action === 'desktop') {
        await view(ctx, '🖥 APXID Desktop & RDP', [
          'Linux Xfce: desktop bergaya Windows yang berjalan langsung di VPS tanpa KVM bersarang.',
          'Windows asli: pilih edisi untuk dipasang pada VPS sendiri yang mendukung KVM.',
        ], [
          [cb('🐧 RDP Linux', 'rdp'), { text: '🪟 Desktop Windows Asli', callback_data: 'store_windows_private' }],
          [{ text: 'Instalasi Windows Saya', callback_data: 'win_history' }],
        ]);
      } else if (!cloud) {
        await view(ctx, '☁️ APXID ENTERPRISE CLOUD', [staff ?
          'Buka Panel Admin → Settings → API, Token & Cloud untuk menyiapkan akun.' :
          'Cloud belum aktif. Jika Anda admin, ketik /start dan periksa apakah peran Anda Admin atau Owner.'],
        staff ? [[adminSettings]] : []);
      } else if (careActions.has(action)) {
        sessions.delete(uid);
        await careUI.callback(ctx, cloud, { action, arg, id, needStaff });
      } else if (action === 'panel' || action === 'services') {
        const panel = action === 'panel';
        await card(ctx, cloud, action, panel ? '🎮 Game Panel' : '☁️ Layanan Cloud',
          [panel ? 'Pilih paket panel dari toko.' : 'Layanan yang dipublikasikan dapat dilihat di katalog toko.'],
          [[{ text: 'Buka katalog', callback_data: panel ? 'store_nodes' : 'store_catalog' }]]);
      } else if (['pick', 'page', 'yes'].includes(action)) {
        if (!s || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        if (s.staff) needStaff();
        if (action === 'yes' && s.step === 'confirm') {
          sessions.delete(uid);
          await s.fn(ctx);
        } else if (s.step === 'picker') {
          const index = Number(id);
          if (action === 'page') await page(ctx, s, index);
          else if (Number.isInteger(index) && s.items[index] !== undefined) {
            sessions.delete(uid);
            await s.pick(ctx, s.items[index]);
          }
        }
      } else if (action === 'admin') {
        needStaff();
        const hasAccounts = cloud.accounts?.all(0).length > 0;
        await view(ctx, '🔐 API, TOKEN & CLOUD', [
          hasAccounts ? 'Tambah atau ganti token langsung di chat pribadi ini.' :
            'Mulai dengan menambahkan akun provider. Kunci penyimpanan disiapkan otomatis oleh bot.',
          'Token diperiksa sebelum disimpan dan tidak ditampilkan kembali.',
        ], [
          [cb('➕ Tambah Akun API', 'add:s'), cb('🔑 Kelola Akun & Token', 'accounts:s')],
          [cb('🧪 Uji Semua Koneksi', 'testall'), cb('API Logs', 'logs')],
          [cb('⚙️ Buat layanan admin · Rp0', 'staffcloud'), cb('Penjualan Cloud', 'salesconfig')],
          [cb('Harga VPS', 'pricing'), cb('Batas Biaya Linode', 'linodelimit')],
          [cb('Pesanan VPS', 'stafford')],
          [cb('Klaim Garansi', 'claims')],
          [cb('Foto Produk', 'photos'), cb('📊 Laporan Penjualan', 'reports:7')],
          [cb('🎫 Antrean Bantuan', 'tkqueue:unassigned'), cb('📣 Kelola Pengumuman', 'annmanage')],
          [adminSettings],
        ]);
      } else if (['salesconfig', 'saleflag', 'gatewaykey', 'linodelimit'].includes(action)) {
        needStaff();
        if (action === 'salesconfig') {
          sessions.delete(uid);
          await salesScreen(ctx, cloud);
        } else if (action === 'saleflag') {
          if (!['vps','rdp'].includes(arg) || !['on','off'].includes(id)) throw new Error('Pilihan penjualan tidak valid.');
          const enabled = id === 'on';
          const label = arg === 'vps' ? 'VPS' : 'RDP Linux';
          await confirm(ctx, (enabled ? 'Aktifkan ' : 'Jeda ') + label, [
            ...(arg === 'vps' && !enabled ? ['Ini juga menjeda penjualan RDP Linux.'] : []),
            enabled ? 'Katalog yang memiliki harga dan stok akan menerima pesanan baru.' : 'Invoice baru dihentikan.',
          ], async c => {
            await cloud.configuration.setSale(uid, arg, enabled);
            return salesScreen(c, cloud);
          }, 'salesconfig', true);
        } else if (action === 'gatewaykey') {
          if (!await isOwner(ctx)) throw new Error('Akses khusus Owner untuk kunci QRIS.');
          set(ctx, { step: 'gateway-token', staff: true });
          await prompt(ctx, '🔑 Kunci QRIS ApexID', [tokenHelp, 'Kunci ini digunakan untuk invoice Cloud Store.']);
        } else {
          set(ctx, { step: 'linode-limit', staff: true });
          await prompt(ctx, 'Batas Biaya Bulanan Linode', [
            'Ketik angka USD, misalnya 25.50, atau ketik tanpa untuk menghapus batas.',
            'Batas ini berlaku per VPS termasuk backup.',
          ]);
        }
      } else if (action === 'staffcloud') {
        await view(ctx, '⚙️ Buat layanan admin', ['Saldo bot tidak dipotong dan QRIS tidak diperlukan.',
          'Civo tetap dapat menagih penggunaan VPS atau RDP Linux.'], [
          [cb('🖥 VPS Civo', 'staffcat:vps'), cb('🐧 RDP Linux', 'staffcat:rdp')],
          [{ text: '🪟 Instal Windows', callback_data: 'store_windows_private' }, { text: '🎮 Game Panel', callback_data: 'store_nodes' }],
          [cb('← Admin Cloud', 'admin')],
        ]);
      } else if (action === 'staffcat') {
        await staffCatalog(ctx, cloud, arg);
      } else if (action === 'dns') {
        await card(ctx, cloud, 'dns', '🌐 DOMAIN & DNS CENTER', ['Kelola DNS zona yang diotorisasi oleh token Anda.'], [
          [cb('Akun DNS Saya', 'accounts:u'), cb('Tambah Akun DNS', 'add:u')],
        ]);
      } else if (['accounts', 'add', 'acc', 'health', 'rotate', 'rename', 'toggle', 'delete', 'zones'].includes(action)) {
        if (!['s', 'u'].includes(arg)) throw new Error('Menu tidak valid.');
        if (arg === 's') needStaff();
        const scope = arg === 's' ? 0 : uid;
        const isShared = scope === 0;
        if (action === 'accounts') {
          const entries = cloud.accounts.all(scope);
          await menu(ctx, isShared ? '🔑 Kelola Akun & Token' : '🌐 Akun DNS Saya', [
            entries.length ? 'Pilih akun untuk melihat status, menguji koneksi, atau mengganti token.' : 'Belum ada akun yang tersimpan.',
          ], entries, a => `${providers[a.provider].label} · ${a.name}`,
          (c, a) => accountScreen(c, cloud, scope, a.id), isShared ? 'admin' : 'dns', isShared, [[cb('➕ Tambah Akun API', 'add:' + arg)]]);
        } else if (action === 'add') {
          const choices = Object.entries(providers).filter(([p]) => isShared || ['civo', 'cloudflare'].includes(p));
          await menu(ctx, '➕ Tambah Akun API', ['Pilih provider.'], choices, v => v[1].label, (c, [provider]) => {
            set(c, { step: 'name', staff: isShared, provider, scope });
            return prompt(c, 'Nama akun', ['Masukkan nama untuk membedakan akun.']);
          }, isShared ? 'admin' : 'dns', isShared);
        } else if (action === 'acc') await accountScreen(ctx, cloud, scope, id);
        else if (action === 'health') {
          await cloud.accounts.health(scope, id, uid);
          await accountScreen(ctx, cloud, scope, id);
        } else {
          const account = cloud.accounts.get(scope, id);
          if (!account) throw new Error('Akun tidak ditemukan.');
          const returnTo = `acc:${arg}:${id}`;
          if (action === 'rotate' || action === 'rename') {
            set(ctx, { step: action === 'rotate' ? 'token' : 'rename', staff: isShared, scope,
              provider: account.provider, name: account.name, id });
            await prompt(ctx, action === 'rotate' ? '🔐 Ganti Token' : 'Ubah Nama Akun', [action === 'rotate' ? tokenHelp : 'Kirim nama akun baru.']);
          } else if (action === 'zones') {
            const zones = await cloud.dns.zones(scope, id);
            await menu(ctx, '🌐 Zona DNS', ['Pilih domain.'], zones, z => z.name, (c, z) => {
              const session = set(c, { step: 'zoneMenu', staff: isShared, scope, account, zone: z });
              return view(c, '🌐 ' + z.name, ['Pilih operasi DNS.'], [
                [cb('Daftar record', 'dnslist:' + session.nonce), cb('Buat record', 'dnsnew:' + session.nonce)],
                [cb('Riwayat DNS', 'dnshistory:' + session.nonce)],
                [cb('Kembali', `zones:${arg}:${id}`)],
              ]);
            }, returnTo, isShared);
          } else {
            await confirm(ctx, action === 'delete' ? 'Hapus akun API' : 'Ubah status akun API', [account.name], async c => {
              cloud.accounts.change(scope, id, action, uid);
              if (action === 'delete') return view(c, 'Akun dihapus', [account.name]);
              return accountScreen(c, cloud, scope, id);
            }, returnTo, isShared);
          }
        }
      } else if (['dnslist','dnsnew','dnshistory','dnsedit','dnsdel','dnscheck'].includes(action)) {
        if (!s || s.nonce !== arg || !['zoneMenu','recordMenu'].includes(s.step)) throw new Error('Menu kedaluwarsa. Buka kembali.');
        if (s.staff) needStaff();
        const { scope, account, zone, record } = s;
        if (action === 'dnslist') await records(ctx, cloud, scope, account, zone);
        if (action === 'dnsnew' || action === 'dnsedit') await inputRecord(ctx, cloud, scope, account, zone, record);
        if (action === 'dnsdel' && record) await confirm(ctx, 'Hapus record DNS', [`${record.type} ${record.name}`], async c => {
          await cloud.dns.write(scope, uid, account.id, zone.id, 'DELETE', record.id);
          return records(c, cloud, scope, account, zone);
        }, `zones:${s.staff ? 's' : 'u'}:${account.id}`, s.staff);
        if (action === 'dnshistory') {
          const logs = cloud.logs('dns.', `${account.id}/${zone.id}`);
          await view(ctx, 'Riwayat perubahan DNS', logs.map(v => `${date(v.at)} · ${v.action} · ${v.outcome}`));
        }
        if (action === 'dnscheck' && record) {
          const name = account.provider === 'civo' ?
            (record.name === '@' ? zone.name : `${record.name}.${zone.name}`) : record.name;
          await view(ctx, 'Pemeriksaan DNS', [name, await propagation(name, record.type, record.content, record.proxied, undefined, record.priority)]);
        }
      } else if (['testall','logs','pricing','inventory','instances','stafford','claims','retry','rdpretry','photos','refund','reports','csv'].includes(action)) {
        needStaff();
        if (action === 'reports' || action === 'csv') {
          const days = Number(arg);
          if (![7, 30].includes(days)) throw new Error('Menu periode tidak valid.');
          if (action === 'csv') {
            await ctx.replyWithDocument({ source: cloud.experience.exportSales(days), filename: `apxid-penjualan-${days}hari.csv` }, {
              caption: `Penjualan cloud: ${days} hari sejak tanggal order (maks. 5.000 baris terbaru).`,
              protect_content: true,
            });
          } else {
            const report = cloud.experience.summary(days);
            await view(ctx, '📊 Penjualan Cloud', [
              `Pesanan dibuat dalam ${days} hari terakhir`,
              `Pesanan: ${report.orders} · Terverifikasi: ${report.paid}`,
              `Subtotal produk berbayar: ${money(report.products)}`,
              `Total QRIS terverifikasi: ${money(report.collected)}`,
              `Total refund tercatat: ${money(report.refunded)}`,
              `Perlu tindakan: ${report.attention}`,
            ], [[cb('7 hari', 'reports:7'), cb('30 hari', 'reports:30')], [cb('⬇ Ekspor CSV', 'csv:' + days)]]);
          }
        }
        if (action === 'photos') await menu(ctx, 'Foto produk', ['Pilih kartu yang akan diperbarui.'], cards,
          key => key.toUpperCase(), (c, key) => {
            set(c, { step: 'photo', staff: true, key });
            return prompt(c, 'Foto · ' + key.toUpperCase(), ['Kirim foto sebagai gambar di Telegram.']);
          }, 'admin', true);
        if (action === 'refund') {
          const selected = cloud.commerce.order(arg);
          if (!selected || !['paid','stock_review'].includes(selected.state)) throw new Error('Pesanan tidak dapat direfund dari menu ini.');
          set(ctx, { step: 'refund', staff: true, id: arg });
          await prompt(ctx, 'Catat refund yang telah diselesaikan', ['Setelah mengembalikan dana melalui penyedia pembayaran, kirim nomor referensi refund.']);
        }
        if (action === 'testall') {
          await view(ctx, '⏳ Memeriksa akun', ['Permintaan API sedang diproses.']);
          const result = [];
          for (const a of cloud.accounts.all(0)) {
            try { result.push(`${a.name} · ${(await cloud.accounts.health(0, a.id, uid)).health}`); }
            catch { result.push(`${a.name} · error`); }
          }
          await ctx.reply(result.join('\n').slice(0, 3900) || 'Belum ada akun.');
        }
        if (action === 'logs') await view(ctx, 'API & Audit Logs', cloud.logs().map(v =>
          `${date(v.at)} · ${v.action} · ${v.outcome}`), [[cb('Admin Cloud', 'admin')]]);
        if (action === 'pricing') {
          set(ctx, { step: 'pricing', staff: true });
          await prompt(ctx, '💲 Aturan Harga Civo', [
            'Gunakan biaya paket bulanan USD termasuk IP/bandwidth, konversi rupiah, dan ID network/firewall yang disetujui.',
            'Kirim JSON: accountId, region, size, monthlyUsd, fx, margin (%), regionAdjustment, operations, minimum, promo (0 bila mati), network, firewall.',
            'Opsional: multiplier (100 = 1×), sshKey (ID yang telah disetujui).',
            'RDP Linux: rdpImage (ID image Ubuntu 24.04) dan rdpSurcharge (Rp tambahan setiap 30 hari).',
          ]);
        }
        if (action === 'inventory') {
          const rows = await cloud.accounts.inventory(arg, undefined, true);
          await menu(ctx, 'Inventaris Civo', ['Kuota dari API akun; penyedia masih dapat menolak kapasitas saat provisioning.'],
            rows, v => `${v.region || '-'} · ${v.state}`, (c, v) => view(c, 'Detail Inventaris', [
              `${v.region || '-'} · ${v.state}`, JSON.stringify(v.quota || {}),
              ...(v.sizes || []).slice(0, 12).map(x => `Ukuran: ${x.name} · ${x.cpu_cores} vCPU · ${x.ram_mb} MB`),
              ...(v.images || []).slice(0, 12).map(x => `Image: ${x.name} · ${x.id}`),
              ...(v.networks || []).slice(0, 8).map(x => `Network: ${x.name} · ${x.id}`),
              ...(v.firewalls || []).slice(0, 8).map(x => `Firewall: ${x.name} · ${x.id}`),
              ...(v.keys || []).slice(0, 8).map(x => `SSH key: ${x.name} · ${x.id}`),
            ]), 'acc:s:' + arg, true);
        }
        if (action === 'instances') {
          const { api } = cloud.accounts.access(0, arg, { management: true });
          const rs = await api.regions();
          await menu(ctx, 'Daftar VPS Civo', ['Pilih region.'], rs, r => r.name || r.code, async (c, r) => {
            const all = await api.instances(r.code);
            return menu(c, 'VPS Civo · ' + r.code, [`${all.length} VPS`], all, v => `${v.hostname} · ${v.status}`,
              (cc, v) => view(cc, 'VPS Civo', [v.hostname, v.id, v.status, v.publicIp || 'IP belum tersedia']),
              'acc:s:' + arg, true);
          }, 'acc:s:' + arg, true);
        }
        if (action === 'stafford') await menu(ctx, 'Pesanan VPS', ['Lihat status pembayaran dan provisioning.'],
          cloud.commerce.staffOrders(), o => `${o.id.slice(0, 8)} · ${o.state}`, (c, o) =>
            view(c, 'Pesanan ' + o.id, [descriptions[o.state] || o.state, `Pelanggan: ${o.customer}`, `Harga: ${money(o.amount)}`],
              [
                ...(['uncertain','provisioning'].includes(o.state) ? [[cb('Rekonsiliasi Civo', 'retry:' + o.id)]] : []),
                ...(o.paid_at && ['paid','stock_review'].includes(o.state) ? [[cb('Catat refund', 'refund:' + o.id)]] : []),
                ...(o.config.product === 'rdp' && o.state === 'active' ? [[cb('Periksa ulang akses RDP', 'rdpretry:' + o.id)]] : []),
                [cb('Kembali', 'stafford')],
              ]),
          'admin', true);
        if (action === 'rdpretry') {
          const queued = cloud.rdp.retry(arg);
          if (queued) cloud.accounts.audit(uid, 'rdp.check_requeued', arg);
          await view(ctx, 'Pemeriksaan ulang RDP', [queued ?
            'Pemeriksaan dimasukkan ulang ke antrean. Tidak membuat VPS baru.' :
            'Pesanan belum memerlukan pemeriksaan ulang atau VPS tidak aktif.'], [[cb('Pesanan VPS', 'stafford')]]);
        }
        if (action === 'retry') await view(ctx, 'Rekonsiliasi Civo',
          [await cloud.commerce.reconcile(uid, arg) ? 'VPS teridentifikasi.' : 'VPS belum teridentifikasi; kunci tetap aktif.'],
          [[cb('Pesanan VPS', 'stafford')]]);
        if (action === 'claims') await menu(ctx, 'Klaim Garansi', ['Pilih klaim untuk meninjau.'], cloud.commerce.claims(),
          x => `${x.id.slice(0, 8)} · ${x.state}`, (c, x) => {
            const selected = set(c, { step: 'claimMenu', staff: true, claim: x });
            return view(c, 'Klaim ' + x.id, [x.reason, `Status: ${x.state}`], [
              ...(x.state === 'pending' ? [[cb('Setujui', 'approve:' + selected.nonce), cb('Tolak', 'reject:' + selected.nonce)]] : []),
              ...(x.state === 'approved' ? [[cb('Buat replacement', 'replace:' + selected.nonce)]] : []),
              ...(['uncertain','replacing'].includes(x.state) ? [[cb('Rekonsiliasi', 'replcheck:' + selected.nonce)]] : []),
            ]);
          }, 'admin', true);
      } else if (['approve','reject','replace','replcheck'].includes(action)) {
        needStaff();
        if (!s || s.nonce !== arg || s.step !== 'claimMenu') throw new Error('Menu kedaluwarsa. Buka kembali.');
        await confirm(ctx, 'Konfirmasi Klaim', [s.claim.id, action === 'replace' ? 'VPS lama tetap dipertahankan.' : `Tindakan: ${action}`], async c => {
          const { commerce } = cloud;
          let out;
          if (action === 'replcheck') {
            const success = await commerce.reconcileReplacement(uid, s.claim.id);
            const o = commerce.order(s.claim.order_id);
            out = { customer: o.customer, orderId: o.id, state: success ? 'completed' : 'uncertain' };
          } else out = action === 'replace' ? await commerce.replace(uid, s.claim.id) :
            await commerce.review(uid, s.claim.id, action === 'approve');
          try { await c.telegram.sendMessage(out.customer, `Klaim VPS ${out.orderId}: ${out.state}. Buka Layanan Saya untuk detail.`); }
          catch { /* status tetap tersimpan */ }
          return view(c, 'Klaim diperbarui', [out.state], [[cb('Klaim Garansi', 'claims')]]);
        }, 'claims', true);
      } else if (action === 'rdp') {
        await card(ctx, cloud, 'rdp', '🖥 DESKTOP RDP LINUX', [
          'Ubuntu 24.04 + Xfce dengan menu aplikasi dan taskbar di bawah. Tanpa KVM bersarang.',
          'Desktop Linux via terowongan SSH dan klien Remote Desktop.',
          'Pilih tier untuk mengecek paket RDP yang bisa dibuat.',
        ], [...Object.keys(TIERS).map(t => [cb(t, 'rdptier:' + t)]), [cb('Desktop & RDP', 'desktop')]]);
      } else if (action === 'rdptier' && Object.hasOwn(TIERS, arg)) {
        await view(ctx, `🖥 RDP Linux · ${arg}`, ['Pilih masa layanan.'], DURATIONS.map(days =>
          [cb(`${days} hari`, `rdpcatalog:${arg}:${days}`)]));
      } else if (action === 'tiers') {
        await view(ctx, '☁️ APXID CLOUD VPS', [
          '🟢 SUBSLOW · Mulai Rp5.000 · 1 hari / 1 replacement',
          '🔵 MEDIUM · 7 hari / 2 replacements',
          '🟣 ULTRA · 30 hari / 3 replacements',
          '', 'Harga akhir mengikuti konfigurasi. Pilih tier untuk melihat stok.',
        ], Object.keys(TIERS).map(t => [cb(t, 'tier:' + t)]));
      } else if (action === 'tier' && Object.hasOwn(TIERS, arg)) {
        const tier = TIERS[arg];
        await card(ctx, cloud, arg.toLowerCase(), arg,
          [`${tier.days} hari garansi · ${tier.replacements} replacement`, 'Pilih masa layanan.'],
          DURATIONS.map(days => [cb(`${days} hari`, `catalog:${arg}:${days}`)]));
      } else if (['catalog','rdpcatalog'].includes(action) && Object.hasOwn(TIERS, arg) && DURATIONS.includes(Number(id))) {
        const product = action === 'rdpcatalog' ? 'rdp' : 'vps';
        const title = product === 'rdp' ? 'Desktop RDP Linux' : 'VPS';
        const goBack = product === 'rdp' ? 'rdp' : 'tiers';
        await view(ctx, '⏳ Memeriksa stok VPS', ['Mengambil kapasitas dan harga akun yang aktif.']);
        const found = await cloud.commerce.catalog(arg, Number(id), false, product);
        await menu(ctx, '🖥 Pilih region · ' + title, [found.disabled ? `Penjualan ${title} belum aktif.` :
          found.items.length ? `${arg} · ${id} hari` : 'Belum ada stok dengan harga yang telah dikonfigurasi.'],
        [...new Set(found.items.map(v => v.region))], v => v, (c, region) => {
          const regionItems = found.items.filter(v => v.region === region);
          return menu(c, 'Pilih sistem operasi', [region], [...new Map(regionItems.map(v => [v.image, v.os])).entries()],
            v => v[1], (cc, [image]) => menu(cc, 'Pilih spesifikasi', [region], regionItems.filter(v => v.image === image),
              v => `${v.cpu} vCPU · ${v.ram} MB · ${v.storage} GB · ${money(v.amount)}`,
              offerDetails, goBack), goBack);
        }, goBack, false, [[cb('🔎 Cari & urutkan', `${product === 'rdp' ? 'rdpbrowse' : 'browse'}:${arg}:${id}`), cb('♡ Favorit', 'favorites')]]);
      } else if (['browse','rdpbrowse'].includes(action) && Object.hasOwn(TIERS, arg) && DURATIONS.includes(Number(id))) {
        await browseOffers(ctx, cloud, { tier: arg, days: Number(id), product: action === 'rdpbrowse' ? 'rdp' : 'vps' });
      } else if (['find','clearfind','sort','compare','applysort'].includes(action)) {
        if (!s?.params || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        const params = s.params;
        if (action === 'find') {
          set(ctx, { step: 'findtext', params });
          await prompt(ctx, '🔎 Cari VPS', ['Ketik region, OS, nama paket, atau spesifikasi.', 'Contoh: ubuntu 4gb']);
        } else if (action === 'sort') {
          await view(ctx, '↕ Urutkan penawaran', ['Pilih urutan.'], Object.entries(sorts).map(([key, label]) =>
            [cb(label, `applysort:${s.nonce}:${key}`)]));
        } else if (action === 'applysort' && Object.hasOwn(sorts, id)) await browseOffers(ctx, cloud, { ...params, sort: id });
        else if (action === 'clearfind') await browseOffers(ctx, cloud, { ...params, query: '' });
        else if (action === 'compare') await browseOffers(ctx, cloud, params, 'compare');
      } else if (['saveoffer','buyoffer'].includes(action)) {
        if (s?.step !== 'offer' || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        if (action === 'buyoffer') await selectOffer(ctx, s.selection);
        else {
          cloud.experience.saveFavorite(uid, s.selection);
          await view(ctx, '♡ Tersimpan di Favorit', [`${s.selection.region} · ${s.selection.os} · ${s.selection.tier}`],
            [[cb('Lanjut beli', 'buyoffer:' + s.nonce), cb('Buka Favorit', 'favorites')]]);
        }
      } else if (action === 'favorites') {
        const items = cloud.experience.favorites(uid);
        await menu(ctx, '♡ Favorit VPS', [items.length ? `${items.length} konfigurasi tersimpan` : 'Simpan VPS dari halaman konfigurasi.'],
          items, v => `${v.product === 'rdp' ? 'RDP · ' : ''}${v.region} · ${v.os} · ${v.tier}`, (c, v) => view(c, '♡ Konfigurasi tersimpan',
            [`${v.region} · ${v.os} · ${v.size} · ${v.tier} · ${v.days} hari`, 'Harga dan stok diperiksa lagi saat dibuka.'],
            [[cb('Cek stok & harga', 'openfav:' + v.id), cb('Hapus favorit', 'delfav:' + v.id)]]), 'tiers');
      } else if (action === 'openfav' || action === 'delfav') {
        const saved = cloud.experience.favorites(uid).find(v => v.id === arg);
        if (!saved) throw new Error('Menu favorit tidak ditemukan.');
        if (action === 'delfav') {
          cloud.experience.removeFavorite(uid, arg);
          await view(ctx, 'Favorit dihapus', [], [[cb('Buka Favorit', 'favorites')]]);
        } else {
          const { items } = await cloud.commerce.catalog(saved.tier, saved.days, false, saved.product || 'vps');
          const live = items.find(v => offerKey(v) === offerKey(saved));
          if (!live) await view(ctx, 'VPS belum tersedia', ['Konfigurasi tetap tersimpan di Favorit.'], [[cb('Buka Favorit', 'favorites')]]);
          else await offerDetails(ctx, live);
        }
      } else if (action === 'orders') {
        const group = Object.hasOwn(orderFilters, arg) ? arg : 'all';
        const orders = cloud.experience.orders(uid, group);
        const nicknames = cloud.care?.aliases(uid) || {};
        await menu(ctx, '📦 Layanan Saya', [`${orderFilters[group]} · ${orders.length} pesanan terbaru`], orders,
          o => `${nicknames[o.id] || o.config.hostname} · ${o.state}`, (c, o) => orderScreen(c, cloud, o.id), 'home', false,
          [[cb('Filter riwayat', 'orderfilters'), cb('🔎 Cari ID', 'lookup')], [cb('⏰ Masa aktif VPS', 'expiring')]]);
      } else if (action === 'orderfilters') {
        await view(ctx, 'Filter pesanan', [], Object.entries(orderFilters).map(([key, label]) => [cb(label, 'orders:' + key)]));
      } else if (action === 'lookup') {
        set(ctx, { step: 'looktext' });
        await prompt(ctx, '🔎 Cari pesanan VPS', ['Kirim ID pesanan lengkap yang tertera pada invoice atau struk.']);
      } else if (action === 'expiring') {
        const items = cloud.experience.expiring(uid);
        await menu(ctx, '⏰ Masa aktif VPS', ['VPS diurutkan dari masa layanan terdekat. Bot mengingatkan dalam tiga hari terakhir.'],
          items, v => `${v.endAt <= now() ? 'Berakhir · ' : ''}${v.config.hostname} · ${date(v.endAt)}`,
          (c, v) => orderScreen(c, cloud, v.id), 'orders');
      } else if (action === 'order') await orderScreen(ctx, cloud, arg);
      else if (action === 'timeline') {
        const row = cloud.commerce.myOrder(uid, arg);
        if (row.config.staffProvision) needStaff();
        await track(ctx, row);
      }
      else if (action === 'receipt') await cloud.experience.resend(ctx.telegram, uid, arg);
      else if (action === 'pay') {
        const result = await cloud.commerce.sync(arg, uid);
        await orderScreen(ctx, cloud, arg);
        if (result.order?.paid_at) await cloud.experience.dispatch(ctx.telegram, arg);
      }
      else if (action === 'qr') {
        const photo = await cloud.commerce.qrPhoto(uid, arg);
        if (photo) await ctx.replyWithPhoto(photo, { caption: `QRIS · ${money(cloud.commerce.payment(arg).payable)}` });
        else await view(ctx, 'QR belum tersedia', ['Periksa status invoice atau hubungi support.']);
      } else if (action === 'alternatives') {
        const alternatives = await cloud.commerce.alternatives(uid, arg);
        await menu(ctx, 'Konfigurasi alternatif', [alternatives.length ? 'Pilihan dengan harga yang sama.' :
          'Belum ada pilihan dengan harga yang sama. Hubungi support untuk pengembalian dana.'],
        alternatives, v => `${v.provider} · ${v.region} · ${v.cpu} vCPU · ${v.ram} MB`,
        (c, v) => confirm(c, 'Konfirmasi perubahan VPS', [`${v.provider} · ${v.region} · ${v.os}`,
          `${v.cpu} vCPU · ${v.ram} MB · ${v.storage} GB`, money(v.amount)], async cc => {
          await cloud.commerce.chooseAlternative(uid, arg, v);
          return orderScreen(cc, cloud, arg);
        }, 'order:' + arg), 'order:' + arg);
      }
      else if (action === 'provision') {
        const row = cloud.commerce.myOrder(uid, arg);
        if (row.config.staffProvision) needStaff();
        await confirm(ctx, row.config.staffProvision ? 'Konfirmasi provisioning admin' : 'Konfirmasi VPS setelah pembayaran', [
          `${row.config.hostname} · ${row.config.provider} · ${row.config.region}`, `${row.config.os} · ${row.config.size}`,
          ...(row.config.staffProvision ? ['Rp0 di bot. Civo dapat menagih biaya server.'] : []),
        ], c => launch(c, cloud, row), 'order:' + arg, Boolean(row.config.staffProvision));
      } else if (action === 'vps') {
        const v = await cloud.commerce.instanceAction(uid, arg, 'details');
        const desktop = cloud.commerce.myOrder(uid, arg).config.product === 'rdp';
        const nickname = cloud.care?.aliases(uid)[arg];
        await view(ctx, '🖥 VPS · ' + (nickname || v.hostname), [
          ...(nickname ? ['Hostname: ' + v.hostname] : []),
          v.status, `Public IP: ${v.publicIp || 'belum tersedia'}`, `Private IP: ${v.privateIp || '-'}`,
          desktop ? 'User desktop: apxrdp' : `User: ${v.username || '-'}`,
          `Tag: ${v.tags.join(', ').slice(0, 600) || '-'}`,
        ], [
          [cb('Nyalakan', 'power:start:' + arg), cb('Matikan', 'power:stop:' + arg), cb('Reboot', 'power:reboot:' + arg)],
          [cb('Snapshot', 'power:snapshots:' + arg), cb('Ubah tag', 'power:tags:' + arg)],
          ...(v.publicIp ? [[cb('Hubungkan domain', 'vpsdns:' + arg)]] : []),
          [desktop ? cb('Akses Desktop RDP', 'rdpaccess:' + arg) : cb('Ambil sandi awal', 'secret:' + arg),
            cb('Hapus VPS', 'power:delete:' + arg)],
          [cb('Ubah nama VPS', 'svcalias:' + arg), cb('Unduh profil VPS', 'svcexport:' + arg)],
          [cb('Pesanan', 'order:' + arg)],
        ]);
      } else if (action === 'rdpaccess' || action === 'rdpsecret') {
        const row = cloud.commerce.myOrder(uid, arg);
        if (row.config.staffProvision) needStaff();
        if (row.config.product !== 'rdp' || row.state !== 'active') throw new Error('RDP belum tersedia untuk pesanan ini.');
        const state = cloud.rdp.status(uid, arg);
        if (state?.state !== 'ready') {
          await progressSender(ctx.telegram, uid, 'linux', row.config.os)(state?.state === 'review' ? 'review' : 'guest', {
            reply_markup: { inline_keyboard: [[cb('Periksa lagi', 'rdpaccess:' + arg), cb('Bantuan pesanan', 'tkcreate:' + arg)]] },
          });
        } else if (action === 'rdpsecret') {
          const access = cloud.rdp.access(uid, arg);
          if (!access?.password) throw new Error('RDP: sandi awal sudah diambil. Hubungi bantuan jika perlu reset.');
          await protectedView(ctx, `🔐 Sandi awal RDP Linux\nPengguna: apxrdp\nSandi: ${access.password}\nSimpan di pengelola sandi. Pesan ini hanya dikirim sekali.`);
          cloud.rdp.markDelivered(uid, arg, access.tag);
        } else {
          const vm = await cloud.commerce.instanceAction(uid, arg, 'details');
          if (vm.status !== 'ACTIVE' || !publicIPv4(vm.publicIp)) throw new Error('RDP: VPS belum aktif atau belum memiliki IPv4 publik.');
          await view(ctx, '✅ Desktop RDP Linux siap', [
            '1. Buka terminal dan biarkan terowongan ini berjalan:',
            `ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:13389:127.0.0.1:3389 apxrdp@${vm.publicIp}`,
            `Cocokkan fingerprint SSH saat pertama terhubung: SHA256:${state.pin}`,
            'Jika memakai file kunci khusus, tambahkan -i diikuti path private key lokal.',
            '2. Buka klien Remote Desktop ke 127.0.0.1:13389, pilih Xorg, lalu masuk sebagai apxrdp.',
            `Fingerprint sertifikat RDP (SHA-256): ${state.certificate}`,
          ], [[cb('🔐 Ambil sandi RDP', 'rdpsecret:' + arg), cb('Pesanan', 'order:' + arg)]]);
        }
      } else if (action === 'secret') {
        if (cloud.commerce.myOrder(uid, arg).config.staffProvision) needStaff();
        if (cloud.commerce.delivery(uid, arg)) await deliver(ctx, cloud, arg);
        else await view(ctx, '🔐 Sandi VPS', ['Sandi awal tidak tersedia. Hubungi support jika perlu reset.']);
      } else if (action === 'vpsdns') {
        const vps = await cloud.commerce.instanceAction(uid, arg, 'details');
        if (!vps.publicIp) throw new Error('VPS belum memiliki IP publik.');
        const candidates = cloud.accounts.all(uid).filter(a => a.enabled && ['civo','cloudflare'].includes(a.provider));
        await menu(ctx, 'Hubungkan domain ke VPS', [`IP publik VPS: ${vps.publicIp}`, candidates.length ?
          'Pilih akun DNS yang telah memberikan izin.' : 'Tambahkan akun DNS pribadi dari Domain & DNS.'],
        candidates, a => `${providers[a.provider].label} · ${a.name}`, async (c, account) => {
          const zones = await cloud.dns.zones(uid, account.id);
          return menu(c, 'Pilih domain', ['Bot akan membuat record A setelah konfirmasi.'], zones, z => z.name,
            (cc, zone) => {
              set(cc, { step: 'vpsRecord', account, zone, id: arg, ip: vps.publicIp });
              return prompt(cc, 'Subdomain untuk VPS', [zone.name, 'Kirim subdomain atau @ untuk domain utama. TTL 300 detik.']);
            }, 'vps:' + arg);
        }, 'dns');
      } else if (action === 'power') {
        cloud.commerce.myOrder(uid, id);
        if (arg === 'snapshots') {
          const data = await cloud.commerce.instanceAction(uid, id, arg);
          const snapshots = Array.isArray(data) ? data : data?.items || [];
          await view(ctx, 'Snapshot VPS', snapshots.slice(0, 20).map(r => `${r.name} · ${r.state || r.status}`),
            [[cb('Buat snapshot', 'power:snapshot:' + id)], [cb('Kembali', 'vps:' + id)]]);
        } else if (['tags', 'snapshot'].includes(arg)) {
          set(ctx, { step: 'instanceValue', action: arg, id });
          await prompt(ctx, arg === 'tags' ? 'Ubah Tag' : 'Buat Snapshot', ['Kirim nama atau tag (pisahkan tag dengan koma).']);
        } else if (['start','stop','reboot','delete'].includes(arg)) {
          await confirm(ctx, 'Konfirmasi tindakan VPS', [arg, id], async c => {
            await cloud.commerce.instanceAction(uid, id, arg);
            return view(c, 'Permintaan diterima', [arg + ' · ' + id], [[cb('Pesanan', 'order:' + id)]]);
          }, 'vps:' + id);
        }
      } else if (action === 'warranty') {
        cloud.commerce.myOrder(uid, arg);
        const w = cloud.commerce.warranty(arg);
        if (!w) throw new Error('Garansi tidak ditemukan.');
        await view(ctx, '🛡 Garansi VPS', [`Berlaku hingga ${date(w.expires_at)}`, `Sisa replacement: ${w.remaining}`,
          ...w.claims.slice(0, 8).map(c => `${c.id.slice(0, 8)} · ${c.state}`)],
        w.remaining && w.expires_at > now() ? [[cb('Ajukan klaim', 'claim:' + arg)]] : []);
      } else if (action === 'claim') {
        cloud.commerce.myOrder(uid, arg);
        set(ctx, { step: 'claim', id: arg });
        await prompt(ctx, 'Ajukan Klaim', ['Kirim alasan pengajuan.']);
      }
    } catch (err) {
      await view(ctx, '⚠️ Permintaan belum selesai', [message(err)]);
    } finally { busy.delete(uid); }
    return true;
  }

  function message(err) {
    if (err instanceof CloudSetupError) return err.message;
    if (err instanceof ProviderError) return 'API provider: ' + err.code;
    if (err?.code === 'ERR_SQLITE_ERROR' || err?.code === 'ERR_SQLITE_CONSTRAINT_UNIQUE') {
      return 'Data sudah ada atau perubahan tidak dapat disimpan. Buka kembali menu.';
    }
    // Local input errors are written in Indonesian. Never relay remote response or Telegram errors.
    const m = err?.message;
    if (typeof m === 'string' && /^(Akun |Akses |Provider |Pesanan |Klaim |Menu |Nama |Record |Target |Jenis |Zone |TTL |Prioritas |Harga[: ]|Aturan |Tier |Hostname:|Isi alasan|Stok |VPS |Selesaikan |Penjualan[: ]|Tindakan |Pilihan |Tiket[ :]|Balasan:|Pengumuman[ :]|RDP[ :]|Kunci SSH:|Token QRIS |Token API tidak valid)/.test(m)) {
      return m.slice(0, 250);
    }
    return 'Tidak dapat menyelesaikan permintaan. Coba buka ulang atau hubungi support.';
  }

  async function scrubToken(ctx, next) {
    const s = ctx.from && getSession(own(ctx));
    if (ctx.chat?.type === 'private' && ['token','gateway-token'].includes(s?.step) && typeof ctx.message?.text === 'string' &&
        ctx.message.text.trim() !== '/cancel') {
      try { await ctx.deleteMessage(); }
      catch { (ctx.state ||= {}).cloudTokenDeleteFailed = true; }
    }
    return next();
  }

  async function text(ctx) {
    if (ctx.chat?.type !== 'private' || !ctx.from || typeof ctx.message?.text !== 'string') return false;
    const uid = own(ctx);
    const s = getSession(uid);
    if (!s || ['picker','confirm','zoneMenu','recordMenu','claimMenu'].includes(s.step)) return false;
    const value = ctx.message.text.trim();
    if (!['token','gateway-token'].includes(s.step) && value.startsWith('/') && value !== '/cancel') return false;
    if (busy.has(uid)) return true;
    busy.add(uid);
    try {
      if (value === '/cancel') { sessions.delete(uid); await view(ctx, 'Dibatalkan', ['Input dihapus.']); return true; }
      if (s.staff && !await isStaff(ctx)) {
        sessions.delete(uid);
        throw new Error('Akses khusus admin.');
      }
      const cloud = getSystem();
      if (!cloud) throw new Error('Modul cloud tidak aktif.');
      if (ticketSteps.has(s.step)) {
        await careUI.text(ctx, cloud, s, value, () => sessions.delete(uid));
      } else if (s.step === 'findtext') {
        if (!value || Array.from(value).length > 64) throw new Error('Pilihan pencarian maksimal 64 karakter.');
        await browseOffers(ctx, cloud, { ...s.params, query: value });
      } else if (s.step === 'looktext') {
        const id = value.replace(/^#/, '').trim().toLowerCase();
        if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(id)) {
          throw new Error('Pesanan: masukkan ID lengkap.');
        }
        cloud.commerce.myOrder(uid, id);
        sessions.delete(uid);
        await orderScreen(ctx, cloud, id);
      } else if (s.step === 'name') {
        if (!/^[\p{L}\p{N} _.-]{1,48}$/u.test(value)) throw new Error('Nama akun tidak valid (1–48 karakter).');
        set(ctx, { ...s, step: 'token', name: value });
        await prompt(ctx, '🔐 Token API', [tokenHelp]);
      } else if (s.step === 'gateway-token') {
        if (ctx.state?.cloudTokenDeleteFailed) await ctx.reply('Hapus pesan kunci yang baru dikirim untuk kedua pihak.');
        const staged = await cloud.configuration.prepareGatewayKey(uid, value);
        await confirm(ctx, '✅ Kunci QRIS tervalidasi', ['Kunci: ••••••••', 'Perubahan berlaku untuk Cloud Store.'], async c => {
          await cloud.configuration.saveGatewayKey(uid, staged);
          return salesScreen(c, cloud);
        }, 'salesconfig', true);
      } else if (s.step === 'linode-limit') {
        const limit = value.toLowerCase() === 'tanpa' ? '' : value;
        await cloud.configuration.setLinodeLimit(uid, limit);
        sessions.delete(uid);
        await view(ctx, '✅ Batas biaya tersimpan', [limit ? `Maksimal USD ${Number(limit)} per VPS per bulan.` : 'Tidak ada batas tambahan dari bot.'],
          [[cb('← API, Token & Cloud', 'admin')]]);
      } else if (s.step === 'token') {
        if (ctx.state?.cloudTokenDeleteFailed) await ctx.reply('Hapus pesan token yang baru dikirim untuk kedua pihak.');
        if (!/^[\x21-\x7e]{8,512}$/.test(value)) throw new Error('Token API tidak valid.');
        const staged = await cloud.accounts.validateDraft({
          owner: s.scope, provider: s.provider, token: value, id: s.id, actor: uid,
        });
        const summary = Object.entries(staged.info).map(([k, v]) => `${k}: ${String(v).slice(0, 100)}`);
        await confirm(ctx, '✅ Token tervalidasi', [providers[s.provider].label, s.name, 'Token: ••••••••', ...summary],
          async c => {
            cloud.accounts.save(s.scope, s.provider, s.name, staged.sealed, staged.info, staged.id, uid, staged.original);
            return accountScreen(c, cloud, s.scope, staged.id);
          }, s.staff ? 'admin' : 'dns', s.staff);
      } else if (s.step === 'rename') {
        cloud.accounts.change(s.scope, s.id, 'rename', uid, value);
        sessions.delete(uid);
        await accountScreen(ctx, cloud, s.scope, s.id);
      } else if (s.step === 'pricing') {
        const { accountId, region, size, ...rule } = JSON.parse(value);
        const fields = ['monthlyUsd','fx','margin','regionAdjustment','operations','minimum','promo','network','firewall','multiplier','sshKey','rdpImage','rdpSurcharge'];
        const cleaned = Object.fromEntries(Object.entries(rule).filter(([k]) => fields.includes(k)));
        await confirm(ctx, 'Simpan aturan harga', [`${region} · ${size}`, `Biaya USD: ${cleaned.monthlyUsd}`,
          cleaned.promo ? `Promo eksplisit: ${money(cleaned.promo)}` : 'Promo tidak aktif'], c => {
          cloud.commerce.setRule(uid, accountId, region, size, cleaned);
          return view(c, '✅ Harga tersimpan', [region, size], [[cb('Admin Cloud', 'admin')]]);
        }, 'admin', true);
      } else if (s.step === 'rdp-key') {
        const key = buyerKey(value);
        set(ctx, { step: 'hostname', staff: s.staff, selection: s.selection, orderId: s.orderId, rdpBuyerKey: key });
        await prompt(ctx, 'Masukkan hostname', ['Gunakan huruf kecil, angka, dan tanda hubung (1–32 karakter).']);
      } else if (s.step === 'hostname') {
        if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(value)) throw new Error('Hostname: gunakan huruf kecil, angka atau tanda hubung (1–32).');
        const v = s.selection;
        if (v.staffProvision) {
          await confirm(ctx, 'Konfirmasi ' + productName(v) + ' admin', [
            value + ' · Civo · ' + v.region, 'Akun: ' + v.accountName, v.os + ' · ' + v.size,
            `${v.cpu} vCPU · ${v.ram} MB · ${v.storage} GB`,
            'Jaringan: ' + v.networkName, 'Firewall: ' + v.firewallName,
            'Rp0 di bot. Civo dapat menagih biaya server.',
          ], async c => launch(c, cloud, await cloud.commerce.createStaffOrder(uid, s.orderId, v, value, s.rdpBuyerKey)), 'staffcloud', true);
          return true;
        }
        const w = TIERS[v.tier];
        await confirm(ctx, 'Ringkasan ' + productName(v), [
          `${v.provider} · ${v.region} · ${v.os}`, `${v.cpu} vCPU · ${v.ram} MB · ${v.storage} GB · IP publik`,
          `Hostname: ${value}-${s.orderId.slice(0, 8)}`,
          `${v.tier} · ${v.days} hari · ${w.days} hari garansi / ${w.replacements} replacement`,
          ...(v.product === 'rdp' ? ['Remote Desktop Ubuntu/Xfce via SSH.'] : []),
          `Harga: ${money(v.amount)} + biaya QRIS (jika ada)`, 'Konfirmasi untuk membuat invoice QRIS.',
        ], async c => {
          const res = await cloud.commerce.invoice(uid, s.orderId, v, value, s.rdpBuyerKey);
          if (res.photo) await c.replyWithPhoto(res.photo, { caption: `Invoice QRIS · ${money(res.payment.payable)}\nBayar tepat sesuai nominal.` });
          return orderScreen(c, cloud, s.orderId);
        }, v.product === 'rdp' ? 'rdp' : 'tiers');
      } else if (s.step === 'record') {
        const [name, type, content, ttl, proxy, priority] = value.split('|').map(t => t.trim());
        if (!name || !type || !content || !/^\d+$/.test(ttl || '') || (proxy && !['ya','tidak'].includes(proxy))) {
          throw new Error('Record tidak valid. Gunakan format yang ditampilkan.');
        }
        const input = { name, type: type.toUpperCase(), content, ttl: Number(ttl),
          proxied: proxy === 'ya', priority: priority && /^\d+$/.test(priority) ? Number(priority) : undefined };
        const preview = recordInput(s.account.provider, s.zone.name, input);
        const { scope, account, zone, record } = s;
        const location = `zones:${s.staff ? 's' : 'u'}:${account.id}`;
        await confirm(ctx, record ? 'Simpan perubahan DNS' : 'Buat record DNS', [
          `${preview.type} · ${preview.name}`, preview.content,
          `TTL: ${preview.ttl} · Proxy: ${preview.proxied ? 'aktif' : 'mati'}`,
        ], async c => {
          await cloud.dns.write(scope, uid, account.id, zone.id, record ? 'PUT' : 'POST', record?.id, input);
          return view(c, '✅ Record disimpan di provider', [preview.name,
            await propagation(preview.name, preview.type, preview.content, preview.proxied, undefined, preview.priority)],
          [[cb('Kembali ke zona', location)]]);
        }, location, s.staff);
      } else if (s.step === 'vpsRecord') {
        const input = { name: value, type: 'A', content: s.ip, ttl: 300, proxied: false };
        const r = recordInput(s.account.provider, s.zone.name, input);
        await confirm(ctx, 'Hubungkan domain', [`A · ${r.name} → ${r.content}`], async c => {
          const vps = await cloud.commerce.instanceAction(uid, s.id, 'details');
          if (vps.publicIp !== s.ip) throw new Error('VPS memiliki IP baru. Buka kembali wizard DNS.');
          await cloud.dns.write(uid, uid, s.account.id, s.zone.id, 'POST', null, input);
          return view(c, '✅ Record diterima provider', [r.name, await propagation(r.name, 'A', s.ip, false)],
            [[cb('Kembali', 'vps:' + s.id)]]);
        }, 'vps:' + s.id);
      } else if (s.step === 'instanceValue') {
        await confirm(ctx, 'Konfirmasi tindakan VPS', [s.action, value], async c => {
          await cloud.commerce.instanceAction(uid, s.id, s.action, value);
          return view(c, 'Permintaan diterima', [s.action], [[cb('Kembali', 'vps:' + s.id)]]);
        }, 'vps:' + s.id);
      } else if (s.step === 'claim') {
        const claim = cloud.commerce.claim(uid, s.id, value);
        sessions.delete(uid);
        await view(ctx, '✅ Klaim diajukan', [claim], [[cb('Pesanan', 'order:' + s.id)]]);
      } else if (s.step === 'refund') {
        await confirm(ctx, 'Konfirmasi pencatatan refund', [`Pesanan: ${s.id}`, 'Pastikan dana sudah dikembalikan melalui penyedia pembayaran.'], async c => {
          const row = cloud.commerce.recordRefund(uid, s.id, value);
          try { await c.telegram.sendMessage(row.customer, `Refund pesanan ${row.id} telah dicatat. Buka Layanan Saya untuk melihat status.`); }
          catch { /* status tetap tersimpan */ }
          return view(c, '✅ Refund dicatat', [row.id], [[cb('Pesanan VPS', 'stafford')]]);
        }, 'stafford', true);
      }
    } catch (err) {
      await view(ctx, '⚠️ Input belum disimpan', [message(err)], [[cb('Batalkan', 'cancel')]]);
    } finally { busy.delete(uid); }
    return true;
  }

  async function photo(ctx) {
    if (ctx.chat?.type !== 'private' || !ctx.from) return;
    const uid = own(ctx);
    const s = getSession(uid);
    const file = ctx.message?.photo?.at(-1)?.file_id;
    if (s?.step !== 'photo' || !file || busy.has(uid) || !await isStaff(ctx)) return;
    const cloud = getSystem();
    if (!cloud) return;
    await confirm(ctx, 'Simpan foto produk', [s.key], c => {
      cloud.setPhoto(uid, s.key, file);
      return view(c, '✅ Foto tersimpan', [s.key], [[cb('Foto produk', 'photos')]]);
    }, 'photos', true);
  }

  return { callback, text, scrubToken, photo };
}

module.exports = { ...createUI(), createUI };
