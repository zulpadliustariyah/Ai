'use strict';

// ssh_manager: koneksi SSH dengan timeout, TOFU host-key, dan eksekusi perintah AMAN.
// Aturan: string perintah TIDAK pernah berisi rahasia; rahasia dikirim lewat stdin.
const { NodeSSH } = require('node-ssh');
const cfg = require('./config');
const { shq } = require('./shell');
const { SshError, TimeoutError } = require('./errors');
const logger = require('../logger');
const netProbe = require('./netProbe');

const fpFromHex = (hex) => `SHA256:${Buffer.from(hex, 'hex').toString('base64').replace(/=+$/, '')}`;

function explainSshError(err) {
  const m = String(err && err.message || err);
  const raw = `${err && err.level ? `[${err.level}] ` : ''}${m}`.slice(0, 300);
  const e = explainBase(m);
  e.detail = raw;
  return e;
}

function explainBase(m) {
  if (/All configured authentication methods failed|Authentication failed/i.test(m)) {
    return new SshError('Autentikasi SSH gagal.', { fix: 'Periksa username dan password/private key (hati-hati salah ketik / spasi ikut ter-copy). Pastikan root/password diizinkan di sshd_config (PermitRootLogin, PasswordAuthentication). Di UpCloud, password awal biasanya WAJIB diganti saat login pertama: login sekali lewat konsol UpCloud/terminal (ssh root@IP), ganti password, lalu pakai password barunya di bot. Atau pakai SSH key.', code: 'AUTH' });
  }
  if (/ECONNREFUSED/.test(m)) return new SshError('Koneksi SSH ditolak (port tertutup).', { fix: 'Pastikan SSH Port benar dan service sshd berjalan.', code: 'REFUSED' });
  if (/ETIMEDOUT|Timed out while waiting for handshake|ehostunreach|ENETUNREACH/i.test(m)) {
    return new SshError('Koneksi SSH timeout.', { fix: 'Periksa IP/port, Firewall UpCloud (izinkan TCP SSH dari IP host bot), dan fail2ban. IP host bot mungkin terblokir.', code: 'TIMEOUT' });
  }
  if (/ENOTFOUND/.test(m)) return new SshError('Host tidak ditemukan.', { fix: 'Periksa IP VPS.', code: 'NOTFOUND' });
  if (/passphrase|bad decrypt|Encrypted private key|incorrect password|decrypt/i.test(m)) {
    return new SshError('Passphrase key salah atau key tidak bisa didekripsi.', { fix: 'Periksa passphrase-nya. Jika key dibuat dengan format lama/PKCS#8 terenkripsi, ubah ke format OpenSSH: ssh-keygen -p -o -f <file-key> (atau buat key baru: ssh-keygen -t ed25519).', code: 'KEYPASS' });
  }
  if (/Cannot parse privateKey|privateKey|Unsupported key format/i.test(m)) {
    return new SshError('Private key tidak dapat dibaca.', { fix: 'Gunakan key tanpa passphrase dalam format OpenSSH/PEM.', code: 'KEY' });
  }
  return new SshError(`Koneksi SSH gagal: ${m.slice(0, 200)}`, { fix: 'Cek koneksi dan kredensial SSH.', code: 'UNKNOWN' });
}

class Remote {
  constructor(ssh, meta) {
    this.ssh = ssh;
    this.sudo = Boolean(meta.sudo);
    this.hostFp = meta.hostFp;
    this.newHost = Boolean(meta.newHost);
    this.closed = false;
  }

  async run(cmd, { stdin, timeoutMs = cfg.CMD_TIMEOUT_MS, strict = false } = {}) {
    if (this.closed) throw new SshError('Koneksi SSH sudah ditutup.', { code: 'CLOSED' });
    const body = (strict ? 'set -o pipefail; ' : '') + cmd;
    let full = `${this.sudo ? 'sudo -n ' : ''}bash -c ${shq(body)}`;
    if (stdin === undefined || stdin === null) full += ' </dev/null';
    const exec = this.ssh.execCommand(full, stdin !== undefined && stdin !== null ? { stdin } : {});
    exec.catch(() => {});
    let timer;
    const timeout = new Promise((_, rej) => {
      timer = setTimeout(() => rej(new TimeoutError(`Perintah melebihi batas waktu ${Math.round(timeoutMs / 1000)} detik`)), timeoutMs);
    });
    try {
      const r = await Promise.race([exec, timeout]);
      return { code: r.code === null || r.code === undefined ? 255 : r.code, stdout: r.stdout || '', stderr: r.stderr || '' };
    } catch (e) {
      if (e instanceof TimeoutError) this.close();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async readFile(path) {
    const r = await this.run(`cat -- ${shq(path)}`);
    if (r.code !== 0) throw new Error(`Gagal membaca ${path}: ${r.stderr.trim().slice(0, 200)}`);
    return r.stdout;
  }

  async writeFile(path, content, mode = '0644') {
    if (!/^0?[0-7]{3,4}$/.test(mode)) throw new Error('mode file tidak valid');
    const r = await this.run(`set -e; t=$(mktemp); cat > "$t"; install -m ${mode} -o root -g root "$t" ${shq(path)}; rm -f "$t"`, { stdin: content });
    if (r.code !== 0) throw new Error(`Gagal menulis ${path}: ${r.stderr.trim().slice(0, 200)}`);
  }

  async exists(path) { return (await this.run(`test -e ${shq(path)}`)).code === 0; }

  // Backup sebelum mengubah file; mengembalikan path backup (atau null jika file belum ada).
  async backup(path) {
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const r = await this.run(`if [ -e ${shq(path)} ]; then cp -a ${shq(path)} ${shq(`${path}.uc-bak-${ts}`)} && echo ${shq(`${path}.uc-bak-${ts}`)}; fi`);
    return r.stdout.trim() || null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.ssh.dispose(); } catch (_) {}
  }
}

const NETWORK_ERR = /ETIMEDOUT|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|Timed out while waiting for handshake/i;

// ssh2 memberi pesan yang sama ("Timed out while waiting for handshake") untuk SYN yang di-drop firewall
// DAN untuk sshd yang menerima TCP tapi tidak membalas. Probe dari host bot memisahkan keduanya.
async function refineTimeout(err, host, port, probe = netProbe) {
  const base = explainSshError(err);
  if (base.code !== 'TIMEOUT') return base;
  let state;
  try { state = await probe.probePort(host, port, 5000); } catch (_) { return base; }
  const raw = base.detail;
  if (state === 'filtered') {
    return new SshError(`Port ${port} di ${host} tidak terjangkau dari host bot (paket di-drop, tidak ada balasan sama sekali).`, {
      code: 'UNREACHABLE', detail: raw,
      fix: 'Bukan masalah password. Cek: (1) IP VPS benar & VPS menyala, (2) Firewall UpCloud: izinkan TCP port SSH dari IP publik host bot (atau matikan firewall sementara), (3) host/hosting tempat bot jalan tidak memblokir koneksi keluar ke port ini. Tes dari host bot: nc -vz ' + host + ' ' + port,
    });
  }
  if (state === 'closed') {
    return new SshError(`Port ${port} di ${host} menolak koneksi (tertutup).`, { code: 'REFUSED', detail: raw, fix: 'Pastikan SSH Port benar dan service sshd berjalan di VPS.' });
  }
  if (state === 'open') {
    let banner = null;
    try { banner = await probe.readBanner(host, port, 5000); } catch (_) { /* abaikan */ }
    if (!banner || !/^SSH-/.test(banner)) {
      return new SshError(`Port ${port} terbuka tetapi tidak membalas sebagai SSH${banner ? ` (balasan: ${banner.slice(0, 40)})` : ' (tidak ada banner)'}.`, {
        code: 'NOSSH', detail: raw,
        fix: 'Kemungkinan port ini bukan sshd, sshd tersangkut/overload, atau fail2ban/firewall memutus sesi setelah TCP terhubung. Cek di VPS: systemctl status ssh, journalctl -u ssh -n 50, fail2ban-client status sshd.',
      });
    }
    return new SshError('SSH membalas, tetapi handshake terlalu lambat sampai timeout.', {
      code: 'TIMEOUT', detail: raw,
      fix: 'Server hidup tapi sesi tidak selesai. Penyebab umum: sshd UseDNS yes (reverse-DNS lambat → set "UseDNS no" di sshd_config), MTU/jaringan host bot bermasalah, atau VPS overload. Coba lagi beberapa saat.',
    });
  }
  return base;
}

async function attempt(conf) {
  const ssh = new NodeSSH();
  try { await ssh.connect(conf); return ssh; } catch (e) { try { ssh.dispose(); } catch (_) {} throw e; }
}

async function connect({ host, port, username, password, privateKey, passphrase, connectTimeoutMs, hostFingerprint }) {
  // Persis seperti installer lama (nodeInstaller/windowsInstaller → connectSSH):
  // satu percobaan, tanpa hostVerifier / keepalive / tryKeyboard / konfigurasi cadangan.
  const conf = { host, port: port || 22, username: username || 'root', readyTimeout: connectTimeoutMs || cfg.SSH_READY_TIMEOUT_MS };
  if (hostFingerprint) {
    conf.algorithms = { serverHostKey: ['ssh-ed25519'] };
    conf.hostHash = 'sha256';
    conf.hostVerifier = hash => fpFromHex(hash) === hostFingerprint;
  }
  if (privateKey) { conf.privateKey = privateKey; if (passphrase) conf.passphrase = passphrase; } else conf.password = password;

  let ssh;
  try {
    ssh = await attempt(conf);
  } catch (e) {
    if (NETWORK_ERR.test(String(e && e.message))) throw await refineTimeout(e, host, conf.port);
    throw explainSshError(e);
  }

  const remote = new Remote(ssh, { sudo: false, hostFp: hostFingerprint || null, newHost: false });
  const id = await remote.run('echo "UC_UID=$(id -u)"');
  const m = id.stdout.match(/UC_UID=(\d+)/);
  if (!m) {
    const detail = `exit ${id.code}; stdout: ${id.stdout.trim().slice(0, 120)}; stderr: ${id.stderr.trim().slice(0, 120)}`;
    remote.close();
    throw new SshError('Login SSH berhasil tetapi perintah tidak bisa dijalankan di VPS.', { fix: 'Pastikan user punya shell bash yang valid dan tidak ada profil login (.bashrc/.profile) yang memblokir perintah non-interaktif.', code: 'EXEC', detail });
  }
  if (m[1] !== '0') {
    const s = await remote.run('sudo -n true');
    if (s.code !== 0) {
      remote.close();
      throw new SshError('User SSH bukan root dan sudo tanpa password tidak tersedia.', { fix: 'Gunakan root, atau beri user NOPASSWD sudo.', code: 'NOSUDO', detail: s.stderr.trim().slice(0, 150) });
    }
    remote.sudo = true;
  }
  return remote;
}

module.exports = { connect, Remote, explainSshError, refineTimeout, fpFromHex };
