'use strict';

const net = require('net');
const cfg = require('./config');

const ok = (value, extra = {}) => ({ ok: true, value, ...extra });
const bad = (error) => ({ ok: false, error });

// ── IP ────────────────────────────────────────────────────────────────────────
function ipv4ToInt(ip) {
  return ip.split('.').reduce((acc, p) => (acc * 256) + parseInt(p, 10), 0);
}

const RESERVED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];

function inCidr4(ip, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ipv4ToInt(ip) & mask) >>> 0) === ((ipv4ToInt(base) & mask) >>> 0);
}

function isReservedIPv4(ip) {
  return RESERVED_V4.some(([base, bits]) => inCidr4(ip, base, bits));
}

function expandIPv6(ip) {
  let s = ip.toLowerCase();
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const [a, b, c, d] = v4[1].split('.').map(Number);
    s = s.replace(v4[1], `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`);
  }
  const [head, tail] = s.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined ? (tail ? tail.split(':') : []) : null;
  let parts;
  if (t === null) parts = h;
  else parts = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  return parts.map(x => parseInt(x || '0', 16));
}

function isReservedIPv6(ip) {
  const g = expandIPv6(ip);
  if (g.every(x => x === 0)) return true;                              // ::
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return true;  // ::1
  if ((g[0] & 0xfe00) === 0xfc00) return true;                         // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true;                         // fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true;                         // multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;                 // documentation
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) {          // ::ffff:a.b.c.d
    const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    return isReservedIPv4(v4);
  }
  return false;
}

function validateIp(input) {
  const s = String(input || '').trim();
  if (!s || s.includes('%')) return bad('IP tidak valid. Kirim IPv4/IPv6 publik, mis. 94.130.10.20');
  const kind = net.isIP(s);
  if (!kind) return bad('Format IP tidak valid. Kirim IPv4/IPv6 publik, mis. 94.130.10.20');
  const reserved = kind === 4 ? isReservedIPv4(s) : isReservedIPv6(s);
  if (reserved && !cfg.ALLOW_PRIVATE_TARGETS) {
    return bad('IP loopback/private/reserved ditolak. Gunakan IP publik VPS UpCloud kamu.');
  }
  return ok(kind === 6 ? s.toLowerCase() : s, { family: kind });
}

// ── Angka / port ───────────────────────────────────────────────────────────────
function validatePort(input, { forbid = [], min = 1, max = 65535 } = {}) {
  const s = String(input ?? '').trim();
  if (!/^\d{1,5}$/.test(s)) return bad('Port harus angka, mis. 22');
  const n = parseInt(s, 10);
  if (n < min || n > max) return bad(`Port harus antara ${min}-${max}`);
  if (forbid.includes(n)) return bad(`Port ${n} tidak boleh dipakai di sini`);
  return ok(n);
}

function validateNodeId(input) {
  const s = String(input ?? '').trim();
  if (!/^\d{1,6}$/.test(s) || parseInt(s, 10) < 1) return bad('Node ID harus angka positif, mis. 1');
  return ok(parseInt(s, 10));
}

// ── Teks ──────────────────────────────────────────────────────────────────────
function validateSshUser(input) {
  const s = String(input || '').trim();
  if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(s)) return bad('Username SSH tidak valid (huruf/angka/_/-, maks 32).');
  return ok(s);
}

const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
function validateDomain(input) {
  const s = String(input || '').trim().toLowerCase();
  if (!s || s.length > 253 || net.isIP(s)) return bad('Domain tidak valid. Contoh: node.example.com (bukan IP).');
  const labels = s.split('.');
  if (labels.length < 2 || !labels.every(l => LABEL.test(l))) return bad('Domain tidak valid. Contoh: node.example.com');
  if (!/^([a-z]{2,63}|xn--[a-z0-9-]{1,59})$/.test(labels[labels.length - 1])) return bad('TLD domain tidak valid.');
  return ok(s);
}

function validatePanelUrl(input) {
  const s = String(input || '').trim();
  let u;
  try { u = new URL(s); } catch (_) { return bad('URL Panel tidak valid. Contoh: https://panel.example.com'); }
  if (!['https:', 'http:'].includes(u.protocol)) return bad('URL Panel harus diawali https:// (atau http://).');
  if (u.username || u.password) return bad('URL Panel tidak boleh berisi username/password.');
  if (u.search || u.hash || (u.pathname && u.pathname !== '/')) return bad('Kirim hanya alamat dasar Panel, tanpa path. Contoh: https://panel.example.com');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!net.isIP(host) && !validateDomain(host).ok) return bad('Host pada URL Panel tidak valid.');
  const warn = u.protocol === 'http:' ? 'Panel memakai HTTP — token & trafik Wings↔Panel tidak terenkripsi.' : '';
  return ok(`${u.protocol}//${u.host}`, { warn });
}

function validateToken(input) {
  const s = String(input || '').trim();
  if (!/^ptla_[A-Za-z0-9]{16,128}$/.test(s)) {
    return bad('Token tidak valid. Harus berawalan ptla_ (dari Admin → Nodes → node kamu → Configuration → Generate Token).');
  }
  return ok(s);
}

// Panel menyediakan perintah siap-pakai; user boleh paste utuh → kita ekstrak otomatis.
function parseDeployCommand(text) {
  const s = String(text || '');
  if (!/wings\s+configure/.test(s)) return null;
  const url = s.match(/--panel-url[=\s]+(\S+)/);
  const token = s.match(/--token[=\s]+(\S+)/);
  const node = s.match(/--node[=\s]+(\d+)/);
  if (!url || !token || !node) return null;
  return { panelUrl: url[1], token: token[1], nodeId: node[1] };
}

function validateEmail(input) {
  const s = String(input || '').trim();
  if (s.length > 254 || !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/.test(s)) return bad('Email tidak valid.');
  return ok(s);
}

function validateAdminUsername(input) {
  const s = String(input || '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{2,29}$/.test(s)) return bad('Username 3-30 karakter: huruf/angka/_/./- (awali huruf/angka).');
  return ok(s);
}

function validateFullName(input) {
  const s = String(input || '').trim().replace(/\s+/g, ' ');
  if (!/^[\p{L}\p{N} .'-]{2,60}$/u.test(s)) return bad('Nama 2-60 karakter (huruf/angka/spasi).');
  const parts = s.split(' ');
  return ok({ first: parts[0].slice(0, 30), last: (parts.slice(1).join(' ') || 'Admin').slice(0, 30), full: s });
}

function validateAdminPassword(input) {
  const s = String(input ?? '');
  if (/[\r\n\0]/.test(s) || s.length < 8 || s.length > 64) return bad('Password 8-64 karakter, tanpa baris baru.');
  if (!/[a-z]/.test(s) || !/[A-Z]/.test(s) || !/\d/.test(s)) return bad('Password wajib mengandung huruf besar, huruf kecil, dan angka.');
  return ok(s);
}

function validateDbIdent(input) {
  const s = String(input || '').trim();
  if (!/^[a-z][a-z0-9_]{0,31}$/.test(s)) return bad('Hanya huruf kecil/angka/_ (maks 32), diawali huruf.');
  return ok(s);
}

function validateTimezone(input) {
  const s = String(input || '').trim();
  if (s === 'UTC' || /^[A-Za-z]+(\/[A-Za-z0-9_+-]+){1,2}$/.test(s)) return ok(s);
  return bad('Timezone tidak valid. Contoh: Asia/Jakarta atau UTC');
}

function validateSshPassword(input) {
  const s = String(input ?? '');
  if (!s.length || s.length > 256 || /[\r\n\0]/.test(s)) return bad('Password SSH kosong/terlalu panjang/mengandung baris baru.');
  return ok(s);
}

// Cek apakah private key OpenSSH terenkripsi (cipher != none) — kita tidak mendukung passphrase.
function opensshKeyEncrypted(b64) {
  try {
    const buf = Buffer.from(b64.replace(/\s+/g, ''), 'base64');
    const magic = 'openssh-key-v1\0';
    if (buf.slice(0, magic.length).toString('latin1') !== magic) return false;
    const len = buf.readUInt32BE(magic.length);
    return buf.slice(magic.length + 4, magic.length + 4 + len).toString('latin1') !== 'none';
  } catch (_) { return false; }
}

// Telegram/clipboard kadang meratakan key jadi satu baris — susun ulang bila memungkinkan.
function repairFlatKey(text) {
  const m = text.match(/^(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)\s+([\s\S]+?)\s+(-----END [A-Z0-9 ]*PRIVATE KEY-----)$/);
  if (!m || m[2].includes('\n')) return text;
  const body = m[2].trim().split(/\s+/);
  if (body.some(t => /:/.test(t))) return text; // header PEM lama (Proc-Type/DEK-Info) tidak bisa dipulihkan otomatis
  const joined = body.join('');
  if (!/^[A-Za-z0-9+/=]+$/.test(joined)) return text;
  return `${m[1]}\n${joined.match(/.{1,70}/g).join('\n')}\n${m[3]}`;
}

function validatePrivateKey(input) {
  let s = String(input || '').replace(/\r\n/g, '\n').trim();
  s = repairFlatKey(s);
  const m = s.match(/^-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----\n([\s\S]+)\n-----END [A-Z0-9 ]*PRIVATE KEY-----$/);
  if (!m || s.length > 16384) return bad('Private key tidak valid. Paste utuh dari -----BEGIN … sampai -----END … (semua baris).');
  const encrypted = /ENCRYPTED/.test(s) || (m[1].startsWith('OPENSSH') && opensshKeyEncrypted(m[2]));
  return ok(`${s}\n`, { encrypted, extra: { data: { keyEncrypted: encrypted } } });
}

function validatePassphrase(input) {
  const s = String(input ?? '');
  if (!s.length || s.length > 256 || /[\r\n\0]/.test(s)) return bad('Passphrase kosong/terlalu panjang/mengandung baris baru.');
  return ok(s);
}

function validateInternalPort(input, data) {
  const proxy = data && (data.mode === 'proxy');
  const sftp = data && data.sftpPort;
  const forbid = proxy ? [22, 80, 443] : [22, 80];
  if (sftp) forbid.push(sftp);
  return validatePort(input, { forbid, min: 1024 });
}

function validateSftpPort(input, data) {
  const forbid = [22, 80, 443];
  if (data && data.internalPort) forbid.push(data.internalPort);
  return validatePort(input, { forbid, min: 1024 });
}

const CF_RANGES = [
  '173.245.48.0/20', '103.21.244.0/22', '103.22.200.0/22', '103.31.4.0/22', '141.101.64.0/18',
  '108.162.192.0/18', '190.93.240.0/20', '188.114.96.0/20', '197.234.240.0/22', '198.41.128.0/17',
  '162.158.0.0/15', '104.16.0.0/13', '104.24.0.0/14', '172.64.0.0/13', '131.0.72.0/22',
];
function isCloudflareIp(ip) {
  if (net.isIP(ip) !== 4) return false;
  return CF_RANGES.some(c => { const [b, n] = c.split('/'); return inCidr4(ip, b, parseInt(n, 10)); });
}

module.exports = {
  ok, bad, ipv4ToInt, isReservedIPv4, isReservedIPv6, isCloudflareIp,
  validateIp, validatePort, validateNodeId, validateSshUser, validateDomain, validatePanelUrl,
  validateToken, parseDeployCommand, validateEmail, validateAdminUsername, validateFullName,
  validateAdminPassword, validateDbIdent, validateTimezone, validateSshPassword, validatePrivateKey, validatePassphrase,
  validateInternalPort, validateSftpPort,
};
