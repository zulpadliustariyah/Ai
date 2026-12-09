'use strict';

// Definisi percakapan bertahap (wizard). Setiap langkah divalidasi; rahasia ditandai secret:true.
const v = require('./validators');
const cfg = require('./config');
const { h } = require('./ui');

const AUTH_CHOICES = [
  { label: '🔑 SSH Private Key (disarankan)', value: 'key' },
  { label: '🔐 Password', value: 'password' },
];

const sshSteps = () => [
  { key: 'ip', ask: () => '🌐 <b>Masukkan IP VPS UpCloud</b>\nContoh: <code>94.130.10.20</code>', validate: (x) => v.validateIp(x), label: 'IP VPS' },
  { key: 'sshPort', ask: () => '🔌 <b>Masukkan SSH Port</b>', defaultValue: 22, validate: (x) => v.validatePort(x), label: 'SSH Port' },
  { key: 'sshUser', ask: () => '👤 <b>Masukkan SSH Username</b>', defaultValue: 'root', validate: (x) => v.validateSshUser(x), label: 'SSH User' },
  { key: 'auth', kind: 'choice', ask: () => '🔐 <b>Pilih metode autentikasi SSH</b>\nSSH key lebih aman. Gunakan kredensial <i>sementara</i> khusus instalasi lalu hapus setelah selesai.', choices: () => AUTH_CHOICES, label: 'Autentikasi' },
  {
    key: 'sshSecret', secret: true, label: 'Kredensial SSH',
    ask: (d) => (d.auth === 'key'
      ? '🔑 <b>Paste isi SSH Private Key</b> (utuh, dari <code>-----BEGIN</code> sampai <code>-----END</code>, tanpa passphrase).\n🔒 Pesanmu akan langsung dihapus & disimpan terenkripsi hanya di memori.'
      : '🔐 <b>Masukkan SSH Password</b>\n🔒 Pesanmu akan langsung dihapus & disimpan terenkripsi hanya di memori.'),
    validate: (x, d) => (d.auth === 'key' ? v.validatePrivateKey(x) : v.validateSshPassword(x)),
  },
  {
    key: 'sshPassphrase', secret: true, label: 'Passphrase key', skip: (d) => d.auth !== 'key' || !d.keyEncrypted,
    ask: () => '🔑 <b>Key kamu ber-passphrase</b> — masukkan passphrase-nya.\n🔒 Diperlakukan seperti password: pesan dihapus & disimpan terenkripsi hanya di memori.',
    validate: (x) => v.validatePassphrase(x),
  },
];

const WINGS = [
  ...sshSteps(),
  {
    key: 'panelUrl', label: 'Panel URL',
    ask: () => '🔗 <b>Masukkan Panel URL</b>\nContoh: <code>https://panel.example.com</code>\n\n💡 Atau paste perintah <code>wings configure …</code> dari Panel (Admin → Nodes → Configuration) — URL, Node ID, dan token terisi otomatis.',
    validate: (x) => {
      const cmd = v.parseDeployCommand(x);
      if (cmd) {
        const u = v.validatePanelUrl(cmd.panelUrl); const n = v.validateNodeId(cmd.nodeId); const t = v.validateToken(cmd.token);
        if (!u.ok) return u; if (!n.ok) return n; if (!t.ok) return t;
        return { ok: true, value: u.value, warn: u.warn, extra: { data: { nodeId: n.value }, secrets: { token: t.value }, fromCommand: true } };
      }
      return v.validatePanelUrl(x);
    },
  },
  { key: 'nodeId', ask: () => '🔢 <b>Masukkan Node ID</b> dari Pterodactyl Panel\n(angka pada URL halaman node: <code>/admin/nodes/view/<b>1</b></code>)', validate: (x) => v.validateNodeId(x), label: 'Node ID' },
  {
    key: 'token', secret: true, label: 'Token',
    ask: () => '🎫 <b>Masukkan Configuration Token</b>\nPanel → Admin → Nodes → node kamu → <b>Configuration</b> → <b>Generate Token</b>. Formatnya diawali <code>ptla_</code>.\n🔒 Pesan dihapus otomatis; token hanya di memori, tidak pernah ditulis ke log/disk, dan dibuang setelah konfigurasi.',
    validate: (x) => v.validateToken(x),
  },
  { key: 'domain', ask: () => '🌍 <b>Masukkan domain Wings</b>\nContoh: <code>node.example.com</code>\nA record domain harus mengarah ke IP VPS (bukan proxy Cloudflare oranye).', validate: (x) => v.validateDomain(x), label: 'Domain Wings' },
  { key: 'email', optional: true, ask: () => '📧 <b>Email untuk Let\'s Encrypt</b> (notifikasi kedaluwarsa)\nBoleh dilewati.', validate: (x) => v.validateEmail(x), label: 'Email SSL' },
  {
    key: 'connection', kind: 'choice', label: 'Mode',
    ask: () => '🔀 <b>Pilih mode instalasi</b>\n• Direct: Wings memakai port publik langsung.\n• Reverse Proxy: Nginx di 443 → Wings di port internal (direkomendasikan).',
    choices: () => [{ label: '🌐 Reverse Proxy — Recommended', value: 'proxy' }, { label: '🚀 Direct Connection', value: 'direct' }],
  },
  {
    key: 'proxyInternal', kind: 'choice', label: 'Internal Wings', skip: (d) => d.connection !== 'proxy',
    ask: () => '🔒 <b>Koneksi Nginx → Wings (internal)</b>\n• HTTP: jalur resmi dokumentasi Pterodactyl (Behind Proxy) — paling sedikit titik gagal.\n• HTTPS: SSL Wings tetap aktif (double-TLS), sertifikat sama dipakai Nginx & Wings.',
    choices: () => [{ label: '✅ HTTP internal (resmi, stabil)', value: 'http' }, { label: '🔐 HTTPS internal (SSL Wings aktif)', value: 'tls' }],
  },
  {
    key: 'internalPort', defaultValue: 8080, label: 'Port',
    ask: (d) => (d.connection === 'proxy'
      ? '🔧 <b>Port internal Wings</b> (Nginx meneruskan ke sini; tidak dibuka publik)\nDefault: 8080'
      : '🔧 <b>Port publik Wings</b> (Panel akan menghubungi port ini)\nDefault: 8080'),
    validate: (x, d) => v.validateInternalPort(x, { mode: d.connection === 'proxy' ? 'proxy' : 'direct', sftpPort: d.sftpPort }),
  },
  { key: 'sftpPort', defaultValue: 2022, ask: () => '📁 <b>Port SFTP</b>\nDefault: 2022', validate: (x, d) => v.validateSftpPort(x, { internalPort: d.internalPort }), label: 'Port SFTP' },
];

const PANEL = [
  ...sshSteps(),
  { key: 'domain', ask: () => '🌍 <b>Domain Panel</b>\nContoh: <code>panel.example.com</code>', validate: (x) => v.validateDomain(x), label: 'Domain Panel' },
  { key: 'email', ask: () => '📧 <b>Email administrator</b>\n(juga dipakai untuk Let\'s Encrypt)', validate: (x) => v.validateEmail(x), label: 'Email admin' },
  { key: 'adminUser', ask: () => '👤 <b>Username administrator</b>\n3–30 karakter: huruf/angka/_/./-', validate: (x) => v.validateAdminUsername(x), label: 'Username admin' },
  { key: 'adminName', ask: () => '🪪 <b>Nama administrator</b>\nContoh: <code>Budi Santoso</code>', validate: (x) => v.validateFullName(x), label: 'Nama admin' },
  {
    key: 'adminPassword', secret: true, label: 'Password admin',
    ask: () => '🔑 <b>Password administrator</b>\n8–64 karakter, wajib huruf besar, kecil, dan angka.\n🔒 Pesan dihapus otomatis; dikirim ke VPS lewat stdin (tidak muncul di log).',
    validate: (x) => v.validateAdminPassword(x),
  },
  { key: 'dbName', defaultValue: 'panel', ask: () => '🗄 <b>Nama database</b> (MariaDB)\nDefault: panel', validate: (x) => v.validateDbIdent(x), label: 'Database' },
  { key: 'dbUser', defaultValue: 'pterodactyl', ask: () => '🗄 <b>User database</b>\nPassword database dibuat acak otomatis & hanya disimpan di .env VPS.\nDefault: pterodactyl', validate: (x) => v.validateDbIdent(x), label: 'User DB' },
  { key: 'timezone', defaultValue: cfg.DEFAULT_TIMEZONE, ask: () => '🕒 <b>Timezone Panel</b>\nContoh: Asia/Jakarta', validate: (x) => v.validateTimezone(x), label: 'Timezone' },
  { key: 'sslChoice', kind: 'choice', label: 'SSL', ask: () => '🔐 <b>Aktifkan SSL (Let\'s Encrypt)?</b>\nButuh domain sudah mengarah ke VPS dan port 80/443 terbuka.', choices: () => [{ label: '✅ Ya, aktifkan SSL', value: 'yes' }, { label: '🚫 Tidak (HTTP saja)', value: 'no' }] },
];

const TARGET = [
  ...sshSteps(),
  { key: 'domain', optional: true, ask: () => '🌍 <b>Domain node/Panel</b> pada VPS ini (untuk cek DNS & SSL)\nBoleh dilewati — bot mencoba mendeteksinya otomatis dari konfigurasi.', validate: (x) => v.validateDomain(x), label: 'Domain' },
];

const FLOWS = { wings: WINGS, panel: PANEL, target: TARGET };

const answered = (s, step) => (step.secret ? s.secrets[step.key] !== undefined : Object.prototype.hasOwnProperty.call(s.data, step.key));

function nextStep(s) {
  const flow = FLOWS[s.flow];
  if (!flow) return null;
  for (const step of flow) {
    if (step.skip && step.skip(s.data)) continue;
    if (!answered(s, step)) return step;
  }
  return null;
}

function stepProgress(s) {
  const flow = (FLOWS[s.flow] || []).filter(st => !(st.skip && st.skip(s.data)));
  const idx = flow.findIndex(st => !answered(s, st));
  return { n: (idx < 0 ? flow.length : idx) + 1, total: flow.length };
}

function wingsMode(d) { return d.connection === 'direct' ? 'direct' : (d.proxyInternal === 'tls' ? 'proxytls' : 'proxy'); }
const MODE_LABEL = { proxy: 'Reverse Proxy — HTTP internal (resmi)', proxytls: 'Reverse Proxy — HTTPS internal (SSL Wings aktif)', direct: 'Direct Connection' };

function wingsParams(s, secrets) {
  const d = s.data;
  return {
    ip: d.ip, sshPort: d.sshPort, sshUser: d.sshUser, auth: d.auth, sshSecret: secrets.sshSecret, sshPassphrase: secrets.sshPassphrase || null,
    panelUrl: d.panelUrl, nodeId: d.nodeId, token: secrets.token, domain: d.domain, email: d.email || null,
    mode: wingsMode(d), internalPort: d.internalPort, sftpPort: d.sftpPort, trustFp: s.trustFp || null,
  };
}

function panelParams(s, secrets) {
  const d = s.data;
  return {
    ip: d.ip, sshPort: d.sshPort, sshUser: d.sshUser, auth: d.auth, sshSecret: secrets.sshSecret, sshPassphrase: secrets.sshPassphrase || null,
    domain: d.domain, email: d.email, adminUser: d.adminUser, adminName: d.adminName, adminPassword: secrets.adminPassword,
    dbName: d.dbName, dbUser: d.dbUser, timezone: d.timezone, ssl: d.sslChoice === 'yes', trustFp: s.trustFp || null,
  };
}

// Nilai yang ditampilkan di konfirmasi (rahasia dimasking).
function display(step, s) {
  if (step.secret) return '•••••• (terenkripsi di memori)';
  const val = s.data[step.key];
  if (step.key === 'adminName') return val.full;
  if (step.key === 'connection') return val;
  return val === null || val === undefined ? '-' : String(val);
}

module.exports = { FLOWS, nextStep, stepProgress, wingsParams, panelParams, wingsMode, MODE_LABEL, display, h };
