'use strict';

const { randomBytes } = require('node:crypto');
const db = require('../services/database');
const settings = require('../settings');
const { createClient, quote, money } = require('../services/linode');
const { system } = require('../services/cloud');

const TTL = 20 * 60 * 1000;
const PAGE_SIZE = 6;
const HOME = ['🏠 Menu APXID', 'menu_home'];
const button = (text, callback_data, style) => ({ text, callback_data, ...(style && { style }) });
const spec = plan => `${plan.memory / 1024} GB RAM · ${plan.vcpus} vCPU · ${plan.disk / 1024} GB disk`;
const cloudSetup = ['🔐 Settings · Token Cloud', 'ec:admin'];

function config(value = settings.linodeMaxMonthlyUsd) {
  const token = settings.linodeToken.trim();
  const limit = String(value).trim();
  const max = limit ? Number(limit) : Infinity;
  if (!token || (limit && (!Number.isFinite(max) || max <= 0))) return null;
  return { token, max };
}

function managedConfig() {
  try {
    return system();
  } catch { return null; /* independent legacy path remains available */ }
}

function createWizard({ database = db, apiFor = createClient, getConfig = config, getCloud = managedConfig } = {}) {
  const sessions = new Map();

  async function view(ctx, text, rows = [[button(...HOME)]]) {
    const options = { reply_markup: { inline_keyboard: rows } };
    if (ctx.callbackQuery) {
      try {
        return await ctx.editMessageText(text, options);
      } catch (err) {
        if (err.response?.description?.includes('message is not modified')) return;
      }
    }
    return ctx.reply(text, options);
  }

  function screen(ctx, s, text, rows) {
    s.version++;
    s.expires = Date.now() + TTL;
    return view(ctx, text, rows.map(row => row.map(([label, action, style]) =>
      button(label, action.startsWith('ec:') || action === 'menu_home' ? action : `lv:${s.id}:${s.version}:${action}`, style))));
  }

  function withinLimit(s, plan, backups) {
    const price = quote(plan, s.region.id, backups);
    return price && price.monthly <= s.cfg.max;
  }

  function picker(ctx, s, step, items, format, page = 0) {
    s.step = step;
    s.items = items;
    const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
    if (page < 0 || page >= pages) page = 0;
    const offset = page * PAGE_SIZE;
    const rows = items.slice(offset, offset + PAGE_SIZE).map((item, i) =>
      [[format(item).slice(0, 100), `pick:${offset + i}`, 'primary']]);
    const nav = [];
    if (page > 0) nav.push(['⬅️ Sebelumnya', `page:${page - 1}`]);
    if (page + 1 < pages) nav.push(['Berikutnya ➡️', `page:${page + 1}`]);
    if (nav.length) rows.push(nav);
    if (['plan','image'].includes(step)) rows.push([['⬅️ Ubah pilihan', 'back']]);
    rows.push([['❌ Batalkan', 'cancel', 'danger']]);
    const title = { account: '🔑 Pilih akun Linode', region: '🌍 Pilih region', plan: '⚙️ Pilih paket VPS', image: '🐧 Pilih sistem operasi' }[step];
    const detail = step === 'plan' ? `\n${s.region.label} · Harga per bulan${s.billing.forcedBackups ? ', termasuk backup wajib' : ''}` :
      step === 'image' ? `\n${s.region.label} · ${s.plan.label}` : '';
    return screen(ctx, s, `${title} · ${page + 1}/${pages}${detail}\n\n${items.length ? '' : 'Tidak ada pilihan yang tersedia untuk konfigurasi dan batas biaya ini.'}`, rows);
  }

  function pickRegion(ctx, s, page) {
    return picker(ctx, s, 'region', s.regions, region => region.label, page);
  }

  function pickPlan(ctx, s, page) {
    const plans = s.plans.filter(plan => withinLimit(s, plan, s.billing.forcedBackups));
    return picker(ctx, s, 'plan', plans,
      plan => `${plan.label} · ${plan.memory / 1024} GB RAM · ${plan.vcpus} vCPU · ${money(quote(plan, s.region.id, s.billing.forcedBackups).monthly)}`, page);
  }

  function pickImage(ctx, s, page) {
    return picker(ctx, s, 'image', s.images, image => image.label, page);
  }

  function review(ctx, s, price, notice) {
    s.step = 'review';
    s.price = price;
    const { billing, region, plan, image, label } = s;
    const backups = price.backups ? (billing.forcedBackups ? 'Aktif (wajib dari akun)' : 'Aktif') : 'Nonaktif';
    const rows = [[['✅ Buat VPS berbayar', 'create', 'success']]];
    if (!billing.forcedBackups && region.capabilities.includes('Backups') &&
        (price.backups || withinLimit(s, plan, true))) {
      rows.push([[price.backups ? '💾 Matikan backup' : '💾 Aktifkan backup', 'backup']]);
    }
    rows.push([['⬅️ Ganti OS', 'back'], ['❌ Batalkan', 'cancel', 'danger']]);
    return screen(ctx, s, [
      '🔥 APXID · Konfirmasi VPS Linode',
      ...(notice ? ['', notice] : []), '',
      `🏷 Nama: ${label}`,
      ...(s.cfg.account ? [`🔑 Akun: ${s.cfg.account.name}`] : []),
      `🌍 Region: ${region.label}`,
      `🐧 OS: ${image.label}`,
      `⚙️ Paket: ${plan.label} · ${spec(plan)}`,
      `📶 Transfer: ${plan.transfer} GB/bulan`,
      `💾 Backup: ${backups}`,
      '🔑 Login: password root acak dikirim di chat pribadi ini setelah VPS diterima.', '',
      `💵 Estimasi: ${money(price.hourly)}/jam · ${money(price.monthly)}/bulan`,
      `🧾 Saldo tagihan: ${money(billing.balance)} · Belum ditagih: ${money(billing.uninvoiced)}`,
      'Saldo tagihan bukan batas pengeluaran. Linode memutuskan kuota dan kelayakan pembayaran.',
    ].join('\n'), rows);
  }

  async function open(ctx, cfg) {
    const uid = ctx.from.id;
    for (const [id, s] of sessions) if (s.expires <= Date.now() && !s.busy) sessions.delete(id);
    if (sessions.get(uid)?.busy) return ctx.reply('⏳ Permintaan sebelumnya masih diproses.');
    const id = randomBytes(8).toString('hex');
    const s = { id, version: 0, expires: Date.now() + TTL, label: `apxid-${id}`, cfg, api: apiFor(cfg.token), busy: true };
    sessions.set(uid, s);
    try {
      [s.regions, s.billing] = await Promise.all([s.api.regions(), s.api.billing()]);
      return await pickRegion(ctx, s);
    } catch (err) {
      sessions.delete(uid);
      return view(ctx, failure(err));
    } finally {
      s.busy = false;
    }
  }

  function availableAccounts(cloud) {
    return (cloud?.accounts.all(0) || []).filter(row => row.provider === 'linode' && row.enabled && row.health === 'healthy');
  }

  async function openAccountPicker(ctx) {
    const cloud = getCloud();
    const limit = cloud?.configuration?.linodeLimit();
    const legacy = getConfig(limit);
    const managed = availableAccounts(cloud);
    if (!managed.length && legacy) return open(ctx, legacy);
    if (!managed.length) return view(ctx, 'Tambahkan akun Linode yang aktif di Panel Admin → Settings → API, Token & Cloud.',
      [[button(...cloudSetup)], [button(...HOME)]]);
    const previous = sessions.get(ctx.from.id);
    if (previous?.busy) return ctx.reply('⏳ Permintaan sebelumnya masih diproses.');
    for (const [id, s] of sessions) if (s.expires <= Date.now() && !s.busy) sessions.delete(id);
    const id = randomBytes(8).toString('hex');
    const rows = managed.map(row => ({ id: row.id, name: row.name }));
    if (legacy) rows.push({ name: 'Akun dari konfigurasi server' });
    const s = { id, version: 0, expires: Date.now() + TTL, accountRows: rows };
    sessions.set(ctx.from.id, s);
    return picker(ctx, s, 'account', rows, row => row.name);
  }

  function selectedAccount(row) {
    const cloud = getCloud();
    const limit = cloud?.configuration?.linodeLimit();
    if (!row.id) return getConfig(limit);
    const account = availableAccounts(cloud).find(candidate => candidate.id === row.id);
    if (!account) return null;
    const { sealed, token } = cloud.accounts.credential(0, account.id);
    const currentLimit = String(limit ?? settings.linodeMaxMonthlyUsd).trim();
    const max = currentLimit ? Number(currentLimit) : Infinity;
    if (currentLimit && (!Number.isFinite(max) || max <= 0)) return null;
    return { account, revision: sealed, token, max };
  }

  function stillSelected(cfg) {
    if (!cfg.account) {
      const current = getConfig(getCloud()?.configuration?.linodeLimit());
      return current?.token === cfg.token && current?.max === cfg.max;
    }
    try {
      const current = selectedAccount(cfg.account);
      return current?.revision === cfg.revision && current?.max === cfg.max;
    } catch { return false; }
  }

  function failure(err) {
    if (err.status === 429) return '⏳ Linode membatasi permintaan. Coba lagi nanti.';
    if (err.quota) return '⛔ Kuota atau kapasitas Linode tidak mencukupi. Periksa limit akun atau pilih paket/region lain.';
    if (err.billing || err.status === 402) return '💳 Linode menolak pembuatan karena status pembayaran akun. Periksa Billing di Cloud Manager.';
    if (err.status === 401 || err.status === 403) return '⛔ Linode menolak akses. Periksa token dan izin akun.';
    if (err.status >= 400 && err.status < 500) return '⚠️ Linode menolak konfigurasi. Periksa ketersediaan paket dan pengaturan akun.';
    return '⚠️ Tidak dapat memuat data Linode. Coba lagi nanti.';
  }

  async function provision(ctx, s) {
    if (!stillSelected(s.cfg)) {
      sessions.delete(ctx.from.id);
      return view(ctx, '⚠️ Akun, token, atau batas biaya berubah. Buka Buat VPS Linode untuk memilih lagi.');
    }
    const [regions, plans, billing] = await Promise.all([s.api.regions(), s.api.plans(s.region.id), s.api.billing()]);
    const region = regions.find(item => item.id === s.region.id);
    const plan = plans.find(item => item.id === s.plan.id);
    const image = plan && (await s.api.images(s.region.id, plan)).find(item => item.id === s.image.id);
    const backups = billing.forcedBackups || s.price.backups;
    const current = region && plan && image && (!backups || region.capabilities.includes('Backups')) &&
      quote(plan, region.id, backups);
    if (!current || current.monthly > s.cfg.max) {
      sessions.delete(ctx.from.id);
      return view(ctx, '⚠️ Paket, region, OS, atau harga sudah berubah. Buka menu Create VPS untuk memilih lagi.');
    }
    Object.assign(s, { region, plan, image, billing });
    if (current.hourly !== s.price.hourly || current.monthly !== s.price.monthly || current.backups !== s.price.backups) {
      return review(ctx, s, current, '⚠️ Harga atau pengaturan backup berubah. Periksa ulang sebelum konfirmasi.');
    }
    if (!await database.isAdmin(ctx.from.id)) {
      sessions.delete(ctx.from.id);
      return view(ctx, '⛔ Akses ditolak. Khusus admin dan owner bot.');
    }
    if (!stillSelected(s.cfg)) {
      sessions.delete(ctx.from.id);
      return view(ctx, '⚠️ Akun, token, atau batas biaya berubah. Buka Buat VPS Linode untuk memilih lagi.');
    }

    // Consume confirmation before making the billable request. Never retry POST.
    s.step = 'creating';
    const password = `Ap1!${randomBytes(24).toString('base64url')}`;
    let instance;
    try {
      instance = await s.api.create({
        label: s.label, region: region.id, type: plan.id, image: image.id, booted: true,
        backups_enabled: current.backups, root_pass: password,
      });
      if (!Number.isInteger(instance.id)) throw new Error('Missing Linode instance ID');
    } catch (err) {
      sessions.delete(ctx.from.id);
      const rejected = err.status >= 400 && err.status < 500 && err.status !== 408;
      return view(ctx, rejected ? failure(err) :
        `⚠️ Hasil pembuatan belum diketahui. Cari ${s.label} di Cloud Manager sebelum mencoba lagi. Jika VPS ada, reset password root dari sana.`);
    }
    try {
      await database.logAudit({
        type: 'linode_create', telegramId: ctx.from.id, username: ctx.from.username,
        detail: `Linode #${instance.id} (${s.label}, ${region.id}, ${plan.id})${s.cfg.account ? ' · akun ' + s.cfg.account.id : ''}`,
      });
    } catch (_) { /* a local audit failure does not undo a successful create */ }
    let sentPassword = false;
    try {
      if (await database.isAdmin(ctx.from.id)) {
        await ctx.reply(`🔐 Akses VPS ${s.label}\nUser: root\nPassword: ${password}`, { protect_content: true });
        sentPassword = true;
      }
    } catch (_) { /* Telegram errors may include the message payload; never log it. */ }
    sessions.delete(ctx.from.id);
    return view(ctx, [
      '✅ VPS Linode diterima',
      `🏷 ${s.label} · ID ${instance.id}`,
      `📡 IPv4: ${instance.ipv4?.join(', ') || 'belum tersedia'}`,
      `⚙️ Status Linode: ${instance.status || 'sedang disiapkan'}`,
      sentPassword ? '🔑 Password root dikirim dalam pesan terpisah.' :
        '⚠️ Password root tidak terkirim. Reset lewat Cloud Manager; VPS sudah dibuat.',
    ].join('\n'), [[{ text: '☁️ Buka Cloud Manager', url: `https://cloud.linode.com/linodes/${instance.id}`, style: 'primary' }], [button(...HOME)]]);
  }

  async function handle(ctx) {
    const data = ctx.callbackQuery?.data;
    const authorized = ctx.chat?.type === 'private' && ctx.from && await database.isAdmin(ctx.from.id);
    if (!authorized) {
      const message = '⛔ Khusus admin dan owner bot di chat pribadi.';
      return data ? ctx.answerCbQuery(message, { show_alert: true }) : ctx.reply(message);
    }
    if (!data || data === 'lv:open') {
      if (data) await ctx.answerCbQuery().catch(() => {});
      return openAccountPicker(ctx);
    }
    const s = sessions.get(ctx.from.id);
    const match = /^lv:([a-f0-9]{16}):(\d+):(cancel|back|backup|create|(?:page|pick):\d+)$/.exec(data);
    if (!s || !match || match[1] !== s.id || Number(match[2]) !== s.version || s.expires <= Date.now()) {
      return ctx.answerCbQuery('Menu kedaluwarsa. Buka Create VPS lagi.', { show_alert: true });
    }
    if (s.busy) return ctx.answerCbQuery('⏳ Permintaan masih diproses.');
    s.busy = true;
    const action = match[3];
    try {
      await ctx.answerCbQuery().catch(() => {});
      if (action === 'cancel') {
        sessions.delete(ctx.from.id);
        return await view(ctx, '❌ Pembuatan VPS dibatalkan.');
      }
      if (action === 'back') {
        if (s.step === 'plan') return await pickRegion(ctx, s);
        if (s.step === 'image') return await pickPlan(ctx, s);
        if (s.step === 'review') return await pickImage(ctx, s);
      }
      if (action.startsWith('page:')) {
        const page = Number(action.split(':')[1]);
        if (s.step === 'region') return await pickRegion(ctx, s, page);
        if (s.step === 'plan') return await pickPlan(ctx, s, page);
        if (s.step === 'image') return await pickImage(ctx, s, page);
        if (s.step === 'account') return await picker(ctx, s, 'account', s.accountRows, row => row.name, page);
      }
      if (s.step === 'account' && action.startsWith('pick:')) {
        const row = s.items[Number(action.split(':')[1])];
        if (!row) return;
        const cfg = selectedAccount(row);
        sessions.delete(ctx.from.id);
        if (!cfg) return view(ctx, 'Akun Linode tidak tersedia atau pengaturannya berubah. Buka Buat VPS Linode lagi.');
        return await open(ctx, cfg);
      }
      if (action.startsWith('pick:') && ['region', 'plan', 'image'].includes(s.step)) {
        const choice = s.items[Number(action.split(':')[1])];
        if (!choice) return;
        if (s.step === 'region') {
          s.region = choice;
          s.plans = s.billing.forcedBackups && !choice.capabilities.includes('Backups') ? [] : await s.api.plans(choice.id);
          return await pickPlan(ctx, s);
        }
        if (s.step === 'plan') {
          s.plan = choice;
          s.images = await s.api.images(s.region.id, choice);
          return await pickImage(ctx, s);
        }
        s.image = choice;
        return await review(ctx, s, quote(s.plan, s.region.id, s.billing.forcedBackups));
      }
      if (s.step === 'review' && action === 'backup' && !s.billing.forcedBackups &&
          s.region.capabilities.includes('Backups')) {
        const current = quote(s.plan, s.region.id, !s.price.backups);
        if (current && current.monthly <= s.cfg.max) return await review(ctx, s, current);
      }
      if (s.step === 'review' && action === 'create') return await provision(ctx, s);
    } catch (err) {
      sessions.delete(ctx.from.id);
      return view(ctx, failure(err));
    } finally {
      s.busy = false;
    }
  }

  return { handle };
}

module.exports = { ...createWizard(), createWizard };
