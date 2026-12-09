'use strict';

// ssl_manager: Let's Encrypt via certbot (webroot jika Nginx dipakai, standalone jika tidak).
const { shq, scrub, trimTail, kvParse } = require('./shell');
const { StepError } = require('./errors');
const cfg = require('./config');
const tpl = require('./templates');
const net = require('./netProbe');
const v = require('./validators');
const yaml = require('./yamlPatch');

const live = (d) => `/etc/letsencrypt/live/${d}`;

function classifyCertbot(out) {
  const o = String(out || '');
  if (/too many certificates|rate ?limit/i.test(o)) return { cause: 'Kena rate limit Let\'s Encrypt.', fix: 'Tunggu (biasanya 1 jam–7 hari) lalu coba lagi. Jangan mengulang berkali-kali.' };
  if (/NXDOMAIN|DNS problem|no valid A records|could not resolve/i.test(o)) return { cause: 'Domain belum mengarah ke VPS.', fix: 'Buat A record domain ke IP VPS, tunggu propagasi DNS, lalu ulangi.' };
  if (/Timeout during connect|Connection refused|Fetching .*Connection|firewall/i.test(o)) return { cause: 'Port 80 tidak terjangkau dari internet.', fix: 'Buka TCP 80 di Firewall UpCloud (dan UFW). UFW allow saja tidak cukup bila firewall UpCloud memblokir.' };
  if (/Invalid response|unauthorized|404|403/i.test(o)) return { cause: 'Validasi HTTP-01 mendapat respons salah.', fix: 'Pastikan domain mengarah ke VPS ini (bukan proxy Cloudflare oranye) dan tidak ada redirect/server lain di port 80.' };
  if (/Address already in use|Could not bind TCP port 80/i.test(o)) return { cause: 'Port 80 dipakai proses lain.', fix: 'Hentikan layanan yang memakai port 80, atau gunakan mode reverse proxy (Nginx).' };
  return { cause: 'certbot gagal.', fix: 'Lihat detail di bawah dan /var/log/letsencrypt/letsencrypt.log di VPS.' };
}

async function info(remote, domain) {
  const f = `${live(domain)}/fullchain.pem`;
  const r = await remote.run([
    `f=${shq(f)}`,
    'if [ -s "$f" ]; then echo exists=yes',
    'end=$(openssl x509 -in "$f" -noout -enddate 2>/dev/null | cut -d= -f2)',
    'echo notAfter="$end"',
    'e=$(date -d "$end" +%s 2>/dev/null || echo 0)',
    'echo days=$(( (e - $(date +%s)) / 86400 ))',
    'echo issuer="$(openssl x509 -in "$f" -noout -issuer 2>/dev/null | sed "s/^issuer= *//")"',
    'echo san="$(openssl x509 -in "$f" -noout -ext subjectAltName 2>/dev/null | grep -o "DNS:[^, ]*" | tr "\\n" " ")"',
    'else echo exists=no; fi',
    'echo timer="$(systemctl is-active certbot.timer 2>/dev/null || true)"',
  ].join('; '));
  const kv = kvParse(r.stdout);
  const days = parseInt(kv.days, 10);
  return {
    exists: kv.exists === 'yes', notAfter: kv.notAfter || '', days: Number.isFinite(days) ? days : null,
    issuer: kv.issuer || '', san: kv.san || '', coversDomain: (kv.san || '').split(/\s+/).includes(`DNS:${domain}`),
    timerActive: kv.timer === 'active',
  };
}

// Menerbitkan sertifikat jika belum ada / hampir kedaluwarsa. challenge: 'webroot' | 'standalone'
async function ensureCert(remote, { domain, email, challenge, force = false }) {
  const cur = await info(remote, domain);
  if (cur.exists && cur.coversDomain && cur.days !== null && cur.days > 20 && !force) {
    return { reused: true, note: `Sertifikat sudah ada (sisa ${cur.days} hari) — dipakai ulang`, info: cur };
  }
  const mail = email ? `-m ${shq(email)}` : '--register-unsafely-without-email';
  const method = challenge === 'webroot'
    ? `--webroot -w ${shq(cfg.ACME_WEBROOT)}`
    : '--standalone --preferred-challenges http';
  const r = await remote.run(`certbot certonly --non-interactive --agree-tos ${mail} ${method} -d ${shq(domain)} 2>&1`, { timeoutMs: 5 * 60 * 1000 });
  if (r.code !== 0) {
    const c = classifyCertbot(r.stdout + r.stderr);
    throw new StepError(`Gagal menerbitkan SSL: ${c.cause}`, { fix: c.fix, detail: scrub(trimTail(r.stdout + r.stderr, 500)) });
  }
  await remote.run('systemctl enable --now certbot.timer >/dev/null 2>&1 || true');
  const after = await info(remote, domain);
  if (!after.exists) throw new StepError('certbot selesai tetapi file sertifikat tidak ditemukan.', { fix: 'Lihat /var/log/letsencrypt/letsencrypt.log' });
  return { reused: false, note: `Sertifikat terbit (sisa ${after.days} hari)`, info: after };
}

async function installDeployHook(remote, domain) {
  await remote.run('mkdir -p /etc/letsencrypt/renewal-hooks/deploy');
  await remote.writeFile(`/etc/letsencrypt/renewal-hooks/deploy/uc-wings-${tpl.slug(domain)}.sh`, tpl.certbotDeployHook(domain), '0755');
}

async function renew(remote, domain, { dryRun = false } = {}) {
  const before = await remote.run(`sha256sum ${shq(`${live(domain)}/fullchain.pem`)} 2>/dev/null | cut -d' ' -f1`);
  const r = await remote.run(`certbot renew --cert-name ${shq(domain)} --non-interactive ${dryRun ? '--dry-run' : ''} 2>&1`, { timeoutMs: 5 * 60 * 1000 });
  const out = scrub(trimTail(r.stdout + r.stderr, 900));
  if (r.code !== 0) {
    const c = classifyCertbot(r.stdout + r.stderr);
    return { ok: false, cause: c.cause, fix: c.fix, output: out };
  }
  let restarted = false;
  if (!dryRun) {
    const after = await remote.run(`sha256sum ${shq(`${live(domain)}/fullchain.pem`)} 2>/dev/null | cut -d' ' -f1`);
    if (after.stdout.trim() && after.stdout.trim() !== before.stdout.trim()) {
      await remote.run('systemctl reload nginx 2>/dev/null; systemctl restart wings 2>/dev/null; true', { timeoutMs: 90000 });
      restarted = true;
    }
  }
  return { ok: true, restarted, output: out };
}

// Pemeriksaan lengkap: file di VPS + sertifikat yang benar-benar disajikan ke internet.
async function check(remote, { domain, ip, port = 443 }) {
  const local = await info(remote, domain);
  const served = await net.tlsCertInfo(domain, port, 8000, ip || null);
  const problems = [];
  if (!local.exists) problems.push({ level: 'fail', text: 'Sertifikat belum ada di VPS.', fix: 'Jalankan Install SSL.' });
  else {
    if (!local.coversDomain) problems.push({ level: 'fail', text: `Sertifikat tidak mencakup ${domain}.`, fix: 'Jalankan Fix SSL / Install SSL.' });
    if (local.days !== null && local.days <= 0) problems.push({ level: 'fail', text: 'Sertifikat sudah kedaluwarsa.', fix: 'Jalankan Renew SSL.' });
    else if (local.days !== null && local.days <= 14) problems.push({ level: 'warn', text: `Sertifikat hampir kedaluwarsa (${local.days} hari).`, fix: 'Jalankan Renew SSL.' });
    if (!local.timerActive) problems.push({ level: 'warn', text: 'certbot.timer tidak aktif — perpanjangan otomatis tidak berjalan.', fix: 'Jalankan Fix SSL.' });
  }
  if (!served.ok) problems.push({ level: 'warn', text: `Tidak bisa melakukan TLS handshake ke ${domain}:${port} dari host bot (${served.error}).`, fix: 'Periksa Nginx/Wings berjalan dan firewall membuka port tersebut.' });
  else if (!served.authorized) problems.push({ level: 'fail', text: `Sertifikat yang disajikan tidak dipercaya: ${served.authError}.`, fix: 'Jalankan Fix SSL.' });
  return { local, served, problems };
}

// Perbaikan aman & idempotent. Mengembalikan daftar tindakan.
async function fix(remote, { domain, email, challenge, wingsConfigPath = cfg.WINGS_CONFIG }) {
  const actions = [];
  const cur = await info(remote, domain);
  if (!cur.timerActive) {
    await remote.run('apt-get -o DPkg::Lock::Timeout=120 install -y certbot >/dev/null 2>&1; systemctl enable --now certbot.timer >/dev/null 2>&1; true', { timeoutMs: 300000 });
    actions.push('Mengaktifkan certbot.timer');
  }
  if (!cur.exists || !cur.coversDomain) {
    const r = await ensureCert(remote, { domain, email, challenge, force: true });
    actions.push(r.note);
  } else if (cur.days !== null && cur.days <= 20) {
    const r = await renew(remote, domain);
    if (!r.ok) throw new StepError(`Renew gagal: ${r.cause}`, { fix: r.fix, detail: r.output });
    actions.push('Sertifikat diperpanjang');
  }
  await installDeployHook(remote, domain);
  actions.push('Deploy hook renew dipasang');

  // Sinkronkan path sertifikat di config Wings bila SSL internal aktif.
  if (await remote.exists(wingsConfigPath)) {
    const text = await remote.readFile(wingsConfigPath);
    if (yaml.getScalar(text, ['api', 'ssl', 'enabled']) === 'true') {
      const want = `${live(domain)}/fullchain.pem`;
      if (yaml.getScalar(text, ['api', 'ssl', 'cert']) !== want) {
        await remote.backup(wingsConfigPath);
        let t = yaml.setScalar(text, ['api', 'ssl', 'cert'], want);
        t = yaml.setScalar(t, ['api', 'ssl', 'key'], `${live(domain)}/privkey.pem`);
        await remote.writeFile(wingsConfigPath, t, '0600');
        await remote.run('systemctl restart wings', { timeoutMs: 90000 });
        actions.push('Path sertifikat di config Wings diperbaiki & Wings di-restart');
      }
    }
  }
  const nt = await remote.run('command -v nginx >/dev/null && nginx -t >/dev/null 2>&1 && systemctl reload nginx; true');
  if (nt.code === 0) actions.push('Nginx divalidasi/di-reload');
  return actions;
}

async function status(remote) {
  const r = await remote.run('certbot certificates 2>&1 | head -40; echo "timer=$(systemctl is-active certbot.timer 2>/dev/null || true)"');
  return scrub(trimTail(r.stdout, 1500));
}

module.exports = { info, ensureCert, installDeployHook, renew, check, fix, status, classifyCertbot, live };
