'use strict';

// server_diagnostics: pemeriksaan Wings/Docker/Nginx/SSL/DNS/Port/Firewall/Panel/SFTP/Node dengan solusi.
const cfg = require('./config');
const { shq, scrub, trimTail, kvParse } = require('./shell');
const yaml = require('./yamlPatch');
const net = require('./netProbe');
const v = require('./validators');
const dockerMgr = require('./dockerManager');
const nginxMgr = require('./nginxManager');
const sslMgr = require('./sslManager');
const fw = require('./firewallChecker');

function classifyWingsLog(text) {
  const t = String(text || '');
  if (/address already in use/i.test(t)) return { cause: 'Port API Wings bentrok dengan proses lain (mis. Nginx di 443).', fix: 'Set api.port Wings ke port internal (mis. 8080) di /etc/pterodactyl/config.yml, lalu restart Wings. Untuk reverse proxy, aktifkan ignore_panel_config_updates agar Panel tidak menimpa.' };
  if (/open .*(fullchain|privkey)|no such file.*letsencrypt|failed to configure HTTPS|tls: failed to find/i.test(t)) return { cause: 'File sertifikat SSL untuk Wings tidak ditemukan/tidak valid.', fix: 'Jalankan SSL Manager → Fix SSL, atau set api.ssl.enabled=false bila memakai reverse proxy HTTP.' };
  if (/401|403|unauthorized|forbidden|invalid token|token_id/i.test(t)) return { cause: 'Panel menolak kredensial node (token salah/dicabut).', fix: 'Generate ulang Configuration Token di Panel (Admin → Nodes → Configuration) lalu jalankan Install Wings ulang.' };
  if (/no such host|connection refused|i\/o timeout|x509|certificate/i.test(t)) return { cause: 'Wings tidak bisa menghubungi Panel (jaringan/DNS/SSL Panel).', fix: 'Pastikan Panel URL bisa diakses dari VPS (curl -I URL-Panel) dan sertifikat Panel valid.' };
  if (/yaml|unmarshal|invalid configuration|error while reading config/i.test(t)) return { cause: 'File config.yml tidak valid.', fix: 'Pulihkan dari backup /etc/pterodactyl/config.yml.uc-bak-* atau jalankan wings configure ulang.' };
  if (/docker|cannot connect to the docker daemon/i.test(t)) return { cause: 'Wings tidak bisa terhubung ke Docker.', fix: 'Pastikan Docker aktif: systemctl status docker.' };
  return null;
}

async function readWingsConfig(remote) {
  if (!(await remote.exists(cfg.WINGS_CONFIG))) return { exists: false };
  const t = await remote.readFile(cfg.WINGS_CONFIG);
  const cert = yaml.getScalar(t, ['api', 'ssl', 'cert']) || '';
  const m = cert.match(/\/live\/([^/]+)\//);
  return {
    exists: true,
    apiHost: yaml.getScalar(t, ['api', 'host']) || '0.0.0.0',
    apiPort: parseInt(yaml.getScalar(t, ['api', 'port']) || '8080', 10),
    sslEnabled: yaml.getScalar(t, ['api', 'ssl', 'enabled']) === 'true',
    cert, domain: m ? m[1] : null,
    sftpPort: parseInt(yaml.getScalar(t, ['system', 'sftp', 'bind_port']) || '2022', 10),
    panelUrl: yaml.getScalar(t, ['remote']) || '',
    ignoreUpdates: yaml.getScalar(t, ['ignore_panel_config_updates']) === 'true',
  };
}

// Deteksi domain node: target → cert path di config → server_name vhost bot.
async function detectDomain(remote, target, wcfg) {
  if (target.domain) return target.domain;
  if (wcfg && wcfg.domain) return wcfg.domain;
  const r = await remote.run("grep -h -m1 -E '^\\s*server_name' /etc/nginx/sites-enabled/uc-wings-*.conf /etc/nginx/conf.d/uc-wings-*.conf 2>/dev/null | head -1 | awk '{print $2}' | tr -d ';'");
  const d = r.stdout.trim();
  return v.validateDomain(d).ok ? d : null;
}

// Mode proxy terdeteksi bila API Wings tidak di 443 dan ada vhost Nginx milik bot.
async function detectMode(remote, wcfg, domain) {
  if (!wcfg.exists) return null;
  const hasProxy = domain ? await remote.run(`ls /etc/nginx/sites-enabled/uc-wings-*.conf /etc/nginx/conf.d/uc-wings-*.conf 2>/dev/null | head -1`) : { stdout: '' };
  if (hasProxy.stdout.trim()) return wcfg.sslEnabled ? 'proxytls' : 'proxy';
  return 'direct';
}

const res = (id, title, level, detail = '', fix = '') => ({ id, title, level, detail, fix });

async function checkWings(remote) {
  const r = await remote.run([
    'echo "bin=$([ -x /usr/local/bin/wings ] && echo yes || echo no)"',
    'echo "active=$(systemctl is-active wings 2>/dev/null || true)"',
    'echo "enabled=$(systemctl is-enabled wings 2>/dev/null || true)"',
    'echo "ver=$(timeout 8 /usr/local/bin/wings version 2>/dev/null | head -1)"',
  ].join('; '));
  const kv = kvParse(r.stdout);
  if (kv.bin !== 'yes') return res('wings', 'Wings', 'fail', 'Binary Wings tidak ditemukan.', 'Jalankan Install Pterodactyl Wings.');
  if (kv.active !== 'active') {
    const lg = await remote.run('journalctl -u wings -n 40 --no-pager 2>/dev/null');
    const c = classifyWingsLog(lg.stdout);
    return res('wings', 'Wings', 'fail', `Service ${kv.active || 'tidak aktif'}${c ? ` — ${c.cause}` : ''}`, c ? c.fix : 'Lihat: journalctl -u wings -n 50. Coba tombol Restart Wings.');
  }
  const lg = await remote.run("journalctl -u wings --since '-10min' --no-pager 2>/dev/null | grep -iE 'level=(error|fatal)|panic' | tail -3");
  const errs = scrub(trimTail(lg.stdout, 300));
  const c = errs ? classifyWingsLog(errs) : null;
  if (errs) return res('wings', 'Wings', 'warn', `Aktif${kv.enabled === 'enabled' ? '' : ' (belum enabled saat boot)'}, tetapi ada error 10 menit terakhir${c ? `: ${c.cause}` : ''}`, c ? c.fix : 'Periksa journalctl -u wings.');
  return res('wings', 'Wings', 'ok', `Aktif${kv.ver ? ` — ${kv.ver}` : ''}${kv.enabled === 'enabled' ? '' : ' (belum enabled saat boot: systemctl enable wings)'}`);
}

async function checkDocker(remote) {
  const s = await dockerMgr.status(remote);
  if (!s.installed) return res('docker', 'Docker', 'fail', 'Docker belum terpasang.', 'Jalankan Install Pterodactyl Wings (Docker dipasang otomatis).');
  if (s.snap) return res('docker', 'Docker', 'fail', 'Docker snap terdeteksi.', 'Hapus Docker snap dan pasang Docker resmi.');
  if (!s.active || !s.infoOk) return res('docker', 'Docker', 'fail', `Service tidak sehat (active=${s.active}, info=${s.infoOk ? 'ok' : 'gagal'}).`, 'systemctl restart docker; lihat journalctl -u docker -n 50.');
  return res('docker', 'Docker', 'ok', `Berjalan, ${s.running} container aktif${s.ptNetwork ? ', network pterodactyl ada' : ''}`);
}

async function checkNginx(remote, domain) {
  const s = await nginxMgr.status(remote, domain);
  if (!s.installed) return res('nginx', 'Nginx', 'warn', 'Nginx tidak terpasang (normal untuk mode Direct).', '');
  if (!s.active) return res('nginx', 'Nginx', 'fail', 'Nginx tidak aktif.', 'systemctl start nginx; jika gagal, jalankan nginx -t.');
  if (!s.test.ok) return res('nginx', 'Nginx', 'fail', `Konfigurasi tidak valid: ${s.test.output.split('\n')[0]}`, 'Perbaiki file yang disebut lalu nginx -t.');
  return res('nginx', 'Nginx', 'ok', `Aktif, konfigurasi valid${s.conf ? ', vhost Wings ada' : ''}`);
}

async function checkSsl(remote, domain, ip, port) {
  if (!domain) return res('ssl', 'SSL', 'warn', 'Domain node tidak diketahui.', 'Isi domain saat memilih VPS.');
  const c = await sslMgr.check(remote, { domain, ip, port });
  const worst = c.problems.find(p => p.level === 'fail') || c.problems.find(p => p.level === 'warn');
  if (worst) return res('ssl', 'SSL', worst.level, worst.text, worst.fix);
  return res('ssl', 'SSL', 'ok', `Valid, sisa ${c.local.days ?? '?'} hari (${c.local.issuer.replace(/.*O\s*=\s*/, '').slice(0, 30)})`);
}

async function checkDns(remote, domain, ip) {
  if (!domain) return res('dns', 'DNS', 'warn', 'Domain node tidak diketahui.');
  const d = await net.resolveDomain(domain);
  if (!d.a.length && !d.aaaa.length) return res('dns', 'DNS', 'fail', `${domain} belum punya record A/AAAA.`, 'Buat A record ke IP VPS.');
  if (d.a.some(v.isCloudflareIp)) return res('dns', 'DNS', 'fail', 'Domain tampak diproxy Cloudflare (awan oranye).', 'Ubah ke "DNS only" (awan abu-abu) — SFTP dan validasi SSL butuh IP asli.');
  if (v.validateIp(ip).family === 4 && !d.a.includes(ip)) return res('dns', 'DNS', 'fail', `A record ${d.a.join(', ') || '-'} ≠ IP VPS ${ip}.`, 'Arahkan A record ke IP VPS dan tunggu propagasi.');
  if (d.aaaa.length) {
    const l = await remote.run("ip -6 -o addr show scope global 2>/dev/null | awk '{print $4}' | cut -d/ -f1");
    const mine = l.stdout.split('\n').map(x => x.trim().toLowerCase());
    if (!d.aaaa.some(x => mine.includes(x.toLowerCase()))) return res('dns', 'DNS', 'fail', `AAAA ${d.aaaa.join(', ')} bukan milik VPS ini.`, 'Hapus AAAA atau arahkan ke IPv6 VPS — Let\'s Encrypt memakai IPv6 lebih dulu.');
  }
  return res('dns', 'DNS', 'ok', `${domain} → ${d.a.join(', ') || d.aaaa.join(', ')}`);
}

async function checkPort(remote, ip, wcfg, mode) {
  const plan = fw.portPlan({ apiPort: wcfg.apiPort, sftpPort: wcfg.sftpPort, mode }).filter(p => p.port !== 3306);
  const local = await fw.collect(remote);
  const bad = [];
  const lines = [];
  for (const p of plan) {
    const binds = local.listen[p.port] || [];
    const ext = await net.probePort(ip, p.port, 4000);
    const j = fw.judge({ port: p.port, expect: p.expect, listening: binds.length > 0, localOnly: fw.isLocalOnly(binds), external: ext });
    lines.push(`${p.port}:${binds.length ? 'listen' : 'tidak listen'}/${ext}`);
    if (j.level !== 'ok') bad.push(`${p.port} ${p.label}: ${j.text}`);
  }
  if (bad.length) return res('port', 'Port', bad.some(b => /DIBLOKIR|TERBUKA/.test(b)) ? 'fail' : 'warn', bad.join('; '), 'Jalankan Firewall Checker untuk detail dan solusi.');
  return res('port', 'Port', 'ok', lines.join(' · '));
}

async function checkFirewall(remote, ip, wcfg, mode) {
  const rep = await fw.check(remote, { ip, apiPort: wcfg.apiPort, sftpPort: wcfg.sftpPort, mode });
  const bad = rep.rows.filter(r => r.verdict.level === 'fail');
  if (bad.length) return { ...res('firewall', 'Firewall', 'fail', bad.map(r => `${r.port}: ${r.verdict.text}`).join('; '), 'Buka port di Firewall UpCloud (panel UpCloud) dan UFW bila aktif.'), report: rep };
  const warn = rep.rows.filter(r => r.verdict.level === 'warn');
  if (warn.length) return { ...res('firewall', 'Firewall', 'warn', warn.map(r => `${r.port}: ${r.verdict.text}`).join('; '), ''), report: rep };
  return { ...res('firewall', 'Firewall', 'ok', 'Semua port sesuai harapan (diverifikasi dari host bot)'), report: rep };
}

async function checkPanel(remote, wcfg, target) {
  const url = wcfg.panelUrl || target.panelUrl;
  if (!url) return res('panel', 'Koneksi Panel', 'warn', 'URL Panel tidak diketahui (config Wings belum ada).');
  const r = await remote.run(`curl -sS -m 12 -o /dev/null -w '%{http_code}|%{time_total}' ${shq(url + '/')} 2>&1`, { timeoutMs: 30000 });
  const out = r.stdout.trim();
  const m = out.match(/(\d{3})\|([\d.]+)$/);
  if (!m || m[1] === '000') {
    const ssl = /certificate|SSL/i.test(out);
    return res('panel', 'Koneksi Panel', 'fail', ssl ? `Sertifikat Panel ditolak VPS: ${scrub(trimTail(out, 160))}` : `VPS tidak bisa menjangkau ${url}`, ssl ? 'Perbaiki SSL Panel (sertifikat valid & rantai lengkap).' : 'Periksa DNS/firewall dari VPS ke Panel; Wings harus bisa menghubungi Panel.');
  }
  return res('panel', 'Koneksi Panel', parseInt(m[1], 10) < 500 ? 'ok' : 'warn', `${url} → HTTP ${m[1]} (${Math.round(parseFloat(m[2]) * 1000)} ms)`, parseInt(m[1], 10) < 500 ? '' : 'Panel membalas error server; cek Panel.');
}

async function checkSftp(remote, ip, wcfg) {
  const port = wcfg.sftpPort || 2022;
  const l = await remote.run(`ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq '[:.]${port}$' && echo yes || echo no`);
  if (l.stdout.trim() !== 'yes') return res('sftp', 'SFTP', 'fail', `Tidak ada layanan mendengar di port ${port}.`, 'Pastikan Wings berjalan; cek system.sftp.bind_port di config.yml.');
  const banner = await net.readBanner(ip, port, 5000);
  if (banner && /^SSH-/.test(banner)) return res('sftp', 'SFTP', 'ok', `Port ${port} terjangkau dari internet (${banner.slice(0, 30)})`);
  return res('sftp', 'SFTP', 'fail', `Port ${port} berjalan di VPS tetapi tidak terjangkau dari host bot.`, 'Buka TCP ' + port + ' di Firewall UpCloud (dan UFW).');
}

async function checkNodeStatus(remote, ip, domain, wcfg, mode) {
  if (!wcfg.exists) return res('node', 'Node Status', 'fail', 'config.yml Wings belum ada.', 'Jalankan Install Pterodactyl Wings.');
  const scheme = wcfg.sslEnabled ? 'https' : 'http';
  const l = await remote.run(`curl -sk -m 10 -o /dev/null -w '%{http_code}' ${scheme}://127.0.0.1:${wcfg.apiPort}/api/system 2>/dev/null`);
  const local = parseInt(l.stdout.trim().slice(-3), 10) || 0;
  if (!local || local >= 500) return res('node', 'Node Status', 'fail', `API Wings lokal tidak merespons (HTTP ${local || '000'}).`, 'Cek Wings: journalctl -u wings -n 50.');
  const proxyMode = mode === 'proxy' || mode === 'proxytls';
  if (domain) {
    const port = proxyMode ? 443 : wcfg.apiPort;
    const pub = await net.httpsStatus(domain, port, '/api/system', 8000, ip);
    if (!pub.ok) return res('node', 'Node Status', 'fail', `API Wings hidup lokal, tetapi publik https://${domain}:${port} gagal (${pub.error}).`, 'Periksa SSL, Nginx, dan firewall port tersebut.');
    if (pub.status >= 500) return res('node', 'Node Status', 'warn', `API publik membalas HTTP ${pub.status}.`, 'Cek log Wings/Nginx.');
  }
  return res('node', 'Node Status', 'ok', 'API Wings hidup lokal & publik. Heartbeat (ikon hijau) tetap perlu dicek di Panel → Nodes.');
}

const ALL = ['wings', 'docker', 'nginx', 'ssl', 'dns', 'port', 'firewall', 'panel', 'sftp', 'node'];

async function runDiagnostics(remote, target, ids = ALL) {
  const wcfg = await readWingsConfig(remote);
  const domain = await detectDomain(remote, target, wcfg);
  const mode = target.mode || await detectMode(remote, wcfg, domain);
  const ip = target.ip;
  const sslPort = (mode === 'proxy' || mode === 'proxytls') ? 443 : (wcfg.apiPort || 443);
  const need = new Set(ids);
  const out = [];
  const safe = async (id, fn) => {
    if (!need.has(id)) return;
    try { out.push(await fn()); } catch (e) { out.push(res(id, id, 'warn', `Pemeriksaan gagal dijalankan: ${scrub(String(e.message)).slice(0, 160)}`)); }
  };
  const nowcfg = wcfg.exists ? wcfg : { apiPort: 8080, sftpPort: 2022, sslEnabled: false, panelUrl: '' };
  await safe('wings', () => checkWings(remote));
  await safe('docker', () => checkDocker(remote));
  await safe('nginx', () => checkNginx(remote, domain));
  await safe('ssl', () => checkSsl(remote, domain, ip, sslPort));
  await safe('dns', () => checkDns(remote, domain, ip));
  await safe('port', () => checkPort(remote, ip, nowcfg, mode));
  await safe('firewall', () => checkFirewall(remote, ip, nowcfg, mode));
  await safe('panel', () => checkPanel(remote, nowcfg, target));
  await safe('sftp', () => checkSftp(remote, ip, nowcfg));
  await safe('node', () => checkNodeStatus(remote, ip, domain, nowcfg, mode));
  return { results: out, domain, mode, wcfg };
}

const ICON = { ok: '✅', warn: '⚠️', fail: '❌' };
function formatResults(title, results, h) {
  const lines = [`<b>${h(title)}</b>`, ''];
  for (const r of results) {
    lines.push(`${ICON[r.level]} <b>${h(r.title)}</b> — ${h(r.detail)}`);
    if (r.fix && r.level !== 'ok') lines.push(`    💡 <i>${h(r.fix)}</i>`);
  }
  const f = results.filter(r => r.level === 'fail').length;
  const w = results.filter(r => r.level === 'warn').length;
  lines.push('', f ? `❌ ${f} masalah serius, ${w} peringatan.` : (w ? `⚠️ Tidak ada kegagalan, ${w} peringatan.` : '✅ Semua pemeriksaan lolos.'));
  return lines.join('\n');
}

async function serverStatus(remote) {
  const r = await remote.run([
    'echo "host=$(hostname)"',
    'echo "os=$(. /etc/os-release; echo $PRETTY_NAME)"',
    'echo "up=$(uptime -p 2>/dev/null)"',
    'echo "load=$(cut -d" " -f1-3 /proc/loadavg)"',
    'echo "cpu=$(nproc)"',
    'echo "mem=$(free -m | awk \'/Mem:/ {print $3"/"$2" MB"}\')"',
    'echo "disk=$(df -h / | awk \'NR==2 {print $3"/"$2" ("$5")"}\')"',
    'echo "docker=$(systemctl is-active docker 2>/dev/null)"',
    'echo "wings=$(systemctl is-active wings 2>/dev/null)"',
    'echo "nginx=$(systemctl is-active nginx 2>/dev/null)"',
    'echo "containers=$(docker ps -q 2>/dev/null | wc -l)"',
  ].join('; '), { timeoutMs: 60000 });
  return kvParse(r.stdout);
}

function formatStatus(kv, h) {
  const dot = (s) => (s === 'active' ? '🟢' : '🔴');
  return [
    '<b>📊 SERVER STATUS</b>', '',
    `🖥 ${h(kv.host || '-')} · ${h(kv.os || '-')}`,
    `⏱ ${h(kv.up || '-')}`,
    `⚙️ CPU ${h(kv.cpu || '-')} core · load ${h(kv.load || '-')}`,
    `🧠 RAM ${h(kv.mem || '-')}`,
    `💾 Disk ${h(kv.disk || '-')}`, '',
    `${dot(kv.docker)} Docker: ${h(kv.docker || '-')} (${h(kv.containers || '0')} container)`,
    `${dot(kv.wings)} Wings: ${h(kv.wings || '-')}`,
    `${dot(kv.nginx)} Nginx: ${h(kv.nginx || '-')}`,
  ].join('\n');
}

async function restartWings(remote) {
  const r = await remote.run('systemctl restart wings 2>&1', { timeoutMs: 120000 });
  if (r.code !== 0) return { ok: false, detail: scrub(trimTail(r.stdout + r.stderr, 400)) };
  const w = await remote.run('for i in $(seq 1 20); do systemctl is-active --quiet wings && echo UP && exit 0; sleep 2; done; echo DOWN; exit 1', { timeoutMs: 60000 });
  if (w.code !== 0) {
    const lg = await remote.run('journalctl -u wings -n 30 --no-pager 2>/dev/null');
    const c = classifyWingsLog(lg.stdout);
    return { ok: false, detail: c ? `${c.cause} ${c.fix}` : 'Wings tidak aktif setelah restart.' };
  }
  return { ok: true };
}

module.exports = {
  ALL, classifyWingsLog, readWingsConfig, detectDomain, detectMode, runDiagnostics, formatResults,
  serverStatus, formatStatus, restartWings, checkWings, checkDocker, checkNginx, checkSsl,
};
