'use strict';

const { randomUUID } = require('node:crypto');
const path = require('node:path');
const legacy = require('../services/database');
const { system, fulfillOrders } = require('../services/cloud');
const { CloudSetupError } = require('../services/cloud/setup');
const { providers, ProviderError } = require('../services/cloud/providers');
const { TIERS, DURATIONS, ENTRY_PRICE, entrySize } = require('../services/cloud/commerce');
const { TYPES, recordInput, propagation } = require('../services/cloud/dns');
const { matchOffers, offerKey } = require('../services/cloud/experience');
const { createToolUI, appActions, dnsActions, toolSteps, sensitiveSteps } = require('./cloud-tools');
const { createCareUI, careActions, ticketSteps } = require('./cloud-care');
const { productName, buyerKey, publicIPv4, supportsDesktop } = require('../services/cloud/rdp');
const { stageInfo, renderProgress } = require('../services/desktopProgress');
const { createPanel } = require('./cloud-panel');

const cb = (label, action) => ({ text: String(label).slice(0, 64), callback_data: `ec:${action}` });
const money = v => `Rp${Number(v).toLocaleString('id-ID')}`;
const ram = mb => mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`;
const specs = ({ cpu, ram: memory, storage }) => `${cpu} core · ${ram(memory)} RAM · ${storage} GB disk`;
const sizeSpecs = s => specs({ cpu: s.cpu_cores, ram: s.ram_mb, storage: s.disk_gb });
function imageLabel(image) {
  const name = String(image.os || image.name);
  const distribution = String(image.distribution || name.split(/[ -]/)[0]);
  const family = distribution.charAt(0).toUpperCase() + distribution.slice(1);
  const version = String(image.version || name.match(/\b\d+(?:\.\d+)*\b/)?.[0] || '');
  if (!version || name.includes(version)) return { family, label: name };
  if (name === image.imageSlug || name === image.slug) return { family, label: family + ' ' + version };
  return { family, label: name + ' · ' + version };
}
const stockText = s => ({
  'AVAILABLE': 'Tersedia', 'LIMITED': 'Stok terbatas', 'TEMPORARILY DISABLED': 'Akun nonaktif',
  'OUT OF STOCK': s.reason === 'NO_COMPUTE_REGION' ? 'Tidak ada region Compute' :
    s.quota?.slots === 0 ? 'Kuota jumlah VPS habis' : s.quota?.ip === 0 ? 'Kuota IP publik habis' : 'Kuota atau spesifikasi tidak tersedia',
  'PROVIDER ERROR': ({ INVALID_TOKEN:'Token ditolak Civo', FORBIDDEN:'Token tidak punya izin untuk membaca inventaris',
    INVALID_RESPONSE:'Data inventaris atau kuota tidak lengkap', UNREACHABLE:'API Civo tidak dapat dihubungi' })[s.reason] ||
    (s.reason && /^HTTP_\d{3}$/.test(s.reason) ? 'API Civo: ' + s.reason.replace('HTTP_', 'HTTP ') : 'API Civo bermasalah'),
})[s.state] || 'Status tidak tersedia';
const date = v => new Date(v).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) + ' WIB';
const divider = '━━━━━━━━━━━━━━━━━━';
const cards = ['subslow', 'medium', 'ultra', 'panel', 'services', 'dns', 'rdp'];
const back = [cb('☁️ Cloud Store', 'home'), { text: '🏠 Home', callback_data: 'menu_home' }];
const adminSettings = { text: '← Settings Admin', callback_data: 'adm_settings' };
const descriptions = {
  invoice_creating: 'Sedang membuat invoice', invoice_unknown: 'Invoice belum terverifikasi; hubungi support.',
  pending: 'Menunggu pembayaran', paid: 'Pembayaran terverifikasi. VPS masuk antrean pembuatan otomatis.', expired: 'Invoice kedaluwarsa / dibatalkan',
  staff_approved: 'Pembuatan internal admin disetujui',
  wallet_pending: 'Pembayaran saldo sedang dipastikan. Jangan bayar lagi.',
  wallet_declined: 'Saldo kurang. Tidak ada saldo yang dipotong.',
  wallet_refunding: 'Pengembalian dana ke saldo sedang diproses.',
  stock_review: 'Stok berubah. Dana tetap dicatat; hubungi support untuk opsi atau refund.',
  payment_review: 'Pembayaran perlu diperiksa admin', provisioning: 'Sedang membuat VPS', uncertain: 'Status VPS perlu diperiksa admin',
  refunded: 'Pengembalian dana selesai',
  active: 'VPS tercatat', deleting: 'Sedang menghapus VPS', deleted: 'VPS dihapus', delete_review: 'Penghapusan perlu diperiksa admin',
};
const claimVerdicts = {
  unchecked: 'Menunggu cek Civo', fault: 'Civo melaporkan kegagalan', running: 'VPS masih aktif di Civo',
  stopped: 'VPS berhenti; perlu peninjauan penyebab', unknown: 'Status Civo belum dapat dipastikan',
  transition: 'Status VPS belum menunjukkan kegagalan',
};
const claimStates = {
  pending: 'Dalam pemeriksaan', approved: 'Disetujui', rejected: 'Ditolak',
  replacing: 'Sedang membuat pengganti', uncertain: 'Status penggantian perlu diperiksa',
  completed: 'VPS pengganti tercatat',
};
const protectedView = async (ctx, text) => ctx.reply(text, { protect_content: true });
const orderFilters = { all: 'Semua', awaiting: 'Menunggu pembayaran', paid: 'Sudah dibayar', attention: 'Perlu tindakan', finished: 'Selesai / ditutup' };
const sorts = { price: 'Termurah', ram: 'RAM terbesar', cpu: 'CPU terbanyak' };

function createUI({ getSystem = system, db = legacy, fulfill = fulfillOrders, now = Date.now, catalogWaitMs = 6500, catalogLoadingMs = 300 } = {}) {
  const sessions = new Map();
  const busy = new Map();
  const catalogLoads = new Map();
  const panel = createPanel(now);
  function begin(uid) {
    const operation = Symbol();
    busy.set(uid, operation);
    return () => { if (busy.get(uid) === operation) busy.delete(uid); };
  }
  const acknowledge = (ctx, text) => Promise.resolve().then(() => ctx.answerCbQuery(text)).catch(() => {});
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
    const { compact, ...telegramOptions } = options;
    const opts = { ...telegramOptions, reply_markup: { inline_keyboard: compact ? rows : [...rows, back] } };
    return options.protect_content ? ctx.reply(text, opts) : panel.text(ctx, text, opts);
  }
  function picture(ctx, photo, title, lines, rows) {
    return panel.photo(ctx, photo, { caption: [title, divider, ...lines].join('\n'),
      reply_markup: { inline_keyboard: [...rows, back] } });
  }
  async function card(ctx, cloud, key, title, lines, rows) {
    const local = { source: path.join(__dirname, '..', 'assets', 'cloud', key + '.png') };
    try { return await picture(ctx, cloud?.photo?.(key) || local, title, lines, rows); }
    catch { return view(ctx, title, lines, rows); }
  }
  function desktopProgress(ctx, os, stage, rows) {
    const { headline, summary } = stageInfo('linux', stage, os);
    return picture(ctx, { source: renderProgress('linux', stage, os), filename: 'rdp-progress.png' }, headline, [os, summary], rows);
  }
  function pricePrompt(ctx, choice, mode = 'manual', previous) {
    const s = set(ctx, { step:'priceamount', staff:true, choice, mode, returnTo:previous });
    const lines = [
      `${choice.accountName} · ${choice.region} · ${choice.size}`, specs(choice),
      mode === 'manual' ? 'Ketik dua angka rupiah: modal total 30 hari lalu harga dasar SUBSLOW 30 hari. Contoh: 100000 125000.' :
        'Ketik modal total 30 hari dalam rupiah. Contoh: 100000.',
      'Masukkan biaya IP, bandwidth, dan biaya lain dalam modal.',
      ...(mode === 'entry' ? ['Harga Rp5.000 untuk SUBSLOW 30 hari bisa lebih rendah dari modal. Nominal disetujui pada konfirmasi.'] : []),
    ];
    return view(ctx, 'Masukkan modal dan harga VPS', lines, [
      [cb('Harga hemat (+5%)', 'pricemode:' + s.nonce + ':value'),
        ...(entrySize(choice.cpu, choice.ram) ? [cb('Promo 1 GB · Rp5.000', 'pricemode:' + s.nonce + ':entry')] : [])],
      [cb('Harga manual', 'pricemode:' + s.nonce + ':manual'), cb('Kembali', backAction(s) || 'pricing')],
    ]);
  }
  const own = ctx => ctx.from.id;
  const isStaff = ctx => db.isAdmin(own(ctx));
  const isOwner = ctx => db.isOwner?.(own(ctx));
  const tokenHelp = 'Kirim token di chat pribadi ini. Bot akan mencoba menghapus pesannya segera. Jika masih terlihat, hapus untuk kedua pihak. Jika terkirim di grup atau chat lain, cabut dan buat token pengganti.';
  const backAction = session => typeof session?.returnTo === 'function' ? 'prev:' + session.nonce : session?.returnTo;
  const prompt = (ctx, title, lines) => {
    const session = getSession(own(ctx));
    const previous = backAction(session);
    return view(ctx, title, lines, [[cb(previous ? 'Kembali' : 'Batalkan', previous || (session?.staff ? 'admin' : 'cancel'))]]);
  };
  function menu(ctx, title, intro, items, format, pick, returnTo, staff = false, extra = [], describe) {
    const s = set(ctx, { step: 'picker', items, title, intro, format, pick, returnTo, staff, extra, describe });
    return page(ctx, s, 0);
  }
  function page(ctx, s, p) {
    const pages = Math.max(1, Math.ceil(s.items.length / 6));
    if (!Number.isInteger(p) || p < 0 || p >= pages) return;
    s.page = p;
    const visible = s.items.slice(p * 6, p * 6 + 6);
    const rows = visible.map((v, i) => [cb(s.format(v), `pick:${s.nonce}:${p * 6 + i}`)]);
    const nav = [];
    if (p) nav.push(cb('←', `page:${s.nonce}:${p - 1}`));
    if (p + 1 < pages) nav.push(cb('→', `page:${s.nonce}:${p + 1}`));
    if (nav.length) rows.push(nav);
    rows.push(...s.extra);
    if (s.returnTo) rows.push([cb('Kembali', backAction(s))]);
    const details = s.describe ? visible.flatMap((v, i) => ['', s.describe(v, p * 6 + i + 1)]) : [];
    return view(ctx, s.title, [...s.intro, ...details, ...(pages > 1 ? ['', `Halaman ${p + 1}/${pages}`] : [])], rows);
  }
  function confirm(ctx, title, lines, fn, cancel, staff = false) {
    const s = set(ctx, { step: 'confirm', fn, staff, returnTo: cancel });
    return view(ctx, title, lines, [[cb('✅ Konfirmasi', 'yes:' + s.nonce), cb('Kembali', backAction(s))]]);
  }
  function chooseOS(ctx, title, lines, images, pick, previous, staff = false) {
    const families = new Map();
    for (const image of images) {
      const os = imageLabel(image);
      if (!families.has(os.family)) families.set(os.family, []);
      families.get(os.family).push({ ...os, image });
    }
    const entries = [...families.entries()];
    const versions = (c, os, goBack) => {
      const counts = new Map();
      for (const item of os[1]) counts.set(item.label, (counts.get(item.label) || 0) + 1);
      return menu(c, 'Pilih versi · ' + os[0], lines, os[1], item => counts.get(item.label) > 1 ?
        item.label + ' · ' + (item.image.slug || item.image.imageSlug || item.image.id || item.image.image) : item.label,
      (cc, item) => pick(cc, item.image, backToVersions => versions(backToVersions, os, goBack)), goBack, staff);
    };
    const showFamilies = c => menu(c, title, lines, entries,
      ([family, items]) => items.length === 1 ? items[0].label : `${family} · ${items.length} versi`,
      (cc, os) => os[1].length === 1 ? pick(cc, os[1][0].image, showFamilies) : versions(cc, os, showFamilies), previous, staff);
    if (entries.length === 1 && entries[0][1].length > 1) return versions(ctx, entries[0], previous);
    return showFamilies(ctx);
  }
  const careUI = createCareUI({ cb, view, menu, own, set, confirm, prompt, date, now });
  const toolsUI = createToolUI({ cb, view, menu, own, set, confirm, prompt, date, tokenHelp });

  async function accountScreen(ctx, cloud, scope, id) {
    const account = cloud.accounts.get(scope, id);
    if (!account) return view(ctx, 'API & CLOUD MANAGEMENT', ['Akun tidak ditemukan.']);
    const tag = scope === 0 ? 's' : 'u';
    const info = JSON.parse(account.info);
    const fields = Object.entries(info).filter(([k]) => k !== 'zone').map(([k, v]) => `${k}: ${String(v).slice(0, 100)}`);
    if (info.zone) fields.push('Zona: ' + info.zone.name, 'Zone ID: ' + info.zone.id);
    const rows = [[cb('Uji koneksi', `health:${tag}:${id}`), cb('Ganti token', `rotate:${tag}:${id}`)],
      [cb('Ubah nama', `rename:${tag}:${id}`), cb(account.enabled ? 'Nonaktifkan' : 'Aktifkan', `toggle:${tag}:${id}`)],
      [cb('Hapus akun', `delete:${tag}:${id}`)]];
    if (['cloudflare', 'civo'].includes(account.provider)) rows.push([cb('Zona DNS', `zones:${tag}:${id}`),
      ...(scope !== 0 && account.provider === 'cloudflare' ? [cb('Buat subdomain', 'cfquick:' + id)] : [])]);
    if (scope === 0 && account.provider === 'civo') rows.push(
      [cb('Buat VPS · Rp0 di bot', 'staffcat:vps:' + id), cb('Atur harga', 'pricing:' + id)],
      [cb('Inventaris', 'inventory:' + id), cb('Daftar VPS', 'instances:' + id)]);
    rows.push([cb('← Daftar akun', 'accounts:' + tag)]);
    return view(ctx, providers[account.provider].label, [
      account.name, `ID: ${id}`, 'Token: ••••••••', `Status: ${account.enabled ? account.health : 'nonaktif'}`,
      `Pemeriksaan: ${date(account.checked_at)}`, ...fields,
    ], rows);
  }

  async function orderScreen(ctx, cloud, id, qrImage) {
    const row = cloud.commerce.myOrder(own(ctx), id);
    const p = cloud.commerce.payment(id);
    const c = row.config;
    if (c.staffProvision && !await isStaff(ctx)) throw new Error('Akses khusus admin.');
    const w = cloud.commerce.warranty(id);
    const rows = [];
    if (row.state === 'pending') {
      const link = cloud.commerce.qrDetails?.(own(ctx), id)?.payUrl;
      rows.push([cb('Periksa QRIS', 'pay:' + id),
        qrImage ? cb('Kembali ke pesanan', 'order:' + id) : cb('Tampilkan QR', 'qr:' + id)]);
      if (link) rows.push([{ text: 'Buka halaman pembayaran QRIS', url: link }]);
    }
    if (row.state === 'payment_review') rows.push([cb('Periksa ulang QRIS', 'pay:' + id)]);
    if (row.state === 'wallet_declined') rows.push([{ text: 'Isi saldo', callback_data: 'wal_deposit' },
      cb('Beli lagi', c.product === 'rdp' ? 'rdp' : 'tiers')]);
    if (c.staffProvision && ['staff_approved','stock_review'].includes(row.state)) {
      rows.push([cb('Buat VPS admin', 'provision:' + id)]);
    } else if (row.state === 'stock_review') {
      rows.push([cb('Lihat alternatif', 'alternatives:' + id), cb('Coba stok lagi', 'stockretry:' + id)]);
      if (c.paymentMethod === 'wallet') rows.push([cb('Kembalikan ke saldo', 'wrefund:' + id)]);
    } else if (['paid','provisioning','wallet_pending','wallet_refunding'].includes(row.state)) {
      rows.push([cb('Muat ulang status', 'order:' + id)]);
    }
    if (row.state === 'active') rows.push(c.product === 'rdp' ?
      [cb('🖥 Akses Desktop RDP', 'rdpaccess:' + id), cb('Kelola VPS', 'vps:' + id)] : [cb('Kelola VPS', 'vps:' + id)]);
    if (row.state === 'active' && c.product !== 'rdp' && cloud.apps) rows.push(
      [cb('🧰 Instal aplikasi (opsional)', 'apps:' + id), cb('Riwayat instalasi', 'appslog:' + id)]);
    if (w) rows.push([cb('Garansi & klaim', 'warranty:' + id)]);
    rows.push(row.paid_at ? [cb('🧾 Unduh struk', 'receipt:' + id), cb('📍 Lacak pesanan', 'timeline:' + id)] :
      [cb('📍 Lacak pesanan', 'timeline:' + id)]);
    const nickname = cloud.care?.aliases(own(ctx))[id];
    const rdpState = c.product === 'rdp' && row.state === 'active' ? cloud.rdp.status(own(ctx), id)?.state : null;
    const title = '📦 Pesanan ' + productName(c);
    const lines = [
      ...(row.state === 'pending' ? ['3/4 · Bayar invoice QRIS'] : ['paid','provisioning'].includes(row.state) ? ['4/4 · Pembuatan otomatis'] : []),
      `#${id}`, c.staffProvision && row.state === 'stock_review' ? 'Stok berubah. Periksa akun atau konfigurasi di menu admin.' : descriptions[row.state] || row.state,
      ...(rdpState ? [rdpState === 'ready' ? 'Desktop: pemeriksaan koneksi lulus.' :
        rdpState === 'review' ? 'Desktop: perlu diperiksa admin.' : 'Desktop: menunggu instalasi dan pemeriksaan koneksi.'] : []),
      [c.tier, c.provider, c.region, c.os].filter(Boolean).join(' · '),
      specs(c) + (c.days ? ` · ${c.days} hari` : ''),
      nickname ? `${nickname} · ${c.hostname}` : c.hostname,
      c.staffProvision ? 'Rp0 di bot. Civo dapat menagih biaya server.' : `Harga: ${money(row.amount)}`,
      ...(p?.payable ? c.paymentMethod === 'wallet' ? [`Total saldo: ${money(p.payable)}`] :
        [`Total QRIS: ${money(p.payable)}`, ...(p.expires_at != null ? [`Invoice: ${date(p.expires_at)}`] : [])] : []),
      ...(qrImage ? ['Bayar tepat sesuai total QRIS.'] : []),
      ...(row.paid_at && row.state === 'active' ? [`Akhir periode: ${date(row.paid_at + c.days * 86_400_000)}`] : []),
    ];
    const buttons = [...rows, [cb('🎫 Bantuan pesanan', 'tkcreate:' + id), cb('Layanan Saya', 'orders')]];
    return qrImage ? picture(ctx, qrImage, title, lines, buttons) : view(ctx, title, lines, buttons);
  }

  function claimEvidence(c) {
    return [
      claimVerdicts[c.verdict] || claimVerdicts.unchecked,
      ...(c.provider_status ? ['Status dari Civo: ' + c.provider_status] : []),
      ...(c.next_at && c.state === 'pending' ? ['Bot akan memeriksa ulang setelah jeda.'] : []),
      ...(!c.next_at && c.state === 'pending' && ['unknown','stopped','transition','running'].includes(c.verdict) ?
        ['Cek ulang bila kondisi berubah, atau hubungi bantuan.'] : []),
    ];
  }

  async function warrantyScreen(ctx, cloud, id) {
    const order = cloud.commerce.myOrder(own(ctx), id);
    const w = cloud.commerce.warranty(id);
    if (!w) throw new Error('Klaim: garansi tidak ditemukan.');
    const open = w.claims.find(c => ['pending','approved','replacing','uncertain'].includes(c.state));
    const canClaim = !open && order.state === 'active' && w.remaining > 0 && w.expires_at > now();
    const rows = [];
    if (canClaim) rows.push([cb('Ajukan klaim', 'claim:' + id)]);
    if (open?.state === 'pending') rows.push([cb('Cek ulang status Civo', 'wcheck:' + open.id)]);
    rows.push([cb('← Pesanan', 'order:' + id)]);
    return view(ctx, '🛡 Garansi VPS', [
      `Tier ${order.config.tier} · berlaku hingga ${date(w.expires_at)}`, `Sisa penggantian: ${w.remaining}/${w.allowance}`,
      ...(open ? [`Klaim: ${claimStates[open.state] || open.state}`, ...claimEvidence(open)] : []),
      ...w.claims.filter(c => c.id !== open?.id).slice(0, 8).map(c => `${c.id.slice(0, 8)} · ${claimStates[c.state] || c.state}`),
    ], rows);
  }

  function askHostname(ctx, data) {
    set(ctx, { ...data, step: 'hostname' });
    return prompt(ctx, 'Masukkan hostname', [
      '2/4 · Nama VPS', 'Gunakan huruf kecil, angka, dan tanda hubung (1–32 karakter).',
    ]);
  }

  function selectOffer(ctx, selection, returnTo) {
    const data = { selection, staff: Boolean(selection.staffProvision), orderId: randomUUID(), returnTo };
    if (selection.product === 'rdp') {
      set(ctx, { ...data, step: 'rdp-key' });
      return prompt(ctx, '🔑 Public key untuk RDP Linux', [
        'Buat kunci di komputer Anda: ssh-keygen -t ed25519',
        'Kirim isi file .pub (satu baris yang diawali ssh-ed25519). Simpan private key di perangkat Anda.',
        'Kunci ini digunakan untuk membuka terowongan RDP.',
      ]);
    }
    return askHostname(ctx, data);
  }

  async function staffCatalog(ctx, cloud, product, accountId, pricing = false) {
    const uid = own(ctx);
    const accounts = (await cloud.commerce.staffCatalog(uid, product)).filter(a => !accountId || a.id === accountId);
    const rdpPricing = pricing && product === 'rdp';
    const restart = rdpPricing ? 'rdpprice' : pricing ? 'pricing' : 'staffcat:' + product;
    const title = rdpPricing ? '💲 Atur Harga RDP Linux' : pricing ? '💲 Atur Harga VPS Civo' : product === 'rdp' ? '🖥 Buat RDP Linux · Admin' : '🖥 Buat VPS Civo · Admin';
    if (!accounts.length) return view(ctx, 'Buat layanan admin', ['Tambahkan atau aktifkan akun Civo terlebih dahulu.'],
      [[cb('Tambah Akun API', 'add:s'), cb('Kelola Akun', 'accounts:s')]]);
    const pickOnly = (c, name, lines, items, label, next, previous = restart) => items.length === 1 ?
      next(c, items[0]) : menu(c, name, lines, items, label, next, previous, true);
    const chooseAccount = async (c, a) => {
      const stock = await cloud.commerce.staffCatalog(uid, product, a.id);
      if (!stock.length) {
        const reasons = await cloud.accounts.inventory(a.id);
        return view(c, title, [a.name, ...reasons.slice(0, 8).map(s => `${s.region || 'Akun'}: ${['LIMITED','AVAILABLE'].includes(s.state) ?
          s.networks.some(n => s.firewalls.some(f => f.network === n.id)) ? 'Tidak ada OS atau ukuran yang cocok' :
            'Jaringan belum punya firewall yang cocok' : stockText(s)}`)],
        [[cb('Cek Inventaris Civo', 'inventory:' + a.id), cb('Coba lagi', restart)],
          [cb('Kelola Akun & Token', 'accounts:s')]]);
      }
      return pickOnly(c, 'Pilih region · Civo', [a.name], stock, v => `${v.region} · ${v.sizes.length} ukuran`, (c, v) => {
        const fits = (size, img) => !(Number.isSafeInteger(img.bytes) && img.bytes > size.disk_gb * 1e9) &&
          (product === 'vps' || supportsDesktop(img, size));
        const sizes = v.sizes.filter(size => v.images.some(img => fits(size, img)));
        const chooseNetwork = (c, size, img, previous = showSizes) => {
          const networks = v.networks.filter(n => v.firewalls.some(f => f.network === n.id));
          const showNetworks = cc => pickOnly(cc, 'Pilih jaringan · ' + v.region, [sizeSpecs(size)], networks, n => n.name || n.id, (cc, n) => {
            const firewalls = v.firewalls.filter(f => f.network === n.id);
            const showFirewalls = ccc => pickOnly(ccc, 'Pilih firewall', [n.name || n.id], firewalls, f => f.name || f.id, (ccc, f) => {
              const choice = {
                provider: 'civo', accountId: a.id, accountName: a.name, region: v.region, size: size.name,
                cpu: size.cpu_cores, ram: size.ram_mb, storage: size.disk_gb,
                network: n.id, firewall: f.id, networkName: n.name || n.id, firewallName: f.name || f.id,
              };
              const goBack = firewalls.length > 1 ? showFirewalls : networks.length > 1 ? showNetworks : previous;
              if (!pricing) return selectOffer(ccc, { ...choice, staffProvision: true, product, image: img.id, os: imageLabel(img).label }, goBack);
              return pricePrompt(ccc, choice, 'manual', goBack);
            }, networks.length > 1 ? showNetworks : previous);
            return showFirewalls(cc);
          }, previous);
          return showNetworks(c);
        };
        const rdpPrice = (cc, size, img, previous) => {
          const choice = { accountId: a.id, accountName: a.name, region: v.region, size: size.name, image: img.id, os: imageLabel(img).label };
          set(cc, { step: 'rdppriceamount', staff: true, choice, returnTo: previous });
          return prompt(cc, 'Biaya tambahan RDP Linux', [
            `${a.name} · ${v.region} · ${sizeSpecs(size)} · ${choice.os}`,
            'Atur harga VPS dasar dulu. Ketik tambahan per 30 hari dalam rupiah, misalnya 20000. Ketik 0 jika tanpa tambahan.',
          ]);
        };
        const chooseSizeOS = (cc, size) => chooseOS(cc, 'Pilih OS · ' + v.region, [sizeSpecs(size)],
          v.images.filter(img => fits(size, img)), (ccc, img, previous) => rdpPricing ? rdpPrice(ccc, size, img, previous) : chooseNetwork(ccc, size, img, previous), showSizes, true);
        const showSizes = cc => menu(cc, title, [`${a.name} · ${v.region}`, pricing ? 'Pilih spesifikasi yang akan ditampilkan di katalog.' :
          'Rp0 di bot. Penggunaan server ditagih oleh Civo.'], sizes, size => `${size.name} · ${sizeSpecs(size)}`,
        (ccc, size) => pricing && !rdpPricing ? chooseNetwork(ccc, size) : chooseSizeOS(ccc, size), pricing ? 'admin' : 'staffcloud', true);
        return showSizes(c);
      });
    };
    return pickOnly(ctx, title, ['Pilih akun Civo yang akan digunakan.'], accounts, a => a.name, chooseAccount);
  }

  async function catalogStatus(ctx, cloud) {
    const result = await cloud.commerce.inspectCatalog(own(ctx));
    const names = new Map(cloud.accounts.all(0).map(a => [a.id, a.name]));
    const cfg = cloud.configuration;
    const gateway = cfg.gatewayStatus();
    const hasWallet = cfg.walletAvailable === true;
    const rows = [
      [cb('Atur Harga VPS', 'pricing'), cb('Penjualan & QRIS', 'salesconfig')],
      [cb('Buka katalog pelanggan', 'tiers'), cb('Kelola Akun', 'accounts:s')],
    ];
    return menu(ctx, '📋 Status Katalog VPS', [
      `SUBSLOW · 30 hari · ${result.items.length} penawaran dengan harga dan stok valid`,
      `Pembelian: ${result.disabled ? 'ditutup' : 'dibuka'} · QRIS: ${gateway.ready ? 'siap' : 'belum siap'}`,
      ...(result.status.length ? ['Pilih akun dan region untuk melihat penyebab paket tidak tampil.'] : ['Belum ada akun Civo di bot.']),
    ], result.status,
    s => `${names.get(s.account)} · ${s.region || '-'} · ${s.ready ? s.ready + ' siap' : '0 paket'}`,
    (c, s) => view(c, 'Status Katalog · ' + (s.region || 'Civo'), [
      names.get(s.account), stockText(s),
      ...(s.missingFirewall ? ['Siapkan firewall pada jaringan yang dipilih di akun/region Civo ini.'] : []),
      `Siap: ${s.ready} · Belum ada harga: ${s.missingPrice}`,
      `Jaringan/firewall/SSH key tidak cocok: ${s.invalidNetwork}`,
      `Harga tidak valid atau di luar batas QRIS: ${s.invalidAmount}`,
    ], rows), 'admin', true, rows);
  }

  function afterPayment(ctx, cloud, row) {
    void cloud.experience?.dispatch(ctx.telegram, row.id).catch(() => {});
    void fulfill(cloud).catch(() => {});
  }

  async function launch(ctx, cloud, row) {
    const uid = own(ctx);
    const id = row.id;
    if (row.config.product === 'rdp' && ['paid','staff_approved','stock_review'].includes(row.state)) {
      await desktopProgress(ctx, row.config.os, 'provision', [[cb('Lihat status pesanan', 'order:' + id)]]);
    }
    await cloud.commerce.provision(uid, id);
    return orderScreen(ctx, cloud, id);
  }

  async function salesScreen(ctx, cloud) {
    const cfg = cloud.configuration;
    const gateway = cfg.gatewayStatus();
    const hasWallet = cfg.walletAvailable === true;
    const owner = await isOwner(ctx);
    const row = (product, label) => [cb((cfg.wanted(product) ? 'Jeda ' : 'Aktifkan ') + label,
      'saleflag:' + product + ':' + (cfg.wanted(product) ? 'off' : 'on'))];
    return view(ctx, '💳 Penjualan Cloud', [
      `QRIS: ${gateway.ready ? gateway.source === 'server' ? 'Siap · dari settings.js' : 'Siap · diatur oleh Owner' : 'Belum tersedia'}`,
      `VPS: ${cfg.canSell('vps') ? 'Aktif' : 'Nonaktif'} · RDP Linux: ${cfg.canSell('rdp') ? 'Aktif' : 'Nonaktif'}`,
      ...(hasWallet ? ['Metode pembayaran: saldo bot' + (gateway.ready ? ' atau QRIS.' : '. QRIS belum tersedia.')] : []),
      'Jeda penjualan menghentikan pembayaran baru. Pesanan yang sudah dibayar tetap dapat diproses.',
      ...(!gateway.ready ? ['Owner dapat menyiapkan kunci QRIS ApexID dari menu ini.'] : []),
    ], [
      ...((gateway.ready || hasWallet) && !(cfg.canSell('vps') && cfg.canSell('rdp')) ?
        [[cb('✅ Aktifkan VPS + RDP', 'saleflag:all:on')]] : []),
      ...(owner && !gateway.ready ? [[cb('🔑 Atur QRIS', 'gatewaykey')]] : []),
      ...(owner && gateway.source === 'telegram' && gateway.defaultReady ?
        [[cb('Gunakan QRIS dari settings.js', 'gatewaydefault'), cb('Ganti QRIS', 'gatewaykey')]] : []),
      row('vps', 'VPS'), row('rdp', 'RDP Linux'),
      ...(gateway.ready ? [[cb('Uji koneksi QRIS', 'gatewaytest')]] : []),
      [cb('← API, Token & Cloud', 'admin')],
    ]);
  }

  function offerDetails(ctx, selection, purchaseOpen = true, returnTo) {
    const s = set(ctx, { step: 'offer', selection, purchaseOpen,
      returnTo: returnTo || `${selection.product === 'rdp' ? 'rdpcatalog' : 'catalog'}:${selection.tier}:${selection.days}` });
    const rows = purchaseOpen ? [[cb('Lanjut beli', 'buyoffer:' + s.nonce), cb('♡ Simpan favorit', 'saveoffer:' + s.nonce)]] :
      [[cb('♡ Simpan favorit', 'saveoffer:' + s.nonce)]];
    return view(ctx, '🛒 Ringkasan paket · ' + productName(selection), [
      '2/4 · Konfigurasi',
      `Paket: ${selection.tier} · ${selection.days} hari`,
      `Spesifikasi: ${specs(selection)}`,
      `Lokasi: ${selection.provider.toUpperCase()} · ${selection.region}`,
      `OS: ${imageLabel(selection).label}`,
      `Garansi: ${TIERS[selection.tier].days} hari · ${TIERS[selection.tier].replacements}× penggantian`,
      '',
      `Subtotal: ${money(selection.amount)} · pilih metode pembayaran saat checkout`,
      ...(!purchaseOpen ? ['Pembelian belum dibuka. Harga dapat dilihat.'] : []),
      ...(selection.product === 'rdp' ? ['Desktop Ubuntu + Xfce melalui terowongan SSH.'] : []),
      ...(selection.product !== 'rdp' ? [selection.sshKey ? 'Akses memakai kunci SSH yang dikonfigurasi untuk paket ini.' :
        'Civo membuat password awal acak dan bot mengirim akses saat VPS siap.'] : []),
    ], [...rows, [cb('← Ubah paket atau OS', backAction(s))]], { compact: true });
  }

  async function waitForCatalog(ctx, cloud, params, mode, pageNumber) {
    const uid = own(ctx);
    const stop = new AbortController();
    const job = { stop, loading: null, anchor: ctx.callbackQuery?.message?.message_id };
    catalogLoads.set(uid, job);
    const cancelled = new Promise(resolve => stop.signal.addEventListener('abort', () => resolve({ cancelled: true }), { once: true }));
    const { tier, days, product = 'vps' } = params;
    // Inventory reads can finish and warm the shared cache after the UI deadline.
    const fetch = Promise.resolve().then(() =>
      cloud.commerce.catalog(tier, days, false, product, false, { showPaused: true })
    ).then(value => ({ value }), () => ({ unavailable: true }));
    let loadingTimer, deadlineTimer;
    const delay = new Promise(resolve => { loadingTimer = setTimeout(() => resolve(null), catalogLoadingMs); });
    const deadline = new Promise(resolve => { deadlineTimer = setTimeout(() => resolve({ slow: true }), catalogWaitMs); });
    try {
      let result = await Promise.race([fetch, delay, deadline, cancelled]);
      if (stop.signal.aborted) return null;
      if (!result) {
        job.loading = view(ctx, '⏳ Memuat katalog VPS', ['Sedang memeriksa harga dan stok dari Civo.'],
          [[cb('Batalkan', 'home')]]).then(() => null, error => ({ error }));
        // Keep edits in order, but never wait for the provider after the user goes back.
        result = await Promise.race([fetch, deadline, cancelled]);
        const failed = await job.loading;
        if (failed && !stop.signal.aborted) throw failed.error;
      }
      if (result.cancelled || stop.signal.aborted) return null;
      if (result.value) return result.value;
      const retry = set(ctx, { step: 'catalogRetry', params, mode, pageNumber });
      await view(ctx, '☁️ Katalog VPS belum tersedia', [
        result.slow ? 'Civo belum selesai mengirim data stok. Coba lagi sebentar lagi.' :
          'Katalog tidak bisa dimuat saat ini. Coba lagi atau hubungi admin jika masih berulang.',
      ], [[cb('🔄 Coba lagi', 'catalogretry:' + retry.nonce)], [cb('← Cloud Store', 'home')]]);
      return null;
    } finally {
      clearTimeout(loadingTimer);
      clearTimeout(deadlineTimer);
      if (catalogLoads.get(uid) === job) catalogLoads.delete(uid);
    }
  }

  async function browseOffers(ctx, cloud, params, mode = 'browse', pageNumber = 0) {
    const { tier, days, query = '', sort = 'price', product = 'vps', memory = 0, region = '' } = params;
    const prefix = product === 'rdp' ? 'rdpcatalog:' : 'catalog:';
    const found = await waitForCatalog(ctx, cloud, params, mode, pageNumber);
    if (!found) return;
    const groups = new Map();
    const within = o => (!memory || o.ram === memory) && (!region || o.region === region);
    const priced = found.items.filter(within);
    for (const offer of matchOffers(priced, query, sort)) {
      const key = JSON.stringify([offer.region, offer.size, offer.cpu, offer.ram, offer.storage, offer.amount]);
      if (!groups.has(key)) groups.set(key, { ...offer, images: [] });
      groups.get(key).images.push(offer);
    }
    const offers = [...groups.values()];
    const describeOffer = (v, i) => `${i}. ${money(v.amount)} / ${v.days} hari · ${specs(v)}\n    Civo ${v.region} · ${v.images.length === 1 ? String(v.os).slice(0, 65) : v.images.length + ' pilihan OS'} · ${stockText(v)}`;
    let s;
    const goBack = c => browseOffers(c, cloud, params, 'browse', s?.page ?? pageNumber);
    const pick = (c, v) => {
      const showOS = cc => chooseOS(cc, 'Pilih OS · Civo ' + v.region,
        [specs(v), `${money(v.amount)} / ${v.days} hari sebelum biaya QRIS`], v.images,
        (ccc, item, previous) => offerDetails(ccc, item, !found.disabled, previous), goBack);
      return v.images.length === 1 ? offerDetails(c, v.images[0], !found.disabled, goBack) : showOS(c);
    };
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
        ...(!top.length ? ['Belum ada konfigurasi yang cocok.'] : []),
      ], top, (v) => `Lihat ${v.region} · ${v.size}`, pick, goBack, false, [], describeOffer);
    }
    const inventory = found.liveSizes || [];
    const pricedSizes = new Set(found.items.map(v => JSON.stringify([v.region, v.size])));
    const unpriced = [...new Map(inventory.filter(v => within(v) && !pricedSizes.has(JSON.stringify([v.region,v.size])))
      .map(v => [JSON.stringify([v.region,v.size]),v])).values()];
    s = set(ctx, {
      step: 'picker', items: offers, title: product === 'rdp' ? '🖥 Paket RDP Linux' : '☁️ Paket VPS Civo',
      intro: [`1/4 · Pilih paket · ${tier} · ${days} hari · ${sorts[sort]}`,
        `Garansi ${TIERS[tier].days} hari · ${TIERS[tier].replacements}× replacement`, query ? `Pencarian: ${query}` : '',
        [region ? 'Region: ' + region : '', memory ? `RAM: ${ram(memory)}` : ''].filter(Boolean).join(' · '),
        offers.length ? `${offers.length} paket · harga dasar` :
          query ? 'Tidak ada paket yang cocok dengan pencarian.' : 'Belum ada paket dengan harga dan stok yang bisa ditampilkan.',
        found.disabled ? 'Pembelian belum dibuka.' : '',
        found.status?.some(v => v.state === 'PROVIDER ERROR') ? 'Stok sebagian akun belum bisa diperiksa di Civo.' : '',
        !query && unpriced.length ? `${unpriced.length} ukuran lain terdeteksi dari Civo. Harga belum tersedia.` : '',
        offers.some(o => o.entryPromo) ? 'Promo 1 GB / 1 core berlaku untuk 30 hari.' : ''].filter(Boolean),
      format: v => `${money(v.amount)} · ${v.cpu} core · ${ram(v.ram)} RAM · ${v.storage} GB · ${v.region}`,
      pick, describe: describeOffer, params, memories: [...new Set([...inventory, ...found.items].map(v => v.ram))].sort((a,b) => a-b),
      regions: [...new Set([...inventory, ...found.items].map(v => v.region))].sort(),
      unpriced: query ? [] : unpriced, returnTo: product === 'rdp' ? 'rdp' : 'home',
    });
    s.extra = [
      Object.keys(TIERS).map(t => cb((tier === t ? '✓ ' : '') + t, prefix + t + ':' + days)),
      DURATIONS.map(d => cb((days === d ? '✓ ' : '') + d + ' hari', prefix + tier + ':' + d)),
      [cb('🔎 Cari', 'find:' + s.nonce), cb('↕ Urutkan', 'sort:' + s.nonce)],
      ...(s.memories.length || s.regions.length ? [[
        ...(s.memories.length ? [cb(memory ? `💾 RAM: ${ram(memory)}` : '💾 Pilih RAM', 'ramfilter:' + s.nonce)] : []),
        ...(s.regions.length ? [cb(region ? '🌍 Region: ' + region : '🌍 Pilih region', 'regionfilter:' + s.nonce)] : []),
      ]] : []),
      ...(s.unpriced.length ? [[cb('Ukuran Civo tanpa harga', 'unpriced:' + s.nonce)]] : []),
      [cb('⚖ Bandingkan', 'compare:' + s.nonce), cb('♡ Favorit', 'favorites')],
      ...(query ? [[cb('Hapus pencarian', 'clearfind:' + s.nonce)]] : []),
      ...(await isStaff(ctx) ? [[cb('📋 Cek Katalog', 'catcheck'), cb('🖥 Buat VPS Admin', 'staffcat:vps')]] : []),
    ];
    return page(ctx, s, Math.min(pageNumber, Math.max(0, Math.ceil(offers.length / 6) - 1)));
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

  async function deliver(ctx, cloud, id, retry = false) {
    const state = await cloud.commerce.sendAccess(ctx.telegram, own(ctx), id, { retry });
    return view(ctx, '🔐 Akses VPS', [{
      sent: 'Detail akses dikirim lewat pesan pribadi terlindungi.',
      already: 'Detail akses sudah dikirim. Periksa pesan pribadi dari bot; sandi yang terkirim tidak disimpan lagi.',
      waiting: 'Civo masih menyiapkan VPS atau IP publiknya. Detail dikirim saat siap.',
      busy: 'Pengiriman sedang diproses. Periksa lagi nanti.',
      uncertain: 'Telegram belum mengonfirmasi pengiriman sebelumnya. Periksa chat. Jika belum ada, pilih Kirim ulang.',
      blocked: 'Pesan akses belum bisa dikirim. Coba lagi dari chat pribadi dengan bot.',
      missing: 'Akses belum tersedia untuk pesanan ini.',
    }[state]], [
      ...(state === 'uncertain' ? [[cb('Kirim ulang akses', 'accessretry:' + id)]] : []),
      [cb('← Kelola VPS', 'vps:' + id)],
    ]);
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
      await acknowledge(ctx, 'Buka chat pribadi dengan bot.');
      return true;
    }
    const uid = own(ctx);
    const [, action, arg, id] = data.split(':');
    let cancelledLoad;
    if (busy.has(uid)) {
      const load = catalogLoads.get(uid);
      const openFromNewerMenu = ctx.callbackQuery.message?.message_id > load?.anchor && ['tiers','catalog','rdpcatalog'].includes(action);
      if (load && !load.stop.signal.aborted && (['home','cancel','desktop'].includes(action) || openFromNewerMenu)) {
        load.stop.abort();
        cancelledLoad = load.loading;
      } else { await acknowledge(ctx, 'Operasi masih berjalan.'); return true; }
    }
    const end = begin(uid);
    try {
      void acknowledge(ctx);
      if (cancelledLoad) await cancelledLoad;
      if (['cancel', 'home', 'desktop', 'admin'].includes(action)) sessions.delete(uid);
      if (action === 'home' || action === 'cancel') {
        await view(ctx, '☁️ APXID ENTERPRISE CLOUD', ['Pilih layanan cloud untuk melanjutkan.'], [
          [cb('🖥 VPS Cloud', 'tiers'), cb('🌐 Domain & DNS', 'dns')],
          [cb('🖥 Desktop & RDP', 'desktop')],
          [cb('📦 Layanan Saya', 'orders'), { text: '💰 Dompet', callback_data: 'menu_wallet' }],
          [cb('♡ Favorit VPS', 'favorites'), cb('🔎 Cari pesanan', 'lookup')],
          [cb('🎮 Game Panel', 'panel'), { text: '💎 Premium', callback_data: 'store_premium' }],
          [cb('☁️ Layanan Cloud', 'services'), cb('📣 Pengumuman', 'announcements')],
          [cb('🎫 Pusat Bantuan', 'helpdesk'), cb('🔔 Notifikasi Saya', 'notify')],
          [{ text: 'Kontak admin', callback_data: 'menu_contact' }],
        ]);
        return true;
      }
      if (action === 'desktop') {
        await view(ctx, '🖥 APXID Desktop & RDP', [
          'Linux Xfce: desktop bergaya Windows yang berjalan langsung di VPS tanpa KVM bersarang.',
          'Windows asli: pilih edisi untuk dipasang pada VPS sendiri yang mendukung KVM.',
        ], [
          [cb('🐧 RDP Linux', 'rdp'), { text: '🪟 Desktop Windows Asli', callback_data: 'store_windows_private' }],
          [{ text: 'Instalasi Windows Saya', callback_data: 'win_history' }],
        ]);
        return true;
      }
      const staff = await isStaff(ctx);
      const s = getSession(uid);
      const needStaff = () => { if (!staff) throw new Error('Akses khusus admin.'); };
      const initialize = ['admin', 'staffcloud', 'staffcat'].includes(action);
      if (initialize) needStaff();
      const cloud = getSystem({ initialize });
      if (!cloud) {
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
      } else if (['pick', 'page', 'yes', 'prev'].includes(action)) {
        if (!s || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        if (s.staff) needStaff();
        if (action === 'prev' && typeof s.returnTo === 'function') {
          sessions.delete(uid);
          await s.returnTo(ctx);
        } else if (action === 'yes' && s.step === 'confirm') {
          sessions.delete(uid);
          await s.fn(ctx);
        } else if (s.step === 'picker' && ['pick','page'].includes(action)) {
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
          [cb('Atur Harga VPS', 'pricing'), cb('📋 Cek Katalog', 'catcheck')],
          [cb('Batas Biaya Linode', 'linodelimit')],
          [cb('Pesanan VPS', 'stafford')],
          [cb('Klaim Garansi', 'claims')],
          [cb('Foto Produk', 'photos'), cb('📊 Laporan Penjualan', 'reports:7')],
          [cb('🎫 Antrean Bantuan', 'tkqueue:unassigned'), cb('📣 Kelola Pengumuman', 'annmanage')],
          [adminSettings],
        ]);
      } else if (['salesconfig', 'saleflag', 'gatewaykey', 'gatewaydefault', 'gatewaytest', 'linodelimit'].includes(action)) {
        needStaff();
        if (action === 'salesconfig') {
          sessions.delete(uid);
          await salesScreen(ctx, cloud);
        } else if (action === 'saleflag') {
          if (!['vps','rdp','all'].includes(arg) || !['on','off'].includes(id)) throw new Error('Pilihan penjualan tidak valid.');
          const enabled = id === 'on';
          if (arg === 'all' && enabled) {
            await cloud.configuration.setSale(uid, 'all', true);
            await salesScreen(ctx, cloud);
            return true;
          }
          const label = arg === 'all' ? 'VPS + RDP' : arg === 'vps' ? 'VPS' : 'RDP Linux';
          await confirm(ctx, (enabled ? 'Aktifkan ' : 'Jeda ') + label, [
            ...(arg === 'vps' && !enabled ? ['Ini juga menjeda penjualan RDP Linux.'] : []),
            enabled ? 'Katalog yang memiliki harga dan stok akan menerima pesanan baru.' : 'Invoice baru dihentikan.',
          ], async c => {
            await cloud.configuration.setSale(uid, arg, enabled);
            return salesScreen(c, cloud);
          }, 'salesconfig', true);
        } else if (action === 'gatewaytest') {
          const ok = await cloud.configuration.checkGateway(uid);
          await view(ctx, ok ? '✅ QRIS terhubung' : '⚠️ QRIS belum dapat diverifikasi', [
            ok ? 'Gateway menerima kredensial saat diuji. Tidak ada invoice yang dibuat.' :
              'Gateway tidak mengonfirmasi token. Periksa pengaturan ApexID atau coba lagi.',
          ], [[cb('← Penjualan Cloud', 'salesconfig')]]);
        } else if (action === 'gatewaydefault') {
          if (!await isOwner(ctx)) throw new Error('Akses khusus Owner untuk kunci QRIS.');
          await confirm(ctx, 'Pakai QRIS dari settings.js?', ['Sumber QRIS hanya dapat diganti setelah semua invoice lama selesai.'],
            async c => { await cloud.configuration.useDefaultGateway(uid); return salesScreen(c, cloud); }, 'salesconfig', true);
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
      } else if (action === 'rdpprice') {
        needStaff();
        await staffCatalog(ctx, cloud, 'rdp', arg, true);
      } else if (action === 'staffcat') {
        await staffCatalog(ctx, cloud, arg, id);
      } else if (action === 'catcheck') {
        needStaff();
        await catalogStatus(ctx, cloud);
      } else if (action === 'dns') {
        await card(ctx, cloud, 'dns', '🌐 DOMAIN & DNS CENTER', ['Kelola DNS zona yang diotorisasi oleh token Anda.'], [
          [cb('🔗 Hubungkan Cloudflare pakai Zone ID', 'cfzone')],
          [cb('➕ Buat subdomain Cloudflare', 'cfquick')],
          [cb('Akun DNS Saya', 'accounts:u'), cb('Tambah Akun DNS', 'add:u')],
        ]);
      } else if (appActions.has(action)) {
        sessions.delete(uid);
        await toolsUI.apps(ctx, cloud, { action, arg, id, needStaff });
      } else if (dnsActions.has(action)) {
        if (action !== 'cfm') sessions.delete(uid);
        await toolsUI.dns(ctx, cloud, { action, arg, id, s, needStaff });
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
      } else if (['testall','logs','pricing','pricejson','inventory','instances','stafford','claims','retry','rdpretry','photos','refund','reports','csv'].includes(action)) {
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
          if (!selected || selected.config.paymentMethod === 'wallet' || !['paid','stock_review'].includes(selected.state)) throw new Error('Pesanan tidak dapat direfund dari menu ini.');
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
          if (arg) await staffCatalog(ctx, cloud, 'vps', arg, true);
          else await view(ctx, '💲 Atur Harga VPS Civo', ['Pilih akun, region, dan spesifikasi dari inventaris Civo. Lalu masukkan modal serta harga jual.'], [
            [cb('Pilih paket VPS', 'pricepick'), cb('Atur harga RDP', 'rdpprice')],
            [cb('Cek Katalog', 'catcheck')],
            [cb('Pengaturan lanjutan (JSON)', 'pricejson')],
          ]);
        }
        if (action === 'pricejson') {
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
              `${v.region || '-'} · ${stockText(v)}`, JSON.stringify(v.quota || {}),
              ...(v.sizes || []).slice(0, 12).map(x => `Ukuran: ${x.name} · ${sizeSpecs(x)}`),
              ...(v.images || []).slice(0, 12).map(x => `Image: ${x.name} · ${x.id}`),
              ...(v.networks || []).slice(0, 8).map(x => `Network: ${x.name} · ${x.id}`),
              ...(v.firewalls || []).slice(0, 8).map(x => `Firewall: ${x.name} · ${x.id}`),
              ...(v.keys || []).slice(0, 8).map(x => `SSH key: ${x.name} · ${x.id}`),
            ], [[cb('Buat VPS Admin', 'staffcat:vps:' + arg), cb('Atur Harga', 'pricing:' + arg)]]), 'acc:s:' + arg, true);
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
            return view(c, 'Klaim ' + x.id, [x.reason, `Status: ${x.state}`, ...claimEvidence(x)], [
              ...(x.state === 'pending' ? [[cb('Cek status Civo', 'staffwcheck:' + x.id)],
                [cb('Setujui setelah tinjau', 'approve:' + selected.nonce), cb('Tolak', 'reject:' + selected.nonce)]] : []),
              ...(x.state === 'approved' ? [[cb('Buat replacement', 'replace:' + selected.nonce)]] : []),
              ...(['uncertain','replacing'].includes(x.state) ? [[cb('Rekonsiliasi', 'replcheck:' + selected.nonce)]] : []),
            ]);
          }, 'admin', true);
      } else if (action === 'staffwcheck') {
        needStaff();
        const checked = await cloud.commerce.checkWarranty(uid, arg);
        await view(ctx, 'Pemeriksaan Klaim', claimEvidence(checked), [[cb('← Klaim Garansi', 'claims')]]);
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
          return view(c, 'Klaim diperbarui', [out.state === 'status_review' ?
            'Status VPS berubah. Bot tidak membuat penggantian.' : out.state], [[cb('Klaim Garansi', 'claims')]]);
        }, 'claims', true);
      } else if (action === 'pricepick') {
        needStaff();
        await staffCatalog(ctx, cloud, 'vps', undefined, true);
      } else if (action === 'pricemode') {
        needStaff();
        if (s?.step !== 'priceamount' || s.nonce !== arg || !['manual','value','entry'].includes(id)) {
          throw new Error('Menu kedaluwarsa. Buka kembali.');
        }
        if (id === 'entry' && !entrySize(s.choice.cpu,s.choice.ram)) throw new Error('Harga promo hanya untuk 1 GB dan 1 core.');
        await pricePrompt(ctx, s.choice, id, s.returnTo);
      } else if (action === 'rdp') {
        await card(ctx, cloud, 'rdp', '🖥 DESKTOP RDP LINUX', [
          'Ubuntu 24.04 + Xfce dengan menu aplikasi dan taskbar di bawah. Tanpa KVM bersarang.',
          'Desktop Linux via terowongan SSH dan klien Remote Desktop.',
          'Lihat harga, RAM, CPU, dan region dari katalog sebelum membeli.',
        ], [[cb('Lihat harga & spesifikasi', 'rdpcatalog:SUBSLOW:30')], [cb('Desktop & RDP', 'desktop')]]);
      } else if (action === 'rdptier' && Object.hasOwn(TIERS, arg)) {
        await view(ctx, `🖥 RDP Linux · ${arg}`, ['Pilih masa layanan.'], DURATIONS.map(days =>
          [cb(`${days} hari`, `rdpcatalog:${arg}:${days}`)]));
      } else if (action === 'tiers') {
        await browseOffers(ctx, cloud, { tier: 'SUBSLOW', days: 30 });
      } else if (action === 'tier' && Object.hasOwn(TIERS, arg)) {
        const tier = TIERS[arg];
        await card(ctx, cloud, arg.toLowerCase(), arg,
          [`${tier.days} hari garansi · ${tier.replacements} replacement`, 'Pilih masa layanan.'],
          DURATIONS.map(days => [cb(`${days} hari`, `catalog:${arg}:${days}`)]));
      } else if (['catalog','rdpcatalog'].includes(action) && Object.hasOwn(TIERS, arg) && DURATIONS.includes(Number(id))) {
        const product = action === 'rdpcatalog' ? 'rdp' : 'vps';
        await browseOffers(ctx, cloud, { tier: arg, days: Number(id), product });
      } else if (['browse','rdpbrowse'].includes(action) && Object.hasOwn(TIERS, arg) && DURATIONS.includes(Number(id))) {
        await browseOffers(ctx, cloud, { tier: arg, days: Number(id), product: action === 'rdpbrowse' ? 'rdp' : 'vps' });
      } else if (action === 'catalogretry') {
        if (!s || s.step !== 'catalogRetry' || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        await browseOffers(ctx, cloud, s.params, s.mode, s.pageNumber);
      } else if (['find','clearfind','sort','compare','applysort','ramfilter','regionfilter','unpriced'].includes(action)) {
        if (!s?.params || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        const params = s.params;
        if (action === 'find') {
          set(ctx, { step: 'findtext', params, returnTo: c => browseOffers(c, cloud, params, 'browse', s.page) });
          await prompt(ctx, '🔎 Cari VPS', ['Ketik region, OS, nama paket, atau spesifikasi.', 'Contoh: ubuntu 4gb']);
        } else if (action === 'sort') {
          await view(ctx, '↕ Urutkan penawaran', ['Pilih urutan.'], Object.entries(sorts).map(([key, label]) =>
            [cb(label, `applysort:${s.nonce}:${key}`)]));
        } else if (action === 'ramfilter') {
          await menu(ctx, 'Pilih kapasitas RAM', ['Daftar RAM mengikuti ukuran yang tersedia di Civo.'], [0, ...s.memories],
            n => n ? `${ram(n)} RAM` : 'Semua RAM', (c, memory) => browseOffers(c, cloud, { ...params, memory }),
            c => browseOffers(c, cloud, params, 'browse', s.page));
        } else if (action === 'regionfilter') {
          await menu(ctx, 'Pilih region Civo', ['Region mengikuti inventaris yang tersedia.'], ['', ...s.regions],
            v => v || 'Semua region', (c, region) => browseOffers(c, cloud, { ...params, region }),
            c => browseOffers(c, cloud, params, 'browse', s.page));
        } else if (action === 'unpriced') {
          await menu(ctx, 'Ukuran Civo tanpa harga jual', ['Ukuran ini terdeteksi di Civo. Pembelian dibuka setelah admin menetapkan harga.'],
            s.unpriced, v => `${v.region} · ${specs(v)}`,
            (c, v) => view(c, 'Spesifikasi Civo · ' + v.region, [v.size, specs(v), 'Harga jual belum tersedia.'],
              [[cb('‹ Katalog VPS', 'tiers')]]), c => browseOffers(c, cloud, params, 'browse', s.page));
        } else if (action === 'applysort' && Object.hasOwn(sorts, id)) await browseOffers(ctx, cloud, { ...params, sort: id });
        else if (action === 'clearfind') await browseOffers(ctx, cloud, { ...params, query: '' });
        else if (action === 'compare') await browseOffers(ctx, cloud, params, 'compare');
      } else if (['saveoffer','buyoffer'].includes(action)) {
        if (s?.step !== 'offer' || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        if (action === 'buyoffer') {
          if (!s.purchaseOpen || cloud.configuration?.canSell(s.selection.product || 'vps') === false) {
            throw new Error('Penjualan belum dibuka.');
          }
          await selectOffer(ctx, { ...s.selection, os: imageLabel(s.selection).label },
            c => offerDetails(c, s.selection, s.purchaseOpen, s.returnTo));
        }
        else {
          cloud.experience.saveFavorite(uid, s.selection);
          await view(ctx, '♡ Tersimpan di Favorit', [`${s.selection.region} · ${s.selection.os} · ${s.selection.tier}`],
            [[...(s.purchaseOpen ? [cb('Lanjut beli', 'buyoffer:' + s.nonce)] : []), cb('Buka Favorit', 'favorites')]]);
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
          const { items, disabled } = await cloud.commerce.catalog(saved.tier, saved.days, false, saved.product || 'vps', false, { showPaused: true });
          const live = items.find(v => offerKey(v) === offerKey(saved));
          if (!live) await view(ctx, 'VPS belum tersedia', ['Konfigurasi tetap tersimpan di Favorit.'], [[cb('Buka Favorit', 'favorites')]]);
          else await offerDetails(ctx, live, !disabled);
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
      else if (action === 'wbuy' || action === 'qbuy') {
        if (s?.step !== 'checkout' || s.nonce !== arg) throw new Error('Menu kedaluwarsa. Buka kembali.');
        const { orderId, selection, hostname, rdpBuyerKey } = s;
        if (action === 'wbuy') {
          const row = await cloud.commerce.payWallet(uid, orderId, selection, hostname, rdpBuyerKey);
          sessions.delete(uid);
          if (row.paid_at != null) afterPayment(ctx, cloud, row);
          await orderScreen(ctx, cloud, orderId);
        } else {
          const res = await cloud.commerce.invoice(uid, orderId, selection, hostname, rdpBuyerKey);
          sessions.delete(uid);
          await orderScreen(ctx, cloud, orderId, res.photo);
        }
      }
      else if (action === 'pay') {
        const result = await cloud.commerce.sync(arg, uid);
        if (result.order?.paid_at != null) afterPayment(ctx, cloud, result.order);
        await orderScreen(ctx, cloud, arg);
      }
      else if (action === 'stockretry') {
        const row = cloud.commerce.myOrder(uid, arg);
        if (row.config.staffProvision || row.state !== 'stock_review' || row.paid_at == null) {
          throw new Error('Pesanan belum bisa dicek ulang.');
        }
        await cloud.commerce.provision(uid, arg);
        await orderScreen(ctx, cloud, arg);
      }
      else if (action === 'wrefund') {
        const row = cloud.commerce.myOrder(uid, arg);
        if (row.config.paymentMethod !== 'wallet' || row.state !== 'stock_review') throw new Error('Pesanan tidak memenuhi syarat pengembalian saldo.');
        await confirm(ctx, 'Kembalikan dana ke saldo?', [
          `${money(row.amount)} akan ditambahkan ke saldo bot. Pesanan ini ditutup.`,
        ], async c => {
          await cloud.commerce.refundWallet(uid, arg);
          return orderScreen(c, cloud, arg);
        }, 'order:' + arg);
      }
      else if (action === 'qr') {
        const photo = await cloud.commerce.qrPhoto(uid, arg);
        if (photo) await orderScreen(ctx, cloud, arg, photo);
        else await view(ctx, 'QR belum tersedia', ['Periksa status invoice atau hubungi support.']);
      } else if (action === 'alternatives') {
        const alternatives = await cloud.commerce.alternatives(uid, arg);
        await menu(ctx, 'Konfigurasi alternatif', [alternatives.length ? 'Pilihan dengan harga yang sama.' :
          'Belum ada pilihan dengan harga yang sama. Hubungi support untuk pengembalian dana.'],
        alternatives, v => `${v.provider} · ${v.region} · ${v.cpu} vCPU · ${v.ram} MB`,
        (c, v) => confirm(c, 'Konfirmasi perubahan VPS', [`${v.provider} · ${v.region} · ${v.os}`,
          `${v.cpu} vCPU · ${v.ram} MB · ${v.storage} GB`, money(v.amount)], async cc => {
          const selected = await cloud.commerce.chooseAlternative(uid, arg, v);
          afterPayment(cc, cloud, selected);
          return orderScreen(cc, cloud, arg);
        }, 'order:' + arg), 'order:' + arg);
      }
      else if (action === 'provision') {
        const row = cloud.commerce.myOrder(uid, arg);
        if (!row.config.staffProvision) {
          if (row.state === 'paid') afterPayment(ctx, cloud, row);
          await orderScreen(ctx, cloud, arg);
          return true;
        }
        needStaff();
        await confirm(ctx, 'Konfirmasi provisioning admin', [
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
          ...(v.publicIp ? [[cb('Cloudflare · gunakan IP VPS', 'cfvps:' + arg), cb('DNS lain', 'vpsdns:' + arg)]] : []),
          ...(!desktop && cloud.apps ? [[cb('🧰 Instal aplikasi', 'apps:' + arg), cb('Riwayat instalasi', 'appslog:' + arg)]] : []),
          [desktop ? cb('Akses Desktop RDP', 'rdpaccess:' + arg) : cb('Lihat akses VPS', 'secret:' + arg),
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
          await desktopProgress(ctx, row.config.os, state?.state === 'review' ? 'review' : 'guest',
            [[cb('Periksa lagi', 'rdpaccess:' + arg), cb('Pesanan', 'order:' + arg)]]);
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
      } else if (action === 'secret' || action === 'accessretry') {
        if (cloud.commerce.myOrder(uid, arg).config.staffProvision) needStaff();
        if (action === 'accessretry') {
          await confirm(ctx, 'Kirim ulang akses VPS?', ['Lanjutkan jika pesan akses sebelumnya belum muncul.'],
            c => deliver(c, cloud, arg, true), 'vps:' + arg);
        } else await deliver(ctx, cloud, arg);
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
        await warrantyScreen(ctx, cloud, arg);
      } else if (action === 'wcheck') {
        const claim = await cloud.commerce.checkWarranty(uid, arg);
        await warrantyScreen(ctx, cloud, claim.order_id);
      } else if (action === 'claim') {
        cloud.commerce.myOrder(uid, arg);
        set(ctx, { step: 'claim', id: arg, returnTo:'warranty:' + arg });
        await prompt(ctx, 'Ajukan Klaim', ['Kirim alasan pengajuan. Bot akan memeriksa VPS yang sama langsung di Civo.']);
      }
    } catch (err) {
      await view(ctx, '⚠️ Permintaan belum selesai', [message(err)]);
    } finally { end(); }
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
    if (typeof m === 'string' && /^(Akun |Akses |Provider |Pesanan |Klaim |Menu |Nama |Record |Target |Jenis |Zone |TTL |Prioritas |Harga[: ]|Aturan |Tier |Hostname:|Isi alasan|Stok |VPS |Selesaikan |Aplikasi[ :]|Pembayaran[ :]|Penjualan[: ]|Tindakan |Pilihan |Tiket[ :]|Balasan:|Pengumuman[ :]|RDP[ :]|Kunci SSH:|Token QRIS |Token API tidak valid)/.test(m)) {
      return m.slice(0, 250);
    }
    return 'Tidak dapat menyelesaikan permintaan. Coba buka ulang atau hubungi support.';
  }

  async function scrubToken(ctx, next) {
    const s = ctx.from && getSession(own(ctx));
    if (ctx.chat?.type === 'private' && sensitiveSteps.has(s?.step) && typeof ctx.message?.text === 'string') {
      (ctx.state ||= {}).cloudSecretInput = true;
      if (ctx.message.text.trim() !== '/cancel') {
        try { await ctx.deleteMessage(); }
        catch { ctx.state.cloudTokenDeleteFailed = true; }
      }
    }
    return next();
  }

  async function text(ctx) {
    if (ctx.chat?.type !== 'private' || !ctx.from || typeof ctx.message?.text !== 'string') return false;
    const uid = own(ctx);
    const s = getSession(uid);
    if (!s || ['checkout','picker','confirm','zoneMenu','recordMenu','claimMenu','catalogRetry','cf-mode'].includes(s.step)) return false;
    const value = s.step === 'app-pass' && ctx.message.text.trim() !== '/cancel' ? ctx.message.text : ctx.message.text.trim();
    if (!sensitiveSteps.has(s.step) && value.startsWith('/') && value !== '/cancel') return false;
    if (busy.has(uid)) return true;
    const end = begin(uid);
    try {
      if (value === '/cancel') { sessions.delete(uid); await view(ctx, 'Dibatalkan', ['Input dihapus.']); return true; }
      if (s.staff && !await isStaff(ctx)) {
        sessions.delete(uid);
        throw new Error('Akses khusus admin.');
      }
      const cloud = getSystem();
      if (!cloud) throw new Error('Modul cloud tidak aktif.');
      if (toolSteps.has(s.step)) {
        await toolsUI.text(ctx, cloud, s, value, () => sessions.delete(uid));
      } else if (ticketSteps.has(s.step)) {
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
      } else if (s.step === 'priceamount') {
        const manual = s.mode === 'manual';
        const prices = (manual ? /^(\d{1,12})\s+(\d{1,12})$/ : /^(\d{1,12})$/).exec(value);
        if (!prices) throw new Error(manual ? 'Harga: ketik modal dan harga jual sebagai dua angka, misalnya 100000 125000.' : 'Harga: ketik modal total dalam rupiah.');
        const draft = await cloud.commerce.priceDraft(uid, s.choice, Number(prices[1]), Number(prices[2]), s.mode);
        await confirm(ctx, draft.rule.entryPromo ? 'Aktifkan Promo Rp5.000' : 'Konfirmasi Harga VPS', [
          `${s.choice.accountName} · ${s.choice.region} · ${s.choice.size}`, specs(s.choice),
          `Jaringan: ${s.choice.networkName} · Firewall: ${s.choice.firewallName}`,
          `Modal: ${money(draft.rule.monthlyCostIdr)} per 30 hari`,
          ...Object.entries(draft.amounts).map(([t, value]) => `${t}: ${money(value)} per 30 hari`),
          ...(draft.rule.entryPromo ? ['Promo hanya berlaku untuk durasi 30 hari pada VPS 1 GB / 1 core.',
            ...(draft.rule.monthlyCostIdr > ENTRY_PRICE ?
              [`SUBSLOW dijual ${money(draft.rule.monthlyCostIdr - ENTRY_PRICE)} di bawah modal per pesanan 30 hari.`] : [])] : []),
          ...(draft.rule.promo ? ['Promo yang sudah aktif tetap berlaku. Ubah lewat pengaturan lanjutan bila perlu.'] : []),
        ], async c => {
          await cloud.commerce.savePriceDraft(uid, draft);
          return view(c, '✅ Harga VPS tersimpan', [`${s.choice.region} · ${specs(s.choice)}`,
            'Paket akan tampil selama stok Civo tersedia. Pembelian mengikuti status Penjualan Cloud.'],
          [[cb('Lihat katalog pelanggan', 'tiers'), cb('Cek Katalog', 'catcheck')],
            [cb('Atur paket lain', 'pricepick'), cb('Penjualan & QRIS', 'salesconfig')]]);
        }, c => pricePrompt(c, s.choice, s.mode, s.returnTo), true);
      } else if (s.step === 'rdppriceamount') {
        if (!/^\d{1,12}$/.test(value)) throw new Error('Harga: masukkan tambahan 30 hari dalam rupiah.');
        const draft = await cloud.commerce.rdpPriceDraft(uid, s.choice, Number(value));
        await confirm(ctx, 'Konfirmasi harga RDP Linux', [
          s.choice.os + ' · ' + s.choice.region, 'Tambahan per 30 hari: ' + money(Number(value)),
          ...Object.entries(draft.amounts).map(([tier, amount]) => tier + ': ' + money(amount) + ' / 30 hari'),
        ], async c => {
          await cloud.commerce.savePriceDraft(uid, draft);
          return view(c, '✅ Harga RDP disimpan', ['Harga VPS dasar tetap sama. Paket RDP tampil jika stok dan image tersedia.'],
            [[cb('Lihat katalog RDP', 'rdpcatalog:SUBSLOW:30'), cb('Atur paket lain', 'rdpprice')]]);
        }, s.returnTo, true);
      } else if (s.step === 'pricing') {
        const { accountId, region, size, ...rule } = JSON.parse(value);
        const fields = ['monthlyUsd','fx','monthlyCostIdr','basePrice','margin','regionAdjustment','operations','minimum','promo','network','firewall','multiplier','sshKey','rdpImage','rdpSurcharge'];
        const cleaned = Object.fromEntries(Object.entries(rule).filter(([k]) => fields.includes(k)));
        await confirm(ctx, 'Simpan aturan harga', [`${region} · ${size}`, `Biaya USD: ${cleaned.monthlyUsd}`,
          cleaned.promo ? `Promo eksplisit: ${money(cleaned.promo)}` : 'Promo tidak aktif'], c => {
          cloud.commerce.setRule(uid, accountId, region, size, cleaned);
          return view(c, '✅ Harga tersimpan', [region, size], [[cb('Cek Katalog', 'catcheck'), cb('Admin Cloud', 'admin')]]);
        }, 'admin', true);
      } else if (s.step === 'rdp-key') {
        const key = buyerKey(value);
        await askHostname(ctx, { ...s, rdpBuyerKey: key });
      } else if (s.step === 'hostname') {
        if (!/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/.test(value)) throw new Error('Hostname: gunakan huruf kecil, angka atau tanda hubung (1–32).');
        const v = s.selection;
        if (v.staffProvision) {
          await confirm(ctx, 'Konfirmasi ' + productName(v) + ' admin', [
            value + ' · Civo · ' + v.region, 'Akun: ' + v.accountName, v.os + ' · ' + v.size,
            specs(v),
            'Jaringan: ' + v.networkName, 'Firewall: ' + v.firewallName,
            'Rp0 di bot. Civo dapat menagih biaya server.',
          ], async c => launch(c, cloud, await cloud.commerce.createStaffOrder(uid, s.orderId, v, value, s.rdpBuyerKey)),
          c => askHostname(c, s), true);
          return true;
        }
        const w = TIERS[v.tier];
        const methods = cloud.commerce.checkoutMethods(v.product || 'vps', v.amount);
        const balance = methods.wallet ? await db.getBalance(uid) : null;
        const draft = set(ctx, { ...s, step: 'checkout', hostname: value, returnTo: c => askHostname(c, s) });
        await view(ctx, '💳 Pembayaran ' + productName(v), [
          `${v.provider} · ${v.region} · ${v.os}`, `${specs(v)} · IP publik`,
          `Hostname: ${value}-${s.orderId.slice(0, 8)}`,
          `${v.tier} · ${v.days} hari · ${w.days} hari garansi / ${w.replacements} replacement`,
          ...(v.product === 'rdp' ? ['Remote Desktop Ubuntu/Xfce via SSH.'] : []),
          methods.wallet ? `Harga: ${money(v.amount)} · tanpa biaya tambahan jika pakai saldo` : `Harga: ${money(v.amount)} + biaya QRIS (jika ada)`,
          ...(balance != null ? [`Saldo bot: ${money(balance)}`] : []),
          ...(methods.qris && methods.wallet ? ['Total QRIS ditampilkan pada invoice.'] : []),
          ...(!methods.qris && !methods.wallet ? ['Metode pembayaran belum tersedia untuk paket ini.'] : []),
          'VPS diproses otomatis setelah pembayaran terverifikasi.',
        ], [
          ...(methods.wallet && balance >= v.amount ? [[cb('Bayar ' + money(v.amount) + ' dari saldo', 'wbuy:' + draft.nonce)]] : []),
          ...(methods.qris ? [[cb(methods.wallet ? 'Bayar QRIS' : 'Konfirmasi QRIS', 'qbuy:' + draft.nonce)]] : []),
          ...(methods.wallet && balance < v.amount ? [[{ text: 'Saldo kurang · Isi saldo', callback_data: 'wal_deposit' }]] : []),
          [cb('Kembali', backAction(draft))],
        ], { compact: true });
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
        await confirm(ctx, 'Konfirmasi Klaim Garansi', [
          value, 'Bot dapat membuat penggantian otomatis jika Civo melaporkan kegagalan dua kali dengan jeda minimal dua menit.',
          'VPS lama tidak dihapus. Jika hanya berhenti atau Civo tidak dapat memastikan statusnya, admin perlu meninjau.'
        ], async c => {
          const claim = cloud.commerce.claim(uid, s.id, value, { automatic: true });
          await cloud.commerce.checkWarranty(uid, claim);
          return warrantyScreen(c, cloud, s.id);
        }, 'warranty:' + s.id);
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
    } finally { end(); }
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
