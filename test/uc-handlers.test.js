'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.DB_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'uc-db-'));
const test = require('node:test');
const assert = require('node:assert');

const db = require('../services/database');
const cfg = require('../services/ucinstaller/config');
const ssh = require('../services/ucinstaller/sshManager');
const net = require('../services/ucinstaller/netProbe');
const sessions = require('../services/ucinstaller/sessions');
const history = require('../services/ucinstaller/history');
const access = require('../services/ucinstaller/access');
const uc = require('../commands/ucinstaller');
const { happyVps } = require('./helpers/fakeRemote');

cfg.PROGRESS_MIN_INTERVAL_MS = 5;
const OWNER = require('../settings').ownerIds[0];
const TOKEN = 'ptla_' + 'Q1w2E3r4T5y6U7i8O9p0AsDfGhJkLzXcVbNm1234';
const PW = 'My$uper-SSH-Pass9';

class Tg {
  constructor() { this.sent = []; this.edits = []; this.n = 100; this.markups = []; }
  async sendMessage(chatId, text, extra) { const id = ++this.n; this.sent.push({ chatId, id, text, extra }); return { message_id: id }; }
  async editMessageText(chatId, id, _i, text, extra) { this.edits.push({ chatId, id, text, extra }); return true; }
  async editMessageReplyMarkup(chatId, id) { this.markups.push(id); return true; }
  all() { return [...this.sent.map(m => m.text), ...this.edits.map(m => m.text)].join('\n====\n'); }
  last() { return this.sent[this.sent.length - 1]; }
}
function mk(tg, { uid = OWNER, type = 'private', text, data } = {}) {
  const deleted = [];
  const ctx = {
    telegram: tg, from: { id: uid, first_name: 'T', username: 't' }, chat: { id: uid, type },
    replies: [], deleted,
    reply: async (t) => { ctx.replies.push(t); return { message_id: 1 }; },
    answerCbQuery: async () => {}, deleteMessage: async () => { deleted.push(true); },
  };
  if (text !== undefined) ctx.message = { text };
  if (data !== undefined) ctx.callbackQuery = { data, message: { message_id: 1, chat: ctx.chat } };
  return ctx;
}
const wait = async (cond, ms = 4000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return true; await new Promise(r => setTimeout(r, 15)); } return false; };

function setup() {
  net.resolveDomain = async () => ({ a: ['94.130.10.20'], aaaa: [] });
  net.httpsStatus = async () => ({ ok: true, status: 401 });
  net.readBanner = async () => 'SSH-2.0-Go';
  net.probePort = async () => 'open';
  const vps = happyVps();
  ssh.connect = async () => vps;
  const cmds = {};
  uc.registerCommands({ command: (n, fn) => { cmds[n] = fn; } });
  return { vps, cmds };
}

test.before(async () => { await db.init(); });

test('akses: user biasa ditolak, grup ditolak', async () => {
  const { cmds } = setup(); const tg = new Tg();
  const c1 = mk(tg, { uid: 424242 });
  await cmds.installwings(c1);
  assert.ok(c1.replies.some(r => /⛔/.test(r)), 'non-whitelist harus ditolak');
  const c2 = mk(tg, { type: 'group' });
  await cmds.installwings(c2);
  assert.ok(c2.replies.some(r => /chat pribadi/.test(r)));
  await access.addWhitelist(424242);
  const c3 = mk(tg, { uid: 424242 });
  await cmds.installpanel(c3);
  assert.ok(tg.sent.some(m => /Install Pterodactyl Panel/.test(m.text)), 'whitelist boleh');
  sessions.clear(424242);
  await access.blockUser(424242);
  const c4 = mk(tg, { uid: 424242 }); await cmds.installwings(c4);
  assert.ok(c4.replies.some(r => /diblokir/.test(r)));
});

test('wizard Wings end-to-end: validasi, hapus pesan rahasia, preflight, START, sukses, tanpa kebocoran', async () => {
  const { vps, cmds } = setup(); const tg = new Tg();
  const cb = async (d) => { const c = mk(tg, { data: d }); await uc.handleCallback(c); return c; };
  const tx = async (t) => { const c = mk(tg, { text: t }); const r = await uc.handleText(c); return { c, r }; };

  await cmds.installwings(mk(tg));
  assert.ok(/IP VPS/.test(tg.last().text));
  let r = await tx('127.0.0.1');                       // IP private ditolak
  assert.ok(r.r && /ditolak/.test(tg.last().text));
  await tx('94.130.10.20');
  await cb('uc:def'); await cb('uc:def');             // port 22, user root
  await cb('uc:pick:1');                              // password
  r = await tx(PW);                                   // rahasia SSH
  assert.equal(r.c.deleted.length, 1, 'pesan password harus dihapus');
  assert.ok(!tg.all().includes(PW));
  r = await tx(`cd /etc/pterodactyl && sudo wings configure --panel-url https://panel.example.com --token ${TOKEN} --node 7`);
  assert.equal(r.c.deleted.length, 1, 'pesan berisi token harus dihapus');
  assert.ok(/Domain Wings|domain Wings/.test(tg.last().text), 'langkah nodeId & token dilewati otomatis');
  r = await tx('bukan domain'); assert.ok(/Domain tidak valid/.test(tg.last().text));
  await tx('node.example.com');
  await cb('uc:skip');                                // email
  await cb('uc:pick:0');                              // reverse proxy
  await cb('uc:pick:0');                              // HTTP internal
  await cb('uc:def'); await cb('uc:def');             // 8080, 2022
  assert.ok(await wait(() => tg.all().includes('WINGS INSTALLATION')), 'ringkasan preflight harus muncul');
  const summary = [...tg.edits, ...tg.sent].reverse().find(m => /WINGS INSTALLATION/.test(m.text));
  assert.ok(/Node ID: 7/.test(summary.text) && /••••••/.test(summary.text));
  assert.ok(JSON.stringify(summary.extra.reply_markup).includes('uc:go'), 'tombol START harus ada');
  assert.ok(!summary.text.includes(TOKEN));

  await cb('uc:go');
  assert.ok(await wait(() => tg.all().includes('WINGS INSTALLATION SUCCESS'), 8000), 'sukses harus tampil\n' + tg.all().slice(-1500));
  const everything = tg.all();
  assert.ok(!everything.includes(TOKEN) && !everything.includes(PW), 'tidak boleh ada token/password di pesan Telegram');
  assert.ok(everything.includes('[✓] Installing Docker') && everything.includes('Progress: 100%'));
  assert.ok(!vps.allCmdText().includes(TOKEN) && !vps.allCmdText().includes(PW));
  const rec = (await history.all()).find(x => x.type === 'wings');
  assert.equal(rec.status, 'success');
  assert.ok(!JSON.stringify(rec).includes(TOKEN) && !JSON.stringify(rec).includes(PW), 'riwayat tidak boleh berisi rahasia');
  assert.ok(!fs.readFileSync(path.join(process.env.DB_DIR, 'uc_installations.json'), 'utf8').includes(PW));
  assert.equal(sessions.get(OWNER), null, 'sesi wizard dibersihkan');
  assert.ok(sessions.getCreds(OWNER), 'kredensial di-cache sementara untuk tombol lanjutan');

  // tombol lanjutan memakai cache kredensial (tanpa input ulang)
  assert.ok(await wait(() => require('../services/ucinstaller/installationWorker').status().heavy.running === 0));
  const before = tg.sent.length;
  await cb('uc:run:ss');
  assert.ok(await wait(() => tg.all().includes('SERVER STATUS')), 'Server Status harus jalan');
  assert.ok(await wait(() => tg.sent.length >= before));
  await cb('uc:run:d:wings');
  assert.ok(await wait(() => tg.all().includes('SERVER DIAGNOSTICS')));
  assert.ok(!tg.all().includes(PW));
  sessions.clearCreds(OWNER);
});

test('satu instalasi per VPS: job kedua ditolak', async () => {
  const wk = require('../services/ucinstaller/installationWorker');
  const j = new wk.Job({ userId: 1, chatId: 1, kind: 'heavy', type: 'wings', vpsKey: '9.9.9.9:22' });
  let release; wk.submit(j, () => new Promise(r => { release = r; }));
  await wait(() => typeof release === 'function');
  assert.ok(/Sudah ada instalasi aktif/.test(wk.canStart({ userId: 2, kind: 'heavy', vpsKey: '9.9.9.9:22' })));
  assert.ok(/masih punya instalasi/.test(wk.canStart({ userId: 1, kind: 'heavy', vpsKey: '1.1.1.1:22' })));
  assert.equal(wk.canStart({ userId: 3, kind: 'heavy', vpsKey: '8.8.8.8:22' }), null);
  release();
  await wait(() => wk.get(j.id).status === 'done');
});

test('/cancel menghapus sesi dan kredensial', async () => {
  const { cmds } = setup(); const tg = new Tg();
  await cmds.installpanel(mk(tg));
  assert.ok(sessions.get(OWNER));
  sessions.saveCreds(OWNER, { ip: '1.2.3.4', sshPort: 22, sshUser: 'root', auth: 'password' }, 'x');
  const c = mk(tg); await cmds.cancel(c);
  assert.equal(sessions.get(OWNER), null); assert.equal(sessions.getCreds(OWNER), null);
  assert.ok(c.replies.some(r => /Dibatalkan/.test(r)));
});

test('admin: menu admin hanya untuk admin; whitelist via teks', async () => {
  setup(); const tg = new Tg();
  await access.addWhitelist(555); await access.unblockUser(555);
  const c = mk(tg, { uid: 555, data: 'uc:a' }); await uc.handleCallback(c);
  assert.ok(c.replies.some(r => /khusus admin/.test(r)));
  const a = mk(tg, { data: 'uc:a:wl+' }); await uc.handleCallback(a);
  const t = mk(tg, { text: '777' }); assert.equal(await uc.handleText(t), true);
  assert.ok((await access.getSettings()).whitelist.includes(777));
  const st = mk(tg, { data: 'uc:a:stats' }); await uc.handleCallback(st);
  assert.ok(tg.all().includes('Statistik'));
});

test('wizard dengan SSH key ber-passphrase: minta passphrase, hapus pesan, teruskan ke ssh', async () => {
  const { cmds } = setup(); const tg = new Tg();
  const seen = [];
  const vps = happyVps();
  ssh.connect = async (p) => { seen.push(p); return vps; };
  const KEY = '-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,ABCDEF\n\nAAAABBBBCCCC\n-----END RSA PRIVATE KEY-----';
  const PASSPHRASE = 'frasa-Super-Rahasia-77';
  const cb = async (d) => { const c = mk(tg, { data: d }); await uc.handleCallback(c); return c; };
  const tx = async (t) => { const c = mk(tg, { text: t }); const r = await uc.handleText(c); return { c, r }; };
  sessions.clear(OWNER); sessions.clearCreds(OWNER);
  await cmds.installpanel(mk(tg));
  await tx('94.130.10.40'); await cb('uc:def'); await cb('uc:def');
  await cb('uc:pick:0');                                   // SSH key
  let r = await tx(KEY);
  assert.equal(r.c.deleted.length, 1, 'pesan berisi key harus dihapus');
  assert.ok(/ber-passphrase/.test(tg.last().text), 'bot harus meminta passphrase');
  r = await tx(PASSPHRASE);
  assert.equal(r.c.deleted.length, 1, 'pesan passphrase harus dihapus');
  assert.ok(/Domain Panel/.test(tg.last().text), 'lanjut ke langkah berikutnya');
  await tx('panel.example.com'); await tx('admin@example.com'); await tx('budi'); await tx('Budi Santoso');
  await tx('Adm1n-Passw0rd'); await cb('uc:def'); await cb('uc:def'); await cb('uc:def'); await cb('uc:pick:0');
  assert.ok(await wait(() => seen.length > 0), 'preflight harus mencoba SSH');
  assert.equal(seen[0].passphrase, PASSPHRASE);
  assert.ok(seen[0].privateKey.includes('ENCRYPTED') && seen[0].password === undefined);
  assert.ok(!tg.all().includes(PASSPHRASE) && !tg.all().includes('AAAABBBBCCCC'), 'passphrase/key tidak boleh tampil di pesan');
  // tombol Kembali dari langkah passphrase mundur satu langkah tanpa merusak data
  sessions.clear(OWNER);
  await cmds.installwings(mk(tg));
  await tx('94.130.10.41'); await cb('uc:def'); await cb('uc:def'); await cb('uc:pick:0'); await tx(KEY);
  await cb('uc:back');   // dari prompt passphrase → kembali ke langkah paste key
  assert.ok(/Private Key/.test(tg.last().text) && !/ber-passphrase/.test(tg.last().text), 'Kembali → minta key lagi');
  await tx(KEY);
  assert.ok(/ber-passphrase/.test(tg.last().text), 'key terenkripsi lagi → passphrase diminta lagi');
  sessions.clear(OWNER);
});

test('key TANPA passphrase tidak memunculkan langkah passphrase', async () => {
  const { cmds } = setup(); const tg = new Tg();
  const cb = async (d) => { const c = mk(tg, { data: d }); await uc.handleCallback(c); return c; };
  const tx = async (t) => { const c = mk(tg, { text: t }); return uc.handleText(c); };
  sessions.clear(OWNER);
  await cmds.installwings(mk(tg));
  await tx('94.130.10.42'); await cb('uc:def'); await cb('uc:def'); await cb('uc:pick:0');
  await tx('-----BEGIN RSA PRIVATE KEY-----\nMIIEplain\n-----END RSA PRIVATE KEY-----');
  assert.ok(!/ber-passphrase/.test(tg.last().text) && /Panel URL/.test(tg.last().text));
  sessions.clear(OWNER);
});
