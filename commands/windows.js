'use strict';

// ── Jasa Install Windows-in-Docker (dockur/windows) di VPS milik user ───────
// Alur: pilih versi -> spek (RAM/CPU/DISK) -> kredensial Windows -> port ->
// info SSH VPS tujuan -> BOT MENGECEK KOMPATIBILITAS VPS DULU (gratis, belum
// ada biaya sama sekali) -> kalau lolos baru tampilkan konfirmasi + pilihan
// bayar (saldo/QRIS) -> instalasi baru dijalankan setelah pembayaran sukses.
//
// Kenapa precheck sebelum bayar? dockur/windows WAJIB KVM (virtualisasi
// hardware). Banyak VPS cloud/shared MEMATIKAN nested virtualization, jadi
// kalau tidak dicek dulu, user bisa saja bayar padahal instalasi pasti gagal
// dari awal. Precheck TIDAK mengenakan biaya apapun ke user.

const db = require('../services/database');
const payments = require('../services/payments');
const windowsInstaller = require('../services/windowsInstaller');
const settings = require('../settings');
const logger = require('../services/logger');
const { esc, formatRupiah, loadingMessage, errorMessage, qrisInvoiceMessage, DIVIDER } = require('../utils/format');
const kb = require('../utils/keyboard');
const { randomBytes, randomUUID } = require('node:crypto');
const { progressSender } = require('../services/desktopProgress');
const credentials = require('../services/windowsCredentials');
const { address, installAccess } = require('../services/windowsAccess');
const checkouts = new Set();

// ── STEP 0: Offer / info screen ─────────────────────────────────────────────
async function showWindowsOffer(ctx, privateConsole = false) {
  const staff = await db.isAdmin(ctx.from.id);
  const text = [
    `*🪟 INSTALL WINDOWS DI VPS \\(DOCKER\\)*`,
    ``,
    `Jasa install Windows di dalam Docker di VPS kamu sendiri, pakai project open\\-source *dockur/windows*\\.`,
    ``,
    `💵 *Biaya jasa* : ${staff ? 'Rp0 di bot untuk admin' : esc(formatRupiah(settings.windowsInstallPrice))}`,
    ``,
    `${esc(DIVIDER)}`,
    `⚠️ *WAJIB DIBACA — SYARAT VPS*`,
    `Windows di sini jalan pakai *KVM* \\(virtualisasi hardware\\)\\. Ini artinya:`,
    `• VPS kamu harus mendukung *nested virtualization* / KVM passthrough\\.`,
    `• Kebanyakan VPS cloud/shared *TIDAK* mengaktifkan ini secara default — cek dulu ke provider VPS kamu kalau tidak yakin\\.`,
    `• Kalau VPS tidak mendukung, bot akan *menolak dan TIDAK menagih* kamu sama sekali — bot cek dulu sebelum ada biaya apapun\\.`,
    `• Disarankan pakai VPS baru/kosong \\(port web\\-viewer & RDP akan dipakai penuh oleh Windows\\)\\.`,
    `${esc(DIVIDER)}`,
    ``,
    `Prosesnya: pilih versi Windows → cek VPS gratis → ${staff ? 'konfirmasi admin' : 'bayar'} → bot memasang dan menampilkan kartu kemajuan\\.`,
    ...(privateConsole ? ['Konsol pemasangan dan RDP hanya dapat diakses lewat terowongan SSH\\.'] : []),
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: kb.windowsOfferKeyboard(privateConsole).reply_markup });
}

async function startWizard(ctx, privateConsole = false) {
  await ctx.answerCbQuery();
  await db.setSession(ctx.from.id, { step: 'win_choose_version', privateConsole, ...(privateConsole && { credentialId: randomUUID() }) });
  await ctx.editMessageText(
    `*🖥 PILIH EDISI WINDOWS ASLI*\n\nPilih Windows 10/11, Windows Server, atau edisi lama\\. Bot mengecek KVM sebelum pembayaran\\.`,
    { parse_mode: 'MarkdownV2', reply_markup: kb.windowsVersionKeyboard().reply_markup }
  );
}

async function versionsPage(ctx, page) {
  await ctx.answerCbQuery();
  const session = await db.getSession(ctx.from.id);
  if (session?.step !== 'win_choose_version') return ctx.reply('Mulai kembali dari menu Desktop Windows.');
  if (!Number.isInteger(page) || page < 0 || page > 2) return;
  const groups = ['Windows 10 / 11','Windows Server','Edisi lama'];
  return ctx.editMessageText(`🖥 Pilih edisi Windows · ${groups[page]}`, { reply_markup: kb.windowsVersionKeyboard(page).reply_markup });
}

async function selectVersion(ctx, code) {
  if (!windowsInstaller.isValidVersion(code)) {
    return ctx.answerCbQuery('Versi tidak valid', { show_alert: true });
  }
  await ctx.answerCbQuery();
  const session = await db.getSession(ctx.from.id);
  if (session?.step !== 'win_choose_version') return ctx.reply('Mulai kembali dari menu Desktop Windows.');
  await db.setSession(ctx.from.id, { ...session, step: 'win_waiting_specs', winVersion: code });
  try { await ctx.editMessageText(`✅ Versi dipilih: *${esc(windowsInstaller.versionLabel(code))}*`, { parse_mode: 'MarkdownV2' }); } catch (_) {}
  await ctx.reply(
    [
      `*⚙️ SPESIFIKASI WINDOWS*`,
      ``,
      `Kirim format: \`RAM\\|CPU_CORES\\|DISK_SIZE\``,
      `Contoh: \`4G\\|2\\|64G\``,
      ``,
      `Atau ketik \`default\` untuk pakai bawaan \\(${esc(windowsInstaller.DEFAULT_RAM)} RAM / ${esc(windowsInstaller.DEFAULT_CPU)} core / ${esc(windowsInstaller.DEFAULT_DISK)} disk\\)\\.`,
      ``,
      `⚠️ Pastikan VPS kamu punya resource lebih besar dari angka ini \\(sisakan buat sistem operasi host\\)\\. Bot akan cek otomatis nanti sebelum kamu bayar\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'menu_store' }]] } }
  );
}

async function submitSpecs(ctx, text) {
  const from = ctx.from;
  const session = await db.getSession(from.id);
  if (!session || session.step !== 'win_waiting_specs') return;

  let ram = windowsInstaller.DEFAULT_RAM, cpu = windowsInstaller.DEFAULT_CPU, disk = windowsInstaller.DEFAULT_DISK;
  const raw = text.trim();
  if (raw.toLowerCase() !== 'default') {
    const parts = raw.split('|').map(p => p.trim());
    if (parts.length !== 3) {
      return ctx.reply('❌ Format: `RAM\\|CPU_CORES\\|DISK_SIZE` \\(contoh `4G\\|2\\|64G`\\) atau ketik `default`\\.', { parse_mode: 'MarkdownV2' });
    }
    const [ramStr, cpuStr, diskStr] = parts;
    if (!windowsInstaller.parseSizeGB(ramStr)) return ctx.reply('❌ RAM tidak valid, format contoh: `4G`\\.', { parse_mode: 'MarkdownV2' });
    if (!windowsInstaller.isValidCpuCores(cpuStr)) return ctx.reply('❌ CPU_CORES tidak valid, contoh: `2`\\.', { parse_mode: 'MarkdownV2' });
    if (!windowsInstaller.parseSizeGB(diskStr)) return ctx.reply('❌ DISK_SIZE tidak valid, format contoh: `64G`\\.', { parse_mode: 'MarkdownV2' });
    ram = `${windowsInstaller.parseSizeGB(ramStr)}G`;
    cpu = String(windowsInstaller.isValidCpuCores(cpuStr));
    disk = `${windowsInstaller.parseSizeGB(diskStr)}G`;
  }

  await db.setSession(from.id, { ...session, step: 'win_waiting_creds', winRam: ram, winCpu: cpu, winDisk: disk });
  await ctx.reply(
    [
      `*👤 AKUN WINDOWS*`,
      ``,
      `Kirim format: \`username\\|password\` untuk login Windows nanti\\.`,
      session.privateConsole
        ? 'Ketik `default` untuk sandi acak yang dikirim pribadi setelah container aktif\\.'
        : `Atau ketik \`default\` untuk pakai bawaan \\(user \`${esc(windowsInstaller.DEFAULT_USERNAME)}\` / password \`${esc(windowsInstaller.DEFAULT_PASSWORD)}\`\\)\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2' }
  );
}

async function submitCreds(ctx, text) {
  const from = ctx.from;
  const session = await db.getSession(from.id);
  if (!session || session.step !== 'win_waiting_creds') return;

  let username = windowsInstaller.DEFAULT_USERNAME;
  let password = session.privateConsole ? randomBytes(18).toString('base64url') + 'aC4!' : windowsInstaller.DEFAULT_PASSWORD;
  const raw = text.trim();
  if (raw.toLowerCase() !== 'default') {
    const idx = raw.indexOf('|');
    if (idx === -1) {
      return ctx.reply('❌ Format: `username\\|password` atau ketik `default`\\.', { parse_mode: 'MarkdownV2' });
    }
    username = raw.slice(0, idx).trim();
    password = raw.slice(idx + 1).trim();
    if (!/^[a-zA-Z0-9_.-]{1,20}$/.test(username)) {
      return ctx.reply('❌ Username hanya boleh huruf/angka/underscore/titik/strip, maks 20 karakter\\.', { parse_mode: 'MarkdownV2' });
    }
    if (password.length < (session.privateConsole ? 12 : 4) || (session.privateConsole && password.length > 120) || /[|\r\n\0]/.test(password)) {
      return ctx.reply(session.privateConsole ? '❌ Sandi harus 12–120 karakter dalam satu baris. Ketik default untuk sandi acak.' :
        '❌ Sandi minimal empat karakter dalam satu baris dan tidak boleh berisi |.');
    }
  }

  const secret = session.privateConsole ? { winPasswordEnvelope: credentials.seal(session, 'winPassword', password) } : { winPassword: password };
  await db.setSession(from.id, { ...session, step: 'win_waiting_ports', winUsername: username, ...secret });
  // Hapus pesan berisi password Windows dari chat demi keamanan.
  try { await ctx.deleteMessage(); } catch (_) {}
  await ctx.reply(
    [
      `*🔌 PORT WEB\\-VIEWER & RDP*`,
      ``,
      `Kirim format: \`port_web\\|port_rdp\``,
      `Contoh: \`8006\\|3389\``,
      ``,
      `Atau ketik \`default\` untuk pakai bawaan \\(${windowsInstaller.DEFAULT_WEB_PORT} untuk web\\-viewer, ${windowsInstaller.DEFAULT_RDP_PORT} untuk RDP\\)\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2' }
  );
}

async function submitPorts(ctx, text) {
  const from = ctx.from;
  const session = await db.getSession(from.id);
  if (!session || session.step !== 'win_waiting_ports') return;

  let webPort = windowsInstaller.DEFAULT_WEB_PORT, rdpPort = windowsInstaller.DEFAULT_RDP_PORT;
  const raw = text.trim();
  if (raw.toLowerCase() !== 'default') {
    const parts = raw.split('|').map(p => p.trim());
    if (parts.length !== 2) {
      return ctx.reply('❌ Format: `port_web\\|port_rdp` \\(contoh `8006\\|3389`\\) atau ketik `default`\\.', { parse_mode: 'MarkdownV2' });
    }
    const w = parseInt(parts[0], 10);
    const r = parseInt(parts[1], 10);
    if (!windowsInstaller.isValidPort(w) || !windowsInstaller.isValidPort(r)) {
      return ctx.reply('❌ Port harus angka 1\\-65535\\.', { parse_mode: 'MarkdownV2' });
    }
    if (w === r) {
      return ctx.reply('❌ Port web\\-viewer dan RDP tidak boleh sama\\.', { parse_mode: 'MarkdownV2' });
    }
    webPort = w; rdpPort = r;
  }

  await db.setSession(from.id, { ...session, step: 'win_waiting_sshinfo', winWebPort: webPort, winRdpPort: rdpPort });
  await ctx.reply(
    [
      `*🔐 KONEKSI SSH VPS TUJUAN*`,
      ``,
      `Ini VPS milik kamu sendiri tempat Windows akan dipasang\\.`,
      ``,
      `Kirim 1 baris:`,
      `\`host\\|port\\|username\\|auth\``,
      ``,
      `\`auth\` \\= \`password\` atau \`key\`\\.`,
      ``,
      `Contoh:`,
      `\`203\\.0\\.113\\.20\\|22\\|root\\|password\``,
    ].join('\n'),
    { parse_mode: 'MarkdownV2' }
  );
}

async function submitSshInfo(ctx, text) {
  const from = ctx.from;
  const session = await db.getSession(from.id);
  if (!session || session.step !== 'win_waiting_sshinfo') return;

  const parts = text.trim().split('|').map(p => p.trim());
  if (parts.length !== 4 || !['password', 'key'].includes(parts[3].toLowerCase())) {
    return ctx.reply('❌ Format: `host\\|port\\|username\\|password` atau `host\\|port\\|username\\|key`\\.', { parse_mode: 'MarkdownV2' });
  }
  const [host, portStr, username, authType] = parts;
  if (!host) return ctx.reply('❌ Host tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
  const port = parseInt(portStr, 10) || 22;
  if (session.privateConsole && (!/^\d+$/.test(portStr || '22') || !address({ sshHost: host, sshPort: port, sshUser: username || 'root' }))) {
    return ctx.reply('❌ Host, username, atau port SSH tidak valid.');
  }

  await db.setSession(from.id, { ...session, step: 'win_waiting_sshsecret', sshHost: host, sshPort: port, sshUser: username || 'root', sshAuth: authType.toLowerCase() });
  const msg = authType.toLowerCase() === 'key'
    ? `*🔑 PRIVATE KEY*\n\nPaste isi private key SSH lengkap\\.`
    : `*🔑 PASSWORD SSH*\n\nKetik password SSH root/user tsb\\.`;
  await ctx.reply(msg, { parse_mode: 'MarkdownV2' });
}

async function submitSshSecret(ctx, text) {
  const from = ctx.from;
  const session = await db.getSession(from.id);
  if (!session || session.step !== 'win_waiting_sshsecret') return;

  const secret = text.trim();
  if (!secret) return ctx.reply('❌ Tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });

  const saved = session.privateConsole ? { sshSecretEnvelope: credentials.seal(session, 'sshSecret', secret) } : { sshSecret: secret };
  await db.setSession(from.id, { ...session, ...saved });
  // Hapus pesan berisi password/private key dari chat demi keamanan.
  try { await ctx.deleteMessage(); } catch (_) {}
  await runPrecheckAndShow(ctx);
}

// ── Precheck GRATIS sebelum bayar ────────────────────────────────────────────
async function runPrecheckAndShow(ctx) {
  const from = ctx.from;
  const session = await db.getSession(from.id);
  if (!session || !session.sshHost || !(session.sshSecret || session.sshSecretEnvelope)) {
    return ctx.reply(errorMessage('Sesi habis, mulai ulang dari menu Toko\\.'), { parse_mode: 'MarkdownV2' });
  }

  const image = progressSender(ctx.telegram, from.id, 'windows', windowsInstaller.versionLabel(session.winVersion));
  await image('precheck');

  const secret = credentials.open(session, 'sshSecret');
  const sshConfig = {
    host: session.sshHost, port: session.sshPort || 22, username: session.sshUser,
    password: session.sshAuth === 'password' ? secret : undefined,
    privateKey: session.sshAuth === 'key' ? secret : undefined,
  };

  let result;
  try {
    result = await windowsInstaller.checkCompatibility({
      sshConfig, ramSize: session.winRam, cpuCores: session.winCpu, diskSize: session.winDisk,
      webPort: session.winWebPort, rdpPort: session.winRdpPort,
      privateConsole: session.privateConsole,
    });
  } catch (err) {
    logger.error(`[Windows precheck] ${err.message}`);
    result = { ok: false, message: err.message };
  }

  const edit = (text, extra = {}) => ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2', protect_content: true, ...extra });

  if (!result.ok) {
    // Sengaja TIDAK menghapus sshHost/dll dari session (biar gampang kalau
    // user mau ganti VPS lain tanpa mengulang dari awal versi/spek), tapi
    // hapus secret SSH dari memori setelah dipakai.
    await db.setSession(from.id, { ...session, sshSecret: null, sshSecretEnvelope: null, step: 'win_precheck_failed' });
    await image('incompatible');
    await edit(
      [
        `*❌ VPS TIDAK LOLOS PENGECEKAN*`,
        ``,
        esc(result.message || 'VPS tidak memenuhi syarat untuk menjalankan dockur/windows.'),
        ``,
        `${esc(DIVIDER)}`,
        `Belum ada biaya yang ditagih ke kamu\\. Kamu bisa coba lagi pakai VPS lain\\.`,
      ].join('\n'),
      { reply_markup: kb.windowsPrecheckFailedKeyboard(session.privateConsole).reply_markup }
    );
    return;
  }

  await db.setSession(from.id, { ...session, step: 'win_waiting_confirm' });
  const staff = await db.isAdmin(from.id);
  await image('compatible');
  const f = session;
  await edit(
    [
      `*📋 KONFIRMASI INSTALL WINDOWS*`,
      ``,
      `✅ VPS lolos pengecekan \\(KVM tersedia, resource cukup, port bebas\\)\\.`,
      ``,
      `🖥 Versi : *${esc(windowsInstaller.versionLabel(f.winVersion))}*`,
      `⚙️ Spek : ${esc(f.winRam)} RAM / ${esc(f.winCpu)} core / ${esc(f.winDisk)} disk`,
      `👤 Akun Windows : \`${esc(f.winUsername)}\``,
      `🔌 Port : Web \`${f.winWebPort}\` / RDP \`${f.winRdpPort}\``,
      `🌐 VPS : \`${esc(f.sshUser)}@${esc(f.sshHost)}:${f.sshPort}\` \\(${f.sshAuth === 'key' ? 'private key' : 'password'}\\)`,
      ``,
      `💵 *Biaya* : ${staff ? 'Rp0 di bot untuk admin' : esc(formatRupiah(settings.windowsInstallPrice))}`,
      ``,
      `${esc(DIVIDER)}`,
      `⚠️ Setelah ${staff ? 'konfirmasi' : 'bayar'}, bot terhubung ke VPS melalui SSH dan menjalankan instalasi\\. Proses berlanjut setelah container berjalan\\.`,
    ].join('\n'),
    { reply_markup: kb.windowsConfirmKeyboard(staff).reply_markup }
  );
}

// ── Pembayaran ────────────────────────────────────────────────────────────────
function buildOrderMeta(session) {
  return {
    winVersion: session.winVersion, winRam: session.winRam, winCpu: session.winCpu, winDisk: session.winDisk,
    winUsername: session.winUsername,
    winWebPort: session.winWebPort, winRdpPort: session.winRdpPort,
    sshHost: session.sshHost, sshPort: session.sshPort, sshUser: session.sshUser,
    sshAuth: session.sshAuth,
    ...(session.privateConsole ? {
      privateConsole: true, credentialId: session.credentialId, winPasswordEnvelope: session.winPasswordEnvelope, sshSecretEnvelope: session.sshSecretEnvelope,
    } : { winPassword: session.winPassword, sshSecret: session.sshSecret }),
  };
}

async function payWithBalance(ctx) {
  const from = ctx.from;
  if (await db.isAdmin(from.id)) return showStaffCheckout(ctx);
  const session = await db.getSession(from.id);
  if (!session || session.step !== 'win_waiting_confirm' || !(session.sshSecret || session.sshSecretEnvelope)) {
    return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });
  }
  await ctx.answerCbQuery();

  const res = await payments.payOrderWithBalance({
    telegram: ctx.telegram,
    telegramId: from.id, type: 'windows_install', amount: settings.windowsInstallPrice,
    description: `Jasa Install Windows (${windowsInstaller.versionLabel(session.winVersion)})`,
    meta: buildOrderMeta(session),
  });
  if (!res.ok) {
    return ctx.editMessageText(errorMessage(`${esc(res.msg)} Silakan deposit dulu atau bayar via QRIS\\.`), {
      parse_mode: 'MarkdownV2', reply_markup: kb.windowsConfirmKeyboard().reply_markup,
    });
  }
  await db.clearSession(from.id);
  await ctx.editMessageText(
    `✅ *Pembayaran diterima\\!*\n\nInstalasi Windows dimulai sekarang, pantau progressnya di pesan berikutnya\\.`,
    { parse_mode: 'MarkdownV2' }
  );
  await payments.fulfillOrder(res.order, ctx.telegram);
}

async function payWithQris(ctx) {
  const from = ctx.from;
  if (await db.isAdmin(from.id)) return showStaffCheckout(ctx);
  const session = await db.getSession(from.id);
  if (!session || session.step !== 'win_waiting_confirm' || !(session.sshSecret || session.sshSecretEnvelope)) {
    return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });
  }
  await ctx.answerCbQuery();
  await ctx.editMessageText(loadingMessage('Membuat invoice QRIS\\.\\.\\.'), { parse_mode: 'MarkdownV2' });

  const res = await payments.createOrderInvoiceQris({
    telegramId: from.id, type: 'windows_install', amount: settings.windowsInstallPrice,
    description: `Jasa Install Windows (${windowsInstaller.versionLabel(session.winVersion)})`,
    meta: buildOrderMeta(session),
  });
  if (!res.ok) {
    return ctx.editMessageText(errorMessage(esc(res.msg)), { parse_mode: 'MarkdownV2', reply_markup: kb.windowsPrecheckFailedKeyboard(session.privateConsole).reply_markup });
  }
  await db.clearSession(from.id);
  const caption = qrisInvoiceMessage({ title: 'INSTALL WINDOWS (VPS)', amount: res.order.amount, fee: res.order.fee, total: res.order.total, reference: res.order.reference, expiresAt: res.order.expiresAt });
  try { await ctx.deleteMessage(); } catch (_) {}
  await ctx.replyWithPhoto(res.qrPhoto, { caption, parse_mode: 'MarkdownV2', reply_markup: kb.qrisInvoiceKeyboard(res.order.id, 'menu_store').reply_markup });
}

async function showStaffCheckout(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (ctx.chat?.type !== 'private' || session?.step !== 'win_waiting_confirm') {
    return ctx.answerCbQuery('Lanjutkan dari chat pribadi dan ulangi pengecekan VPS.', { show_alert: true });
  }
  await ctx.answerCbQuery();
  return ctx.editMessageText('Instal Windows sebagai admin · Rp0 di bot. Konfirmasi untuk mulai instalasi pada VPS yang sudah diperiksa.',
    { reply_markup: kb.windowsConfirmKeyboard(true).reply_markup });
}

async function payAsStaff(ctx) {
  const telegramId = ctx.from.id;
  if (ctx.chat?.type !== 'private' || !await db.isAdmin(telegramId)) {
    return ctx.answerCbQuery('Akses khusus Admin atau Owner di chat pribadi.', { show_alert: true });
  }
  const session = await db.getSession(telegramId);
  if (session?.step !== 'win_waiting_confirm' || !(session.sshSecret || session.sshSecretEnvelope)) {
    return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });
  }
  const res = await payments.approveStaffProvision({
    telegramId, type: 'windows_install', description: `Jasa Install Windows (${windowsInstaller.versionLabel(session.winVersion)})`,
    meta: buildOrderMeta(session),
  });
  if (!res.ok) return ctx.answerCbQuery(res.msg, { show_alert: true });
  await db.clearSession(telegramId);
  try { await ctx.answerCbQuery('Instalasi admin · Rp0'); } catch { /* expired callback */ }
  await payments.fulfillOrder(res.order, ctx.telegram);
}

async function showInstallHistory(ctx) {
  await ctx.answerCbQuery();
  const prior = await db.getUserWindowsInstalls(ctx.from.id, 15);
  const rows = prior.map(item => [{ text: `${windowsInstaller.versionLabel(item.version)} · ${item.id}`,
    callback_data: 'win_progress_' + item.orderId }]);
  rows.push([{ text: '⬅ Desktop & RDP', callback_data: 'ec:desktop' }]);
  return ctx.reply(prior.length ? '🪟 Instalasi Windows Saya' : 'Belum ada instalasi Windows yang tercatat.',
    { reply_markup: { inline_keyboard: rows }, protect_content: true });
}

async function showInstallProgress(ctx, id) {
  await ctx.answerCbQuery();
  const order = /^ORD\d+$/.test(id) && await db.getOrder(id);
  if (!order || order.type !== 'windows_install' || order.telegramId !== ctx.from.id) return ctx.reply('Pesanan tidak ditemukan.');
  if (order.method === 'staff' && !await db.isAdmin(ctx.from.id)) return ctx.reply('Akses khusus Admin atau Owner.');
  const record = (await db.getUserWindowsInstalls(ctx.from.id, 100)).find(v => v.orderId === id);
  if (!record && !['paid', 'staff_approved'].includes(order.status)) return ctx.reply('Instalasi menunggu pembayaran atau invoice sudah ditutup.');
  const stage = record?.status === 'running' ? 'boot' : record?.status === 'failed' ? (record.refundedAt ? 'refunded' : 'failed') :
    record?.progressStage || (order.method === 'staff' ? 'staff_queued' : 'queued');
  const detail = stage === 'boot' ? installAccess(order.meta || {}, record) : (!record ?
    'Belum ada catatan VPS terhubung. Hubungi bantuan bila status tidak berubah.' : '');
  return progressSender(ctx.telegram, ctx.from.id, 'windows', windowsInstaller.versionLabel(order.meta?.winVersion))(stage, {
    detail, reply_markup: { inline_keyboard: [[{ text: 'Perbarui status', callback_data: 'win_progress_' + id }],
      [{ text: 'Instalasi Windows Saya', callback_data: 'win_history' }]] },
  });
}

function checkout(handler) {
  return async ctx => {
    const actor = ctx.from.id;
    if (checkouts.has(actor)) return ctx.answerCbQuery('Pembayaran sedang diproses.');
    checkouts.add(actor);
    try { return await handler(ctx); } finally { checkouts.delete(actor); }
  };
}

module.exports = {
  showWindowsOffer, startWizard, selectVersion, versionsPage, showInstallHistory, showInstallProgress,
  submitSpecs, submitCreds, submitPorts, submitSshInfo, submitSshSecret,
  payWithBalance: checkout(payWithBalance), payWithQris: checkout(payWithQris), payAsStaff: checkout(payAsStaff),
};
