'use strict';

const db = require('./database');
const apexid = require('./apexid');
const logger = require('./logger');
const settings = require('../settings');
const { esc, formatRupiah, formatDate, DIVIDER } = require('../utils/format');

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
  await db.addBalance(deposit.telegramId, deposit.amount, { type: 'deposit', reference: deposit.reference, note: 'Top up via QRIS' });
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
async function payOrderWithBalance({ telegramId, type, amount, description, meta }) {
  const res = await db.deductBalance(telegramId, amount, { type: 'purchase', note: description });
  if (!res.ok) return { ok: false, msg: res.msg };
  const order = await db.createOrder({
    telegramId, type, amount, fee: 0, total: amount, method: 'balance',
    status: 'paid', paidAt: new Date().toISOString(), description, meta,
  });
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

async function fulfillOrder(order, telegram) {
  if (order.status === 'paid' && order.deliveredAt) return;
  if (order.status !== 'paid') {
    await db.updateOrder(order.id, { status: 'paid', paidAt: order.paidAt || new Date().toISOString() });
    order = await db.getOrder(order.id);
  }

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
  await db.logActivity({ type: 'order_paid', telegramId: order.telegramId, detail: `Order ${order.id} (${order.type}) lunas` });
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
  await db.updateOrder(order.id, { deliveredAt: new Date().toISOString() });

  const sshConfig = {
    host: meta.sshHost, port: meta.sshPort || 22, username: meta.sshUser,
    password: meta.sshAuth === 'password' ? meta.sshSecret : undefined,
    privateKey: meta.sshAuth === 'key' ? meta.sshSecret : undefined,
  };

  // Redact kredensial dari order tersimpan SEGERA setelah dibaca ke variabel
  // lokal, supaya tidak nangkring dalam bentuk plaintext lebih lama dari perlu.
  await db.updateOrder(order.id, {
    meta: { ...meta, sshSecret: '[REDACTED]', winPassword: meta.winPassword ? '[REDACTED]' : meta.winPassword },
  });

  const containerName = `winbox-${order.telegramId}-${Date.now().toString(36)}`;
  const winRecord = await db.createWindowsInstall({
    telegramId: order.telegramId, orderId: order.id, status: 'installing',
    version: meta.winVersion, containerName, sshHostMasked: maskHost(meta.sshHost),
  });

  const chatId = order.telegramId;
  let progressMsgId = null;
  const progressLines = [`🪟 *INSTALASI WINDOWS DIMULAI*`, ``];
  const sendOrEdit = async (text) => {
    if (!telegram) return;
    const body = text.slice(0, 4000);
    try {
      if (!progressMsgId) {
        const m = await telegram.sendMessage(chatId, body, { parse_mode: 'MarkdownV2' });
        progressMsgId = m.message_id;
      } else {
        await telegram.editMessageText(chatId, progressMsgId, undefined, body, { parse_mode: 'MarkdownV2' });
      }
    } catch (_) {
      try { await telegram.sendMessage(chatId, body, { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };
  await sendOrEdit(progressLines.join('\n'));

  let result;
  try {
    result = await windowsInstaller.runInstall(
      {
        sshConfig, containerName,
        version: meta.winVersion, ramSize: meta.winRam, cpuCores: meta.winCpu, diskSize: meta.winDisk,
        winUsername: meta.winUsername, winPassword: meta.winPassword,
        webPort: meta.winWebPort, rdpPort: meta.winRdpPort,
      },
      async (msg) => { progressLines.push(esc(msg)); await sendOrEdit(progressLines.join('\n')); }
    );
  } catch (err) {
    logger.error(`[WindowsInstall] fulfill error: ${err.message}`);
    result = { ok: false, message: err.message };
  }

  if (result.ok) {
    await db.updateWindowsInstall(winRecord.id, { status: 'running', webPort: result.webPort, rdpPort: result.rdpPort });
    await sendOrEdit([
      ...progressLines, ``, `${esc(DIVIDER)}`,
      `✅ *SELESAI\\!*`,
      ``,
      `🌐 Web viewer \\(pantau proses install Windows\\) : \`http://${esc(meta.sshHost)}:${result.webPort}\``,
      `🖥 RDP \\(dipakai setelah Windows selesai install\\) : \`${esc(meta.sshHost)}:${result.rdpPort}\``,
      `👤 Username : \`${esc(result.username)}\``,
      `🔑 Password : \`${esc(result.password)}\``,
      ``,
      `⏳ Download \\+ install Windows berjalan otomatis di background \\(bisa 10\\-40 menit tergantung versi & koneksi VPS\\)\\. Buka Web viewer di atas untuk memantau progressnya secara langsung\\.`,
    ].join('\n'));
  } else {
    await db.updateWindowsInstall(winRecord.id, { status: 'failed', error: result.message });
    await sendOrEdit([
      ...progressLines, ``, `${esc(DIVIDER)}`,
      `❌ *INSTALASI GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`,
      ``,
      `Dana kamu sebesar *${esc(formatRupiah(order.total))}* sudah dikembalikan ke saldo bot kamu\\.`,
    ].join('\n'));
    await db.addBalance(order.telegramId, order.total, { type: 'refund', note: `Refund gagal install Windows: ${order.id}` });
  }

  await db.logAudit({
    type: 'windows_install', telegramId: order.telegramId,
    detail: `Order ${order.id} — ${result.ok ? 'sukses' : 'gagal: ' + result.message} (container: ${containerName})`,
  });
}

// ── Status check + fulfillment dispatcher ───────────────────────────────────
async function checkAndSync(id, telegram) {
  if (id.startsWith('DP')) {
    const deposit = await db.getDeposit(id);
    if (!deposit) return { found: false };
    if (deposit.status !== 'pending') return { found: true, kind: 'deposit', record: deposit, changed: false };
    let gw;
    try {
      gw = await apexid.checkStatus({ orderId: deposit.reference });
    } catch (err) {
      return { found: true, kind: 'deposit', record: deposit, changed: false, error: err.message };
    }
    const status = gw.status;
    if (apexid.isPaidStatus(status)) {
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
  payOrderWithBalance, createOrderInvoiceQris, fulfillOrder,
  checkAndSync, cancelPending, pollPendingPayments,
};
