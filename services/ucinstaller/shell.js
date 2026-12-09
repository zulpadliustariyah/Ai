'use strict';

// Quote aman untuk shell POSIX: semua input user HARUS lewat sini bila masuk ke string perintah.
function shq(value) {
  const s = String(value);
  if (s.includes('\0')) throw new Error('Nilai mengandung karakter NUL');
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function trimTail(s, max = 600) {
  if (!s) return '';
  const t = String(s).trim();
  return t.length > max ? '…' + t.slice(-max) : t;
}

const PEM_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;

// Menghapus rahasia dari teks apa pun sebelum dikirim ke Telegram / dicatat ke log.
function scrub(text, secrets = []) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 4) out = out.split(s).join('***');
  }
  out = out.replace(PEM_RE, '[PRIVATE KEY DIHAPUS]');
  out = out.replace(/\bptl[ac]_[A-Za-z0-9]{8,}/g, m => `${m.slice(0, 5)}***`);
  out = out.replace(/(--token(?:=|\s+))\S+/g, '$1***');
  out = out.replace(/(--password(?:=|\s+))\S+/g, '$1***');
  out = out.replace(/(IDENTIFIED BY\s+)'[^']*'/gi, "$1'***'");
  return out;
}

function kvParse(out) {
  const map = {};
  for (const line of String(out || '').split('\n')) {
    const i = line.indexOf('=');
    if (i > 0) map[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return map;
}

module.exports = { shq, trimTail, scrub, kvParse };
