'use strict';

// wings_installer: pemeriksaan awal (read-only) + instalasi Wings + konfigurasi token/Node ID.
// Mode: 'proxy' (Nginx → HTTP internal, jalur resmi), 'proxytls' (Nginx → HTTPS internal), 'direct'.
const cfg = require('./config');
const v = require('./validators');
const { shq, scrub, trimTail, kvParse } = require('./shell');
const ssh = require('./sshManager');
const yaml = require('./yamlPatch');
const net = require('./netProbe');
const dockerMgr = require('./dockerManager');
const nginxMgr = require('./nginxManager');
const sslMgr = require('./sslManager');
const diag = require('./serverDiagnostics');
const { runPipeline } = require('./installationWorker');
const { StepError } = require('./errors');
const { h } = require('./report');

const APT = 'export DEBIAN_FRONTEND=noninteractive; apt-get -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confold';
const isProxy = (m) => m === 'proxy' || m === 'proxytls';

const sshOf = (p) => ({
  host: p.ip, port: p.sshPort, username: p.sshUser,
  password: p.auth === 'password' ? p.sshSecret : undefined,
  privateKey: p.auth === 'key' ? p.sshSecret : undefined,
  passphrase: p.auth === 'key' && p.sshPassphrase ? p.sshPassphrase : undefined,
  trustFp: p.trustFp,
  ...(p.hostFingerprint && { hostFingerprint: p.hostFingerprint }),
});

async function connectWithRetry(p) {
  try { return await ssh.connect(sshOf(p)); } catch (e) {
    if (e && e.code === 'TIMEOUT') { await new Promise(r => setTimeout(r, 4000)); return ssh.connect(sshOf(p)); }
    throw e;
  }
}

function probeScript(p) {
  return [
    '. /etc/os-release 2>/dev/null',
    'echo "os_id=$ID"; echo "os_ver=$VERSION_ID"; echo "os_name=$PRETTY_NAME"',
    'echo "arch=$(uname -m)"; echo "kernel=$(uname -r)"',
    'echo "virt=$(systemd-detect-virt 2>/dev/null || echo none)"',
    'echo "cpu=$(nproc 2>/dev/null)"',
    'echo "ram_mb=$(awk \'/MemTotal/ {print int($2/1024)}\' /proc/meminfo)"',
    'echo "disk_gb=$(df -BG --output=avail /var/lib 2>/dev/null | tail -1 | tr -dc 0-9)"',
    'echo "docker_bin=$(command -v docker || true)"',
    'echo "docker_active=$(systemctl is-active docker 2>/dev/null || true)"',
    'echo "docker_snap=$(snap list docker >/dev/null 2>&1 && echo yes || echo no)"',
    'echo "wings_bin=$([ -x /usr/local/bin/wings ] && echo yes || echo no)"',
    'echo "wings_active=$(systemctl is-active wings 2>/dev/null || true)"',
    'echo "wings_cfg=$([ -f /etc/pterodactyl/config.yml ] && echo yes || echo no)"',
    'echo "nginx_bin=$(command -v nginx || true)"',
    'echo "nginx_active=$(systemctl is-active nginx 2>/dev/null || true)"',
    'echo "ipv6=$([ -f /proc/net/if_inet6 ] && echo yes || echo no)"',
    'echo "ip6=$(ip -6 -o addr show scope global 2>/dev/null | awk \'{print $4}\' | cut -d/ -f1 | tr \'\\n\' \' \')"',
    `echo "cert_exists=$([ -s ${shq(`/etc/letsencrypt/live/${p.domain}/fullchain.pem`)} ] && echo yes || echo no)"`,
    'echo "listen=$(ss -ltnpH 2>/dev/null | awk \'{print $4"|"$6}\' | tr \'\\n\' \';\')"',
    'echo "curl_bin=$(command -v curl || true)"',
    'echo "gh=$(curl -sS -m 10 -o /dev/null -w \'%{http_code}\' https://github.com 2>/dev/null)"',
    'echo "dl=$(curl -sS -m 10 -o /dev/null -w \'%{http_code}\' https://get.docker.com 2>/dev/null)"',
    `echo "panel=$(curl -sS -m 12 -o /dev/null -w '%{http_code}' ${shq(p.panelUrl + '/')} 2>/dev/null)"`,
  ].join('\n');
}

function parseListen(s) {
  const map = {};
  for (const ent of String(s || '').split(';')) {
    const [local, proc] = ent.split('|');
    if (!local) continue;
    const i = local.lastIndexOf(':');
    const port = parseInt(local.slice(i + 1), 10);
    if (!Number.isFinite(port)) continue;
    (map[port] = map[port] || []).push(((proc || '').match(/\("([^"]+)"/) || [])[1] || '?');
  }
  return map;
}

// Logika murni → mudah diuji. Mengembalikan blockers/warnings terklasifikasi.
function evaluate(kv, p, dnsInfo) {
  const B = []; const W = []; const info = {};
  const block = (group, text, fix = '') => B.push({ group, text, fix });
  const warn = (group, text) => W.push({ group, text });

  info.os = kv.os_name || `${kv.os_id} ${kv.os_ver}`;
  info.arch = kv.arch; info.cpu = kv.cpu; info.ramMb = parseInt(kv.ram_mb, 10) || 0; info.diskGb = parseInt(kv.disk_gb, 10) || 0;
  info.virt = kv.virt; info.ipv6 = kv.ipv6 === 'yes'; info.ip6 = (kv.ip6 || '').split(/\s+/).filter(Boolean);
  info.dockerInstalled = Boolean(kv.docker_bin); info.dockerActive = kv.docker_active === 'active';
  info.wingsInstalled = kv.wings_bin === 'yes'; info.wingsActive = kv.wings_active === 'active'; info.wingsConfig = kv.wings_cfg === 'yes';
  info.nginxInstalled = Boolean(kv.nginx_bin); info.nginxActive = kv.nginx_active === 'active'; info.certExists = kv.cert_exists === 'yes';

  if (kv.os_id !== 'ubuntu') block('os', `OS terdeteksi "${info.os}", bukan Ubuntu.`, 'Gunakan template Ubuntu 22.04 atau 24.04 di UpCloud.');
  else if (!['22.04', '24.04'].includes(kv.os_ver)) {
    if (kv.os_ver === '26.04') warn('os', 'Ubuntu 26.04 didukung resmi oleh Pterodactyl, namun belum diuji oleh bot ini.');
    else block('os', `Ubuntu ${kv.os_ver} tidak didukung (hanya 22.04 / 24.04).`, 'Rebuild VPS dengan Ubuntu 22.04 atau 24.04.');
  }
  if (!['x86_64', 'aarch64'].includes(kv.arch)) block('vps', `Arsitektur ${kv.arch} tidak didukung.`);
  if (/^(openvz|lxc|lxc-libvirt|systemd-nspawn)$/.test(kv.virt || '')) block('vps', `Virtualisasi ${kv.virt} tidak didukung Docker/Wings.`, 'Gunakan Cloud Server UpCloud (KVM).');
  if (/-grs-ipv6-64|-mod-std-ipv6-64/.test(kv.kernel || '')) block('vps', 'Kernel khusus (grs/mod-std) terdeteksi — tidak kompatibel dengan Docker.', 'Pakai kernel Ubuntu standar.');
  if (info.diskGb && info.diskGb < 3) block('vps', `Disk kosong hanya ${info.diskGb} GB.`, 'Tambah storage VPS.');
  else if (info.diskGb && info.diskGb < 10) warn('vps', `Disk kosong ${info.diskGb} GB — sangat sempit untuk server game.`);
  if (info.ramMb && info.ramMb < 1024) warn('vps', `RAM ${info.ramMb} MB — kecil untuk server game.`);
  if (kv.docker_snap === 'yes') block('vps', 'Docker terpasang via snap.', 'Hapus Docker snap dulu (periksa tidak ada container penting).');

  if (!kv.curl_bin) warn('net', 'curl belum ada di VPS — akan dipasang otomatis; pengecekan internet dilewati.');
  else {
    if (kv.gh === '000') block('net', 'VPS tidak dapat mengakses github.com.', 'Periksa DNS/resolver & firewall outbound VPS.');
    if (kv.dl === '000') block('net', 'VPS tidak dapat mengakses get.docker.com.', 'Periksa DNS/resolver & firewall outbound VPS.');
    if (kv.panel === '000') block('net', `VPS tidak dapat menjangkau Panel (${p.panelUrl}).`, 'Wings harus bisa menghubungi Panel. Cek DNS/SSL Panel dan firewall.');
    else if (/^5\d\d$/.test(kv.panel || '')) warn('net', `Panel membalas HTTP ${kv.panel}.`);
  }

  const L = parseListen(kv.listen);
  const owners = (port) => (L[port] || []);
  const foreign = (port, allowed) => owners(port).filter(n => !allowed.includes(n) && n !== '?');
  const proxy = isProxy(p.mode);
  if (proxy) {
    for (const port of [80, 443]) {
      const f = foreign(port, ['nginx']);
      if (f.length) block('port', `Port ${port} dipakai ${f.join(', ')}.`, 'Mode reverse proxy butuh Nginx di port 80/443. Hentikan layanan itu atau pakai mode Direct.');
    }
  } else if (!info.certExists && owners(80).length) {
    block('port', `Port 80 dipakai ${owners(80).join(', ')} — dibutuhkan untuk validasi SSL (standalone).`, 'Hentikan layanan di port 80 atau gunakan mode Reverse Proxy.');
  }
  if (foreign(p.internalPort, ['wings']).length) block('port', `Port ${p.internalPort} dipakai ${foreign(p.internalPort, ['wings']).join(', ')}.`, 'Pilih port internal lain.');
  if (foreign(p.sftpPort, ['wings']).length) block('port', `Port SFTP ${p.sftpPort} dipakai ${foreign(p.sftpPort, ['wings']).join(', ')}.`, 'Pilih port SFTP lain.');
  if (p.sshPort === p.sftpPort) block('port', 'Port SFTP sama dengan SSH.', 'Pilih port SFTP berbeda.');

  if (info.wingsInstalled || info.wingsConfig) {
    warn('exist', `Wings sudah terpasang${info.wingsActive ? ' dan berjalan' : ''}: binary akan diperbarui, config lama dibackup, lalu Wings di-restart (koneksi Panel putus sebentar; container game umumnya tidak dihentikan).`);
  }
  if (info.dockerInstalled) warn('exist', info.dockerActive ? 'Docker sudah berjalan — tidak diinstal ulang.' : 'Docker terpasang tetapi tidak aktif — akan diaktifkan.');
  if (proxy && info.nginxInstalled) warn('exist', 'Nginx sudah ada — hanya vhost baru untuk domain ini yang ditambahkan (backup bila sudah ada).');

  if (dnsInfo) {
    const { a, aaaa } = dnsInfo;
    const fam = v.validateIp(p.ip).family;
    if (!a.length && !aaaa.length) block('dns', `Domain ${p.domain} belum punya record DNS.`, `Buat A record ${p.domain} → ${p.ip}, tunggu propagasi, lalu cek ulang.`);
    else if (a.some(v.isCloudflareIp)) block('dns', 'Domain diproxy Cloudflare (awan oranye).', 'Ubah ke "DNS only" — SFTP & validasi SSL butuh IP asli VPS.');
    else if (fam === 4 && !a.includes(p.ip)) block('dns', `A record ${p.domain} = ${a.join(', ') || '(kosong)'} ≠ IP VPS ${p.ip}.`, 'Arahkan A record ke IP VPS lalu tunggu propagasi.');
    else if (fam === 6 && !aaaa.map(x => x.toLowerCase()).includes(p.ip)) block('dns', `AAAA ${p.domain} ≠ IP VPS ${p.ip}.`, 'Arahkan AAAA record ke IPv6 VPS.');
    if (aaaa.length && info.ip6.length && !aaaa.some(x => info.ip6.includes(x.toLowerCase()))) {
      block('dns', `AAAA ${aaaa.join(', ')} bukan milik VPS ini — Let's Encrypt akan gagal.`, 'Hapus AAAA atau arahkan ke IPv6 VPS ini.');
    } else if (aaaa.length && !info.ip6.length && fam === 4) {
      block('dns', `Domain punya AAAA (${aaaa.join(', ')}) tetapi VPS tidak punya IPv6 global — Let's Encrypt akan gagal.`, 'Hapus record AAAA.');
    }
  }
  return { blockers: B, warnings: W, info };
}

// Pemeriksaan awal read-only: tidak mengubah apa pun di VPS.
async function preflight(p) {
  let remote;
  try {
    remote = await connectWithRetry(p);
    const [kvOut, dnsInfo] = await Promise.all([remote.run(probeScript(p), { timeoutMs: 90000 }), net.resolveDomain(p.domain)]);
    const rep = evaluate(kvParse(kvOut.stdout), p, dnsInfo);
    rep.info.hostFp = remote.hostFp; rep.info.newHost = remote.newHost; rep.info.sudo = remote.sudo; rep.info.dns = dnsInfo;
    rep.at = Date.now();
    return rep;
  } finally {
    if (remote) remote.close();
  }
}

// ── patch config.yml sesuai mode (fungsi murni) ──────────────────────────────
function patchWingsConfig(text, o) {
  const proxy = isProxy(o.mode);
  const tlsInternal = o.mode !== 'proxy';
  let t = text;
  if (proxy) t = yaml.setScalar(t, ['api', 'host'], o.apiHost);
  t = yaml.setScalar(t, ['api', 'port'], o.internalPort);
  t = yaml.setScalar(t, ['api', 'ssl', 'enabled'], tlsInternal);
  if (tlsInternal) {
    t = yaml.setScalar(t, ['api', 'ssl', 'cert'], `/etc/letsencrypt/live/${o.domain}/fullchain.pem`);
    t = yaml.setScalar(t, ['api', 'ssl', 'key'], `/etc/letsencrypt/live/${o.domain}/privkey.pem`);
  }
  if (proxy) {
    t = yaml.setList(t, ['api', 'trusted_proxies'], ['127.0.0.1']);
    t = yaml.setScalar(t, ['ignore_panel_config_updates'], true);
  }
  t = yaml.setScalar(t, ['system', 'sftp', 'bind_port'], o.sftpPort);
  return t;
}

function expectedDaemonPort(p) { return isProxy(p.mode) ? 443 : p.internalPort; }

function panelChecklist(p) {
  const sslNo = p.mode === 'proxy' ? 'Behind Proxy' : 'Not Behind Proxy';
  return [
    `• FQDN: <code>${h(p.domain)}</code>`,
    '• Communicate Over SSL: <b>Use SSL Connection</b>',
    `• Behind Proxy: <b>${sslNo}</b>`,
    `• Daemon Port: <b>${expectedDaemonPort(p)}</b>`,
    `• Daemon SFTP Port: <b>${p.sftpPort}</b>`,
  ].join('\n');
}

// ── langkah instalasi ─────────────────────────────────────────────────────────
function buildSteps() {
  const fail = (m, o) => { throw new StepError(m, o); };
  const grp = (ctx, groups) => ctx.eval.blockers.filter(b => groups.includes(b.group));
  const failOn = (ctx, groups) => {
    const bl = grp(ctx, groups);
    if (bl.length) fail(bl.map(b => b.text).join(' '), { fix: bl.map(b => b.fix).filter(Boolean).join(' ') });
  };

  return [
    { id: 'vps', title: 'Checking VPS', run: async (ctx) => {
      ctx.remote = await connectWithRetry(ctx.p);
      const kv = kvParse((await ctx.remote.run(probeScript(ctx.p), { timeoutMs: 90000 })).stdout);
      ctx.kv = kv;
      ctx.eval = evaluate(kv, ctx.p, null);
      ctx.info = ctx.eval.info;
      failOn(ctx, ['vps', 'net', 'port']);
      return { note: `${ctx.info.cpu} CPU, ${ctx.info.ramMb} MB RAM, ${ctx.info.diskGb} GB disk` };
    } },

    { id: 'os', title: 'Checking Ubuntu', run: async (ctx) => {
      failOn(ctx, ['os']);
      for (const w of ctx.eval.warnings.filter(x => x.group === 'os')) ctx.warnings.push(w.text);
      return { note: ctx.info.os };
    } },

    { id: 'dns', title: 'Checking DNS', run: async (ctx) => {
      const dnsInfo = await net.resolveDomain(ctx.p.domain);
      const e = evaluate(ctx.kv, ctx.p, dnsInfo);
      ctx.eval.blockers = ctx.eval.blockers.filter(b => b.group !== 'dns').concat(e.blockers.filter(b => b.group === 'dns'));
      failOn(ctx, ['dns']);
      return { note: `${ctx.p.domain} → ${ctx.p.ip}` };
    } },

    { id: 'deps', title: 'Installing Dependencies', run: async (ctx) => {
      const pk = ['curl', 'ca-certificates', 'gnupg', 'tar', 'openssl', 'psmisc', 'certbot'];
      if (isProxy(ctx.p.mode)) pk.push('nginx');
      const up = await ctx.remote.run(`${APT} update 2>&1`, { timeoutMs: 8 * 60 * 1000 });
      const ins = await ctx.remote.run(`${APT} install -y ${pk.join(' ')} 2>&1`, { timeoutMs: 15 * 60 * 1000 });
      if (ins.code !== 0) {
        fail('Instalasi paket dependensi gagal.', {
          detail: scrub(trimTail(ins.stdout + ins.stderr, 500)),
          fix: 'Pastikan tidak ada proses apt/dpkg lain (unattended-upgrades) dan DNS resolver VPS berfungsi, lalu coba lagi.',
        });
      }
      return up.code !== 0 ? { warn: 'apt update melaporkan peringatan (repo tertentu gagal) namun instalasi paket berhasil.' } : { note: pk.join(', ') };
    } },

    { id: 'docker', title: 'Installing Docker', run: async (ctx) => {
      const r = await dockerMgr.ensure(ctx.remote);
      return { note: r.note };
    } },

    { id: 'wings', title: 'Installing Wings', run: async (ctx) => {
      const arch = ctx.info.arch === 'aarch64' ? 'arm64' : 'amd64';
      const url = cfg.WINGS_VERSION === 'latest'
        ? `https://github.com/pterodactyl/wings/releases/latest/download/wings_linux_${arch}`
        : `https://github.com/pterodactyl/wings/releases/download/${cfg.WINGS_VERSION}/wings_linux_${arch}`;
      const tmp = `${cfg.WINGS_BIN}.uc-new`;
      const dl = await ctx.remote.run(`mkdir -p /etc/pterodactyl && curl -fL --retry 3 --retry-delay 3 --connect-timeout 20 -o ${shq(tmp)} ${shq(url)} 2>&1`, { timeoutMs: 10 * 60 * 1000 });
      if (dl.code !== 0) fail('Download Wings gagal.', { detail: scrub(trimTail(dl.stdout + dl.stderr, 300)), fix: 'Pastikan VPS bisa mengakses github.com (release asset).' });
      const chk = await ctx.remote.run(`[ "$(stat -c%s ${shq(tmp)})" -gt 5000000 ] && [ "$(head -c4 ${shq(tmp)} | od -An -tx1 | tr -d ' \\n')" = 7f454c46 ] && echo OK || echo BAD`);
      if (chk.stdout.trim() !== 'OK') { await ctx.remote.run(`rm -f ${shq(tmp)}`); fail('File Wings yang diunduh rusak/tidak lengkap.', { fix: 'Coba lagi; periksa koneksi VPS.' }); }
      await ctx.remote.run(`chmod 0755 ${shq(tmp)}`);
      const ver = (await ctx.remote.run(`timeout 10 ${shq(tmp)} version 2>&1 | head -1`)).stdout.trim();
      const bak = await ctx.remote.backup(cfg.WINGS_BIN);
      if (bak) ctx.backups.push(bak);
      // mv atomik: aman walau Wings lama sedang berjalan (tidak "Text file busy").
      const mv = await ctx.remote.run(`mv -f ${shq(tmp)} ${shq(cfg.WINGS_BIN)}`);
      if (mv.code !== 0) fail('Gagal memasang binary Wings.', { detail: scrub(trimTail(mv.stderr, 200)) });
      ctx.wingsVersion = ver;
      return { note: ver ? `Wings ${ver.replace(/^wings\s*/i, '')}` : 'Wings terpasang' };
    } },

    { id: 'configure', title: 'Configuring Node', run: async (ctx) => {
      const p = ctx.p;
      const had = await ctx.remote.exists(cfg.WINGS_CONFIG);
      if (had) { const b = await ctx.remote.backup(cfg.WINGS_CONFIG); if (b) ctx.backups.push(b); }
      // Token dikirim via STDIN → tidak ada di string perintah/log.
      const cmd = `cd /etc/pterodactyl && IFS= read -r UC_TOKEN && ${shq(cfg.WINGS_BIN)} configure --panel-url ${shq(p.panelUrl)} --token "$UC_TOKEN" --node ${parseInt(p.nodeId, 10)}${had ? ' --override' : ''} 2>&1`;
      const r = await ctx.remote.run(cmd, { stdin: `${p.token}\n`, timeoutMs: 120000 });
      const out = r.stdout + r.stderr;
      if (r.code !== 0) {
        let cause = 'wings configure gagal.'; let fix = 'Periksa Panel URL, Node ID, dan token.';
        if (/401|403|unauthori[sz]ed|forbidden|invalid/i.test(out)) { cause = 'Panel menolak token.'; fix = 'Generate ulang token: Panel → Admin → Nodes → node kamu → Configuration → Generate Token, lalu kirim token baru.'; }
        else if (/404|not found/i.test(out)) { cause = 'Node ID atau Panel URL salah (404).'; fix = 'Cek Node ID pada URL halaman node di Panel dan Panel URL.'; }
        else if (/x509|certificate/i.test(out)) { cause = 'Sertifikat SSL Panel tidak valid dari sisi VPS.'; fix = 'Perbaiki SSL Panel (sertifikat valid + rantai lengkap).'; }
        else if (/no such host|timeout|refused|unreachable/i.test(out)) { cause = 'VPS tidak bisa menghubungi Panel.'; fix = 'Periksa DNS & firewall dari VPS ke Panel.'; }
        fail(cause, { detail: scrub(trimTail(out, 300), [p.token]), fix });
      }
      let text = await ctx.remote.readFile(cfg.WINGS_CONFIG);
      if (!yaml.getScalar(text, ['uuid']) || !yaml.getScalar(text, ['token_id'])) fail('config.yml dibuat tetapi tidak lengkap (uuid/token_id kosong).', { fix: 'Generate ulang token dan ulangi.' });
      ctx.panelOrig = { apiPort: parseInt(yaml.getScalar(text, ['api', 'port']) || '0', 10), sftpPort: parseInt(yaml.getScalar(text, ['system', 'sftp', 'bind_port']) || '0', 10), remote: yaml.getScalar(text, ['remote']) };

      const patched = patchWingsConfig(text, { mode: p.mode, internalPort: p.internalPort, sftpPort: p.sftpPort, domain: p.domain, apiHost: cfg.WINGS_API_HOST });
      await ctx.remote.writeFile(cfg.WINGS_CONFIG, patched, '0600');
      text = await ctx.remote.readFile(cfg.WINGS_CONFIG);
      if (yaml.getScalar(text, ['api', 'port']) !== String(p.internalPort) || yaml.getScalar(text, ['api', 'ssl', 'enabled']) !== String(p.mode !== 'proxy')) {
        fail('Verifikasi config.yml setelah patch gagal.', { fix: `Config lama ada di backup. Periksa ${cfg.WINGS_CONFIG} secara manual.` });
      }
      const warns = [];
      const want = expectedDaemonPort(p);
      if (ctx.panelOrig.apiPort && ctx.panelOrig.apiPort !== want) {
        warns.push(`Daemon Port di Panel saat ini ${ctx.panelOrig.apiPort}, harus ${want} agar Panel bisa menghubungi Wings.`);
      }
      if (ctx.panelOrig.sftpPort && ctx.panelOrig.sftpPort !== p.sftpPort) warns.push(`Daemon SFTP Port di Panel ${ctx.panelOrig.sftpPort} ≠ ${p.sftpPort} — samakan di Panel.`);
      return warns.length ? { warn: warns.join(' ') } : { note: `api.port=${p.internalPort}, mode ${p.mode}` };
    } },

    { id: 'ssl', title: 'Configuring SSL', run: async (ctx) => {
      const p = ctx.p;
      let r;
      if (isProxy(p.mode)) {
        await nginxMgr.ensureRunning(ctx.remote);
        await nginxMgr.applyWingsAcme(ctx.remote, p.domain);
        r = await sslMgr.ensureCert(ctx.remote, { domain: p.domain, email: p.email, challenge: 'webroot' });
      } else {
        r = await sslMgr.ensureCert(ctx.remote, { domain: p.domain, email: p.email, challenge: 'standalone' });
      }
      await sslMgr.installDeployHook(ctx.remote, p.domain);
      ctx.ssl = r.info;
      return { note: r.note };
    } },

    { id: 'nginx', title: 'Configuring Nginx', skip: (ctx) => !isProxy(ctx.p.mode), run: async (ctx) => {
      const p = ctx.p;
      const r = await nginxMgr.applyWingsProxy(ctx.remote, { domain: p.domain, internalPort: p.internalPort, upstreamTls: p.mode === 'proxytls' });
      if (r.backup) ctx.backups.push(r.backup);
      return { note: 'vhost aktif, nginx -t lolos' };
    } },

    { id: 'firewall', title: 'Preparing Firewall', run: async (ctx) => {
      const p = ctx.p;
      const st = (await ctx.remote.run('ufw status 2>/dev/null | head -1')).stdout;
      if (!/Status:\s*active/i.test(st)) return { note: 'UFW tidak aktif — tidak diubah (firewall UpCloud tidak disentuh bot)' };
      const ports = new Set([p.sshPort, 80, p.sftpPort, isProxy(p.mode) ? 443 : p.internalPort]);
      for (const port of ports) await ctx.remote.run(`ufw allow ${parseInt(port, 10)}/tcp comment 'uc-installer'`);
      return { note: `UFW: allow ${[...ports].join(', ')}/tcp. Catatan: ini BUKAN jaminan terbuka dari internet (cek Firewall UpCloud)` };
    } },

    { id: 'start', title: 'Starting Wings', run: async (ctx) => {
      const unit = '/etc/systemd/system/wings.service';
      if (!(await ctx.remote.exists(unit))) await ctx.remote.writeFile(unit, require('./templates').wingsSystemdUnit(), '0644');
      const r = await ctx.remote.run('systemctl daemon-reload && systemctl enable wings >/dev/null 2>&1; systemctl restart wings 2>&1', { timeoutMs: 120000 });
      const port = ctx.p.internalPort;
      const w = await ctx.remote.run(`for i in $(seq 1 45); do if systemctl is-active --quiet wings && ss -ltnH | awk '{print $4}' | grep -Eq '[:.]${port}$'; then echo UP; exit 0; fi; sleep 2; done; echo DOWN; exit 1`, { timeoutMs: 120000 });
      if (w.code !== 0) {
        const lg = await ctx.remote.run('journalctl -u wings -n 40 --no-pager 2>/dev/null');
        const c = diag.classifyWingsLog(lg.stdout);
        fail(c ? c.cause : 'Wings tidak berjalan setelah dijalankan.', { detail: scrub(trimTail(lg.stdout || r.stdout, 500), [ctx.p.token]), fix: c ? c.fix : 'Lihat: journalctl -u wings -n 50' });
      }
      return { note: `listening di :${port}` };
    } },

    { id: 'verify', title: 'Testing Connection', run: async (ctx) => {
      const p = ctx.p; const c = ctx.checks;
      const st = kvParse((await ctx.remote.run('echo "docker=$(systemctl is-active docker)"; echo "wings=$(systemctl is-active wings)"; echo "nginx=$(systemctl is-active nginx 2>/dev/null)"')).stdout);
      c.docker = st.docker === 'active'; c.wings = st.wings === 'active'; c.nginx = st.nginx === 'active';
      if (!c.docker || !c.wings) fail(`Service tidak aktif (docker=${st.docker}, wings=${st.wings}).`, { fix: 'Lihat journalctl -u wings -n 50.' });
      if (isProxy(p.mode) && !c.nginx) fail('Nginx tidak aktif.', { fix: 'systemctl status nginx; nginx -t' });

      const scheme = p.mode === 'proxy' ? 'http' : 'https';
      const loc = await ctx.remote.run(`curl -sk -m 10 -o /dev/null -w '%{http_code}' ${scheme}://127.0.0.1:${p.internalPort}/api/system 2>/dev/null`);
      const lc = parseInt(loc.stdout.trim().slice(-3), 10) || 0;
      c.localApi = lc > 0 && lc < 500;
      if (!c.localApi) fail(`API Wings lokal tidak merespons (HTTP ${lc || '000'}).`, { fix: 'Lihat journalctl -u wings -n 50.' });

      const pubPort = isProxy(p.mode) ? 443 : p.internalPort;
      let pub = null;
      for (let i = 0; i < 3; i++) {
        pub = await net.httpsStatus(p.domain, pubPort, '/api/system', 8000, p.ip);
        if (pub.ok) break;
        await new Promise(r => setTimeout(r, 3000));
      }
      c.publicApi = Boolean(pub && pub.ok && pub.status < 500);
      c.publicErr = pub && pub.error;
      if (!c.publicApi) {
        const hint = /CERT|SELF|EXPIRED|UNABLE|ALTNAME|HOSTNAME/i.test(c.publicErr || '')
          ? 'Sertifikat tidak lolos validasi dari host bot. Jalankan SSL Manager → Fix SSL.'
          : `Buka TCP ${pubPort} di Firewall UpCloud (dan UFW). UFW allow saja tidak cukup bila firewall UpCloud memblokir.`;
        fail(`API Wings hidup di VPS, tetapi https://${p.domain}:${pubPort} tidak terjangkau dari internet (${c.publicErr || 'HTTP ' + (pub && pub.status)}).`, { fix: hint });
      }
      const banner = await net.readBanner(p.ip, p.sftpPort, 5000);
      c.sftp = Boolean(banner && /^SSH-/.test(banner));
      const lg = await ctx.remote.run("journalctl -u wings --since '-3min' --no-pager 2>/dev/null | grep -iE 'level=(error|fatal)|panic' | tail -2");
      if (lg.stdout.trim()) { const cl = diag.classifyWingsLog(lg.stdout); ctx.warnings.push(`Log Wings mencatat error${cl ? `: ${cl.cause}` : ''}. Cek journalctl -u wings.`); }
      if (!c.sftp) return { warn: `Port SFTP ${p.sftpPort} tidak terjangkau dari internet — buka di Firewall UpCloud agar file manager/SFTP berfungsi.` };
      return { note: 'API publik, SSL, dan SFTP terverifikasi dari host bot' };
    } },
  ];
}

const TITLE = '🚀 UPCLOUD WINGS INSTALLER';

async function install(p, job, onUpdate) {
  const ctx = { p, job, remote: null, kv: null, eval: { blockers: [], warnings: [] }, info: {}, warnings: [], backups: [], checks: {} };
  let result;
  try {
    result = await runPipeline({ job, steps: buildSteps(), ctx, onUpdate });
  } finally {
    if (ctx.remote) ctx.remote.close();
  }
  return { ctx, result };
}

function successHtml(ctx) {
  const p = ctx.p; const c = ctx.checks;
  const proxy = isProxy(p.mode);
  const ssl = ctx.ssl && ctx.ssl.days !== undefined && ctx.ssl.days !== null ? `VALID (${ctx.ssl.days} hari)` : 'VALID';
  const lines = [
    '🎉 <b>WINGS INSTALLATION SUCCESS</b>', '',
    `🖥 VPS: <code>${h(p.ip)}</code>`,
    `🌐 Node Domain: <code>${h(p.domain)}</code>`,
    `🔗 Panel: ${h(p.panelUrl)}`, '',
    `Docker: <b>${c.docker ? 'RUNNING' : 'DOWN'}</b>`,
    `Wings: <b>${c.wings ? 'RUNNING' : 'DOWN'}</b>`,
    `Nginx: <b>${proxy ? (c.nginx ? 'RUNNING' : 'DOWN') : 'N/A (Direct)'}</b>`,
    `SSL: <b>${ssl}</b>`,
    `Reverse Proxy: <b>${proxy ? 'ACTIVE' : 'N/A (Direct)'}</b>`,
    `Node Configuration: <b>SUCCESS</b>`,
    `Public API: <b>${c.publicApi ? 'REACHABLE' : 'UNREACHABLE'}</b> · SFTP: <b>${c.sftp ? 'REACHABLE' : 'CHECK FIREWALL'}</b>`, '',
    `Internal Port: ${p.internalPort}`,
    `Public Port: ${proxy ? 443 : p.internalPort}`,
    `SFTP Port: ${p.sftpPort}`, '',
    '✅ <b>Wings berhasil diinstal!</b>', '',
    '⚙️ <b>Pastikan setting Node di Panel:</b>', panelChecklist(p), '',
    '👉 Buka Panel → Admin → Nodes dan pastikan ikon heartbeat hijau (status ini hanya bisa dipastikan dari Panel).',
    '🔐 Disarankan: hapus token yang tadi dipakai (Panel → Admin → Application API) dan ganti/hapus SSH key/password sementara.',
  ];
  if (ctx.warnings.length) lines.push('', '⚠️ <b>Catatan:</b>', ...ctx.warnings.map(w => `• ${h(w)}`));
  if (ctx.backups.length) lines.push('', '🗂 Backup file lama:', ...ctx.backups.map(b => `• <code>${h(b)}</code>`));
  return lines.join('\n');
}

module.exports = { TITLE, evaluate, preflight, install, buildSteps, patchWingsConfig, successHtml, panelChecklist, probeScript, expectedDaemonPort, isProxy, sshOf, connectWithRetry };
