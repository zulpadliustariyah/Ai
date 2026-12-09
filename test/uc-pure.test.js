'use strict';
const test = require('node:test');
const assert = require('node:assert');
const v = require('../services/ucinstaller/validators');
const { shq, scrub, kvParse } = require('../services/ucinstaller/shell');
const y = require('../services/ucinstaller/yamlPatch');
const t = require('../services/ucinstaller/templates');

const SAMPLE = `debug: false
uuid: 11111111-2222-3333-4444-555555555555
token_id: abcDEF123
token: SECRETTOKENVALUE
api:
  host: 0.0.0.0
  port: 443
  ssl:
    enabled: true
    cert: /etc/letsencrypt/live/node.example.com/fullchain.pem
    key: /etc/letsencrypt/live/node.example.com/privkey.pem
  upload_limit: 100
system:
  root_directory: /var/lib/pterodactyl
  data: /var/lib/pterodactyl/volumes
  sftp:
    bind_port: 2022
allowed_mounts: []
remote: 'https://panel.example.com'
`;

test('validateIp menolak private/loopback, menerima publik', () => {
  assert.ok(v.validateIp('94.130.10.20').ok);
  for (const bad of ['127.0.0.1', '10.0.0.5', '192.168.1.1', '172.20.0.1', '169.254.169.254', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', 'abc', '1.2.3', '8.8.8.8%eth0']) {
    assert.equal(v.validateIp(bad).ok, false, bad);
  }
  assert.ok(v.validateIp('2a00:1450:4001:81b::200e').ok);
});

test('validator domain/url/token/nodeid/email', () => {
  assert.ok(v.validateDomain('Node.Example.com').ok);
  assert.equal(v.validateDomain('node.example.com').value, 'node.example.com');
  for (const bad of ['1.2.3.4', 'localhost', 'a b.com', 'x;rm.com', '-a.com', 'a.c', 'a..com']) assert.equal(v.validateDomain(bad).ok, false, bad);
  assert.equal(v.validatePanelUrl('https://panel.example.com/').value, 'https://panel.example.com');
  assert.equal(v.validatePanelUrl('https://panel.example.com:8443').value, 'https://panel.example.com:8443');
  assert.equal(v.validatePanelUrl('https://panel.example.com/admin').ok, false);
  assert.equal(v.validatePanelUrl('https://u:p@panel.example.com').ok, false);
  assert.equal(v.validatePanelUrl("https://panel.example.com';id").ok, false);
  assert.ok(v.validatePanelUrl('http://panel.example.com').warn);
  assert.ok(v.validateToken('ptla_' + 'A'.repeat(43)).ok);
  assert.equal(v.validateToken('ptlc_' + 'A'.repeat(43)).ok, false);
  assert.equal(v.validateNodeId('0').ok, false);
  assert.equal(v.validateNodeId('12').value, 12);
  assert.equal(v.validateEmail('a@b.co').ok, true);
  assert.equal(v.validateEmail('a b@c.com').ok, false);
  assert.equal(v.validatePort('70000').ok, false);
});

test('parseDeployCommand mengekstrak perintah resmi Panel', () => {
  const p = v.parseDeployCommand('cd /etc/pterodactyl && sudo wings configure --panel-url https://panel.example.com --token ptla_ABCDEFGHIJKLMNOPQRSTUV --node 3');
  assert.deepEqual(p, { panelUrl: 'https://panel.example.com', token: 'ptla_ABCDEFGHIJKLMNOPQRSTUV', nodeId: '3' });
  assert.equal(v.parseDeployCommand('hello'), null);
});

test('private key: PEM biasa, terenkripsi terdeteksi, key terlipat satu baris dipulihkan', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----';
  const r = v.validatePrivateKey(pem);
  assert.ok(r.ok && r.encrypted === false && r.extra.data.keyEncrypted === false);
  const enc = v.validatePrivateKey('-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABCD\n\nxx\n-----END RSA PRIVATE KEY-----');
  assert.ok(enc.ok && enc.encrypted === true);
  assert.equal(v.validatePrivateKey('-----BEGIN ENCRYPTED PRIVATE KEY-----\nMIIFabc\n-----END ENCRYPTED PRIVATE KEY-----').encrypted, true);
  assert.equal(v.validatePrivateKey('bukan key').ok, false);
  const mk = (cipher) => {
    const magic = Buffer.from('openssh-key-v1\0', 'latin1');
    const len = Buffer.alloc(4); len.writeUInt32BE(cipher.length);
    return Buffer.concat([magic, len, Buffer.from(cipher), Buffer.alloc(20)]).toString('base64');
  };
  const wrap = (b) => `-----BEGIN OPENSSH PRIVATE KEY-----\n${b}\n-----END OPENSSH PRIVATE KEY-----`;
  assert.equal(v.validatePrivateKey(wrap(mk('aes256-ctr'))).encrypted, true);
  assert.equal(v.validatePrivateKey(wrap(mk('none'))).encrypted, false);
  // key terlipat jadi satu baris (spasi sebagai pemisah) → dipulihkan
  const flat = `-----BEGIN OPENSSH PRIVATE KEY----- ${mk('none')} -----END OPENSSH PRIVATE KEY-----`;
  const fixed = v.validatePrivateKey(flat);
  assert.ok(fixed.ok && fixed.value.split('\n').length >= 4 && fixed.encrypted === false);
  assert.ok(v.validatePassphrase('rahasia').ok && !v.validatePassphrase('').ok && !v.validatePassphrase('a\nb').ok);
});

test('shq mencegah shell injection', () => {
  assert.equal(shq("a'b"), `'a'\\''b'`);
  assert.equal(shq('$(id);`x`'), `'$(id);\`x\`'`);
  assert.throws(() => shq('a\0b'));
});

test('scrub membuang token, password, key', () => {
  const s = scrub('wings configure --token ptla_ABCDEFGH12345678 --node 1 --password=Rahasia1 pw=Hunter2x', ['Hunter2x']);
  assert.ok(!/ABCDEFGH12345678|Rahasia1|Hunter2x/.test(s), s);
  assert.ok(!scrub('-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----').includes('abc'));
});

test('yamlPatch: ubah scalar nested, tambah key, list, verifikasi', () => {
  let c = y.setScalar(SAMPLE, ['api', 'port'], 8080);
  assert.equal(y.getScalar(c, ['api', 'port']), '8080');
  c = y.setScalar(c, ['api', 'ssl', 'enabled'], false);
  assert.equal(y.getScalar(c, ['api', 'ssl', 'enabled']), 'false');
  assert.equal(y.getScalar(c, ['api', 'ssl', 'cert']), '/etc/letsencrypt/live/node.example.com/fullchain.pem');
  c = y.setScalar(c, ['ignore_panel_config_updates'], true);
  assert.equal(y.getScalar(c, ['ignore_panel_config_updates']), 'true');
  c = y.setList(c, ['api', 'trusted_proxies'], ['127.0.0.1']);
  assert.deepEqual(y.getList(c, ['api', 'trusted_proxies']), ['127.0.0.1']);
  c = y.setList(c, ['api', 'trusted_proxies'], ['127.0.0.1', '::1']);
  assert.deepEqual(y.getList(c, ['api', 'trusted_proxies']), ['127.0.0.1', '::1']);
  c = y.setScalar(c, ['system', 'sftp', 'bind_port'], 2222);
  assert.equal(y.getScalar(c, ['system', 'sftp', 'bind_port']), '2222');
  // nilai lain tidak rusak
  assert.equal(y.getScalar(c, ['uuid']), '11111111-2222-3333-4444-555555555555');
  assert.equal(y.getScalar(c, ['remote']), 'https://panel.example.com');
  assert.equal(y.getScalar(c, ['api', 'upload_limit']), '100');
  assert.equal(y.getScalar(c, ['system', 'root_directory']), '/var/lib/pterodactyl');
  assert.ok(c.includes('allowed_mounts: []'));
});

test('yamlPatch: bentuk list di indent sama dengan key + key belum ada', () => {
  const src = 'api:\n  host: 0.0.0.0\n  trusted_proxies:\n  - 1.1.1.1\n  port: 1\nx: 1\n';
  assert.deepEqual(y.getList(src, ['api', 'trusted_proxies']), ['1.1.1.1']);
  const c = y.setList(src, ['api', 'trusted_proxies'], ['127.0.0.1']);
  assert.deepEqual(y.getList(c, ['api', 'trusted_proxies']), ['127.0.0.1']);
  assert.equal(y.getScalar(c, ['api', 'port']), '1');
  const d = y.setScalar('a: 1\n', ['b', 'c', 'd'], 'x y');
  assert.equal(y.getScalar(d, ['b', 'c', 'd']), 'x y');
  assert.throws(() => y.setScalar(SAMPLE, ['api'], 'x'));
});

test('templates: nginx wings berisi elemen wajib', () => {
  const c = t.nginxWingsProxyConf({ domain: 'node.example.com', internalPort: 8080, upstreamTls: true, ipv6: true });
  for (const need of ['proxy_pass https://127.0.0.1:8080', 'proxy_request_buffering off', 'proxy_buffering off',
    'proxy_read_timeout 3600s', 'proxy_set_header Upgrade $http_upgrade', 'proxy_set_header Connection "upgrade"',
    'proxy_ssl_name node.example.com', 'X-Forwarded-Proto', 'listen [::]:443', '/.well-known/acme-challenge/']) {
    assert.ok(c.includes(need), need);
  }
  const h = t.nginxWingsProxyConf({ domain: 'node.example.com', internalPort: 8080, upstreamTls: false, ipv6: false });
  assert.ok(h.includes('proxy_pass http://127.0.0.1:8080') && !h.includes('proxy_ssl') && !h.includes('[::]'));
  assert.ok(t.certbotDeployHook('node.example.com').includes('*/live/node.example.com)'));
  assert.ok(t.wingsSystemdUnit().includes('ExecStart=/usr/local/bin/wings'));
  const p = t.nginxPanelConf({ domain: 'panel.example.com', ssl: true, phpSock: '/run/php/php8.3-fpm.sock', ipv6: false });
  assert.ok(p.includes('fastcgi_pass unix:/run/php/php8.3-fpm.sock') && p.includes('ssl_certificate '));
  assert.ok(p.includes('upload_max_filesize = 100M \\n post_max_size=100M'));
});

test('kvParse', () => { assert.deepEqual(kvParse('a=1\nb=x=y\nzzz'), { a: '1', b: 'x=y' }); });
