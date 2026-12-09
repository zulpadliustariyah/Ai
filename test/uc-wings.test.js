'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { happyVps, probeKv } = require('./helpers/fakeRemote');
const { kvParse } = require('../services/ucinstaller/shell');
const ssh = require('../services/ucinstaller/sshManager');
const net = require('../services/ucinstaller/netProbe');
const wi = require('../services/ucinstaller/wingsInstaller');
const y = require('../services/ucinstaller/yamlPatch');
const { Job } = require('../services/ucinstaller/installationWorker');
const { describeError } = require('../services/ucinstaller/report');

const TOKEN = 'ptla_' + 'Z9x8Y7w6V5u4T3s2R1q0P9o8N7m6L5k4J3i2H1g0Fed';
const SSHPW = 'S3cr3t-SSH-pass!';
const base = (mode = 'proxy') => ({ ip: '94.130.10.20', sshPort: 22, sshUser: 'root', auth: 'password', sshSecret: SSHPW, panelUrl: 'https://panel.example.com', nodeId: 1, token: TOKEN, domain: 'node.example.com', email: 'a@b.co', mode, internalPort: 8080, sftpPort: 2022 });

function patchNet() {
  net.resolveDomain = async () => ({ a: ['94.130.10.20'], aaaa: [] });
  net.httpsStatus = async () => ({ ok: true, status: 401 });
  net.readBanner = async () => 'SSH-2.0-Go';
}
async function run(mode, vps) {
  patchNet();
  ssh.connect = async () => vps;
  const job = new Job({ userId: 1, chatId: 1, kind: 'heavy', type: 'wings', vpsKey: 'x' });
  return wi.install(base(mode), job, () => {});
}

test('proxy (HTTP internal): sukses, token hanya lewat stdin, config & nginx benar', async () => {
  const vps = happyVps();
  const { ctx, result } = await run('proxy', vps);
  assert.equal(result.status, 'success', JSON.stringify(result.state));
  const all = vps.allCmdText();
  assert.ok(!all.includes(TOKEN), 'token bocor di string perintah');
  assert.ok(!all.includes(SSHPW), 'password SSH bocor di perintah');
  assert.ok(vps.cmds.some(c => c.stdin === `${TOKEN}\n`), 'token harus dikirim via stdin');
  const cfg = vps.vfs['/etc/pterodactyl/config.yml'];
  assert.equal(y.getScalar(cfg, ['api', 'port']), '8080');
  assert.equal(y.getScalar(cfg, ['api', 'ssl', 'enabled']), 'false');
  assert.deepEqual(y.getList(cfg, ['api', 'trusted_proxies']), ['127.0.0.1']);
  assert.equal(y.getScalar(cfg, ['ignore_panel_config_updates']), 'true');
  const conf = vps.vfs['/etc/nginx/sites-available/uc-wings-node_example_com.conf'];
  assert.ok(conf.includes('proxy_pass http://127.0.0.1:8080') && !conf.includes('proxy_ssl_name'));
  assert.ok(vps.vfs['/etc/letsencrypt/renewal-hooks/deploy/uc-wings-node_example_com.sh']);
  assert.ok(vps.vfs['/etc/systemd/system/wings.service']);
  assert.ok(vps.closed);
  assert.ok(/WINGS INSTALLATION SUCCESS/.test(wi.successHtml(ctx)));
  assert.ok(ctx.warnings.some(w => /Daemon Port di Panel saat ini 443/.test(w)) === false, 'panel port 443 sudah sesuai mode proxy');
  const certbot = vps.cmds.find(c => /certbot certonly/.test(c.cmd)).cmd;
  assert.ok(certbot.includes('--webroot') && certbot.includes("-d 'node.example.com'"));
});

test('proxytls: upstream HTTPS + ssl internal aktif dengan path sertifikat', async () => {
  const vps = happyVps();
  const { result } = await run('proxytls', vps);
  assert.equal(result.status, 'success');
  const cfg = vps.vfs['/etc/pterodactyl/config.yml'];
  assert.equal(y.getScalar(cfg, ['api', 'ssl', 'enabled']), 'true');
  assert.equal(y.getScalar(cfg, ['api', 'ssl', 'cert']), '/etc/letsencrypt/live/node.example.com/fullchain.pem');
  assert.equal(y.getScalar(cfg, ['api', 'port']), '8080');
  const conf = vps.vfs['/etc/nginx/sites-available/uc-wings-node_example_com.conf'];
  assert.ok(conf.includes('proxy_pass https://127.0.0.1:8080') && conf.includes('proxy_ssl_name node.example.com'));
});

test('direct: tanpa nginx, certbot standalone, port publik = port pilihan', async () => {
  const vps = happyVps();
  const { result } = await run('direct', vps);
  assert.equal(result.status, 'success', JSON.stringify(result.state));
  assert.equal(result.state.find(s => s.id === 'nginx').status, 'skip');
  assert.ok(/--standalone/.test(vps.allCmdText()));
  assert.ok(!/install -y [^\n]*nginx/.test(vps.allCmdText()));
  const cfg = vps.vfs['/etc/pterodactyl/config.yml'];
  assert.equal(y.getScalar(cfg, ['api', 'ssl', 'enabled']), 'true');
  assert.equal(y.getScalar(cfg, ['ignore_panel_config_updates']), undefined);
});

test('Wings sudah ada: backup config + --override, binary diganti dengan mv (bukan overwrite)', async () => {
  const vps = happyVps({ probe: { wings_bin: 'yes', wings_active: 'active', wings_cfg: 'yes' } });
  vps.vfs['/etc/pterodactyl/config.yml'] = 'old: true\n';
  vps.vfs['/usr/local/bin/wings'] = 'bin';
  const { ctx, result } = await run('proxy', vps);
  assert.equal(result.status, 'success');
  assert.ok(vps.allCmdText().includes('--override'));
  assert.ok(ctx.backups.some(b => b.includes('config.yml.uc-bak')));
  assert.ok(/mv -f '\/usr\/local\/bin\/wings\.uc-new' '\/usr\/local\/bin\/wings'/.test(vps.allCmdText()));
});

test('token ditolak Panel: gagal di Configuring Node, ada solusi, token ter-scrub', async () => {
  const vps = happyVps();
  vps.on(/' configure --panel-url/, { code: 1, stdout: `ERROR: 401 Unauthorized using token ${TOKEN}`, stderr: '' });
  const { result } = await run('proxy', vps);
  assert.equal(result.status, 'failed');
  assert.equal(result.state[result.failedIndex].title, 'Configuring Node');
  const d = describeError(result.error, [TOKEN, SSHPW]);
  assert.ok(/menolak token/.test(d.title) && /Generate/.test(d.fix));
  assert.ok(!JSON.stringify(d).includes(TOKEN));
  assert.equal(result.state.filter(s => s.status === 'pending').length >= 5, true);
});

test('Wings gagal start karena port bentrok → diklasifikasikan dengan solusi', async () => {
  const vps = happyVps();
  vps.on(/seq 1 45/, { code: 1, stdout: 'DOWN\n', stderr: '' });
  vps.on(/journalctl -u wings -n 40/, { code: 0, stdout: 'listen tcp 0.0.0.0:443: bind: address already in use', stderr: '' });
  const { result } = await run('proxy', vps);
  assert.equal(result.status, 'failed');
  assert.equal(result.state[result.failedIndex].title, 'Starting Wings');
  assert.ok(/bentrok/.test(result.error.message) && /api\.port/.test(result.error.fix));
});

test('SSL gagal karena port 80 diblokir → pesan firewall UpCloud', async () => {
  const vps = happyVps();
  vps.on(/certbot certonly/, { code: 1, stdout: 'Timeout during connect (likely firewall problem)', stderr: '' });
  const { result } = await run('proxy', vps);
  assert.equal(result.status, 'failed');
  assert.ok(/Port 80 tidak terjangkau/.test(result.error.message) && /UpCloud/.test(result.error.fix));
});

test('Panel tidak terjangkau dari luar (firewall) → gagal jujur, bukan SUCCESS', async () => {
  const vps = happyVps();
  patchNet();
  net.httpsStatus = async () => ({ ok: false, error: 'TIMEOUT' });
  ssh.connect = async () => vps;
  const job = new Job({ userId: 1, chatId: 1, kind: 'heavy', type: 'wings', vpsKey: 'x' });
  const { result } = await wi.install(base('proxy'), job, () => {});
  assert.equal(result.status, 'failed');
  assert.equal(result.state[result.failedIndex].title, 'Testing Connection');
  assert.ok(/Firewall UpCloud/.test(result.error.fix));
});

test('pembatalan: langkah berikutnya dilewati, tidak ada perubahan lanjutan', async () => {
  const vps = happyVps();
  patchNet(); ssh.connect = async () => vps;
  const job = new Job({ userId: 1, chatId: 1, kind: 'heavy', type: 'wings', vpsKey: 'x' });
  let n = 0;
  const { result } = await wi.install(base('proxy'), job, () => { if (++n === 4) job.cancel(); });
  assert.equal(result.status, 'cancelled');
  assert.ok(!vps.allCmdText().includes('certbot certonly'));
});

test('evaluate: blocker OS/port/DNS/Cloudflare/AAAA/virt', () => {
  const p = base('proxy');
  const dns = { a: ['94.130.10.20'], aaaa: [] };
  let r = wi.evaluate(kvParse(probeKv({ os_id: 'debian', os_ver: '12' })), p, dns);
  assert.ok(r.blockers.some(b => b.group === 'os'));
  r = wi.evaluate(kvParse(probeKv({ os_ver: '20.04' })), p, dns);
  assert.ok(r.blockers.some(b => b.group === 'os'));
  r = wi.evaluate(kvParse(probeKv({ listen: '0.0.0.0:443|users:(("apache2",pid=5,fd=4));' })), p, dns);
  assert.ok(r.blockers.some(b => b.group === 'port' && /apache2/.test(b.text)));
  r = wi.evaluate(kvParse(probeKv({ listen: '0.0.0.0:443|users:(("nginx",pid=5,fd=4));0.0.0.0:80|users:(("nginx",pid=5,fd=5));' })), p, dns);
  assert.ok(!r.blockers.some(b => b.group === 'port'), 'nginx boleh memegang 80/443 pada mode proxy');
  r = wi.evaluate(kvParse(probeKv()), p, { a: ['1.2.3.4'], aaaa: [] });
  assert.ok(r.blockers.some(b => b.group === 'dns' && /1\.2\.3\.4/.test(b.text)));
  r = wi.evaluate(kvParse(probeKv()), p, { a: ['104.16.1.1'], aaaa: [] });
  assert.ok(r.blockers.some(b => /Cloudflare/.test(b.text)));
  r = wi.evaluate(kvParse(probeKv({ ip6: '' })), p, { a: ['94.130.10.20'], aaaa: ['2606:4700::1'] });
  assert.ok(r.blockers.some(b => /AAAA/.test(b.text)));
  r = wi.evaluate(kvParse(probeKv({ virt: 'openvz' })), p, dns);
  assert.ok(r.blockers.some(b => b.group === 'vps'));
  r = wi.evaluate(kvParse(probeKv({ gh: '000' })), p, dns);
  assert.ok(r.blockers.some(b => b.group === 'net'));
  r = wi.evaluate(kvParse(probeKv({ panel: '000' })), p, dns);
  assert.ok(r.blockers.some(b => /Panel/.test(b.text)));
  r = wi.evaluate(kvParse(probeKv({ listen: '0.0.0.0:80|users:(("apache2",pid=5,fd=4));' })), base('direct'), dns);
  assert.ok(r.blockers.some(b => b.group === 'port'), 'direct tanpa cert butuh port 80 bebas');
  r = wi.evaluate(kvParse(probeKv({ wings_bin: 'yes', wings_active: 'active' })), p, dns);
  assert.ok(r.warnings.some(w => w.group === 'exist') && r.blockers.length === 0);
});
