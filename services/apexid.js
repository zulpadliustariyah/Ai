'use strict';

// ── ApexID Payment Gateway client ──────────────────────────────────────────
// Gateway QRIS milik sendiri.
//   Auth     : header X-API-Key
//   Create   : POST /create-qris    { amount, order_id }      -> 201
//   Check    : POST /check-payment  { order_id }
//   Health   : GET  /api/health
// Catatan: teks ke user cukup menyebut "QRIS Otomatis".

const axios = require('axios');
const QRCode = require('qrcode');
const logger = require('./logger');
const settings = require('../settings');

function client(strict = false, apiKey = settings.payment.apiKey) {
  return axios.create({
    baseURL: settings.payment.baseUrl,
    timeout: 30000,
    ...(strict && { maxRedirects: 0 }),
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'X-API-Key': apiKey,
    },
  });
}

// Pesan ramah untuk user (kode error asli tetap masuk log).
const FRIENDLY = {
  AMOUNT_IN_USE: 'Ada pembayaran lain dengan nominal yang sama sedang berjalan. Coba lagi dalam beberapa menit.',
  DUPLICATE_ORDER_ID: 'Terjadi bentrok nomor pesanan. Silakan coba lagi.',
  UNAUTHORIZED: 'Pembayaran QRIS otomatis belum dikonfigurasi dengan benar. Hubungi admin.',
  NOT_CONFIGURED: 'Pembayaran QRIS otomatis sedang tidak tersedia. Hubungi admin.',
  RATE_LIMITED: 'Terlalu banyak permintaan, coba lagi sebentar.',
  INTERNAL_ERROR: 'Terjadi kesalahan pada payment gateway. Coba lagi nanti.',
  AMOUNT_OUT_OF_RANGE: 'Nominal di luar batas QRIS Otomatis. Gunakan saldo bot atau hubungi admin.',
  INVALID_AMOUNT: 'Nominal tidak valid untuk QRIS Otomatis.',
  INVALID_ORDER_ID: 'Nomor pesanan tidak valid. Silakan coba lagi.',
  CONFIG_ERROR: 'Payment gateway sedang bermasalah konfigurasi. Hubungi admin.',
  PROVIDER_TOKEN_INVALID: 'Verifikasi pembayaran otomatis sedang bermasalah. Hubungi admin.',
  PROVIDER_FORBIDDEN: 'Verifikasi pembayaran otomatis sedang bermasalah. Hubungi admin.',
  PROVIDER_UNREACHABLE: 'Verifikasi pembayaran sedang tidak dapat dihubungi. Coba lagi sebentar.',
  PROVIDER_RATE_LIMITED: 'Verifikasi pembayaran sedang dibatasi. Coba lagi sebentar.',
};

function friendlyMessage(code, fallback) {
  return (code && FRIENDLY[code]) || fallback;
}

function handleError(err, context) {
  const data = err.response?.data;
  const status = err.response?.status;
  const code = data?.error?.code;
  let msg = 'Terjadi kesalahan pada payment gateway.';
  if (data?.error?.message || data?.error?.code) {
    msg = friendlyMessage(code, data.error.message || data.error.code);
  } else if (data?.message) {
    msg = data.message;
  } else if (err.code === 'ECONNABORTED') {
    msg = 'Koneksi ke payment gateway timeout.';
  } else if (err.message) {
    msg = err.message;
  }
  logger.error(`[ApexID] [${context}] Status ${status || 'N/A'} ${code || ''}: ${data?.error?.message || msg}`);
  const e = new Error(msg);
  e.code = code;
  throw e;
}

function checkoutLink(value, prefix) {
  try {
    const url = new URL(value);
    const origin = new URL(settings.payment.baseUrl);
    // Zeetasi also serves the same documented API on the original Vercel host.
    const aliases = ['https://zeetasi.qzz.io', 'https://shopee-api-tan.vercel.app'];
    const trusted = url.origin === origin.origin || (aliases.includes(origin.origin) && aliases.includes(url.origin));
    return url.protocol === 'https:' && trusted && !url.username &&
      !url.password && !url.hash && !url.search && new RegExp('^/' + prefix + '/[a-z0-9._-]{3,64}$', 'i').test(url.pathname)
      ? url.href : null;
  } catch { return null; }
}

function ensureConfigured(apiKey = settings.payment.apiKey) {
  if (!settings.payment.enabled) {
    throw new Error('Pembayaran QRIS otomatis sedang dinonaktifkan. Hubungi admin.');
  }
  if (!apiKey) {
    throw new Error('Pembayaran QRIS otomatis belum dikonfigurasi. Hubungi admin.');
  }
}

// ── Buat QRIS ──────────────────────────────────────────────────────────────
// Return: { orderId, amount, payableAmount, fee, expiresAt, qrisUrl, qrisPayload }
async function createQris({ amount, orderId, strict = false, apiKey }) {
  ensureConfigured(apiKey);
  const body = { amount: Math.round(amount), order_id: orderId };
  let res;
  try {
    res = await client(strict, apiKey).post('/create-qris', body);
  } catch (err) {
    if (strict) throw new Error('QRIS_CREATE_UNVERIFIED');
    handleError(err, 'createQris');
  }
  const json = res.data || {};
  if (!json.success || !json.data) {
    if (strict) throw new Error('QRIS_CREATE_UNVERIFIED');
    const msg = json.error?.message || json.error?.code || json.message || 'Gagal membuat QRIS.';
    logger.error(`[ApexID] [createQris] ${msg}`);
    throw new Error(msg);
  }
  const d = json.data;
  if (strict && (d.order_id !== orderId ||
      ![d.amount, d.payable_amount].every(n => Number.isSafeInteger(n) || (typeof n === 'string' && /^\d+$/.test(n))))) {
    throw new Error('QRIS_CREATE_UNVERIFIED');
  }
  const baseAmount = Math.round(Number(d.amount ?? amount));
  const payable = Math.round(Number(d.payable_amount ?? baseAmount));
  return {
    orderId: d.order_id || orderId,
    amount: baseAmount,
    payableAmount: payable,
    fee: Math.max(0, payable - baseAmount),
    expiresAt: d.expires_at || null,
    qrisUrl: strict ? checkoutLink(d.qris_url, 'qr') : d.qris_url || null,
    ...(strict && { payUrl: checkoutLink(d.pay_url, 'pay') }),
    qrisPayload: d.qris_payload || null,
  };
}

// ── Cek status by order_id ─────────────────────────────────────────────────
// Return ternormalisasi: { paid, status, transaction, raw }
// status = 'paid' bila lunas, selain itu status asli dari gateway (lowercase).
async function checkStatus({ orderId, strict = false, apiKey } = {}) {
  ensureConfigured(apiKey);
  if (!orderId) throw new Error('order_id wajib diisi.');
  let res;
  try {
    res = await client(strict, apiKey).post('/check-payment', { order_id: orderId });
  } catch (err) {
    // Invoice tidak ada di gateway (mis. data gateway di Vercel ter-reset):
    // jangan lempar error, biar bot menutupnya sendiri setelah expiresAt lewat.
    if (err.response?.data?.error?.code === 'INVOICE_NOT_FOUND') {
      if (!strict) logger.warn(`[ApexID] [checkStatus] invoice ${orderId} tidak ditemukan di gateway`);
      return { paid: false, status: 'not_found', transaction: null, raw: err.response.data };
    }
    if (strict) throw new Error('QRIS_STATUS_UNVERIFIED');
    handleError(err, 'checkStatus');
  }
  const json = res.data || {};
  if (!json.success) {
    if (strict) throw new Error('QRIS_STATUS_UNVERIFIED');
    const msg = json.error?.message || json.error?.code || json.message || 'Gagal cek pembayaran.';
    throw new Error(msg);
  }
  const paid = json.paid === true;
  return {
    paid,
    status: paid ? 'paid' : String(json.status || 'pending').toLowerCase(),
    transaction: json.transaction || null,
    raw: json,
  };
}

// ── Health & status sesi (untuk admin / monitoring) ────────────────────────
// GET /api/health  (publik) -> { success, status: 'online', timestamp }
async function health() {
  try {
    const res = await axios.get(`${settings.payment.baseUrl}/api/health`, { timeout: 10000 });
    return { ok: res.data?.status === 'online', raw: res.data };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// GET /token-status -> status integrasi ShopeePay: NOT_CONFIGURED | UNVERIFIED | VALID | INVALID
// Kalau bukan VALID, pembayaran TIDAK akan terdeteksi otomatis (sesi portal perlu diperbarui).
async function tokenStatus() {
  ensureConfigured();
  try {
    const res = await client().get('/token-status');
    return res.data;
  } catch (err) {
    handleError(err, 'tokenStatus');
  }
}

async function probeCloudKey(apiKey) {
  if (!settings.payment.enabled || !settings.payment.baseUrl.startsWith('https://')) return false;
  try {
    const { data } = await client(true, apiKey).get('/token-status', { timeout: 8000 });
    const status = data?.status ?? data?.data?.status;
    return data?.success !== false && status === 'VALID';
  } catch {
    return false; // Never relay gateway headers or response bodies during setup.
  }
}

// Gateway belum punya endpoint cancel — pembatalan cukup di sisi bot,
// QRIS yang tidak dibayar akan kedaluwarsa sendiri.
async function cancelTransaction() {
  return null;
}

// ── Gambar QR untuk Telegram ───────────────────────────────────────────────
// Prioritas: render sendiri dari qris_payload (pasti berupa gambar),
// fallback ke qris_url dari gateway.
async function getQrPhoto({ qrisPayload, qrisUrl }) {
  if (qrisPayload) {
    try {
      const buf = await QRCode.toBuffer(qrisPayload, { type: 'png', width: 640, margin: 2, errorCorrectionLevel: 'M' });
      return { source: buf, filename: 'qris.png' };
    } catch (err) {
      logger.error(`[ApexID] gagal render QR: ${err.message}`);
    }
  }
  return qrisUrl || null;
}

const amountInt = value => Number.isSafeInteger(value) ? value :
  typeof value === 'string' && /^\d{1,15}$/.test(value) ? Number(value) : null;

function verifiedPayment(result, { reference, payable, amount }) {
  if (result.paid !== true) return false;
  const raw = result.raw;
  const invoice = raw?.data;
  const tx = result.transaction;
  // Zeetasi uses order_id at the root; the older gateway includes it in transaction.
  const ids = [raw?.order_id, invoice?.order_id, tx?.order_id].filter(v => v !== undefined);
  if (!ids.length || ids.some(v => v !== reference) ||
      (raw?.status && String(raw.status).toUpperCase() !== 'PAID') ||
      (invoice?.status && String(invoice.status).toUpperCase() !== 'PAID') ||
      (invoice?.currency != null && invoice.currency !== 'IDR') ||
      (invoice?.amount !== undefined && amountInt(invoice.amount) !== amount)) return false;
  // The invoice total describes what was requested; the transaction proves what was paid.
  return Number.isSafeInteger(payable) && amountInt(tx?.payable_amount ?? tx?.amount) === payable &&
    (invoice?.payable_amount === undefined || amountInt(invoice.payable_amount) === payable);
}

function isPaidStatus(status) {
  if (!status) return false;
  return ['paid', 'success', 'succeeded', 'settled', 'completed', 'complete', 'settlement'].includes(String(status).toLowerCase());
}

function isFailedStatus(status) {
  if (!status) return false;
  return ['expired', 'failed', 'cancelled', 'canceled', 'void', 'rejected', 'declined'].includes(String(status).toLowerCase());
}

module.exports = {
  createQris, checkStatus, cancelTransaction, getQrPhoto, health, tokenStatus, probeCloudKey,
  isPaidStatus, isFailedStatus, verifiedPayment,
};
