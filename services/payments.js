'use strict';

const db = require('./database');
const apexid = require('./apexid');
const logger = require('./logger');
const settings = require('../settings');
const { esc, formatRupiah, formatDate, DIVIDER } = require('../utils/format');
const { sendLegacyReceipt } = require('./receipts');
const { progressSender } = require('./desktopProgress');
const { open: openWindowsCredential } = require('./windowsCredentials');
const { installAccess } = require('./windowsAccess');
const activeWindows = new Map();

// Samarkan host/IP VPS untuk disimpan di metadata riwayat (bukan kredensial,
// cuma buat tampilan admin) — sisakan bagian depan biar tetap bisa dikenali.
function maskHost(host) {
  const h = String(host || '');
  if (!h) return '';
  if (h.length <= 4) return h[0] + '***';
  return h.slice(0, Math.ceil(h.length / 2)) + '***';
}

// ── Guard batas nominal gateway ─────────────────────────────────────────────
// Gateway menolak nominal di luar MIN_AMOUNT..MAX_AMOUNT (AMOUNT_OUT_OF_RANGE).
// Cek di sini supaya user dapat pesan jelas, bukan error mentah dari gateway.
function qrisRangeError(amount) {
  const { qrisMin, qrisMax } = settings.payment;
  if (!Number.isFinite(amount) || amount < qrisMin) {
    return `Pembayaran QRIS minimal ${formatRupiah(qrisMin)}. Gunakan saldo bot untuk nominal lebih kecil.`;
  }
  if (amount > qrisMax) return `Pembayaran QRIS maksimal ${formatRupiah(qrisMax)}.`;
  return null;
}

// Invoice baru ditutup bot setelah expiresAt + masa tenggang gateway, karena mutasi
// ShopeePay bisa telat masuk. Status EXPIRED dari gateway tetap jadi acuan utama;
// ini hanya jaring pengaman (mis. invoice hilang di gateway / status not_found).
function pastExpiry(record) {
  if (!record.expiresAt) return false;
  const limit = new Date(record.expiresAt).getTime() + (settings.payment.expiryGraceMinutes + 1) * 60000;
  return Date.now() > limit;
}

// ── Deposit (top up saldo) ──────────────────────────────────────────────────
async function createDepositInvoice({ telegramId, amount }) {
  if (!Number.isFinite(amount) || amount <= 0) return { ok: false, msg: 'Nominal tidak valid.' };
  if (amount < settings.payment.depositMin) return { ok: false, msg: `Minimal deposit ${formatRupiah(settings.payment.depositMin)}.` };
  if (amount > settings.payment.depositMax) return { ok: false, msg: `Maksimal deposit ${formatRupiah(settings.payment.depositMax)}.` };

  const rangeErr = qrisRangeError(amount);
  if (rangeErr) return { ok: false, msg: rangeErr };

  const reference = `DEP-${telegramId}-${Date.now()}`;

  let gw;
  try {
    gw = await apexid.createQris({ amount, orderId: reference });
  } catch (err) {
    return { ok: false, msg: err.message };
  }

  const fee = gw.fee;
  const total = gw.payableAmount;
  const expiresAt = gw.expiresAt || new Date(Date.now() + settings.payment.depositExpiryMinutes * 60000).toISOString();
  const deposit = await db.createDeposit({
    telegramId, amount, fee, total, reference,
    paymentId: gw.orderId, gatewayStatus: 'pending',
    expiresAt,
  });
  const qrPhoto = await apexid.getQrPhoto(gw);
  return { ok: true, deposit, qrPhoto, qrLink: gw.qrisUrl };
}

async function fulfillDeposit(deposit, telegram) {
  if (deposit.status === 'paid') return;
  const credited = await db.creditDepositOnce(deposit.telegramId, deposit.reference, deposit.amount);
  if (!credited.ok) throw new Error('Saldo deposit belum dapat dicatat.');
  await db.updateDeposit(deposit.id, { status: 'paid', paidAt: new Date().toISOString() });
  await db.logActivity({ type: 'deposit_paid', telegramId: deposit.telegramId, detail: `Deposit ${deposit.id} sebesar ${deposit.amount} lunas` });
  if (telegram) {
    try {
      await telegram.sendMessage(
        deposit.telegramId,
        `✅ *Deposit Berhasil\\!*\n\n💵 Saldo *${esc(formatRupiah(deposit.amount))}* sudah masuk ke dompet kamu\\.\n🧾 Ref: \`${esc(deposit.reference)}\``,
        { parse_mode: 'MarkdownV2' }
      );
    } catch (_) {}
  }
}

// ── Generic order (node panel / premium / katalog) ──────────────────────────
async function payOrderWithBalance({ telegramId, type, amount, description, meta, telegram }) {
  const res = await db.deductBalance(telegramId, amount, { type: 'purchase', note: description });
  if (!res.ok) return { ok: false, msg: res.msg };
  const order = await db.createOrder({
    telegramId, type, amount, fee: 0, total: amount, method: 'balance',
    status: 'paid', paidAt: new Date().toISOString(), description, meta,
  });
  void sendLegacyReceipt(db, telegram, order.id);
  return { ok: true, order };
}

async function createOrderInvoiceQris({ telegramId, type, amount, description, meta }) {
  const rangeErr = qrisRangeError(amount);
  if (rangeErr) return { ok: false, msg: rangeErr };

  const reference = `ORD-${type.toUpperCase().slice(0, 4)}-${telegramId}-${Date.now()}`;

  let gw;
  try {
    gw = await apexid.createQris({ amount, orderId: reference });
  } catch (err) {
    return { ok: false, msg: err.message };
  }

  const fee = gw.fee;
  const total = gw.payableAmount;
  const expiresAt = gw.expiresAt || new Date(Date.now() + settings.payment.depositExpiryMinutes * 60000).toISOString();
  const order = await db.createOrder({
    telegramId, type, amount, fee, total, method: 'qris',
    status: 'pending', description, meta,
    reference, paymentId: gw.orderId, gatewayStatus: 'pending', expiresAt,
  });
  const qrPhoto = await apexid.getQrPhoto(gw);
  return { ok: true, order, qrPhoto, qrLink: gw.qrisUrl };
}

async function approveStaffProvision({ telegramId, type, description, meta }) {
  if (!['node_panel', 'windows_install'].includes(type) || !await db.isAdmin(telegramId)) {
    return { ok: false, msg: 'Akses khusus Admin atau Owner.' };
  }
  const order = await db.createOrder({
    telegramId, type, description, meta, status: 'staff_approved', method: 'staff', amount: 0, fee: 0, total: 0,
  });
  await db.logAudit({ type: 'staff_provision', telegramId, detail: `Order ${order.id} (${type}) disetujui admin` });
  return { ok: true, order };
}

async function fulfillOrder(order, telegram) {
  if (order.type !== 'windows_install') return fulfillPaidOrder(order, telegram);
  if (activeWindows.has(order.id)) return activeWindows.get(order.id);
  const task = (async () => {
    const live = await db.getOrder(order.id);
    if (live?.type === 'windows_install') await fulfillPaidOrder(live, telegram);
  })();
  activeWindows.set(order.id, task);
  try { return await task; } finally { activeWindows.delete(order.id); }
}

async function fulfillPaidOrder(order, telegram) {
  const staff = order.method === 'staff';
  if (staff && (order.type !== 'windows_install' || order.status !== 'staff_approved' || !await db.isAdmin(order.telegramId))) return;
  if ((staff || order.status === 'paid') && order.deliveredAt) return;
  if (!staff && order.status !== 'paid') {
    await db.updateOrder(order.id, { status: 'paid', paidAt: order.paidAt || new Date().toISOString() });
    order = await db.getOrder(order.id);
  }
  if (order.method === 'qris') void sendLegacyReceipt(db, telegram, order.id);

  if (order.type === 'premium') {
    const days = order.meta?.days || settings.premiumDurationDays;
    const current = await db.getUser(order.telegramId);
    const currentPremiumUntil = order.meta?.extend ? null : null;
    const expiredAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
    await db.addPremium({ telegramId: order.telegramId, grantedBy: 'purchase', expiredAt });
    await db.updateOrder(order.id, { deliveredAt: new Date().toISOString() });
    if (telegram) {
      try {
        await telegram.sendMessage(order.telegramId,
          `✅ *Premium Aktif\\!*\n\n⭐ Kamu sekarang Premium selama *${days} hari*\\.\n📅 Berlaku sampai: ${esc(formatDate(expiredAt))}`,
          { parse_mode: 'MarkdownV2' });
      } catch (_) {}
    }
  } else if (order.type === 'catalog') {
    const product = await db.getCatalogProduct(order.meta.productId);
    const stockItem = await db.consumeCatalogStock(order.meta.productId);
    await db.updateOrder(order.id, { deliveredAt: new Date().toISOString() });
    if (telegram) {
      try {
        if (stockItem) {
          await telegram.sendMessage(order.telegramId,
            `✅ *Pesanan Diterima\\!*\n\n🛍️ Produk: *${esc(product?.name || 'Produk')}*\n\n${esc(stockItem.content)}\n\n⚠️ Simpan baik\\-baik, jangan dibagikan ke siapapun\\.`,
            { parse_mode: 'MarkdownV2' });
        } else {
          // Race condition: stok habis tepat saat proses fulfillment. Refund saldo/QRIS ke saldo.
          await db.addBalance(order.telegramId, order.total, { type: 'refund', note: `Refund stok habis: ${order.id}` });
          await telegram.sendMessage(order.telegramId,
            `⚠️ *Mohon Maaf*\n\nStok untuk produk yang kamu beli baru saja habis\\. Dana sebesar *${esc(formatRupiah(order.total))}* sudah dikembalikan ke saldo bot kamu\\.`,
            { parse_mode: 'MarkdownV2' });
        }
      } catch (_) {}
    }
  } else if (order.type === 'node_panel') {
    // Lanjutkan flow claim panel: set session user ke step input username dengan
    // paket/node yang sudah dibayar, lalu minta user mengetik username panel.
    await db.setSession(order.telegramId, {
      step: 'input_username',
      packageId: order.meta.packageId || null,
      pkgOverride: order.meta.pkgOverride || null,
      eggData: order.meta.eggData,
      eggName: order.meta.eggName,
      nodeId: order.meta.nodeId,
      nodeName: order.meta.nodeName,
      paidOrderId: order.id,
    });
    await db.updateOrder(order.id, { deliveredAt: new Date().toISOString() });
    if (telegram) {
      try {
        await telegram.sendMessage(order.telegramId,
          [
            `✅ *Pembayaran Diterima\\!*`,
            ``,
            `Sekarang lanjutkan pembuatan panel kamu\\.`,
            ``,
            `*👤 MASUKKAN USERNAME PANEL*`,
            `✅ Minimal 4 karakter, maksimal 16 karakter`,
            `✅ Hanya huruf, angka, titik, underscore, tanpa spasi`,
            ``,
            `Ketik username kamu sekarang:`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' });
      } catch (_) {}
    }
  } else if (order.type === 'windows_install') {
    await fulfillWindowsInstall(order, telegram);
  }
  if (!staff) await db.logActivity({ type: 'order_paid', telegramId: order.telegramId, detail: `Order ${order.id} (${order.type}) lunas` });
}

// ── Fulfillment: Install Windows-in-Docker (dockur/windows) di VPS user ─────
// Precheck kompatibilitas (KVM, RAM, disk, port) SUDAH dijalankan gratis
// sebelum user sampai ke tahap bayar (lihat commands/windows.js). Jadi kalau
// sampai di sini, kita tinggal eksekusi — tapi runInstall() tetap melakukan
// re-check /dev/kvm sesaat sebelum jalan, untuk jaga-jaga kondisi VPS berubah
// selama jeda menunggu pembayaran QRIS.
async function fulfillWindowsInstall(order, telegram) {
  const windowsInstaller = require('./windowsInstaller');
  const meta = order.meta || {};
  const { sshSecret, winPassword, sshSecretEnvelope, winPasswordEnvelope, ...publicMeta } = meta;
  const queued = order.method === 'staff' ? 'staff_queued' : 'queued';
  await db.updateOrder(order.id, { deliveredAt: new Date().toISOString(), meta: publicMeta });
  const containerName = `winbox-${order.telegramId}-${order.id.slice(3)}`;
  const winRecord = await db.createWindowsInstall({
    telegramId: order.telegramId, orderId: order.id, status: 'installing', progressStage: queued,
    version: meta.winVersion, containerName, sshHostMasked: maskHost(meta.sshHost),
  });
  const update = progressSender(telegram, order.telegramId, 'windows', windowsInstaller.versionLabel(meta.winVersion));
  const reply_markup = { inline_keyboard: [[{ text: 'Lihat status', callback_data: 'win_progress_' + order.id }]] };
  await update(queued, { reply_markup });

  let result;
  try {
    const sshCredential = openWindowsCredential(meta, 'sshSecret');
    const desktopPassword = openWindowsCredential(meta, 'winPassword');
    if (!sshCredential || !desktopPassword || sshCredential === '[REDACTED]') throw new Error('Missing Windows credentials');
    const sshConfig = {
      host: meta.sshHost, port: meta.sshPort || 22, username: meta.sshUser,
      password: meta.sshAuth === 'password' ? sshCredential : undefined,
      privateKey: meta.sshAuth === 'key' ? sshCredential : undefined,
    };
    result = await windowsInstaller.runInstall({
      sshConfig, containerName, version: meta.winVersion, ramSize: meta.winRam, cpuCores: meta.winCpu,
      diskSize: meta.winDisk, winUsername: meta.winUsername, winPassword: desktopPassword,
      webPort: meta.winWebPort, rdpPort: meta.winRdpPort, privateConsole: Boolean(meta.privateConsole),
    }, async (_message, stage) => {
      if (!stage || stage === 'boot') return;
      await db.updateWindowsInstall(winRecord.id, { progressStage: stage });
      await update(stage, { reply_markup });
    });
  } catch {
    logger.error(`[WindowsInstall] Tidak dapat menjalankan pesanan ${order.id}`);
    result = { ok: false };
  }

  if (result.ok) {
    await db.updateWindowsInstall(winRecord.id, { status: 'running', progressStage: 'boot', webPort: result.webPort, rdpPort: result.rdpPort });
    await update('boot', { detail: installAccess(meta, result), reply_markup });
    try {
      await telegram?.sendMessage(order.telegramId,
        `🔐 Akun Windows
Pengguna: ${result.username}
Sandi: ${result.password}
Gunakan setelah Windows selesai dipasang. Simpan pesan ini secara pribadi.`,
        { protect_content: true });
    } catch { /* Telegram availability must not change payment or guest state. */ }
  } else {
    const failedStep = result.steps?.at(-1)?.step || 'credentials_or_ssh';
    await db.updateWindowsInstall(winRecord.id, { status: 'failed', progressStage: 'failed', failedStep });
    let refunded = false;
    try {
      if (order.method !== 'staff' && Number.isSafeInteger(order.total) && order.total > 0) {
        refunded = (await db.addBalance(order.telegramId, order.total, { type: 'refund', note: `Refund gagal install Windows: ${order.id}` })) != null;
      }
    } catch { /* report uncertain refund without claiming it succeeded */ }
    if (refunded) await db.updateWindowsInstall(winRecord.id, { refundedAt: new Date().toISOString(), progressStage: 'refunded' });
    await update(refunded ? 'refunded' : 'failed', {
      detail: order.method === 'staff' ? 'Tidak ada saldo yang dipotong.' :
        refunded ? `${formatRupiah(order.total)} dikembalikan ke saldo bot.` : 'Cek status dana lewat bantuan APXID.',
      reply_markup,
    });
  }

  await db.logAudit({
    type: 'windows_install', telegramId: order.telegramId,
    detail: `Order ${order.id} — ${result.ok ? 'container aktif; instalasi guest belum diverifikasi' : 'pemasang gagal'} (container: ${containerName})`,
  });
}

// ── Status check + fulfillment dispatcher ───────────────────────────────────
const depositChecks = new Map();
async function checkAndSync(id, telegram) {
  if (!id.startsWith('DP')) return syncRecord(id, telegram);
  if (depositChecks.has(id)) return { ...await depositChecks.get(id), changed: false };
  const check = syncRecord(id, telegram);
  depositChecks.set(id, check);
  try { return await check; } finally { depositChecks.delete(id); }
}

async function syncRecord(id, telegram) {
  if (id.startsWith('DP')) {
    const deposit = await db.getDeposit(id);
    if (!deposit) return { found: false };
    if (deposit.status !== 'pending') return { found: true, kind: 'deposit', record: deposit, changed: false };
    let gw;
    try {
      gw = await apexid.checkStatus({ orderId: deposit.reference, strict: true });
    } catch (err) {
      return { found: true, kind: 'deposit', record: deposit, changed: false, error: err.message };
    }
    const status = gw.status;
    if (gw.paid === true) {
      if (!apexid.verifiedPayment(gw, { reference: deposit.reference, payable: deposit.total, amount: deposit.amount })) {
        return { found: true, kind: 'deposit', record: deposit, changed: false, error: 'Nomor atau nominal pembayaran belum cocok.' };
      }
      await fulfillDeposit(deposit, telegram);
      return { found: true, kind: 'deposit', record: await db.getDeposit(id), changed: true, paid: true };
    }
    if (apexid.isFailedStatus(status) || pastExpiry(deposit)) {
      await db.updateDeposit(id, { status: 'expired' });
      return { found: true, kind: 'deposit', record: await db.getDeposit(id), changed: true, paid: false, expired: true };
    }
    return { found: true, kind: 'deposit', record: deposit, changed: false };
  }

  const order = await db.getOrder(id);
  if (!order) return { found: false };
  if (order.status !== 'pending') return { found: true, kind: 'order', record: order, changed: false };
  let gw;
  try {
    gw = await apexid.checkStatus({ orderId: order.reference });
  } catch (err) {
    return { found: true, kind: 'order', record: order, changed: false, error: err.message };
  }
  const status = gw.status;
  if (apexid.isPaidStatus(status)) {
    await fulfillOrder(order, telegram);
    return { found: true, kind: 'order', record: await db.getOrder(id), changed: true, paid: true };
  }
  if (apexid.isFailedStatus(status) || pastExpiry(order)) {
    await db.updateOrder(id, { status: 'expired' });
    return { found: true, kind: 'order', record: await db.getOrder(id), changed: true, paid: false, expired: true };
  }
  return { found: true, kind: 'order', record: order, changed: false };
}

async function cancelPending(id) {
  if (id.startsWith('DP')) {
    const deposit = await db.getDeposit(id);
    if (!deposit || deposit.status !== 'pending') return false;
    try { await apexid.cancelTransaction(deposit.paymentId); } catch (_) {}
    await db.updateDeposit(id, { status: 'cancelled' });
    return true;
  }
  const order = await db.getOrder(id);
  if (!order || order.status !== 'pending') return false;
  if (order.method === 'qris' && order.paymentId) {
    try { await apexid.cancelTransaction(order.paymentId); } catch (_) {}
  }
  await db.updateOrder(id, { status: 'cancelled' });
  return true;
}

// ── Background poller: cek semua deposit/order QRIS yang masih pending ──────
async function pollPendingPayments(telegram) {
  const [deposits, orders] = await Promise.all([db.getPendingDeposits(), db.getPendingOrders()]);
  for (const d of deposits) {
    try { await checkAndSync(d.id, telegram); } catch (err) { logger.error(`Poll deposit ${d.id} error: ${err.message}`); }
  }
  for (const o of orders) {
    try { await checkAndSync(o.id, telegram); } catch (err) { logger.error(`Poll order ${o.id} error: ${err.message}`); }
  }
}

module.exports = {
  createDepositInvoice, fulfillDeposit,
  payOrderWithBalance, createOrderInvoiceQris, approveStaffProvision, fulfillOrder,
  checkAndSync, cancelPending, pollPendingPayments,
};
