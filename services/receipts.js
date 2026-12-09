'use strict';

const path = require('node:path');
const fs = require('node:fs/promises');
const FONT = 'DejaVu Sans';
const font = {
  fontFiles: ['DejaVuSans.ttf', 'DejaVuSans-Bold.ttf'].map(name => path.resolve(__dirname, '../assets/fonts', name)),
  defaultFontFamily: FONT, loadSystemFonts: false,
};
const rupiah = value => 'Rp' + value.toLocaleString('id-ID');
const timestamp = value => new Intl.DateTimeFormat('id-ID', {
  timeZone: 'Asia/Jakarta', dateStyle: 'medium', timeStyle: 'short',
}).format(value) + ' WIB';
const rgb = '#A9BACB';
const esc = text => String(text)
  .replace(/[^\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, ' ')
  .replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const short = (text, max) => {
  const chars = Array.from(String(text ?? ''));
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : chars.join('');
};
const text = (x, y, content, opts = {}) =>
  `<text x="${x}" y="${y}" font-family="${FONT}" dominant-baseline="alphabetic" font-size="${opts.size || 25}" fill="${opts.color || '#F3F8FC'}" font-weight="${opts.bold ? 700 : 400}" text-anchor="${opts.anchor || 'start'}">${esc(content)}</text>`;
function png(svg) {
  const { Resvg } = require('@resvg/resvg-js');
  return new Resvg(svg, { font, logLevel: 'off' }).render().asPng();
}

function receiptData({ id, product, detail = '', method, amount, total, paidAt }) {
  const date = new Date(paidAt);
  if (id == null || id === '' || !Number.isFinite(date.getTime()) || paidAt == null ||
      !Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(total) || total < amount) return null;
  return { id: short(id, 42), product: short(product, 38), detail: short(detail, 48), method,
    amount, total, fee: total - amount, date: timestamp(date) };
}

function renderReceipt(data) {
  const lineItem = (y, label, value) => text(120, y, label, { color: '#456074', size: 23 }) +
    text(720, y, value, { color: '#183449', size: 26, bold: true, anchor: 'end' });
  return png(`<svg xmlns="http://www.w3.org/2000/svg" width="840" height="1010" viewBox="0 0 840 1010">
<defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#0A1C30"/><stop offset="1" stop-color="#102B47"/></linearGradient>
<linearGradient id="mark"><stop stop-color="#25CCAF"/><stop offset="1" stop-color="#82F1D1"/></linearGradient>
<pattern id="grid" width="35" height="35" patternUnits="userSpaceOnUse"><path d="M35 0H0V35" fill="none" stroke="#FFFFFF" stroke-opacity=".05"/></pattern></defs>
<rect width="840" height="1010" fill="url(#bg)"/><rect width="840" height="1010" fill="url(#grid)"/>
<rect x="65" y="60" width="62" height="62" rx="19" fill="#1B4154"/><path d="M80 95l13 12 21-29" fill="none" stroke="#7FF4CD" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"/>
${text(148, 87, 'APXID', { size: 30, bold: true })}${text(148, 113, 'ENTERPRISE CLOUD', { size: 17, color: rgb })}
<rect x="633" y="75" width="142" height="38" rx="19" fill="#17483E"/>${text(704, 101, 'LUNAS', { size: 18, bold: true, anchor: 'middle', color: '#8DF6C8' })}
${text(65, 198, 'Struk pembelian', { size: 58, bold: true })}${text(66, 244, 'Pembayaran tercatat di APXID', { color: rgb })}
<rect x="64" y="289" width="712" height="582" rx="38" fill="#F5FAFD"/>
<rect x="98" y="322" width="644" height="140" rx="21" fill="#E8F3FC"/>
${text(120, 361, data.product, { size: data.product.length > 29 ? 24 : 31, bold: true, color: '#102E46' })}
${text(120, 398, data.detail || 'Pembelian produk APXID', { size: 21, color: '#48667E' })}
${text(120, 433, data.id, { size: 20, color: '#365871' })}
${lineItem(514, 'Tanggal', data.date)}${lineItem(560, 'Metode', data.method)}
${lineItem(611, 'Subtotal', rupiah(data.amount))}${lineItem(655, 'Biaya pembayaran', rupiah(data.fee))}
<path d="M119 689h603" stroke="#B4C9DA" stroke-width="2" stroke-dasharray="8 8"/>
<rect x="98" y="717" width="644" height="114" rx="23" fill="#113C46"/>
<rect x="116" y="740" width="7" height="65" rx="3.5" fill="url(#mark)"/>
${text(141, 784, 'TOTAL DIBAYAR', { size: 20, color: '#97EDCD', bold: true })}
${text(709, 791, rupiah(data.total), { size: 40, bold: true, anchor: 'end' })}
${text(420, 930, 'Simpan struk ini untuk referensi pembelian.', { anchor: 'middle', size: 21, color: rgb })}
${text(420, 961, 'Bukti pembayaran • status layanan dapat diperiksa di bot', { anchor: 'middle', size: 17, color: rgb })}
</svg>`);
}

async function sendReceipt(telegram, customer, data, callback) {
  const picture = renderReceipt(data);
  return telegram.sendPhoto(customer, { source: picture, filename: `struk-${data.id.replace(/[^\w-]/g, '')}.png` }, {
    protect_content: true,
    caption: `✅ Struk pembelian APXID\n${data.product}\n#${data.id}\nTotal dibayar: ${rupiah(data.total)}\n${data.date} · ${data.method}`,
    ...(callback && { reply_markup: { inline_keyboard: [[{ text: 'Buka pesanan', callback_data: callback }]] } }),
  });
}

const sendingLegacy = new Set();
async function sendLegacyReceipt(database, telegram, id, dbDir = process.env.DB_DIR || path.resolve(__dirname, '../database')) {
  if (!telegram?.sendPhoto || !/^ORD\d+$/.test(id) || sendingLegacy.has(id)) return;
  sendingLegacy.add(id);
  let marker;
  try {
    const order = await database.getOrder(id);
    const labels = { premium: 'Premium APXID', catalog: 'Produk Katalog', node_panel: 'Game Panel', windows_install: 'Layanan Instalasi Windows' };
    if (order?.status !== 'paid' || !Object.hasOwn(labels, order.type) || order.receiptSentAt) return;
    const data = receiptData({
      id, method: order.method === 'balance' ? 'Saldo APXID' : 'QRIS',
      product: order.type === 'catalog' ? (await database.getCatalogProduct(order.meta?.productId))?.name || labels.catalog : labels[order.type],
      amount: order.amount, total: order.total, paidAt: order.paidAt,
    });
    if (!data) return;
    const dir = path.join(dbDir, '.receipt-delivery');
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    const filename = path.join(dir, id);
    try {
      const file = await fs.open(filename, 'wx', 0o600);
      marker = filename;
      await file.close();
    } catch (err) {
      if (err.code === 'EEXIST') return;
      throw err;
    }
    await sendReceipt(telegram, order.telegramId, data);
  } catch {
    if (marker) await fs.unlink(marker).catch(() => {});
  }
  finally { sendingLegacy.delete(id); }
}

module.exports = { png, text, receiptData, renderReceipt, sendReceipt, sendLegacyReceipt };
