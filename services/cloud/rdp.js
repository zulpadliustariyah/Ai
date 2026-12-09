'use strict';

const { randomBytes, randomUUID, createHash, timingSafeEqual } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { isIPv4 } = require('node:net');
const { Client, utils } = require('ssh2');
const { progressSender } = require('../desktopProgress');

const HOUR = 3_600_000;
const productName = c => c?.product === 'rdp' ? 'RDP LINUX' : 'VPS CLOUD';
const publicKey = key => key.public.trim().split(/\s+/).slice(0, 2).join(' ');
const digest = key => createHash('sha256').update(key).digest();

function buyerKey(value) {
  const match = typeof value === 'string' && value.length <= 2000 &&
    /^ssh-ed25519 ([A-Za-z0-9+/]+={0,2})(?:[ \t]+[^\r\n]*)?$/.exec(value.trim());
  if (!match) throw new Error('Kunci SSH: kirim satu public key yang diawali ssh-ed25519.');
  const normalized = 'ssh-ed25519 ' + match[1];
  const parsed = utils.parseKey(normalized);
  if (parsed instanceof Error || parsed.type !== 'ssh-ed25519' ||
      parsed.getPublicSSH().toString('base64') !== match[1]) throw new Error('Kunci SSH: public key Ed25519 tidak valid.');
  return normalized;
}

function makeBootstrap(key, hashPassword = password => execFileSync('openssl', ['passwd', '-6', '-stdin'], {
  input: password + '\n', encoding: 'utf8', timeout: 5000, stdio: ['pipe','pipe','ignore'],
}).trim()) {
  const customerKey = buyerKey(key);
  const health = utils.generateKeyPairSync('ed25519');
  const host = utils.generateKeyPairSync('ed25519');
  const password = randomBytes(22).toString('base64url');
  const hash = hashPassword(password);
  if (!/^\$6\$[a-zA-Z0-9./]{1,16}\$[a-zA-Z0-9./]{86}$/.test(hash)) throw new Error('RDP: hash sandi tidak tersedia.');
  const pin = digest(utils.parseKey(host.public).getPublicSSH()).toString('base64').replace(/=+$/, '');
  const parts = { BUYER_KEY: customerKey, HEALTH_PUB: publicKey(health), HOST_KEY: host.private.trimEnd() + '\n',
    HOST_PUB: publicKey(host) + '\n', PASSWORD_HASH: hash };
  const template = readFileSync(path.join(__dirname, 'rdp/bootstrap.sh'), 'utf8');
  const script = template.replace(/@@([A-Z_]+)@@/g, (_, field) => Buffer.from(parts[field]).toString('base64'));
  return { script, password, healthKey: health.private, pin };
}

function supportsDesktop(image, size) {
  return size.cpu_cores >= 2 && size.ram_mb >= 4096 && size.disk_gb >= 25 &&
    /ubuntu/i.test([image.distribution, image.name, image.id].join(' ')) &&
    /24\.04|\bnoble\b/i.test([image.version, image.name, image.id].join(' ')) &&
    (!image.arch || ['amd64','x86_64','x86-64'].includes(String(image.arch).toLowerCase()));
}

function supportsOffer(rule, image, size) {
  return rule?.rdpImage === image.id && Number.isSafeInteger(rule.rdpSurcharge) &&
    rule.rdpSurcharge >= 0 && supportsDesktop(image, size);
}
function publicIPv4(host) {
  if (!isIPv4(host)) return false;
  const [a,b,c] = host.split('.').map(Number);
  return a > 0 && a < 224 && a !== 10 && a !== 127 &&
    !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) &&
    !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && ((b === 0 && [0,2].includes(c)) || b === 168 || (b === 88 && c === 99))) &&
    !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

async function probeRdp({ ip, pin, healthKey }, sshFactory = () => new Client()) {
  if (!publicIPv4(ip)) return null;
  return new Promise(resolve => {
    const ssh = sshFactory();
    let settled = false;
    const finish = (value = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ssh.destroy();
      resolve(value);
    };
    const timer = setTimeout(finish, 14_000);
    ssh.on('error', () => finish()).on('close', () => finish()).on('ready', () => {
      ssh.exec('/usr/local/sbin/apx-rdp-health', (err, channel) => {
        if (err) { finish(); return; }
        let out = '';
        channel.on('error', () => finish());
        channel.on('data', data => {
          out += data.toString('utf8');
          if (out.length > 120) finish();
        });
        channel.on('close', status => {
          const match = /^APXID-RDP-READY ([0-9a-f]{64})\s*$/.exec(out);
          finish(status === 0 && match ? match[1] : null);
        });
      });
    });
    try {
      ssh.connect({ host: ip, port: 22, username: 'apx-health', privateKey: healthKey, readyTimeout: 8000,
        algorithms: { serverHostKey: ['ssh-ed25519'] },
        hostVerifier: key => {
          const expected = Buffer.from(pin, 'base64');
          const actual = digest(key);
          return expected.length === actual.length && timingSafeEqual(expected, actual);
        },
      });
    } catch { finish(); }
  });
}

function createRdp({ store, vault, now = Date.now, probe = probeRdp }) {
  const passwordScope = (id, tag) => `rdp-password:${id}:${tag}`;
  const probeScope = (id, tag) => `rdp-probe:${id}:${tag}`;
  function stage(id, config) {
    const data = makeBootstrap(config.rdpBuyerKey);
    const time = now();
    if (!store.run(`INSERT INTO rdp_setups(order_id,tag,host_pin,probe_envelope,password_envelope,state,next_at,expires_at)
      VALUES (?,?,?,?,?,'staged',?,?)
      ON CONFLICT(order_id,tag) DO UPDATE SET host_pin=excluded.host_pin,probe_envelope=excluded.probe_envelope,
        password_envelope=excluded.password_envelope,next_at=excluded.next_at,expires_at=excluded.expires_at
      WHERE rdp_setups.state='staged' AND rdp_setups.provider_id IS NULL`,
    id, config.tag, data.pin, vault.seal(data.healthKey, probeScope(id, config.tag)),
    vault.seal(data.password, passwordScope(id, config.tag)), time, time + 90 * 60_000)) {
      throw new Error('RDP: percobaan sudah tercatat.');
    }
    return { ...config, script: data.script };
  }
  function attach(id, tag, providerId) {
    if (!store.run(`UPDATE rdp_setups SET provider_id=?,state='checking',next_at=?,expires_at=?
      WHERE order_id=? AND tag=? AND state='staged'`, providerId, now(), now() + 90 * 60_000, id, tag)) {
      throw new Error('RDP: konfigurasi awal tidak tersedia.');
    }
    store.run(`UPDATE rdp_setups SET password_envelope=NULL,probe_envelope=NULL,state='review'
      WHERE order_id=? AND tag<>? AND provider_id IS NOT NULL`, id, tag);
  }
  function current(customer, id) {
    return store.get(`SELECT x.*,o.customer FROM rdp_setups x JOIN cloud_instances c
      ON c.order_id=x.order_id AND c.provider_id=x.provider_id
      JOIN orders o ON o.id=c.order_id WHERE o.id=? AND o.customer=? AND o.state='active'`, id, customer);
  }
  function access(customer, id) {
    const row = current(customer, id);
    return row && { state: row.state, pin: row.host_pin, certificate: row.certificate, tag: row.tag,
      password: row.state === 'ready' && row.password_envelope ? vault.open(row.password_envelope, passwordScope(id, row.tag)) : null };
  }
  function markDelivered(customer, id, tag) {
    const row = current(customer, id);
    if (row?.tag === tag) store.run('UPDATE rdp_setups SET password_envelope=NULL WHERE order_id=? AND tag=?', id, tag);
  }
  function revoke(id) {
    store.run('UPDATE rdp_setups SET password_envelope=NULL,probe_envelope=NULL WHERE order_id=?', id);
  }
  const linked = `EXISTS(SELECT 1 FROM cloud_instances c JOIN orders o ON o.id=c.order_id
    WHERE c.order_id=rdp_setups.order_id AND c.provider_id=rdp_setups.provider_id AND o.state='active')`;
  function retry(id) {
    return store.run(`UPDATE rdp_setups SET state='checking',next_at=?,expires_at=?,lease=NULL,lease_until=NULL
      WHERE order_id=? AND state='review' AND probe_envelope IS NOT NULL AND ${linked}`, now(), now() + 90 * 60_000, id) === 1;
  }
  async function poll(lookup, telegram) {
    const time = now();
    store.run(`UPDATE rdp_setups SET state='review',lease=NULL,lease_until=NULL WHERE state='checking'
      AND expires_at<=? AND (lease_until IS NULL OR lease_until<=?)`, time, time);
    const waiting = store.all(`SELECT x.*,o.customer FROM rdp_setups x JOIN orders o ON o.id=x.order_id
      JOIN cloud_instances c ON c.order_id=o.id AND x.provider_id=c.provider_id
      WHERE o.state='active' AND x.state='checking' AND x.next_at<=? AND x.expires_at>?
      AND (x.lease_until IS NULL OR x.lease_until<=?) ORDER BY x.next_at LIMIT 4`, time, time, time);
    await Promise.all(waiting.map(async x => {
      const lease = randomUUID();
      if (!store.run(`UPDATE rdp_setups SET lease=?,lease_until=? WHERE order_id=? AND tag=? AND state='checking'
        AND (lease_until IS NULL OR lease_until<=?) AND next_at<=? AND ${linked}`,
      lease, time + 45_000, x.order_id, x.tag, time, time)) return;
      let cert;
      try {
        const vm = await lookup(x.customer, x.order_id);
        if (vm.id === x.provider_id && vm.status === 'ACTIVE' && publicIPv4(vm.publicIp)) {
          cert = await probe({ ip: vm.publicIp, pin: x.host_pin, healthKey: vault.open(x.probe_envelope, probeScope(x.order_id, x.tag)) });
        }
      } catch { /* unknown guest health is never presented as ready */ }
      if (/^[0-9a-f]{64}$/.test(cert || '')) {
        store.run(`UPDATE rdp_setups SET state='ready',certificate=?,probe_envelope=NULL,
          lease=NULL,lease_until=NULL,next_at=? WHERE order_id=? AND tag=? AND lease=? AND ${linked}`,
        cert, now(), x.order_id, x.tag, lease);
      } else store.run(`UPDATE rdp_setups SET next_at=?,lease=NULL,lease_until=NULL WHERE order_id=? AND tag=? AND lease=?`,
        now() + 45_000, x.order_id, x.tag, lease);
    }));
    if (!telegram) return;
    const ready = store.all(`SELECT x.order_id,x.tag,o.customer FROM rdp_setups x JOIN orders o ON o.id=x.order_id
      JOIN cloud_instances c ON c.order_id=o.id AND c.provider_id=x.provider_id
      LEFT JOIN cloud_preferences p ON p.customer=o.customer AND p.kind='ready'
      WHERE o.state='active' AND x.state='ready' AND x.notified_at IS NULL AND x.next_at<=? AND COALESCE(p.enabled,1)=1
      AND (x.lease_until IS NULL OR x.lease_until<=?) ORDER BY x.next_at LIMIT 6`, now(), now());
    for (const x of ready) {
      const lease = randomUUID();
      if (!store.run(`UPDATE rdp_setups SET lease=?,lease_until=? WHERE order_id=? AND tag=? AND state='ready' AND notified_at IS NULL
        AND next_at<=? AND (lease_until IS NULL OR lease_until<=?) AND ${linked}`, lease, now() + 9 * 60_000, x.order_id, x.tag, now(), now())) continue;
      let notified = null;
      try {
        if (store.get("SELECT enabled FROM cloud_preferences WHERE customer=? AND kind='ready'", x.customer)?.enabled !== 0) {
          const sent = await progressSender(telegram, x.customer, 'linux', 'Ubuntu 24.04 / Xfce')('ready', {
            detail: 'Buka petunjuk koneksi dan ambil sandi di chat pribadi.',
            reply_markup: { inline_keyboard: [[{ text: 'Akses Desktop RDP', callback_data: 'ec:rdpaccess:' + x.order_id }]] },
          });
          if (sent) notified = now();
        }
      } catch { /* retry after delay */ }
      store.run('UPDATE rdp_setups SET notified_at=?,next_at=?,lease=NULL,lease_until=NULL WHERE order_id=? AND tag=? AND lease=?',
        notified, now() + 5 * 60_000, x.order_id, x.tag, lease);
    }
  }
  const status = (customer, id) => {
    const row = current(customer, id);
    return row && { state: row.state, pin: row.host_pin, certificate: row.certificate };
  };
  return { stage, attach, access, status, markDelivered, revoke, retry, poll };
}

module.exports = { productName, buyerKey, makeBootstrap, supportsDesktop, supportsOffer, publicIPv4, probeRdp, createRdp };
