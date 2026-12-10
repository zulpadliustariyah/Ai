'use strict';

const db = require('../services/database');
const payments = require('../services/payments');
const apexid = require('../services/apexid');
const logger = require('../services/logger');
const settings = require('../settings');
const { esc, formatRupiah, formatDate, loadingMessage, errorMessage, successMessage, qrisInvoiceMessage, DIVIDER } = require('../utils/format');
const kb = require('../utils/keyboard');
const { backKeyboard } = kb;
const { Markup } = require('telegraf');

// ── Store home ───────────────────────────────────────────────────────────────
async function showStoreMenu(ctx) {
  const text = [
    `*🛍️ TOKO*`,
    ``,
    `Pilih apa yang mau kamu beli:`,
    ``,
    `🖧 *Node Premium* — panel dengan spek lebih besar di node pilihan`,
    `⭐ *Premium Akun* — ${esc(formatRupiah(settings.premiumPrice))} / ${settings.premiumDurationDays} hari`,
    `🛍️ *Katalog Produk* — VPS, akun cloud, dan produk lainnya`,
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: kb.storeMenu().reply_markup });
}

// ── Wallet ───────────────────────────────────────────────────────────────────
async function showWalletMenu(ctx) {
  const balance = await db.getBalance(ctx.from.id);
  const text = [
    `*💰 DOMPET SAYA*`,
    ``,
    `Saldo kamu saat ini:`,
    `*${esc(formatRupiah(balance))}*`,
    ``,
    `Saldo bisa dipakai untuk beli VPS, RDP, node premium, akun premium, atau produk katalog\\.`,
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: kb.walletMenu(balance).reply_markup });
}

async function startDeposit(ctx) {
  const text = [
    `*➕ DEPOSIT SALDO*`,
    ``,
    `Pilih nominal deposit, atau masukkan nominal sendiri\\.`,
    ``,
    `Min: ${esc(formatRupiah(settings.payment.depositMin))} — Maks: ${esc(formatRupiah(settings.payment.depositMax))}`,
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: kb.depositAmountKeyboard().reply_markup });
}

async function promptCustomDepositAmount(ctx) {
  await db.setSession(ctx.from.id, { step: 'wal_dep_custom_amount' });
  await ctx.editMessageText(
    `*✏️ NOMINAL DEPOSIT*\n\nKetik nominal yang mau kamu deposit \\(angka saja\\)\\.\n\nMin: ${esc(formatRupiah(settings.payment.depositMin))} — Maks: ${esc(formatRupiah(settings.payment.depositMax))}`,
    { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard([[Markup.button.callback('❌ Batal', 'menu_wallet')]]).reply_markup }
  );
}

async function submitCustomDepositAmount(ctx, text) {
  const amount = parseInt(String(text).replace(/[^\d]/g, ''), 10);
  if (isNaN(amount)) {
    return ctx.reply('❌ Masukkan angka yang valid\\.', { parse_mode: 'MarkdownV2' });
  }
  await db.clearSession(ctx.from.id);
  return createAndSendDepositInvoice(ctx, amount);
}

async function selectDepositAmount(ctx, amount) {
  await ctx.answerCbQuery();
  return createAndSendDepositInvoice(ctx, amount, true);
}

async function createAndSendDepositInvoice(ctx, amount, isEdit = false) {
  const send = isEdit
    ? (t, o) => ctx.editMessageText(t, o)
    : (t, o) => ctx.reply(t, o);

  await send(loadingMessage('Membuat invoice QRIS\\.\\.\\.'), { parse_mode: 'MarkdownV2' });

  const result = await payments.createDepositInvoice({ telegramId: ctx.from.id, amount });
  if (!result.ok) {
    return ctx.editMessageText(errorMessage(esc(result.msg)), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('menu_wallet').reply_markup });
  }

  const { deposit, qrPhoto, qrLink } = result;
  const caption = qrisInvoiceMessage({
    title: 'DEPOSIT SALDO', amount: deposit.amount, fee: deposit.fee, total: deposit.total,
    reference: deposit.reference, expiresAt: deposit.expiresAt,
  });

  try {
    await ctx.replyWithPhoto(qrPhoto, { caption, parse_mode: 'MarkdownV2', reply_markup: kb.qrisInvoiceKeyboard(deposit.id, 'menu_wallet').reply_markup });
    if (isEdit) { try { await ctx.deleteMessage(); } catch (_) {} }
  } catch (err) {
    await ctx.reply(caption + `\n\n🔗 [Buka QR](${esc(qrLink || '-')})`, { parse_mode: 'MarkdownV2', reply_markup: kb.qrisInvoiceKeyboard(deposit.id, 'menu_wallet').reply_markup });
  }
}

async function showWalletHistory(ctx) {
  const [balance, txs] = await Promise.all([db.getBalance(ctx.from.id), db.getWalletHistory(ctx.from.id, 15)]);
  const text = [
    `*🧾 RIWAYAT DOMPET*`,
    ``,
    `Saldo saat ini: *${esc(formatRupiah(balance))}*`,
    ``,
    txs.length === 0 ? '_Belum ada transaksi\\._' : txs.map(t => {
      const sign = t.amount >= 0 ? '➕' : '➖';
      return `${sign} ${esc(formatRupiah(Math.abs(t.amount)))} \\— ${esc(t.type)} \\— ${esc(formatDate(t.createdAt))}`;
    }).join('\n'),
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('menu_wallet').reply_markup });
}

// ── Withdraw (WD) — butuh approval admin ──────────────────────────────────────
async function startWithdraw(ctx) {
  const balance = await db.getBalance(ctx.from.id);
  if (balance < settings.payment.withdrawMin) {
    return ctx.editMessageText(
      errorMessage(`Saldo minimal untuk WD adalah ${esc(formatRupiah(settings.payment.withdrawMin))}\\. Saldo kamu: ${esc(formatRupiah(balance))}\\.`),
      { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('menu_wallet').reply_markup }
    );
  }
  await db.setSession(ctx.from.id, { step: 'wal_wd_amount' });
  await ctx.editMessageText(
    `*➖ TARIK SALDO \\(WD\\)*\n\nSaldo kamu: *${esc(formatRupiah(balance))}*\n\nKetik nominal yang mau ditarik \\(min ${esc(formatRupiah(settings.payment.withdrawMin))}\\):`,
    { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard([[Markup.button.callback('❌ Batal', 'menu_wallet')]]).reply_markup }
  );
}

async function submitWithdrawAmount(ctx, text) {
  const userId = ctx.from.id;
  const session = await db.getSession(userId);
  if (!session || session.step !== 'wal_wd_amount') return;

  const amount = parseInt(String(text).replace(/[^\d]/g, ''), 10);
  const balance = await db.getBalance(userId);
  if (isNaN(amount) || amount < settings.payment.withdrawMin) {
    return ctx.reply(`❌ Nominal tidak valid\\. Minimal ${esc(formatRupiah(settings.payment.withdrawMin))}\\.`, { parse_mode: 'MarkdownV2' });
  }
  if (amount > balance) {
    return ctx.reply(`❌ Saldo tidak cukup\\. Saldo kamu: ${esc(formatRupiah(balance))}\\.`, { parse_mode: 'MarkdownV2' });
  }

  await db.setSession(userId, { step: 'wal_wd_details', amount });
  await ctx.reply(
    `*🏦 TUJUAN PENCAIRAN*\n\nKetik metode dan nomor tujuan, contoh:\n\`DANA 081234567890\`\n\`BCA 1234567890 a/n Budi\`\n\nFormat bebas, pastikan jelas ya\\.`,
    { parse_mode: 'MarkdownV2' }
  );
}

async function submitWithdrawDetails(ctx, text) {
  const userId = ctx.from.id;
  const session = await db.getSession(userId);
  if (!session || session.step !== 'wal_wd_details') return;

  const deduction = await db.deductBalance(userId, session.amount, { type: 'withdraw_hold', note: 'Ditahan untuk proses WD' });
  if (!deduction.ok) {
    await db.clearSession(userId);
    return ctx.reply(`❌ ${esc(deduction.msg)}`, { parse_mode: 'MarkdownV2' });
  }

  const wd = await db.createWithdrawal({ telegramId: userId, amount: session.amount, accountInfo: text.trim() });
  await db.clearSession(userId);

  await ctx.reply(
    [
      `✅ *Permintaan WD Terkirim\\!*`,
      ``,
      `💵 Nominal: *${esc(formatRupiah(session.amount))}*`,
      `🏦 Tujuan: ${esc(text.trim())}`,
      `🆔 ID: \`${esc(wd.id)}\``,
      ``,
      `Saldo sudah ditahan dan menunggu persetujuan admin\\. Kamu akan diberi tahu setelah diproses\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2' }
  );

  const adminIds = await db.getAdminIds();
  for (const adminId of adminIds) {
    try {
      await ctx.telegram.sendMessage(adminId,
        `📥 *Permintaan WD Baru*\n\n👤 User: \`${esc(String(userId))}\`\n💵 Nominal: *${esc(formatRupiah(session.amount))}*\n🏦 Tujuan: ${esc(text.trim())}\n🆔 ID: \`${esc(wd.id)}\``,
        { parse_mode: 'MarkdownV2', reply_markup: kb.withdrawApprovalKeyboard(wd.id).reply_markup }
      );
    } catch (_) {}
  }
}

// ── Generic pending-payment actions (dipakai deposit & order) ───────────────
async function checkPaymentStatus(ctx, id) {
  await ctx.answerCbQuery('🔄 Mengecek status...');
  const result = await payments.checkAndSync(id, ctx.telegram);
  if (!result.found) return ctx.answerCbQuery('Transaksi tidak ditemukan', { show_alert: true });
  if (result.paid) {
    return ctx.answerCbQuery('✅ Pembayaran diterima!', { show_alert: true });
  }
  if (result.expired) {
    return ctx.answerCbQuery('⏰ Pembayaran kedaluwarsa / dibatalkan.', { show_alert: true });
  }
  return ctx.answerCbQuery('⏳ Belum ada pembayaran masuk. Coba lagi sebentar.', { show_alert: true });
}

async function cancelPendingPayment(ctx, id, backAction = 'menu_home') {
  await payments.cancelPending(id);
  await ctx.answerCbQuery('❌ Transaksi dibatalkan', { show_alert: true });
  try { await ctx.deleteMessage(); } catch (_) {}
}

// ── Premium purchase ──────────────────────────────────────────────────────────
async function showPremiumOffer(ctx) {
  const isPremium = await db.isPremium(ctx.from.id);
  const text = [
    `*⭐ PREMIUM AKUN*`,
    ``,
    `${esc(DIVIDER)}`,
    `💵 *Harga* : ${esc(formatRupiah(settings.premiumPrice))}`,
    `⏳ *Durasi* : ${settings.premiumDurationDays} hari`,
    `${esc(DIVIDER)}`,
    ``,
    `*Keuntungan Premium:*`,
    `• Slot panel lebih banyak`,
    `• Cooldown claim lebih singkat`,
    ``,
    isPremium ? '_Kamu sudah Premium\\. Membeli lagi akan menambah masa aktif\\._' : '',
  ].filter(Boolean).join('\n');

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: kb.paymentMethodKeyboard('store_premium_pay_balance', 'store_premium_pay_qris', 'menu_store').reply_markup,
  });
}

async function buyPremiumWithBalance(ctx) {
  await ctx.answerCbQuery();
  const res = await payments.payOrderWithBalance({
    telegram: ctx.telegram,
    telegramId: ctx.from.id, type: 'premium', amount: settings.premiumPrice,
    description: 'Beli Premium Akun', meta: { days: settings.premiumDurationDays },
  });
  if (!res.ok) {
    return ctx.editMessageText(errorMessage(`${esc(res.msg)} Silakan deposit dulu atau bayar via QRIS\\.`), {
      parse_mode: 'MarkdownV2', reply_markup: kb.paymentMethodKeyboard('store_premium_pay_balance', 'store_premium_pay_qris', 'menu_store').reply_markup,
    });
  }
  await payments.fulfillOrder(res.order, ctx.telegram);
  await ctx.editMessageText(successMessage('Premium berhasil diaktifkan\\!'), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('menu_home').reply_markup });
}

async function buyPremiumWithQris(ctx) {
  await ctx.editMessageText(loadingMessage('Membuat invoice QRIS\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const res = await payments.createOrderInvoiceQris({
    telegramId: ctx.from.id, type: 'premium', amount: settings.premiumPrice,
    description: 'Beli Premium Akun', meta: { days: settings.premiumDurationDays },
  });
  if (!res.ok) {
    return ctx.editMessageText(errorMessage(esc(res.msg)), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('menu_store').reply_markup });
  }
  const caption = qrisInvoiceMessage({ title: 'BELI PREMIUM AKUN', amount: res.order.amount, fee: res.order.fee, total: res.order.total, reference: res.order.reference, expiresAt: res.order.expiresAt });
  try { await ctx.deleteMessage(); } catch (_) {}
  await ctx.replyWithPhoto(res.qrPhoto, { caption, parse_mode: 'MarkdownV2', reply_markup: kb.qrisInvoiceKeyboard(res.order.id, 'menu_store').reply_markup });
}

// ── Catalog ──────────────────────────────────────────────────────────────────
async function showCatalog(ctx, page = 1) {
  const products = (await db.getCatalogProducts(true)).filter(p => db.catalogStockCount(p) > 0 || p.unlimitedStock);
  if (products.length === 0) {
    return ctx.editMessageText('*🛍️ KATALOG PRODUK*\n\n_Belum ada produk tersedia saat ini\\._', {
      parse_mode: 'MarkdownV2', reply_markup: backKeyboard('menu_store').reply_markup,
    });
  }
  const perPage = 6;
  const total = Math.ceil(products.length / perPage);
  const start = (page - 1) * perPage;
  const pageProducts = products.slice(start, start + perPage).map(p => ({ ...p, priceLabel: formatRupiah(p.price) }));

  const text = [
    `*🛍️ KATALOG PRODUK*`,
    ``,
    ...pageProducts.map(p => `• *${esc(p.name)}* \\— ${esc(formatRupiah(p.price))} \\— stok: ${db.catalogStockCount(p) || (p.unlimitedStock ? '∞' : 0)}`),
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: kb.catalogListKeyboard(pageProducts, page, total).reply_markup });
}

async function showCatalogItem(ctx, id) {
  const product = await db.getCatalogProduct(id);
  if (!product) return ctx.answerCbQuery('Produk tidak ditemukan', { show_alert: true });
  const stock = db.catalogStockCount(product);
  const text = [
    `*🛒 ${esc(product.name)}*`,
    ``,
    product.description ? esc(product.description) : '',
    ``,
    `💵 *Harga* : ${esc(formatRupiah(product.price))}`,
    `📦 *Stok* : ${product.unlimitedStock ? '∞' : stock}`,
  ].filter(Boolean).join('\n');

  if (!product.unlimitedStock && stock <= 0) {
    return ctx.editMessageText(text + `\n\n❌ _Stok habis\\._`, { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('store_catalog').reply_markup });
  }

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: kb.paymentMethodKeyboard(`store_catpay_bal_${id}`, `store_catpay_qris_${id}`, 'store_catalog').reply_markup,
  });
}

async function buyCatalogWithBalance(ctx, id) {
  const product = await db.getCatalogProduct(id);
  if (!product) return ctx.answerCbQuery('Produk tidak ditemukan', { show_alert: true });
  if (!product.unlimitedStock && db.catalogStockCount(product) <= 0) return ctx.answerCbQuery('Stok habis', { show_alert: true });

  await ctx.answerCbQuery();
  const res = await payments.payOrderWithBalance({
    telegram: ctx.telegram,
    telegramId: ctx.from.id, type: 'catalog', amount: product.price,
    description: `Beli ${product.name}`, meta: { productId: product.id },
  });
  if (!res.ok) {
    return ctx.editMessageText(errorMessage(`${esc(res.msg)} Silakan deposit dulu atau bayar via QRIS\\.`), {
      parse_mode: 'MarkdownV2', reply_markup: kb.paymentMethodKeyboard(`store_catpay_bal_${id}`, `store_catpay_qris_${id}`, 'store_catalog').reply_markup,
    });
  }
  await payments.fulfillOrder(res.order, ctx.telegram);
  await ctx.editMessageText(successMessage('Pesanan berhasil diproses\\! Cek chat untuk detail produk\\.'), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('menu_store').reply_markup });
}

async function buyCatalogWithQris(ctx, id) {
  const product = await db.getCatalogProduct(id);
  if (!product) return ctx.answerCbQuery('Produk tidak ditemukan', { show_alert: true });
  if (!product.unlimitedStock && db.catalogStockCount(product) <= 0) return ctx.answerCbQuery('Stok habis', { show_alert: true });

  await ctx.editMessageText(loadingMessage('Membuat invoice QRIS\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const res = await payments.createOrderInvoiceQris({
    telegramId: ctx.from.id, type: 'catalog', amount: product.price,
    description: `Beli ${product.name}`, meta: { productId: product.id },
  });
  if (!res.ok) {
    return ctx.editMessageText(errorMessage(esc(res.msg)), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('store_catalog').reply_markup });
  }
  const caption = qrisInvoiceMessage({ title: `BELI ${product.name.toUpperCase()}`, amount: res.order.amount, fee: res.order.fee, total: res.order.total, reference: res.order.reference, expiresAt: res.order.expiresAt });
  try { await ctx.deleteMessage(); } catch (_) {}
  await ctx.replyWithPhoto(res.qrPhoto, { caption, parse_mode: 'MarkdownV2', reply_markup: kb.qrisInvoiceKeyboard(res.order.id, 'store_catalog').reply_markup });
}

module.exports = {
  showStoreMenu, showWalletMenu,
  startDeposit, promptCustomDepositAmount, submitCustomDepositAmount, selectDepositAmount,
  showWalletHistory,
  startWithdraw, submitWithdrawAmount, submitWithdrawDetails,
  checkPaymentStatus, cancelPendingPayment,
  showPremiumOffer, buyPremiumWithBalance, buyPremiumWithQris,
  showCatalog, showCatalogItem, buyCatalogWithBalance, buyCatalogWithQris,
};
