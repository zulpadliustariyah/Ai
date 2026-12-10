'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-ssh-db-'));
const test = require('node:test');
const assert = require('node:assert');

// Ganti node-ssh dengan tiruan yang meniru perilaku ssh2 (hostVerifier sinkron, dsb.)
const scenario = { connect: null, exec: null, attempts: [] };
class FakeNodeSSH {
  async connect(conf) { scenario.attempts.push(conf); return scenario.connect(conf); }
  async execCommand(cmd) { return scenario.exec(cmd); }
  dispose() {}
}
const resolved = require.resolve('node-ssh');
require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports: { NodeSSH: FakeNodeSSH } };

const db = require('../services/database');
const ssh = require('../services/ucinstaller/sshManager');
const { SshError, HostKeyChangedError } = require('../services/ucinstaller/errors');
const { describeError } = require('../services/ucinstaller/report');

const FP1 = 'ab'.repeat(32);
const FP2 = 'cd'.repeat(32);
const args = (o = {}) => ({ host: '94.130.10.20', port: 22, username: 'root', password: 'pw', ...o });
const okConnect = (fp = FP1) => async (conf) => { if (conf.hostVerifier && conf.hostVerifier(fp) === false) throw new Error('Handshake failed: Host denied (verification failed)'); };
const rootExec = async () => ({ code: 0, stdout: 'UC_UID=0\n', stderr: '' });
const reset = () => { scenario.attempts = []; scenario.connect = okConnect(); scenario.exec = rootExec; };

test.before(async () => { await db.init(); });

test('koneksi normal: konfigurasi PERSIS installer lama (tanpa hostVerifier/keepalive/tryKeyboard)', async () => {
  reset();
  const r = await ssh.connect(args());
  assert.equal(scenario.attempts.length, 1);
  assert.deepEqual(scenario.attempts[0], { host: '94.130.10.20', port: 22, username: 'root', readyTimeout: 20000, password: 'pw' });
  assert.ok(r.hostFp === null && r.newHost === false && r.sudo === false);
});

test('error aneh → satu percobaan saja, tanpa konfigurasi cadangan', async () => {
  reset(); scenario.connect = async () => { throw new Error('sesuatu meledak'); };
  await assert.rejects(() => ssh.connect(args({ host: '94.130.10.21' })), (e) => e instanceof SshError);
  assert.equal(scenario.attempts.length, 1);
});

test('error jaringan (ECONNREFUSED) tidak diulang; AUTH gagal membawa detail teknis', async () => {
  reset(); scenario.connect = async () => { throw new Error('connect ECONNREFUSED 1.2.3.4:22'); };
  await assert.rejects(() => ssh.connect(args({ host: '94.130.10.22' })), (e) => e.code === 'REFUSED');
  assert.equal(scenario.attempts.length, 1);
  reset(); scenario.connect = async () => { const e = new Error('All configured authentication methods failed'); e.level = 'client-authentication'; throw e; };
  await assert.rejects(() => ssh.connect(args({ host: '94.130.10.23' })), (e) => {
    const d = describeError(e, ['pw']);
    return e.code === 'AUTH' && /client-authentication/.test(d.detail) && /All configured/.test(d.detail);
  });
});

test('deteksi root tahan banner/noise; non-root butuh sudo; tanpa penanda → error jelas', async () => {
  reset(); scenario.exec = async () => ({ code: 0, stdout: 'Welcome to server!\n*** banner ***\nUC_UID=0\n', stderr: '' });
  assert.equal((await ssh.connect(args({ host: '94.130.10.24' }))).sudo, false);
  reset(); scenario.exec = async (cmd) => (/sudo -n true/.test(cmd) ? { code: 0, stdout: '', stderr: '' } : { code: 0, stdout: 'UC_UID=1000\n', stderr: '' });
  assert.equal((await ssh.connect(args({ host: '94.130.10.25' }))).sudo, true);
  reset(); scenario.exec = async (cmd) => (/sudo -n true/.test(cmd) ? { code: 1, stdout: '', stderr: 'password required' } : { code: 0, stdout: 'UC_UID=1000\n', stderr: '' });
  await assert.rejects(() => ssh.connect(args({ host: '94.130.10.26' })), (e) => e.code === 'NOSUDO');
  reset(); scenario.exec = async () => ({ code: 127, stdout: '', stderr: 'bash: command not found' });
  await assert.rejects(() => ssh.connect(args({ host: '94.130.10.27' })), (e) => e instanceof SshError && e.code === 'EXEC' && /command not found/.test(e.detail));
});

test('private key dipakai sebagai privateKey (bukan password)', async () => {
  reset();
  await ssh.connect(args({ host: '94.130.10.28', password: undefined, privateKey: 'KEYDATA' }));
  assert.equal(scenario.attempts[0].privateKey, 'KEYDATA');
  assert.equal(scenario.attempts[0].password, undefined);
});

test('key ber-passphrase: passphrase diteruskan ke ssh2; salah passphrase → pesan KEYPASS', async () => {
  reset();
  await ssh.connect(args({ host: '94.130.10.30', password: undefined, privateKey: 'KEYDATA', passphrase: 'frasa-rahasia' }));
  assert.equal(scenario.attempts[0].privateKey, 'KEYDATA');
  assert.equal(scenario.attempts[0].passphrase, 'frasa-rahasia');
  reset(); scenario.connect = async () => { throw new Error('Encrypted private key detected, but no passphrase given'); };
  await assert.rejects(() => ssh.connect(args({ host: '94.130.10.31', password: undefined, privateKey: 'KEYDATA' })), (e) => {
    const d = describeError(e, ['frasa']);
    return e.code === 'KEYPASS' && /ssh-keygen/.test(d.fix);
  });
  reset(); scenario.connect = async () => { throw new Error('Cannot parse privateKey: bad decrypt'); };
  await assert.rejects(() => ssh.connect(args({ host: '94.130.10.32', password: undefined, privateKey: 'K', passphrase: 'salah' })), (e) => e.code === 'KEYPASS');
});

// ── Diagnosa timeout handshake: probe nyata ke socket lokal ──────────────────────
const nodeNet = require('net');
const listen = (onConn) => new Promise((res) => { const srv = nodeNet.createServer((c) => { c.on('error', () => {}); onConn(c); }); srv.listen(0, '127.0.0.1', () => res(srv)); });
const hsTimeout = () => { const e = new Error('Timed out while waiting for handshake'); e.level = 'client-timeout'; return e; };

test('handshake timeout: port terbuka + banner SSH → pesan "handshake lambat" (code TIMEOUT)', async () => {
  const srv = await listen((c) => c.write('SSH-2.0-OpenSSH_9.6\r\n'));
  try {
    const e = await ssh.refineTimeout(hsTimeout(), '127.0.0.1', srv.address().port);
    assert.equal(e.code, 'TIMEOUT'); assert.match(e.message, /handshake terlalu lambat/); assert.match(e.detail, /client-timeout/);
  } finally { srv.close(); }
});

test('handshake timeout: port terbuka tapi diam → NOSSH', async () => {
  const srv = await listen(() => {});
  try {
    const e = await ssh.refineTimeout(hsTimeout(), '127.0.0.1', srv.address().port, { probePort: (h, p) => require('../services/ucinstaller/netProbe').probePort(h, p), readBanner: (h, p) => require('../services/ucinstaller/netProbe').readBanner(h, p, 800) });
    assert.equal(e.code, 'NOSSH'); assert.match(e.message, /tidak ada banner/);
  } finally { srv.close(); }
});

test('handshake timeout: port tertutup → REFUSED; probe filtered → UNREACHABLE', async () => {
  const srv = await listen(() => {}); const port = srv.address().port; await new Promise((r) => srv.close(r));
  assert.equal((await ssh.refineTimeout(hsTimeout(), '127.0.0.1', port)).code, 'REFUSED');
  const e = await ssh.refineTimeout(hsTimeout(), '1.2.3.4', 22, { probePort: async () => 'filtered', readBanner: async () => null });
  assert.equal(e.code, 'UNREACHABLE'); assert.match(e.fix, /Firewall UpCloud/);
});

test('connect(): handshake timeout tidak memicu percobaan kedua (konfigurasi cadangan)', async () => {
  const srv = await listen((c) => c.write('SSH-2.0-OpenSSH_9.6\r\n'));
  try {
    reset(); scenario.connect = async () => { throw hsTimeout(); };
    await assert.rejects(() => ssh.connect(args({ host: '127.0.0.1', port: srv.address().port })), (e) => e.code === 'TIMEOUT');
    assert.equal(scenario.attempts.length, 1);
  } finally { srv.close(); }
});

test('purchased VPS SSH rejects a changed pinned Ed25519 host before running commands', async () => {
  reset();
  const pin = ssh.fpFromHex(FP1);
  const connected = await ssh.connect(args({ hostFingerprint: pin }));
  assert.equal(connected.hostFp, pin);
  assert.equal(scenario.attempts[0].hostHash, 'sha256');
  assert.deepEqual(scenario.attempts[0].algorithms, { serverHostKey: ['ssh-ed25519'] });
  reset();
  scenario.connect = okConnect(FP2);
  scenario.exec = () => assert.fail('No command after fingerprint mismatch');
  await assert.rejects(ssh.connect(args({ hostFingerprint: pin })), /verification failed/);
  assert.equal(scenario.attempts.length, 1);
});
