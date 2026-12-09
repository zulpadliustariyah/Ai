'use strict';

// panel_installer: Pterodactyl Panel 1.x (versi dipin) — Nginx + PHP-FPM + MariaDB + Redis + SSL.
// Tidak pernah menimpa Panel yang sudah selesai terpasang; instalasi yang terputus bisa dilanjutkan.
const crypto = require('crypto');
const cfg = require('./config');
const v = require('./validators');
const { shq, scrub, trimTail, kvParse } = require('./shell');
const ssh = require('./sshManager');
const net = require('./netProbe');
const nginxMgr = require('./nginxManager');
const sslMgr = require('./sslManager');
const tpl = require('./templates');
const { runPipeline } = require('./installationWorker');
const { StepError } = require('./errors');
const { h } = require('./report');
const wi = require('./wingsInstaller');

const DIR = cfg.PANEL_DIR;
const MARK = `${DIR}/.uc-install-incomplete`;
const APT = 'export DEBIAN_FRONTEND=noninteractive; apt-get -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold';
const TITLE = '🚀 UPCLOUD PANEL INSTALLER';

const genPassword = (n = 24) => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  return Array.from(crypto.randomBytes(n), b => chars[b % chars.length]).join('');
};

function probeScript(p) {
  return [
    '. /etc/os-release 2>/dev/null',
    'echo "os_id=$ID"; echo "os_ver=$VERSION_ID"; echo "os_name=$PRETTY_NAME"; echo "arch=$(uname -m)"; echo "kernel=$(uname -r)"',
    'echo "virt=$(systemd-detect-virt 2>/dev/null || echo none)"',
    'echo "ram_mb=$(awk \'/MemTotal/ {print int($2/1024)}\' /proc/meminfo)"',
    'echo "cpu=$(nproc 2>/dev/null)"',
    'echo "disk_gb=$(df -BG --output=avail /var 2>/dev/null | tail -1 | tr -dc 0-9)"',
    `echo "panel_dir=$([ -e ${shq(DIR)} ] && echo yes || echo no)"`,
    `echo "panel_marker=$([ -e ${shq(MARK)} ] && echo yes || echo no)"`,
    'echo "mariadb=$(command -v mariadb || command -v mysql || true)"',
    'echo "ipv6=$([ -f /proc/net/if_inet6 ] && echo yes || echo no)"',
    'echo "ip6=$(ip -6 -o addr show scope global 2>/dev/null | awk \'{print $4}\' | cut -d/ -f1 | tr \'\\n\' \' \')"',
    `echo "cert_exists=$([ -s ${shq(`/etc/letsencrypt/live/${p.domain}/fullchain.pem`)} ] && echo yes || echo no)"`,
    'echo "listen=$(ss -ltnpH 2>/dev/null | awk \'{print $4"|"$6}\' | tr \'\\n\' \';\')"',
    'echo "curl_bin=$(command -v curl || true)"',
    'echo "gh=$(curl -sS -m 10 -o /dev/null -w \'%{http_code}\' https://github.com 2>/dev/null)"',
    'echo "composer_dl=$(curl -sS -m 10 -o /dev/null -w \'%{http_code}\' https://getcomposer.org 2>/dev/null)"',
  ].join('\n');
}

function evaluate(kv, p, dnsInfo) {
  const B = []; const W = []; const info = {};
  const block = (group, text, fix = '') => B.push({ group, text, fix });
  info.os = kv.os_name || `${kv.os_id} ${kv.os_ver}`; info.osVer = kv.os_ver; info.ramMb = parseInt(kv.ram_mb, 10) || 0;
  info.diskGb = parseInt(kv.disk_gb, 10) || 0; info.cpu = kv.cpu; info.ip6 = (kv.ip6 || '').split(/\s+/).filter(Boolean); info.ipv6 = kv.ipv6 === 'yes';
  info.certExists = kv.cert_exists === 'yes'; info.resume = kv.panel_marker === 'yes';

  if (kv.os_id !== 'ubuntu' || !['22.04', '24.04'].includes(kv.os_ver)) block('os', `OS "${info.os}" tidak didukung (hanya Ubuntu 22.04 / 24.04).`, 'Rebuild VPS dengan Ubuntu 22.04 atau 24.04.');
  if (!['x86_64', 'aarch64'].includes(kv.arch)) block('vps', `Arsitektur ${kv.arch} tidak didukung.`);
  if (/^(openvz|lxc|lxc-libvirt)$/.test(kv.virt || '')) block('vps', `Virtualisasi ${kv.virt} tidak didukung.`, 'Gunakan Cloud Server UpCloud (KVM).');
  if (info.diskGb && info.diskGb < 5) block('vps', `Disk kosong hanya ${info.diskGb} GB.`);
  if (info.ramMb && info.ramMb < 1024) W.push({ group: 'vps', text: `RAM ${info.ramMb} MB — composer bisa kehabisan memori; disarankan ≥ 2 GB.` });
  if (kv.panel_dir === 'yes' && kv.panel_marker !== 'yes') block('exist', `${DIR} sudah ada dan bukan hasil instalasi bot yang terputus.`, 'Bot tidak akan menimpa Panel yang sudah ada. Gunakan VPS baru atau hapus manual jika memang disengaja.');
  if (kv.panel_marker === 'yes') W.push({ group: 'exist', text: 'Terdeteksi instalasi Panel oleh bot yang belum selesai — akan dilanjutkan.' });
  if (kv.mariadb) W.push({ group: 'exist', text: 'MariaDB/MySQL sudah ada — hanya database & user baru yang dibuat; data lain tidak disentuh.' });
  if (!kv.curl_bin) W.push({ group: 'net', text: 'curl belum ada — akan dipasang otomatis; pengecekan internet dilewati.' });
  else {
    if (kv.gh === '000') block('net', 'VPS tidak dapat mengakses github.com.', 'Periksa DNS/resolver & firewall outbound VPS.');
    if (kv.composer_dl === '000') block('net', 'VPS tidak dapat mengakses getcomposer.org.', 'Periksa DNS/resolver & firewall outbound VPS.');
  }
  const L = {};
  for (const ent of String(kv.listen || '').split(';')) {
    const [local, proc] = ent.split('|'); if (!local) continue;
    const port = parseInt(local.slice(local.lastIndexOf(':') + 1), 10);
    (L[port] = L[port] || []).push(((proc || '').match(/\("([^"]+)"/) || [])[1] || '?');
  }
  for (const port of [80, 443]) {
    const f = (L[port] || []).filter(n => n !== 'nginx' && n !== '?');
    if (f.length) block('port', `Port ${port} dipakai ${f.join(', ')}.`, 'Hentikan layanan itu — Panel memakai Nginx di port 80/443.');
  }
  if (dnsInfo) {
    const { a, aaaa } = dnsInfo;
    const fam = v.validateIp(p.ip).family;
    const sev = p.ssl ? 'dns' : 'dnswarn';
    const push = (t, f) => (p.ssl ? block('dns', t, f) : W.push({ group: sev, text: t }));
    if (!a.length && !aaaa.length) push(`Domain ${p.domain} belum punya record DNS.`, `Buat A record ${p.domain} → ${p.ip} lalu tunggu propagasi.`);
    else if (a.some(v.isCloudflareIp)) push('Domain diproxy Cloudflare (awan oranye).', 'Ubah ke "DNS only" untuk validasi SSL.');
    else if (fam === 4 && !a.includes(p.ip)) push(`A record ${p.domain} = ${a.join(', ') || '(kosong)'} ≠ IP VPS ${p.ip}.`, 'Arahkan A record ke IP VPS.');
    if (aaaa.length && !aaaa.some(x => info.ip6.includes(x.toLowerCase()))) push(`AAAA ${aaaa.join(', ')} bukan milik VPS ini — Let's Encrypt akan gagal.`, 'Hapus AAAA atau arahkan ke IPv6 VPS.');
  }
  return { blockers: B, warnings: W, info };
}

async function preflight(p) {
  let remote;
  try {
    remote = await wi.connectWithRetry(p);
    const [out, dnsInfo] = await Promise.all([remote.run(probeScript(p), { timeoutMs: 90000 }), net.resolveDomain(p.domain)]);
    const rep = evaluate(kvParse(out.stdout), p, dnsInfo);
    rep.info.hostFp = remote.hostFp; rep.info.newHost = remote.newHost; rep.info.dns = dnsInfo; rep.at = Date.now();
    return rep;
  } finally { if (remote) remote.close(); }
}

const art = (cmd) => `cd ${shq(DIR)} && ${cmd}`;

function buildSteps() {
  const fail = (m, o) => { throw new StepError(m, o); };
  const failOn = (ctx, groups) => {
    const bl = ctx.eval.blockers.filter(b => groups.includes(b.group));
    if (bl.length) fail(bl.map(b => b.text).join(' '), { fix: bl.map(b => b.fix).filter(Boolean).join(' ') });
  };
  const scheme = (ctx) => (ctx.p.ssl ? 'https' : 'http');

  return [
    { id: 'vps', title: 'Checking VPS', run: async (ctx) => {
      ctx.remote = await wi.connectWithRetry(ctx.p);
      ctx.kv = kvParse((await ctx.remote.run(probeScript(ctx.p), { timeoutMs: 90000 })).stdout);
      ctx.eval = evaluate(ctx.kv, ctx.p, null);
      ctx.info = ctx.eval.info;
      failOn(ctx, ['vps', 'net', 'port', 'exist']);
      return { note: `${ctx.info.cpu} CPU, ${ctx.info.ramMb} MB RAM` };
    } },
    { id: 'os', title: 'Checking Ubuntu', run: async (ctx) => { failOn(ctx, ['os']); return { note: ctx.info.os }; } },
    { id: 'dns', title: 'Checking DNS', run: async (ctx) => {
      const dnsInfo = await net.resolveDomain(ctx.p.domain);
      const e = evaluate(ctx.kv, ctx.p, dnsInfo);
      ctx.eval.blockers = ctx.eval.blockers.filter(b => b.group !== 'dns').concat(e.blockers.filter(b => b.group === 'dns'));
      failOn(ctx, ['dns']);
      const w = e.warnings.filter(x => x.group === 'dnswarn');
      return w.length ? { warn: w.map(x => x.text).join(' ') } : { note: `${ctx.p.domain} → ${ctx.p.ip}` };
    } },
    { id: 'deps', title: 'Installing Dependencies', run: async (ctx) => {
      const R = ctx.remote;
      const up = await R.run(`${APT} update 2>&1`, { timeoutMs: 8 * 60 * 1000 });
      const base = await R.run(`${APT} install -y software-properties-common curl ca-certificates gnupg lsb-release tar unzip psmisc 2>&1`, { timeoutMs: 10 * 60 * 1000 });
      if (base.code !== 0) fail('Instalasi paket dasar gagal.', { detail: scrub(trimTail(base.stdout, 400)), fix: 'Pastikan tidak ada proses apt/dpkg lain dan DNS resolver VPS berfungsi.' });
      if (ctx.info.osVer === '22.04') {
        const ppa = await R.run(`LC_ALL=C.UTF-8 add-apt-repository -y ppa:ondrej/php 2>&1 && ${APT} update 2>&1`, { timeoutMs: 8 * 60 * 1000 });
        if (ppa.code !== 0) fail('Gagal menambahkan repositori PHP (ppa:ondrej/php).', { detail: scrub(trimTail(ppa.stdout, 300)), fix: 'Ubuntu 22.04 butuh PPA ini untuk PHP 8.3. Pastikan VPS bisa mengakses ppa.launchpadcontent.net.' });
      }
      const pk = 'php8.3 php8.3-common php8.3-cli php8.3-gd php8.3-mysql php8.3-mbstring php8.3-bcmath php8.3-xml php8.3-fpm php8.3-curl php8.3-zip php8.3-intl mariadb-server nginx redis-server certbot';
      const ins = await R.run(`${APT} install -y ${pk} 2>&1`, { timeoutMs: 20 * 60 * 1000 });
      if (ins.code !== 0) fail('Instalasi PHP/MariaDB/Nginx/Redis gagal.', { detail: scrub(trimTail(ins.stdout, 500)), fix: 'Periksa log apt di atas; pastikan RAM/disk cukup dan tidak ada proses apt lain.' });
      const cmp = await R.run(`command -v composer >/dev/null || { curl -fsSL https://getcomposer.org/installer -o /tmp/uc-composer-setup.php && php /tmp/uc-composer-setup.php --install-dir=/usr/local/bin --filename=composer; rc=$?; rm -f /tmp/uc-composer-setup.php; exit $rc; } 2>&1`, { timeoutMs: 5 * 60 * 1000 });
      if (cmp.code !== 0) fail('Instalasi Composer gagal.', { detail: scrub(trimTail(cmp.stdout, 300)), fix: 'Pastikan VPS bisa mengakses getcomposer.org.' });
      await R.run('systemctl enable --now mariadb redis-server php8.3-fpm nginx 2>&1', { timeoutMs: 180000 });
      return up.code !== 0 ? { warn: 'apt update melaporkan peringatan namun instalasi berhasil.' } : { note: 'PHP 8.3, MariaDB, Redis, Nginx, Composer' };
    } },
    { id: 'db', title: 'Configuring Database', run: async (ctx) => {
      ctx.dbPassword = genPassword(24);
      const { dbName: d, dbUser: u } = ctx.p;
      const sql = [
        `CREATE DATABASE IF NOT EXISTS \`${d}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;`,
        `CREATE USER IF NOT EXISTS '${u}'@'127.0.0.1' IDENTIFIED BY '${ctx.dbPassword}';`,
        `ALTER USER '${u}'@'127.0.0.1' IDENTIFIED BY '${ctx.dbPassword}';`,
        `GRANT ALL PRIVILEGES ON \`${d}\`.* TO '${u}'@'127.0.0.1' WITH GRANT OPTION;`,
        'FLUSH PRIVILEGES;',
      ].join('\n');
      const r = await ctx.remote.run('if command -v mariadb >/dev/null; then mariadb -u root; else mysql -u root; fi 2>&1', { stdin: `${sql}\n`, timeoutMs: 60000 });
      if (r.code !== 0) fail('Gagal membuat database/user MariaDB.', { detail: scrub(trimTail(r.stdout + r.stderr, 300), [ctx.dbPassword]), fix: 'Pastikan MariaDB berjalan dan root dapat login via socket (sudo mariadb).' });
      return { note: `database ${d}, user ${u}` };
    } },
    { id: 'download', title: 'Downloading Panel', run: async (ctx) => {
      const R = ctx.remote;
      const url = `https://github.com/pterodactyl/panel/releases/download/${cfg.PANEL_VERSION}/panel.tar.gz`;
      const r = await R.run(`mkdir -p ${shq(DIR)} && touch ${shq(MARK)} && cd ${shq(DIR)} && curl -fL --retry 3 --retry-delay 3 --connect-timeout 20 -o /tmp/uc-panel.tar.gz ${shq(url)} 2>&1 && tar -xzf /tmp/uc-panel.tar.gz -C ${shq(DIR)} && rm -f /tmp/uc-panel.tar.gz && chmod -R 755 storage/* bootstrap/cache/ 2>&1`, { timeoutMs: 10 * 60 * 1000 });
      if (r.code !== 0 || !(await R.exists(`${DIR}/artisan`))) fail('Download/ekstrak Panel gagal.', { detail: scrub(trimTail(r.stdout + r.stderr, 300)), fix: `Pastikan VPS bisa mengunduh ${cfg.PANEL_VERSION} dari GitHub releases.` });
      return { note: `Panel ${cfg.PANEL_VERSION}` };
    } },
    { id: 'nginx1', title: 'Configuring Nginx', run: async (ctx) => {
      const R = ctx.remote;
      const ver = (await R.run("php -r 'echo PHP_MAJOR_VERSION.\".\".PHP_MINOR_VERSION;'")).stdout.trim() || '8.3';
      ctx.phpSock = `/run/php/php${ver}-fpm.sock`;
      ctx.ipv6 = await nginxMgr.hasIPv6(R);
      await nginxMgr.ensureWebroot(R);
      await nginxMgr.ensureRunning(R);
      const r = await nginxMgr.applySite(R, tpl.nginxPanelFileName(ctx.p.domain), tpl.nginxPanelConf({ domain: ctx.p.domain, ssl: false, phpSock: ctx.phpSock, ipv6: ctx.ipv6 }));
      if (r.backup) ctx.backups.push(r.backup);
      return { note: 'vhost HTTP aktif' };
    } },
    { id: 'ssl', title: 'Configuring SSL', skip: (ctx) => !ctx.p.ssl, run: async (ctx) => {
      const r = await sslMgr.ensureCert(ctx.remote, { domain: ctx.p.domain, email: ctx.p.email, challenge: 'webroot' });
      await sslMgr.installDeployHook(ctx.remote, ctx.p.domain);
      return { note: r.note };
    } },
    { id: 'env', title: 'Configuring Environment', run: async (ctx) => {
      const R = ctx.remote; const p = ctx.p;
      const url = `${scheme(ctx)}://${p.domain}`;
      const c1 = await R.run(art('[ -f .env ] || cp .env.example .env; env COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --optimize-autoloader --no-interaction 2>&1'), { timeoutMs: cfg.LONG_CMD_TIMEOUT_MS });
      if (c1.code !== 0) fail('composer install gagal.', { detail: scrub(trimTail(c1.stdout + c1.stderr, 500)), fix: 'Biasanya karena RAM kecil (tambah swap/RAM) atau akses internet ke packagist.org/github.com terblokir.' });
      await R.run(art("grep -q '^APP_KEY=base64' .env || php artisan key:generate --force --no-interaction"), { timeoutMs: 60000 });
      const e = await R.run(art(`php artisan p:environment:setup --author=${shq(p.email)} --url=${shq(url)} --timezone=${shq(p.timezone)} --cache=file --session=database --queue=database --settings-ui=yes --telemetry=no --no-interaction 2>&1`), { timeoutMs: 120000 });
      if (e.code !== 0) fail('p:environment:setup gagal.', { detail: scrub(trimTail(e.stdout + e.stderr, 400)) });
      return { note: `APP_URL ${url}` };
    } },
    { id: 'migrate', title: 'Migrating Database', run: async (ctx) => {
      const R = ctx.remote; const p = ctx.p;
      const d = await R.run(art(`IFS= read -r UC_DBPW && php artisan p:environment:database --host=127.0.0.1 --port=3306 --database=${shq(p.dbName)} --username=${shq(p.dbUser)} --password="$UC_DBPW" --no-interaction 2>&1`), { stdin: `${ctx.dbPassword}\n`, timeoutMs: 120000 });
      if (d.code !== 0) fail('p:environment:database gagal.', { detail: scrub(trimTail(d.stdout + d.stderr, 400), [ctx.dbPassword]) });
      const m = await R.run(art('php artisan migrate --seed --force --no-interaction 2>&1'), { timeoutMs: cfg.LONG_CMD_TIMEOUT_MS });
      if (m.code !== 0) fail('migrate --seed gagal.', { detail: scrub(trimTail(m.stdout + m.stderr, 500), [ctx.dbPassword]), fix: 'Cek koneksi database di .env dan status MariaDB.' });
      return { note: 'migrasi + seed selesai' };
    } },
    { id: 'admin', title: 'Creating Admin', run: async (ctx) => {
      const p = ctx.p;
      const cmd = art(`IFS= read -r UC_ADMINPW && php artisan p:user:make --email=${shq(p.email)} --username=${shq(p.adminUser)} --name-first=${shq(p.adminName.first)} --name-last=${shq(p.adminName.last)} --password="$UC_ADMINPW" --admin=1 --no-interaction 2>&1`);
      const r = await ctx.remote.run(cmd, { stdin: `${p.adminPassword}\n`, timeoutMs: 120000 });
      if (r.code !== 0 && !/already (exists|been taken)|has already/i.test(r.stdout + r.stderr)) {
        fail('Pembuatan akun admin gagal.', { detail: scrub(trimTail(r.stdout + r.stderr, 300), [p.adminPassword]), fix: 'Periksa format email/username/password admin.' });
      }
      return { note: `admin ${p.adminUser}` };
    } },
    { id: 'services', title: 'Configuring Services', run: async (ctx) => {
      const R = ctx.remote;
      await R.writeFile('/etc/cron.d/pterodactyl-uc', `* * * * * root php ${DIR}/artisan schedule:run >> /dev/null 2>&1\n`, '0644');
      await R.writeFile('/etc/systemd/system/pteroq.service', tpl.pteroqUnit(), '0644');
      await R.run(`chown -R www-data:www-data ${shq(DIR)}`);
      // Redis hanya diaktifkan bila benar-benar menjawab PONG; kalau tidak, tetap file/database (aman).
      let redis = false;
      const ping = await R.run('redis-cli ping 2>/dev/null');
      if (ping.stdout.trim() === 'PONG') {
        const sw = await R.run(art("sed -i -e 's/^CACHE_DRIVER=.*/CACHE_DRIVER=redis/' -e 's/^SESSION_DRIVER=.*/SESSION_DRIVER=redis/' -e 's/^QUEUE_CONNECTION=.*/QUEUE_CONNECTION=redis/' .env && php artisan config:clear --no-interaction 2>&1"), { timeoutMs: 60000 });
        redis = sw.code === 0;
      }
      ctx.redis = redis;
      const s = await R.run('systemctl daemon-reload && systemctl enable --now pteroq.service 2>&1', { timeoutMs: 90000 });
      if (s.code !== 0) fail('Service pteroq gagal dijalankan.', { detail: scrub(trimTail(s.stdout + s.stderr, 300)), fix: 'Lihat journalctl -u pteroq -n 50.' });
      await R.run(art('php artisan queue:restart --no-interaction 2>&1; rm -f .uc-install-incomplete'));
      return redis ? { note: 'cron, pteroq, Redis aktif' } : { warn: 'Redis tidak merespons — Panel memakai cache/session file & database (tetap berfungsi).' };
    } },
    { id: 'nginx2', title: 'Finalizing Nginx', skip: (ctx) => !ctx.p.ssl, run: async (ctx) => {
      await nginxMgr.applySite(ctx.remote, tpl.nginxPanelFileName(ctx.p.domain), tpl.nginxPanelConf({ domain: ctx.p.domain, ssl: true, phpSock: ctx.phpSock, ipv6: ctx.ipv6 }));
      return { note: 'HTTPS aktif, nginx -t lolos' };
    } },
    { id: 'verify', title: 'Testing Panel', run: async (ctx) => {
      const p = ctx.p; const c = ctx.checks;
      const st = kvParse((await ctx.remote.run('for s in nginx php8.3-fpm mariadb redis-server pteroq; do echo "$s=$(systemctl is-active $s 2>/dev/null)"; done')).stdout);
      c.services = st;
      const bad = ['nginx', 'php8.3-fpm', 'mariadb', 'pteroq'].filter(s => st[s] !== 'active');
      if (bad.length) fail(`Service tidak aktif: ${bad.join(', ')}.`, { fix: 'Lihat systemctl status <service> dan journalctl -u <service>.' });
      const sc = p.ssl ? 'https' : 'http';
      const loc = await ctx.remote.run(`curl -sk -m 15 -o /dev/null -w '%{http_code}' -H ${shq('Host: ' + p.domain)} ${sc}://127.0.0.1/auth/login 2>/dev/null`);
      const lc = parseInt(loc.stdout.trim().slice(-3), 10) || 0;
      c.local = lc;
      if (lc !== 200) fail(`Halaman login Panel membalas HTTP ${lc || '000'} (seharusnya 200).`, { fix: 'Cek /var/log/nginx/pterodactyl.app-error.log dan storage/logs di Panel.' });
      let pub;
      if (p.ssl) {
        for (let i = 0; i < 3; i++) { pub = await net.httpsStatus(p.domain, 443, '/auth/login', 10000, p.ip); if (pub.ok) break; await new Promise(r => setTimeout(r, 3000)); }
        c.public = Boolean(pub && pub.ok && pub.status === 200);
        if (!c.public) fail(`Panel hidup di VPS, tetapi https://${p.domain} tidak terjangkau dari internet (${(pub && (pub.error || 'HTTP ' + pub.status)) || '-'}).`, { fix: 'Buka TCP 80 & 443 di Firewall UpCloud (dan UFW), lalu cek SSL Manager.' });
      }
      return { note: p.ssl ? 'HTTPS publik terverifikasi' : 'HTTP lokal terverifikasi' };
    } },
  ];
}

async function install(p, job, onUpdate) {
  const ctx = { p, job, remote: null, kv: null, eval: { blockers: [], warnings: [] }, info: {}, warnings: [], backups: [], checks: {}, dbPassword: null };
  let result;
  try { result = await runPipeline({ job, steps: buildSteps(), ctx, onUpdate }); } finally { if (ctx.remote) ctx.remote.close(); }
  return { ctx, result };
}

function successHtml(ctx) {
  const p = ctx.p;
  const lines = [
    '🎉 <b>PANEL INSTALLATION SUCCESS</b>', '',
    `🖥 VPS: <code>${h(p.ip)}</code>`,
    `🌐 Panel: ${h((p.ssl ? 'https://' : 'http://') + p.domain)}`, '',
    `Web Server: <b>Nginx</b> · PHP: <b>8.3-FPM</b> · Database: <b>MariaDB</b>`,
    `Cache/Session/Queue: <b>${ctx.redis ? 'Redis' : 'file/database'}</b>`,
    `SSL: <b>${p.ssl ? 'VALID' : 'Disabled'}</b> · Versi Panel: <b>${h(cfg.PANEL_VERSION)}</b>`, '',
    `👤 Admin: <code>${h(p.adminUser)}</code> (${h(p.email)}) — password sesuai yang kamu kirim (tidak ditampilkan).`,
    `🗄 Kredensial database tersimpan di <code>${DIR}/.env</code> pada VPS.`, '',
    '✅ <b>Panel berhasil diinstal!</b> Buka domain di atas dan login.',
    '➡️ Berikutnya: buat Location & Node di Panel, lalu pakai menu Install Wings (token & Node ID dari halaman Node).',
  ];
  if (ctx.warnings.length) lines.push('', '⚠️ <b>Catatan:</b>', ...ctx.warnings.map(w => `• ${h(w)}`));
  return lines.join('\n');
}

module.exports = { TITLE, evaluate, preflight, install, buildSteps, successHtml, probeScript, genPassword };
