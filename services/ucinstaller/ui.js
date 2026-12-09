'use strict';

const { h } = require('./report');

const b = (text, data) => ({ text, callback_data: data });
const kb = (rows) => ({ inline_keyboard: rows });
const navRow = () => [b('⬅️ Kembali', 'uc:back'), b('❌ Batal', 'uc:cancel')];

function truncate(html, max = 3900) {
  if (html.length <= max) return html;
  // potong di batas baris agar tag HTML tidak terpotong di tengah
  const cut = html.slice(0, max).replace(/\n[^\n]*$/, '');
  const open = (cut.match(/<pre>/g) || []).length - (cut.match(/<\/pre>/g) || []).length;
  return `${cut}${open > 0 ? '</pre>' : ''}\n…(dipotong)`;
}

async function send(tg, chatId, html, rows) {
  return tg.sendMessage(chatId, truncate(html), { parse_mode: 'HTML', reply_markup: rows ? kb(rows) : undefined, disable_web_page_preview: true });
}

async function edit(tg, chatId, msgId, html, rows) {
  try {
    await tg.editMessageText(chatId, msgId, undefined, truncate(html), { parse_mode: 'HTML', reply_markup: rows ? kb(rows) : undefined, disable_web_page_preview: true });
    return true;
  } catch (e) {
    return /not modified/i.test(String(e.description || e.message));
  }
}

module.exports = { h, b, kb, navRow, truncate, send, edit };
