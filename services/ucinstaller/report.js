'use strict';

const { scrub, trimTail } = require('./shell');
const { StepError, SshError, HostKeyChangedError, TimeoutError } = require('./errors');

const h = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Ubah error apa pun menjadi {title, detail, fix} yang aman ditampilkan (tanpa rahasia).
function describeError(e, secrets = []) {
  const s = (x) => scrub(x, secrets);
  if (e instanceof StepError) return { title: s(e.message), detail: s(trimTail(e.detail, 500)), fix: s(e.fix) };
  if (e instanceof HostKeyChangedError) return { title: e.message, detail: `Tercatat: ${e.known}\nTerlihat: ${e.seen}`, fix: e.fix };
  if (e instanceof SshError) return { title: s(e.message), detail: s(trimTail(e.detail, 300)), fix: s(e.fix) };
  if (e instanceof TimeoutError) return { title: s(e.message), detail: '', fix: 'Koneksi/VPS terlalu lambat atau perintah tersangkut. Coba lagi; jika berulang, cek beban VPS dan koneksi internetnya.' };
  return { title: 'Terjadi kesalahan tak terduga.', detail: s(trimTail(String(e && e.message || e), 300)), fix: 'Coba lagi. Jika berulang, laporkan ke admin bot.' };
}

function failureHtml({ title, failedStep, err, backups = [], extra = '' }) {
  const lines = [`❌ <b>${h(title)}</b>`, '', `<b>Langkah gagal:</b> ${h(failedStep)}`, `<b>Penyebab:</b> ${h(err.title)}`];
  if (err.detail) lines.push(`<pre>${h(err.detail)}</pre>`);
  if (err.fix) lines.push(`💡 <b>Solusi:</b> ${h(err.fix)}`);
  if (backups.length) lines.push('', '🗂 Backup file lama tersimpan di VPS:', ...backups.map(b => `• <code>${h(b)}</code>`));
  lines.push('', 'ℹ️ Tidak ada data VPS yang dihapus oleh bot. Setelah memperbaiki penyebabnya, jalankan instalasi lagi.');
  if (extra) lines.push(extra);
  return lines.join('\n');
}

module.exports = { h, describeError, failureHtml };
