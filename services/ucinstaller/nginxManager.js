'use strict';

// nginx_manager: tulis vhost, validasi dengan `nginx -t`, rollback otomatis bila gagal, reload (bukan restart).
const { shq, scrub, trimTail } = require('./shell');
const { StepError } = require('./errors');
const tpl = require('./templates');
const cfg = require('./config');

async function layout(remote) {
  const r = await remote.run('[ -d /etc/nginx/sites-enabled ] && echo sites || echo confd');
  return r.stdout.trim() === 'sites';
}

async function test(remote) {
  const r = await remote.run('nginx -t 2>&1');
  return { ok: r.code === 0, output: scrub(trimTail(r.stdout + r.stderr, 700)) };
}

async function ensureRunning(remote) {
  const r = await remote.run('systemctl enable nginx >/dev/null 2>&1; systemctl is-active --quiet nginx && echo active || systemctl start nginx', { timeoutMs: 60000 });
  if (r.code !== 0) {
    throw new StepError('Nginx tidak dapat dijalankan.', {
      detail: scrub(trimTail(r.stderr || r.stdout, 400)),
      fix: 'Kemungkinan port 80/443 dipakai proses lain (Apache?). Cek: ss -ltnp | grep -E ":(80|443) ".',
    });
  }
}

// Menulis vhost dengan aman. Mengembalikan { backup }.
async function applySite(remote, fileName, content) {
  const sitesLayout = await layout(remote);
  const avail = sitesLayout ? `/etc/nginx/sites-available/${fileName}` : `/etc/nginx/conf.d/${fileName}`;
  const enabled = sitesLayout ? `/etc/nginx/sites-enabled/${fileName}` : null;

  const backup = await remote.backup(avail);
  await remote.writeFile(avail, content, '0644');
  if (enabled) await remote.run(`ln -sfn ${shq(avail)} ${shq(enabled)}`);

  const t = await test(remote);
  if (!t.ok) {
    if (backup) await remote.run(`cp -a ${shq(backup)} ${shq(avail)}`);
    else await remote.run(`rm -f ${shq(avail)} ${enabled ? shq(enabled) : ''}`);
    throw new StepError('Konfigurasi Nginx tidak valid (nginx -t gagal) — perubahan dibatalkan.', {
      detail: t.output,
      fix: 'Konfigurasi lama dikembalikan. Periksa konflik server_name/port dengan site lain di /etc/nginx.',
    });
  }
  const rl = await remote.run('systemctl reload nginx 2>&1 || systemctl restart nginx 2>&1', { timeoutMs: 60000 });
  if (rl.code !== 0) {
    throw new StepError('Nginx gagal di-reload.', { detail: scrub(trimTail(rl.stdout + rl.stderr, 400)), fix: 'Cek: systemctl status nginx' });
  }
  return { backup, path: avail };
}

async function hasIPv6(remote) {
  return (await remote.run('[ -f /proc/net/if_inet6 ] && [ "$(cat /proc/sys/net/ipv6/conf/all/disable_ipv6 2>/dev/null || echo 1)" = 0 ] && echo yes || echo no')).stdout.trim() === 'yes';
}

async function ensureWebroot(remote) {
  await remote.run(`mkdir -p ${shq(cfg.ACME_WEBROOT)} && chmod 755 ${shq(cfg.ACME_WEBROOT)}`);
}

async function applyWingsAcme(remote, domain) {
  await ensureWebroot(remote);
  return applySite(remote, tpl.nginxWingsFileName(domain), tpl.nginxWingsAcmeConf({ domain, ipv6: await hasIPv6(remote) }));
}

async function applyWingsProxy(remote, { domain, internalPort, upstreamTls }) {
  await ensureWebroot(remote);
  return applySite(remote, tpl.nginxWingsFileName(domain), tpl.nginxWingsProxyConf({ domain, internalPort, upstreamTls, ipv6: await hasIPv6(remote) }));
}

async function status(remote, domain) {
  const r = await remote.run([
    'echo "bin=$(command -v nginx || true)"',
    'echo "active=$(systemctl is-active nginx 2>/dev/null || true)"',
    `echo "conf=$(ls /etc/nginx/sites-enabled/${tpl.nginxWingsFileName(domain || 'x.invalid')} /etc/nginx/conf.d/${tpl.nginxWingsFileName(domain || 'x.invalid')} 2>/dev/null | head -1)"`,
    'echo "listen=$(ss -ltnH 2>/dev/null | awk \'{print $4}\' | tr \'\\n\' \' \')"',
  ].join('; '));
  const kv = require('./shell').kvParse(r.stdout);
  const t = kv.bin ? await test(remote) : { ok: false, output: 'nginx belum terpasang' };
  return { installed: Boolean(kv.bin), active: kv.active === 'active', conf: kv.conf || '', listen: kv.listen || '', test: t };
}

module.exports = { test, ensureRunning, applySite, applyWingsAcme, applyWingsProxy, status, hasIPv6, ensureWebroot, layout };
