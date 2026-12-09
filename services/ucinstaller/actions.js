'use strict';

// Aksi satu-kali pada VPS yang sudah ada: Diagnostics, SSL Manager, Reverse Proxy Manager,
// Firewall Checker, Server Status, Restart Wings. Mengembalikan HTML siap kirim.
const cfg = require('./config');
const { h } = require('./report');
const { scrub, trimTail } = require('./shell');
const diag = require('./serverDiagnostics');
const fw = require('./firewallChecker');
const sslMgr = require('./sslManager');
const nginxMgr = require('./nginxManager');
const net = require('./netProbe');
const yaml = require('./yamlPatch');
const tpl = require('./templates');
const { StepError } = require('./errors');

const DIAG_IDS = new Set(diag.ALL);

async function ctxOf(remote, target) {
  const wcfg = await diag.readWingsConfig(remote);
  const domain = await diag.detectDomain(remote, target, wcfg);
  const mode = target.mode || await diag.detectMode(remote, wcfg, domain);
  return { wcfg, domain, mode };
}

function needDomain() {
  return { html: '⚠️ Domain node tidak diketahui. Jalankan lagi lewat <b>VPS baru</b> dan isi domain pada langkah terakhir (jangan dilewati).' };
}

async function sslAction(arg, remote, target) {
  const { wcfg, domain, mode } = await ctxOf(remote, target);
  if (!domain) return needDomain();
  const proxy = mode === 'proxy' || mode === 'proxytls';
  const nginxUp = (await remote.run('systemctl is-active --quiet nginx && echo yes || echo no')).stdout.trim() === 'yes';
  const challenge = (proxy || nginxUp) ? 'webroot' : 'standalone';

  if (arg === 'install') {
    if (challenge === 'webroot') {
      const hasConf = await remote.run(`ls /etc/nginx/sites-enabled/${tpl.nginxWingsFileName(domain)} /etc/nginx/conf.d/${tpl.nginxWingsFileName(domain)} 2>/dev/null | head -1`);
      if (!hasConf.stdout.trim()) { await nginxMgr.ensureRunning(remote); await nginxMgr.applyWingsAcme(remote, domain); }
    }
    const r = await sslMgr.ensureCert(remote, { domain, email: target.email || null, challenge });
    await sslMgr.installDeployHook(remote, domain);
    return { html: `🔐 <b>Install SSL</b>\n\n✅ ${h(r.note)}\nDomain: <code>${h(domain)}</code> · metode: ${challenge}\nDeploy hook renew terpasang (reload Nginx + restart Wings otomatis saat perpanjangan).` };
  }
  if (arg === 'renew') {
    const r = await sslMgr.renew(remote, domain);
    if (!r.ok) return { html: `❌ <b>Renew SSL gagal</b>\nPenyebab: ${h(r.cause)}\n💡 ${h(r.fix)}\n<pre>${h(r.output)}</pre>` };
    const notDue = /not yet due|No renewals were attempted/i.test(r.output);
    return { html: `🔄 <b>Renew SSL</b>\n\n${notDue ? 'ℹ️ Sertifikat belum waktunya diperpanjang (certbot memperpanjang otomatis saat ≤30 hari).' : '✅ Sertifikat diperpanjang.'}${r.restarted ? '\nNginx di-reload dan Wings di-restart.' : ''}\n<pre>${h(r.output.slice(-500))}</pre>` };
  }
  if (arg === 'dry') {
    const r = await sslMgr.renew(remote, domain, { dryRun: true });
    return { html: r.ok ? `✅ <b>Simulasi renew berhasil</b> — perpanjangan otomatis akan bekerja.` : `❌ <b>Simulasi renew gagal</b>\nPenyebab: ${h(r.cause)}\n💡 ${h(r.fix)}\n<pre>${h(r.output)}</pre>` };
  }
  if (arg === 'check' || arg === 'exp') {
    const port = proxy ? 443 : (wcfg.apiPort || 443);
    const c = await sslMgr.check(remote, { domain, ip: target.ip, port });
    if (arg === 'exp') {
      const d = c.local.days;
      const lvl = d === null ? '❓' : (d <= 0 ? '❌' : (d <= 14 ? '⚠️' : '✅'));
      return { html: `📅 <b>Masa berlaku SSL</b>\n\n${lvl} <code>${h(domain)}</code>: ${d === null ? 'tidak diketahui' : `${d} hari lagi`}${c.local.notAfter ? ` (sampai ${h(c.local.notAfter)})` : ''}\nPerpanjangan otomatis: <b>${c.local.timerActive ? 'aktif' : 'TIDAK aktif'}</b>` };
    }
    const lines = ['🔎 <b>Check SSL</b>', '', `Domain: <code>${h(domain)}</code>`,
      `Di VPS: ${c.local.exists ? `ada, sisa ${c.local.days ?? '?'} hari, penerbit ${h(c.local.issuer.replace(/.*O\s*=\s*/, '').slice(0, 30))}` : '<b>belum ada</b>'}`,
      `Disajikan ke internet (${proxy ? 443 : wcfg.apiPort || 443}): ${c.served.ok ? (c.served.authorized ? `✅ valid, sisa ${c.served.daysLeft} hari` : `❌ tidak dipercaya (${h(c.served.authError)})`) : `⚠️ tidak bisa handshake (${h(c.served.error)})`}`, ''];
    if (!c.problems.length) lines.push('✅ Tidak ada masalah.');
    for (const p of c.problems) lines.push(`${p.level === 'fail' ? '❌' : '⚠️'} ${h(p.text)}\n    💡 ${h(p.fix)}`);
    return { html: lines.join('\n') };
  }
  if (arg === 'fix') {
    const acts = await sslMgr.fix(remote, { domain, email: target.email || null, challenge });
    return { html: `🛠 <b>Fix SSL</b>\n\n${acts.map(a => `✅ ${h(a)}`).join('\n')}\n\nJalankan <b>Check SSL</b> untuk memverifikasi.` };
  }
  if (arg === 'status') {
    const out = await sslMgr.status(remote);
    return { html: `📋 <b>SSL Status</b>\n<pre>${h(out)}</pre>` };
  }
  return { html: '⚠️ Aksi SSL tidak dikenal.' };
}

async function proxyAction(arg, remote, target) {
  const { wcfg, domain, mode } = await ctxOf(remote, target);
  if (arg === 'test' || arg === 'reload') {
    const t = await nginxMgr.test(remote);
    if (!t.ok) return { html: `❌ <b>nginx -t gagal</b>\n<pre>${h(t.output)}</pre>\n💡 Perbaiki konfigurasi sebelum reload — Nginx lama tetap berjalan.` };
    if (arg === 'test') return { html: `✅ <b>nginx -t lolos</b>\n<pre>${h(t.output)}</pre>` };
    const r = await remote.run('systemctl reload nginx 2>&1', { timeoutMs: 60000 });
    return { html: r.code === 0 ? '✅ <b>Nginx di-reload</b> (tanpa memutus koneksi).' : `❌ Reload gagal\n<pre>${h(scrub(trimTail(r.stdout + r.stderr, 400)))}</pre>` };
  }
  if (arg === 'status') {
    const s = await nginxMgr.status(remote, domain);
    const lines = ['🌐 <b>Reverse Proxy Status</b>', '',
      `Mode: <b>${h(mode || 'tidak diketahui')}</b>${wcfg.exists ? ` · api.port ${wcfg.apiPort} · SSL internal ${wcfg.sslEnabled ? 'ya' : 'tidak'}` : ''}`,
      `Nginx: <b>${s.installed ? (s.active ? 'aktif' : 'TIDAK aktif') : 'belum terpasang'}</b> · vhost Wings: <b>${s.conf ? 'ada' : 'tidak ada'}</b>`,
      `nginx -t: ${s.test.ok ? '✅ lolos' : `❌ ${h(s.test.output.split('\n')[0])}`}`];
    if (domain && (mode === 'proxy' || mode === 'proxytls')) {
      const pub = await net.httpsStatus(domain, 443, '/api/system', 8000, target.ip);
      lines.push(`Publik https://${h(domain)}: ${pub.ok ? `✅ HTTP ${pub.status}` : `❌ ${h(pub.error)}`}`);
    }
    if (mode === 'direct') lines.push('ℹ️ Mode Direct: tidak memakai reverse proxy (bot tidak akan memaksakannya).');
    return { html: lines.join('\n') };
  }
  if (arg === 'apply') {
    if (!wcfg.exists) return { html: '⚠️ config.yml Wings belum ada — jalankan Install Pterodactyl Wings dulu.' };
    if (!domain) return needDomain();
    if (mode === 'direct') return { html: 'ℹ️ Wings terdeteksi memakai <b>Direct Connection</b>. Bot tidak memaksakan reverse proxy pada mode ini. Untuk beralih, jalankan Install Wings dan pilih Reverse Proxy.' };
    if (wcfg.apiPort === 443 || wcfg.apiPort === 80) {
      return { html: `❌ api.port Wings = ${wcfg.apiPort} bentrok dengan Nginx.\n💡 Ubah api.port ke port internal (mis. 8080) di <code>${cfg.WINGS_CONFIG}</code> (atau jalankan Install Wings ulang), lalu restart Wings.` };
    }
    const c = await sslMgr.info(remote, domain);
    if (!c.exists) return { html: `❌ Sertifikat untuk ${h(domain)} belum ada.\n💡 Jalankan SSL Manager → Install SSL dulu.` };
    const r = await nginxMgr.applyWingsProxy(remote, { domain, internalPort: wcfg.apiPort, upstreamTls: wcfg.sslEnabled });
    return { html: `✅ <b>Reverse proxy diterapkan</b>\n\n<code>${h(domain)}:443</code> → <code>${wcfg.sslEnabled ? 'https' : 'http'}://127.0.0.1:${wcfg.apiPort}</code>\nWebSocket, buffering off, timeout panjang. <code>nginx -t</code> lolos.${r.backup ? `\n🗂 Backup: <code>${h(r.backup)}</code>` : ''}` };
  }
  return { html: '⚠️ Aksi proxy tidak dikenal.' };
}

// Mengembalikan { html, rows? }
async function perform(action, remote, target, opts = {}) {
  const [kind, arg] = action.split(':');
  if (kind === 'd') {
    const ids = arg === 'all' ? diag.ALL : (DIAG_IDS.has(arg) ? [arg] : []);
    if (!ids.length) return { html: '⚠️ Pemeriksaan tidak dikenal.' };
    const out = await diag.runDiagnostics(remote, target, ids);
    let html = diag.formatResults('🔍 SERVER DIAGNOSTICS', out.results, h);
    const fwr = out.results.find(r => r.id === 'firewall' && r.report);
    if (fwr && arg === 'firewall') html = fw.formatReport(fwr.report, h);
    return { html, domain: out.domain };
  }
  if (kind === 'ss') return { html: diag.formatStatus(await diag.serverStatus(remote), h) };
  if (kind === 'fw') {
    const { wcfg, mode } = await ctxOf(remote, target);
    const nowcfg = wcfg.exists ? wcfg : { apiPort: 8080, sftpPort: 2022 };
    const rep = await fw.check(remote, { ip: target.ip, apiPort: nowcfg.apiPort, sftpPort: nowcfg.sftpPort, mode, upcloudUuid: opts.upcloudUuid });
    return { html: fw.formatReport(rep, h), offerUuid: !opts.upcloudUuid && fw.upcloudConfigured() };
  }
  if (kind === 's') return sslAction(arg, remote, target);
  if (kind === 'r') return proxyAction(arg, remote, target);
  if (kind === 'rw') {
    const r = await diag.restartWings(remote);
    return { html: r.ok ? '✅ <b>Wings berhasil di-restart</b> dan aktif kembali.' : `❌ <b>Restart Wings gagal</b>\n${h(r.detail)}` };
  }
  if (kind === 'ns') {
    const out = await diag.runDiagnostics(remote, target, ['wings', 'docker', 'node']);
    return { html: diag.formatResults('📊 NODE STATUS', out.results, h) };
  }
  return { html: '⚠️ Aksi tidak dikenal.' };
}

module.exports = { perform };
