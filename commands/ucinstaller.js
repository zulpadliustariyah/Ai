'use strict';

// telegram_handlers: UpCloud Pterodactyl Installer — menu, wizard bertahap, eksekusi worker, riwayat, admin.
// Semua tombol terhubung ke backend nyata (SSH ke VPS). Wizard hanya di chat pribadi.
const db = require('../services/database');
const logger = require('../services/logger');
const cfg = require('../services/ucinstaller/config');
const sessions = require('../services/ucinstaller/sessions');
const access = require('../services/ucinstaller/access');
const history = require('../services/ucinstaller/history');
const worker = require('../services/ucinstaller/installationWorker');
const flows = require('../services/ucinstaller/flows');
const wi = require('../services/ucinstaller/wingsInstaller');
const pi = require('../services/ucinstaller/panelInstaller');
const actions = require('../services/ucinstaller/actions');
const fw = require('../services/ucinstaller/firewallChecker');
const { describeError, failureHtml } = require('../services/ucinstaller/report');
const { HostKeyChangedError } = require('../services/ucinstaller/errors');
const { scrub } = require('../services/ucinstaller/shell');
const { h, b, kb, send, edit } = require('../services/ucinstaller/ui');

const { Job, ProgressReporter, renderChecklist } = worker;
const PREFLIGHT_MAX_AGE = 10 * 60 * 1000;

// ── util ─────────────────────────────────────────────────────────────────────
const chains = new Map();
function serial(uid, fn) {
  const prev = chains.get(uid) || Promise.resolve();
  const run = prev.then(() => fn());
  chains.set(uid, run.catch(() => {}));
  return run;
}

const pendingTrust = new Map(); // uid -> { kind, fp, action }
const safe = (p) => Promise.resolve(p).catch(() => {});
const vpsKeyOf = (t) => `${t.ip}:${t.sshPort}`;

async function guard(ctx) {
  if (!ctx.chat || ctx.chat.type !== 'private') {
    await safe(ctx.reply('🔒 Fitur ini hanya bisa dipakai di chat pribadi dengan bot — kredensial tidak boleh dikirim di grup.'));
    return null;
  }
  const a = await access.canUse(ctx.from.id);
  if (!a.ok) { await safe(ctx.reply(`⛔ ${a.reason}`)); return null; }
  return a;
}

const tg = (ctx) => ctx.telegram;
const chatIdOf = (ctx) => ctx.chat.id;

// ── menu ─────────────────────────────────────────────────────────────────────
function menuRows(admin) {
  const rows = [
    [b('📦 Install Pterodactyl Panel', 'uc:ipanel')],
    [b('⚙️ Install Pterodactyl Wings', 'uc:iwings')],
    [b('🔍 Server Diagnostics', 'uc:diag')],
    [b('🔐 SSL Manager', 'uc:ssl')],
    [b('🌐 Reverse Proxy Manager', 'uc:rp')],
    [b('🛡 Firewall Checker', 'uc:fw')],
    [b('📊 Server Status', 'uc:ss')],
    [b('📜 Installation History', 'uc:hist')],
    [b('❓ Help & Documentation', 'uc:help')],
  ];
  if (admin) rows.push([b('🛠 Admin UpCloud Installer', 'uc:a')]);
  rows.push([b('🏠 Menu Utama Bot', 'menu_home')]);
  return rows;
}

const MENU_TEXT = '🖥 <b>UPCLOUD INSTALLER</b>\n\nInstal & kelola Pterodactyl Panel/Wings di VPS UpCloud langsung dari Telegram.\n🔒 Kredensial SSH/token hanya di memori, dihapus dari chat, dan tidak pernah ditulis ke log.';

async function showMenu(ctx, admin, viaEdit = false) {
  sessions.clear(ctx.from.id);
  if (viaEdit && ctx.callbackQuery && ctx.callbackQuery.message) {
    if (await edit(tg(ctx), chatIdOf(ctx), ctx.callbackQuery.message.message_id, MENU_TEXT, menuRows(admin))) return;
  }
  await send(tg(ctx), chatIdOf(ctx), MENU_TEXT, menuRows(admin));
}

async function subMenu(ctx, text, rows) {
  const full = [...rows, [b('⬅️ Menu UpCloud', 'uc:menu')]];
  if (ctx.callbackQuery && ctx.callbackQuery.message && await edit(tg(ctx), chatIdOf(ctx), ctx.callbackQuery.message.message_id, text, full)) return;
  await send(tg(ctx), chatIdOf(ctx), text, full);
}

const showDiagMenu = (ctx) => subMenu(ctx, '🔍 <b>SERVER DIAGNOSTICS</b>\nPilih pemeriksaan (VPS dipilih/diminta setelahnya):', [
  [b('🧪 Jalankan Semua', 'uc:run:d:all')],
  [b('Check Wings', 'uc:run:d:wings'), b('Check Docker', 'uc:run:d:docker')],
  [b('Check Nginx', 'uc:run:d:nginx'), b('Check SSL', 'uc:run:d:ssl')],
  [b('Check DNS', 'uc:run:d:dns'), b('Check Port', 'uc:run:d:port')],
  [b('Check Firewall', 'uc:run:d:firewall'), b('Check Panel Conn.', 'uc:run:d:panel')],
  [b('Check SFTP', 'uc:run:d:sftp'), b('Check Node Status', 'uc:run:d:node')],
]);

const showSslMenu = (ctx) => subMenu(ctx, '🔐 <b>SSL MANAGER</b> (Let\'s Encrypt)', [
  [b('Install SSL', 'uc:run:s:install'), b('Renew SSL', 'uc:run:s:renew')],
  [b('Check SSL', 'uc:run:s:check'), b('Check Expiration', 'uc:run:s:exp')],
  [b('Fix SSL', 'uc:run:s:fix'), b('SSL Status', 'uc:run:s:status')],
  [b('🧪 Simulasi Renew (dry-run)', 'uc:run:s:dry')],
]);

const showRpMenu = (ctx) => subMenu(ctx, '🌐 <b>REVERSE PROXY MANAGER</b> (Nginx → Wings)', [
  [b('📋 Status', 'uc:run:r:status'), b('🧪 Test (nginx -t)', 'uc:run:r:test')],
  [b('🛠 Terapkan/Perbaiki Proxy', 'uc:run:r:apply'), b('🔄 Reload Nginx', 'uc:run:r:reload')],
]);

const HELP = `❓ <b>HELP & DOKUMENTASI</b>

<b>Alur Install Wings</b>
1. Di Panel buat Node, buka tab <b>Configuration</b> → <b>Generate Token</b>.
2. /installwings → isi IP, SSH, Panel URL, Node ID, token, domain, mode.
3. Bot memeriksa VPS (read-only) lalu minta konfirmasi sebelum mengubah apa pun.
4. Progress tampil live; hasil diverifikasi dari internet, bukan sekadar "perintah selesai".

<b>Mode</b>
• Reverse Proxy (disarankan): Nginx 443 → Wings port internal. Di Panel: Daemon Port = <b>443</b>.
• Direct: Wings memakai port publik pilihan. Di Panel: Daemon Port = port itu.

<b>Keamanan</b>
• Gunakan SSH key sementara. Password/token dihapus dari chat & hanya di memori.
• Bot tidak menyimpan kredensial; riwayat hanya berisi metadata.
• Setelah selesai: hapus token Wings di Panel dan key SSH sementara.

<b>Firewall UpCloud</b>
UFW allow ≠ terbuka dari internet. Firewall UpCloud ada di luar VM; buka TCP 80/443/SFTP di panel UpCloud.

<b>Command</b>
/installpanel /installwings /diagnostics /checkwings /checkdocker /checknginx /checkssl /checkfirewall /serverstatus /history /ucmenu /cancel`;

// ── wizard ───────────────────────────────────────────────────────────────────
async function dropPrevKeyboard(ctx, s) {
  if (s.promptMsgId) await safe(tg(ctx).editMessageReplyMarkup(s.chatId, s.promptMsgId, undefined, { inline_keyboard: [] }));
  s.promptMsgId = null;
}

async function startFlow(ctx, flow, opts = {}) {
  const uid = ctx.from.id;
  sessions.clear(uid);
  const s = sessions.create(uid, flow, { chatId: chatIdOf(ctx), ...opts });
  if (flow === 'wings') await send(tg(ctx), s.chatId, '⚙️ <b>Install Pterodactyl Wings</b>\nSiapkan: VPS Ubuntu 22.04/24.04, domain node yang sudah mengarah ke VPS, serta Node & Configuration Token dari Panel.\nKetik /cancel kapan saja untuk membatalkan.');
  if (flow === 'panel') await send(tg(ctx), s.chatId, '📦 <b>Install Pterodactyl Panel</b>\nSiapkan: VPS Ubuntu 22.04/24.04 <b>baru</b> (bot tidak menimpa Panel yang sudah ada) dan domain yang sudah mengarah ke VPS.\nKetik /cancel kapan saja untuk membatalkan.');
  await promptNext(ctx, s);
}

async function promptNext(ctx, s, note = '') {
  const step = flows.nextStep(s);
  if (!step) return finalize(ctx, s);
  await dropPrevKeyboard(ctx, s);
  const { n, total } = flows.stepProgress(s);
  const rows = [];
  if (step.kind === 'choice') {
    step.choices(s.data).forEach((c, i) => rows.push([b(c.label, `uc:pick:${i}`)]));
  }
  if (step.defaultValue !== undefined) rows.push([b(`✅ Gunakan default (${step.defaultValue})`, 'uc:def')]);
  if (step.optional) rows.push([b('⏭ Lewati', 'uc:skip')]);
  rows.push([b('⬅️ Kembali', 'uc:back'), b('❌ Batal', 'uc:cancel')]);
  rows.push([b('🏠 Menu', 'uc:home')]);
  const sent = await send(tg(ctx), s.chatId, `${note ? `${note}\n\n` : ''}<i>Langkah ${n}/${total}</i>\n${step.ask(s.data)}`, rows);
  s.promptMsgId = sent.message_id;
}

function commit(s, step, res) {
  const entry = { key: step.key, also: [] };
  if (step.secret) sessions.setSecret(s, step.key, res.value); else s.data[step.key] = res.value;
  if (res.extra) {
    for (const [k, val] of Object.entries(res.extra.data || {})) { s.data[k] = val; entry.also.push(k); }
    for (const [k, val] of Object.entries(res.extra.secrets || {})) { sessions.setSecret(s, k, val); entry.also.push(k); }
  }
  s.order = s.order || [];
  s.order.push(entry);
  sessions.touch(s);
}

async function handleStepInput(ctx, s, step, raw) {
  const res = step.validate(raw, s.data);
  const sensitive = step.secret || (res.ok && res.extra && res.extra.secrets);
  let note = '';
  if (sensitive) {
    const del = await ctx.deleteMessage().then(() => true).catch(() => false);
    note = del ? '🔒 Diterima, disimpan terenkripsi di memori. Pesanmu sudah dihapus.' : '🔒 Diterima. ⚠️ Bot tidak bisa menghapus pesanmu — hapus manual dari chat.';
  }
  if (!res.ok) {
    await send(tg(ctx), s.chatId, `❌ ${h(res.error)}\nCoba lagi, atau gunakan tombol di pesan sebelumnya.`);
    return;
  }
  if (res.warn) note = `${note ? `${note}\n` : ''}⚠️ ${h(res.warn)}`;
  commit(s, step, res);
  await promptNext(ctx, s, note);
}

async function handleText(ctx) {
  const uid = ctx.from && ctx.from.id;
  if (!uid || !ctx.chat || ctx.chat.type !== 'private') return false;
  const s = sessions.get(uid);
  if (!s) return false;
  const text = ctx.message && ctx.message.text;
  if (typeof text !== 'string') return false;
  return serial(uid, async () => {
    if (s.awaiting) { await handleAwaiting(ctx, s, text); return true; }
    const step = flows.nextStep(s);
    if (!step) return false;
    if (step.kind === 'choice') { await send(tg(ctx), s.chatId, 'ℹ️ Pilih salah satu tombol pada pesan sebelumnya.'); return true; }
    sessions.touch(s);
    await handleStepInput(ctx, s, step, text);
    return true;
  });
}

async function back(ctx, s) {
  await dropPrevKeyboard(ctx, s);
  s.preflight = null;
  const last = (s.order || []).pop();
  if (!last) { sessions.clear(ctx.from.id); return showMenu(ctx, false); }
  for (const k of [last.key, ...last.also]) { delete s.data[k]; sessions.dropSecret(s, k); }
  await promptNext(ctx, s);
}

async function cancelWizard(ctx, msg = '❌ Dibatalkan. Data sesi dihapus dari memori.') {
  const uid = ctx.from.id;
  sessions.clear(uid);
  sessions.clearCreds(uid);
  pendingTrust.delete(uid);
  await send(tg(ctx), chatIdOf(ctx), msg, [[b('🏠 Menu UpCloud', 'uc:menu')]]);
}

// ── finalisasi wizard ─────────────────────────────────────────────────────────
async function finalize(ctx, s) {
  if (s.flow === 'wings' || s.flow === 'panel') return startPreflight(ctx, s);
  if (s.flow === 'target') {
    const secrets = sessions.revealAll(s);
    const d = s.data;
    const target = { ip: d.ip, sshPort: d.sshPort, sshUser: d.sshUser, auth: d.auth, domain: d.domain || null, ...(s.extraTarget || {}) };
    const action = s.action;
    const extra = s.extra || {};
    sessions.clear(ctx.from.id);
    sessions.saveCreds(ctx.from.id, target, secrets.sshSecret, secrets.sshPassphrase);
    return runAction(ctx, action, sessions.getCreds(ctx.from.id), extra);
  }
  return undefined;
}

function buildParams(s) {
  const secrets = sessions.revealAll(s);
  return s.flow === 'wings' ? flows.wingsParams(s, secrets) : flows.panelParams(s, secrets);
}

function wipe(params) { for (const k of ['token', 'sshSecret', 'sshPassphrase', 'adminPassword']) if (params[k]) params[k] = null; }

function preflightHtml(s, rep) {
  const d = s.data;
  const L = [];
  if (s.flow === 'wings') {
    const mode = flows.wingsMode(d);
    L.push('⚙️ <b>WINGS INSTALLATION</b>', '',
      `VPS: <code>${h(d.ip)}:${d.sshPort}</code> (${h(d.sshUser)})`,
      `OS: ${h(rep.info.os || '-')}`,
      `Panel: ${h(d.panelUrl)} · Node ID: ${d.nodeId}`,
      'Token: •••••• (terenkripsi, hanya di memori)',
      `Node Domain: <code>${h(d.domain)}</code>`,
      `Mode: ${h(flows.MODE_LABEL[mode])}`,
      mode === 'direct' ? `Port publik Wings: ${d.internalPort}` : `Public HTTPS: 443 → Internal: ${d.internalPort}`,
      `SFTP: ${d.sftpPort}`);
  } else {
    L.push('🖥 <b>PANEL INSTALLATION</b>', '',
      `VPS: <code>${h(d.ip)}:${d.sshPort}</code> (${h(d.sshUser)})`,
      `Domain: <code>${h(d.domain)}</code>`,
      `OS: ${h(rep.info.os || '-')}`,
      `SSL: ${d.sslChoice === 'yes' ? 'Enabled' : 'Disabled'}`,
      'Web Server: Nginx · PHP 8.3-FPM',
      `Database: MariaDB (${h(d.dbName)} / ${h(d.dbUser)})`,
      'Cache: Redis',
      `Admin: ${h(d.adminUser)} (${h(d.email)})`,
      `Versi Panel: ${h(cfg.PANEL_VERSION)}`);
  }
  L.push(`SSH host key: <code>${h(rep.info.hostFp || '-')}</code> ${rep.info.newHost ? '(baru dicatat — cocokkan dengan konsol UpCloud bila perlu)' : '(cocok dengan catatan)'}`);
  if (rep.warnings.length) L.push('', ...rep.warnings.map(w => `⚠️ ${h(w.text)}`));
  if (rep.blockers.length) {
    L.push('', '⛔ <b>Tidak bisa dilanjutkan:</b>');
    for (const bl of rep.blockers) L.push(`• ${h(bl.text)}${bl.fix ? `\n   💡 ${h(bl.fix)}` : ''}`);
  } else {
    L.push('', 'Semua pemeriksaan awal lolos. Bot <b>tidak</b> menghapus data VPS dan membackup file konfigurasi sebelum mengubahnya.');
  }
  return L.join('\n');
}

async function startPreflight(ctx, s) {
  const uid = ctx.from.id;
  await dropPrevKeyboard(ctx, s);
  const params = buildParams(s);
  const vpsKey = vpsKeyOf(params);
  const why = worker.canStart({ userId: uid, kind: 'light', vpsKey });
  if (why) { wipe(params); return send(tg(ctx), s.chatId, `⛔ ${h(why)}`, [[b('🔁 Coba lagi', 'uc:recheck'), b('❌ Batal', 'uc:cancel')]]); }
  const installer = s.flow === 'wings' ? wi : pi;
  const msg = await send(tg(ctx), s.chatId, '🔎 <b>Memeriksa VPS</b> (read-only: OS, resource, DNS, port, konektivitas)… ±15–40 detik.');
  const job = new Job({ userId: uid, chatId: s.chatId, kind: 'light', type: `preflight:${s.flow}`, vpsKey, label: 'preflight' });
  worker.submit(job, async () => {
    try {
      const rep = await installer.preflight(params);
      if (sessions.get(uid) !== s) return;
      s.preflight = rep;
      const rows = rep.blockers.length
        ? [[b('🔁 Periksa ulang', 'uc:recheck')], [b('✏️ Ulangi input', 'uc:redo'), b('❌ Batal', 'uc:cancel')]]
        : [[b('✅ START INSTALLATION', 'uc:go')], [b('✏️ Ulangi input', 'uc:redo'), b('❌ CANCEL', 'uc:cancel')]];
      await edit(tg(ctx), s.chatId, msg.message_id, preflightHtml(s, rep), rows);
    } catch (e) {
      if (sessions.get(uid) !== s) return;
      await handleConnectError(ctx, s.chatId, msg.message_id, e, [params.sshSecret, params.sshPassphrase, params.token, params.adminPassword], { kind: 'wizard' });
    } finally { wipe(params); }
  });
}

async function handleConnectError(ctx, chatId, msgId, e, secrets, trustCtx) {
  const d = describeError(e, secrets);
  logger.warn(`[UC] gagal: ${d.title} | ${scrub(String(d.detail || ''), secrets).replace(/\s+/g, ' ').slice(0, 200)}`);
  const rows = [];
  if (e instanceof HostKeyChangedError) {
    pendingTrust.set(ctx.from.id, { ...trustCtx, fp: e.seen });
    rows.push([b('🔐 Percayai fingerprint baru', 'uc:trust')]);
  }
  rows.push(trustCtx.kind === 'wizard' ? [b('✏️ Ulangi input', 'uc:redo'), b('❌ Batal', 'uc:cancel')] : [b('🏠 Menu', 'uc:menu')]);
  const html = `❌ <b>${h(d.title)}</b>${d.detail ? `\n<pre>${h(d.detail)}</pre>` : ''}${d.fix ? `\n💡 ${h(d.fix)}` : ''}`;
  if (!(await edit(tg(ctx), chatId, msgId, html, rows))) await send(tg(ctx), chatId, html, rows);
}

// ── eksekusi instalasi (worker heavy) ─────────────────────────────────────────
async function startInstall(ctx, s) {
  const uid = ctx.from.id;
  if (!s.preflight || (s.flow !== 'wings' && s.flow !== 'panel')) return send(tg(ctx), chatIdOf(ctx), 'ℹ️ Sesi tidak aktif. Mulai lagi dari menu.', [[b('🏠 Menu UpCloud', 'uc:menu')]]);
  if (s.preflight.blockers.length) return send(tg(ctx), s.chatId, '⛔ Masih ada masalah pada pemeriksaan awal. Perbaiki lalu periksa ulang.');
  if (Date.now() - s.preflight.at > PREFLIGHT_MAX_AGE) {
    await send(tg(ctx), s.chatId, '⏱ Hasil pemeriksaan sudah kedaluwarsa — memeriksa ulang dulu…');
    return startPreflight(ctx, s);
  }
  const type = s.flow;
  const params = buildParams(s);
  const target = {
    ip: params.ip, sshPort: params.sshPort, sshUser: params.sshUser, auth: params.auth, domain: params.domain,
    mode: type === 'wings' ? params.mode : null, panelUrl: type === 'wings' ? params.panelUrl : null,
    nodeId: type === 'wings' ? params.nodeId : null, internalPort: params.internalPort || null, sftpPort: params.sftpPort || null, email: params.email || null,
  };
  const vpsKey = vpsKeyOf(params);
  const why = worker.canStart({ userId: uid, kind: 'heavy', vpsKey });
  if (why) { wipe(params); return send(tg(ctx), s.chatId, `⛔ ${h(why)}`); }

  const job = new Job({ userId: uid, chatId: s.chatId, kind: 'heavy', type, vpsKey, label: `${type} ${params.domain}` });
  const username = (ctx.from.username || ctx.from.first_name || '').toString();
  sessions.saveCreds(uid, target, params.sshSecret, params.sshPassphrase);
  sessions.clear(uid);
  worker.submit(job, (j) => runInstall(ctx, j, type, params, target, username));
  await send(tg(ctx), job.chatId, '▶️ Instalasi dimulai di latar belakang. Bot tetap bisa dipakai; progress tampil di pesan berikutnya.');
}

async function runInstall(ctx, job, type, params, target, username) {
  const t = tg(ctx);
  const installer = type === 'wings' ? wi : pi;
  const title = installer.TITLE;
  const secrets = [params.token, params.sshSecret, params.sshPassphrase, params.adminPassword].filter(Boolean);
  let rec = null;
  try { rec = await history.create({ userId: job.userId, username, type, target }); } catch (e) { logger.warn(`[UC] history.create gagal: ${e.message}`); }
  const stopRows = [[b('🛑 Batalkan', `uc:stop:${job.id}`)]];
  let state = [];
  let statusText = 'STARTING';
  let first;
  try { first = await send(t, job.chatId, `<code>${h(renderChecklist(title, [], statusText))}</code>`, stopRows); } catch (e) { logger.error(`[UC] gagal kirim progress: ${e.message}`); wipe(params); return; }
  const reporter = new ProgressReporter(t, job.chatId, first.message_id, (final) => ({
    text: `<code>${h(renderChecklist(title, state, statusText))}</code>`,
    reply_markup: final ? undefined : kb(stopRows),
  }));
  statusText = 'RUNNING';
  if (rec) await safe(history.update(rec.id, { status: 'running', startedAt: new Date().toISOString() }));
  reporter.update();

  let out;
  try {
    out = await installer.install(params, job, (st) => { state = st; reporter.update(); });
  } catch (e) {
    out = { ctx: { p: params, warnings: [], backups: [], checks: {} }, result: { status: 'failed', state, failedIndex: Math.max(0, state.findIndex(x => x.status === 'run')), error: e } };
  }
  const { result } = out;
  state = result.state || state;
  const ok = result.status === 'success';
  statusText = ok ? 'SUCCESS' : (result.status === 'cancelled' ? 'CANCELLED' : 'FAILED');
  await reporter.finish();

  let finalHtml; let rows;
  if (ok) {
    finalHtml = installer.successHtml(out.ctx);
    rows = type === 'wings'
      ? [[b('📊 Check Node Status', 'uc:run:ns'), b('🔄 Restart Wings', 'uc:rw')], [b('🔍 Diagnostics', 'uc:diag'), b('🏠 Main Menu', 'uc:menu')]]
      : [[b('⚙️ Install Wings', 'uc:iwings'), b('🏠 Main Menu', 'uc:menu')]];
  } else if (result.status === 'cancelled') {
    finalHtml = '🛑 <b>Instalasi dibatalkan.</b> Langkah yang sudah selesai tidak di-rollback; tidak ada data VPS yang dihapus. Backup file lama (bila ada) tersimpan di VPS dengan akhiran <code>.uc-bak-*</code>.';
    rows = [[b('🏠 Main Menu', 'uc:menu'), b('📜 Riwayat', 'uc:hist')]];
  } else {
    const err = describeError(result.error, secrets);
    finalHtml = failureHtml({ title: type === 'wings' ? 'INSTALASI WINGS GAGAL' : 'INSTALASI PANEL GAGAL', failedStep: (state[result.failedIndex] || {}).title || '-', err, backups: out.ctx.backups || [] });
    rows = [[b('🔍 Diagnostics', 'uc:diag'), b('📜 Riwayat', 'uc:hist')], [b('🏠 Main Menu', 'uc:menu')]];
  }
  if (rec) {
    const errTxt = !ok && result.error ? describeError(result.error, secrets).title : null;
    await safe(history.update(rec.id, {
      status: ok ? 'success' : result.status === 'cancelled' ? 'cancelled' : 'failed',
      steps: state.map(x => ({ title: x.title, status: x.status })), error: errTxt, finishedAt: new Date().toISOString(),
    }));
  }
  await safe(db.logAudit({ action: `uc_${type}_${statusText.toLowerCase()}`, userId: job.userId, target: `${target.ip}:${target.sshPort}`, domain: target.domain, jobId: job.id }));
  wipe(params);
  sessions.extendCreds(job.userId);
  // Pesan akhir dikirim paling akhir: saat user menekan tombol lanjutan, lock VPS sudah (hampir) lepas.
  await safe(send(t, job.chatId, finalHtml, rows));
}

// ── aksi satu-kali (diagnostics, ssl, dst.) ───────────────────────────────────
async function requestAction(ctx, action, extra = {}) {
  const uid = ctx.from.id;
  const creds = sessions.getCreds(uid);
  if (creds) return runAction(ctx, action, creds, extra);
  const targets = await history.targetsByUser(uid, 5);
  sessions.clear(uid);
  const s = sessions.create(uid, 'pick', { chatId: chatIdOf(ctx), action });
  s.targets = targets; s.extra = extra;
  const rows = targets.map((x, i) => [b(`🖥 ${x.domain || x.ip} (${x.ip})`, `uc:t:${i}`)]);
  rows.push([b('➕ VPS baru', 'uc:tnew')], [b('🏠 Menu', 'uc:menu')]);
  await send(tg(ctx), s.chatId, '🖥 <b>Pilih VPS target</b>\nKredensial SSH tidak disimpan; kamu akan diminta password/key (disimpan terenkripsi di memori ±10 menit agar bisa menjalankan beberapa pemeriksaan berturut-turut).', rows);
}

async function runAction(ctx, action, creds, extra = {}) {
  const uid = ctx.from.id;
  const chatId = chatIdOf(ctx);
  const target = creds.target;
  const vpsKey = vpsKeyOf(target);
  const why = worker.canStart({ userId: uid, kind: 'light', vpsKey });
  if (why) return send(tg(ctx), chatId, `⛔ ${h(why)}`, [[b('🏠 Menu', 'uc:menu')]]);
  const job = new Job({ userId: uid, chatId, kind: 'light', type: `action:${action}`, vpsKey, label: action });
  const msg = await send(tg(ctx), chatId, `⏳ Menjalankan <b>${h(action)}</b> di <code>${h(target.ip)}</code>…`, [[b('🛑 Batal', `uc:stop:${job.id}`)]]);
  const params = { ip: target.ip, sshPort: target.sshPort, sshUser: target.sshUser, auth: target.auth, sshSecret: creds.sshSecret, sshPassphrase: creds.sshPassphrase || null, trustFp: extra.trustFp || null };
  worker.submit(job, async () => {
    let remote;
    try {
      remote = await wi.connectWithRetry(params);
      if (job.cancelled) return;
      const out = await actions.perform(action, remote, target, extra);
      const rows = [[b('🔁 Jalankan lagi', `uc:run:${action}`)]];
      if (out.offerUuid) rows.push([b('🔎 Baca firewall UpCloud (butuh UUID server)', 'uc:uuid')]);
      if (action.startsWith('d:') || action === 'ns') rows.push([b('🔄 Restart Wings', 'uc:rw')]);
      rows.push([b('🔀 Ganti VPS', 'uc:switch'), b('🏠 Menu', 'uc:menu')]);
      if (!(await edit(tg(ctx), chatId, msg.message_id, out.html, rows))) await send(tg(ctx), chatId, out.html, rows);
      sessions.extendCreds(uid);
    } catch (e) {
      logger.warn(`[UC] aksi ${action} gagal: ${scrub(String(e.message), [params.sshSecret]).slice(0, 160)}`);
      await handleConnectError(ctx, chatId, msg.message_id, e, [params.sshSecret, params.sshPassphrase], { kind: 'action', action });
    } finally {
      if (remote) remote.close();
      params.sshSecret = null; params.sshPassphrase = null;
    }
  });
}

// ── awaiting text (UUID UpCloud, admin) ───────────────────────────────────────
async function handleAwaiting(ctx, s, text) {
  const uid = ctx.from.id;
  const kind = s.awaiting;
  const input = text.trim();
  if (kind === 'uuid') {
    if (!fw.UUID_RE.test(input)) return void await send(tg(ctx), s.chatId, '❌ Format UUID tidak valid (contoh: 00a1b2c3-d4e5-f678-9abc-def012345678).');
    sessions.clear(uid);
    const creds = sessions.getCreds(uid);
    if (!creds) return void await requestAction(ctx, 'fw', { upcloudUuid: input });
    return void await runAction(ctx, 'fw', creds, { upcloudUuid: input });
  }
  if (['wl+', 'wl-', 'bl+', 'bl-'].includes(kind)) {
    if (!(await access.canUse(uid)).admin) { sessions.clear(uid); return void 0; }
    const id = parseInt(input, 10);
    if (!Number.isSafeInteger(id) || id <= 0) return void await send(tg(ctx), s.chatId, '❌ Kirim Telegram User ID berupa angka.');
    const fn = { 'wl+': access.addWhitelist, 'wl-': access.removeWhitelist, 'bl+': access.blockUser, 'bl-': access.unblockUser }[kind];
    await fn(id);
    sessions.clear(uid);
    await safe(db.logAudit({ action: `uc_admin_${kind}`, userId: uid, target: String(id) }));
    return void await send(tg(ctx), s.chatId, `✅ Selesai untuk user <code>${id}</code>.`, [[b('👥 Kelola User', 'uc:a:users'), b('🛠 Admin', 'uc:a')]]);
  }
  return undefined;
}

// ── riwayat ──────────────────────────────────────────────────────────────────
const STATUS_ICON = { success: '✅', failed: '❌', running: '⏳', queued: '🕒', cancelled: '🛑', partial: '⚠️' };
const fmtTime = (iso) => (iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '-');

async function showHistory(ctx, page = 0) {
  const per = 6;
  const uid = ctx.from.id;
  const total = await history.countByUser(uid);
  const list = await history.listByUser(uid, per, page * per);
  const lines = ['📜 <b>INSTALLATION HISTORY</b>', ''];
  if (!list.length) lines.push('Belum ada riwayat instalasi.');
  const rows = list.map(r => {
    lines.push(`${STATUS_ICON[r.status] || '•'} <b>${r.type === 'wings' ? 'Wings' : 'Panel'}</b> · ${h(r.domain || r.host)} · ${fmtTime(r.createdAt)}`);
    return [b(`${STATUS_ICON[r.status] || '•'} ${r.type} ${r.domain || r.host}`.slice(0, 60), `uc:h:${r.id}`)];
  });
  const nav = [];
  if (page > 0) nav.push(b('◀️', `uc:hist:${page - 1}`));
  if ((page + 1) * per < total) nav.push(b('▶️', `uc:hist:${page + 1}`));
  if (nav.length) rows.push(nav);
  await subMenu(ctx, lines.join('\n'), rows);
}

async function showHistoryItem(ctx, id) {
  const r = await history.get(id);
  if (!r || r.userId !== ctx.from.id) return send(tg(ctx), chatIdOf(ctx), '⚠️ Riwayat tidak ditemukan.');
  const lines = [`${STATUS_ICON[r.status] || '•'} <b>${r.type === 'wings' ? 'Wings' : 'Panel'}</b> — <code>${h(r.id)}</code>`, '',
    `VPS: <code>${h(r.host)}:${r.sshPort}</code>`, `Domain: ${h(r.domain || '-')}`, r.mode ? `Mode: ${h(r.mode)}` : null, r.panelUrl ? `Panel: ${h(r.panelUrl)}` : null,
    `Status: <b>${h(r.status)}</b>`, `Dibuat: ${fmtTime(r.createdAt)}`, `Selesai: ${fmtTime(r.finishedAt)}`].filter(Boolean);
  if (r.steps && r.steps.length) lines.push('', ...r.steps.map(x => `${({ ok: '✅', warn: '⚠️', fail: '❌', skip: '➖', pending: '▫️', run: '⏳' })[x.status] || '•'} ${h(x.title)}`));
  if (r.error) lines.push('', `Error: ${h(r.error)}`);
  lines.push('', '🔐 Riwayat tidak menyimpan password, token, atau private key.');
  await send(tg(ctx), chatIdOf(ctx), lines.join('\n'), [[b('◀️ Riwayat', 'uc:hist'), b('🏠 Menu', 'uc:menu')]]);
}

// ── admin ────────────────────────────────────────────────────────────────────
async function adminGuard(ctx, a) {
  if (!a.admin) { await safe(ctx.reply('⛔ Menu ini khusus admin.')); return false; }
  return true;
}

async function adminRoute(ctx, parts) {
  const sub = parts[2] || '';
  const adminRows = [[b('📈 Statistik', 'uc:a:stats'), b('🧾 Aktivitas', 'uc:a:act')], [b('👥 User & Whitelist', 'uc:a:users'), b('⚙️ Pengaturan', 'uc:a:set')], [b('🧵 Status Worker', 'uc:a:work')]];
  if (!sub) return subMenu(ctx, '🛠 <b>ADMIN — UPCLOUD INSTALLER</b>', adminRows);
  if (sub === 'stats') {
    const st = await history.stats();
    const users = await safe(db.getAllUsers()) || [];
    return subMenu(ctx, `📈 <b>Statistik</b>\n\nTotal pengguna bot: <b>${Array.isArray(users) ? users.length : '-'}</b>\nPengguna installer: <b>${st.users}</b>\nTotal instalasi: <b>${st.total}</b>\n✅ Berhasil: <b>${st.success}</b>\n❌ Gagal: <b>${st.failed}</b>\n🛑 Dibatalkan: <b>${st.cancelled}</b>\n⏳ Berjalan/antre: <b>${st.running}</b>`, [[b('⬅️ Admin', 'uc:a')]]);
  }
  if (sub === 'act') {
    const rec = await history.recent(10);
    const lines = ['🧾 <b>Aktivitas terbaru</b>', '', ...(rec.length ? rec.map(r => `${STATUS_ICON[r.status] || '•'} ${r.type} · ${h(r.domain || r.host)} · user <code>${r.userId}</code> · ${fmtTime(r.createdAt)}`) : ['Belum ada aktivitas.'])];
    return subMenu(ctx, lines.join('\n'), [[b('⬅️ Admin', 'uc:a')]]);
  }
  if (sub === 'users') {
    const s = await access.getSettings();
    return subMenu(ctx, `👥 <b>User & Whitelist</b>\n\nWhitelist (${s.whitelist.length}): ${s.whitelist.length ? s.whitelist.map(x => `<code>${x}</code>`).join(', ') : '-'}\nDiblokir (${s.blocked.length}): ${s.blocked.length ? s.blocked.map(x => `<code>${x}</code>`).join(', ') : '-'}\n\nAdmin/owner bot selalu punya akses.`, [
      [b('➕ Whitelist', 'uc:a:wl+'), b('➖ Whitelist', 'uc:a:wl-')],
      [b('🚫 Blokir', 'uc:a:bl+'), b('✅ Buka blokir', 'uc:a:bl-')], [b('⬅️ Admin', 'uc:a')]]);
  }
  if (['wl+', 'wl-', 'bl+', 'bl-'].includes(sub)) {
    sessions.clear(ctx.from.id);
    const s = sessions.create(ctx.from.id, 'await', { chatId: chatIdOf(ctx) });
    s.awaiting = sub;
    return send(tg(ctx), s.chatId, 'Kirim <b>Telegram User ID</b> (angka) user yang dimaksud.', [[b('❌ Batal', 'uc:cancel')]]);
  }
  if (sub === 'set') {
    const s = await access.getSettings();
    return subMenu(ctx, `⚙️ <b>Pengaturan</b>\n\nAkses terbuka untuk semua user: <b>${s.openAccess ? 'AKTIF ⚠️' : 'mati'}</b>\nFitur dinonaktifkan: <b>${s.disabled ? 'ya' : 'tidak'}</b>\nMax instalasi paralel: <b>${cfg.MAX_HEAVY_JOBS}</b> · pemeriksaan paralel: <b>${cfg.MAX_LIGHT_JOBS}</b>\nPanel versi: <b>${h(cfg.PANEL_VERSION)}</b> · Wings: <b>${h(cfg.WINGS_VERSION)}</b>\nIP private diizinkan: <b>${cfg.ALLOW_PRIVATE_TARGETS ? 'ya ⚠️' : 'tidak'}</b>\n\n⚠️ Akses terbuka membuat bot bisa dipakai siapa pun untuk SSH ke IP apa pun — hanya aktifkan jika paham risikonya.`, [
      [b(s.openAccess ? '🔒 Matikan akses terbuka' : '🔓 Aktifkan akses terbuka', 'uc:a:open')],
      [b(s.disabled ? '▶️ Aktifkan fitur' : '⏸ Nonaktifkan fitur', 'uc:a:dis')], [b('⬅️ Admin', 'uc:a')]]);
  }
  if (sub === 'open' || sub === 'dis') {
    const s = await access.getSettings();
    if (sub === 'open') await access.setOpenAccess(!s.openAccess); else await access.setDisabled(!s.disabled);
    await safe(db.logAudit({ action: `uc_admin_${sub}`, userId: ctx.from.id }));
    return adminRoute(ctx, ['uc', 'a', 'set']);
  }
  if (sub === 'work') {
    const st = worker.status();
    const lines = ['🧵 <b>Status Worker</b>', '', `Instalasi: ${st.heavy.running}/${st.heavy.max} berjalan, ${st.heavy.queued} antre`, `Pemeriksaan: ${st.light.running}/${st.light.max} berjalan, ${st.light.queued} antre`, ''];
    if (!st.jobs.length) lines.push('Tidak ada job aktif.');
    for (const j of st.jobs) lines.push(`• <code>${j.id}</code> ${h(j.type)} · user ${j.userId} · ${j.status} · ${j.secs}s${j.progress.total ? ` · ${j.progress.done}/${j.progress.total}` : ''}`);
    return subMenu(ctx, lines.join('\n'), [[b('🔄 Refresh', 'uc:a:work'), b('⬅️ Admin', 'uc:a')]]);
  }
  return undefined;
}

// ── router callback ──────────────────────────────────────────────────────────
async function route(ctx, data, a) {
  const uid = ctx.from.id;
  const parts = data.split(':');
  const cmd = parts[1];
  const s = sessions.get(uid);

  switch (cmd) {
    case 'menu': case 'home': return showMenu(ctx, a.admin, true);
    case 'ipanel': return startFlow(ctx, 'panel');
    case 'iwings': return startFlow(ctx, 'wings');
    case 'diag': return showDiagMenu(ctx);
    case 'ssl': return showSslMenu(ctx);
    case 'rp': return showRpMenu(ctx);
    case 'fw': return requestAction(ctx, 'fw');
    case 'ss': return requestAction(ctx, 'ss');
    case 'hist': return showHistory(ctx, parseInt(parts[2] || '0', 10) || 0);
    case 'h': return showHistoryItem(ctx, parts.slice(2).join(':'));
    case 'help': return subMenu(ctx, HELP, []);
    case 'run': return requestAction(ctx, parts.slice(2).join(':'));
    case 'a': if (!(await adminGuard(ctx, a))) return undefined; return adminRoute(ctx, parts);
    case 'cancel': return cancelWizard(ctx);
    case 'switch': sessions.clearCreds(uid); return showMenu(ctx, a.admin);
    case 'stop': {
      const j = worker.get(parts[2]);
      if (!j || j.userId !== uid) return send(tg(ctx), chatIdOf(ctx), 'ℹ️ Job tidak ditemukan / sudah selesai.');
      j.cancel();
      return send(tg(ctx), chatIdOf(ctx), '🛑 Pembatalan diminta — berhenti setelah langkah yang sedang berjalan selesai (tidak ada rollback & tidak ada data yang dihapus).');
    }
    case 'rw':
      return send(tg(ctx), chatIdOf(ctx), '🔄 <b>Restart Wings?</b>\nKoneksi Panel↔Wings terputus sebentar. Container game umumnya tetap berjalan.', [[b('✅ Ya, restart', 'uc:run:rw'), b('❌ Batal', 'uc:menu')]]);
    case 'uuid': {
      sessions.clear(uid);
      const w = sessions.create(uid, 'await', { chatId: chatIdOf(ctx) });
      w.awaiting = 'uuid';
      return send(tg(ctx), w.chatId, '🔎 Kirim <b>UUID server UpCloud</b> (panel UpCloud → server → Overview). Bot membaca aturan firewall lewat API resmi (hanya baca).', [[b('❌ Batal', 'uc:cancel')]]);
    }
    case 'trust': {
      const p = pendingTrust.get(uid);
      if (!p) return send(tg(ctx), chatIdOf(ctx), 'ℹ️ Tidak ada permintaan yang menunggu.');
      pendingTrust.delete(uid);
      if (p.kind === 'wizard' && s) { s.trustFp = p.fp; return startPreflight(ctx, s); }
      const creds = sessions.getCreds(uid);
      if (p.kind === 'action' && creds) return runAction(ctx, p.action, creds, { trustFp: p.fp });
      return send(tg(ctx), chatIdOf(ctx), 'ℹ️ Sesi sudah berakhir. Ulangi dari menu.', [[b('🏠 Menu', 'uc:menu')]]);
    }
    default: break;
  }

  // Tombol wizard (butuh sesi aktif)
  if (!s) return send(tg(ctx), chatIdOf(ctx), '⌛ Sesi berakhir atau sudah selesai. Mulai lagi dari menu.', [[b('🏠 Menu UpCloud', 'uc:menu')]]);
  sessions.touch(s);
  if (cmd === 'back') return back(ctx, s);
  if (cmd === 'go') return startInstall(ctx, s);
  if (cmd === 'recheck') return startPreflight(ctx, s);
  if (cmd === 'redo') {
    const flow = s.flow;
    return startFlow(ctx, flow);
  }
  if (cmd === 'tnew') {
    const action = s.action; const extra = s.extra;
    sessions.clear(uid);
    const t = sessions.create(uid, 'target', { chatId: chatIdOf(ctx), action }); t.extra = extra;
    return promptNext(ctx, t);
  }
  if (cmd === 't') {
    const target = (s.targets || [])[parseInt(parts[2], 10)];
    if (!target) return send(tg(ctx), chatIdOf(ctx), '⚠️ Pilihan tidak valid.');
    const action = s.action; const extra = s.extra;
    sessions.clear(uid);
    const t = sessions.create(uid, 'target', { chatId: chatIdOf(ctx), action, prefill: { ip: target.ip, sshPort: target.sshPort, sshUser: target.sshUser, domain: target.domain || null } });
    t.extra = extra; t.extraTarget = { mode: target.mode, panelUrl: target.panelUrl, internalPort: target.internalPort, sftpPort: target.sftpPort };
    return promptNext(ctx, t);
  }
  const step = flows.nextStep(s);
  if (cmd === 'def' && step && step.defaultValue !== undefined) {
    const res = step.validate(String(step.defaultValue), s.data);
    if (!res.ok) return send(tg(ctx), s.chatId, `❌ ${h(res.error)}`);
    commit(s, step, res);
    return promptNext(ctx, s);
  }
  if (cmd === 'skip' && step && step.optional) {
    commit(s, step, { ok: true, value: null });
    return promptNext(ctx, s);
  }
  if (cmd === 'pick' && step && step.kind === 'choice') {
    const choice = step.choices(s.data)[parseInt(parts[2], 10)];
    if (!choice) return undefined;
    commit(s, step, { ok: true, value: choice.value });
    return promptNext(ctx, s);
  }
  return undefined;
}

async function handleCallback(ctx) {
  const data = ctx.callbackQuery && ctx.callbackQuery.data;
  if (!data || !data.startsWith('uc:')) return false;
  await safe(ctx.answerCbQuery());
  const a = await guard(ctx);
  if (!a) return true;
  try {
    await serial(ctx.from.id, () => route(ctx, data, a));
  } catch (e) {
    logger.error(`[UC] callback ${data} error: ${scrub(String(e.stack || e.message)).slice(0, 300)}`);
    await safe(ctx.reply('⚠️ Terjadi kesalahan internal. Coba lagi dari menu.'));
  }
  return true;
}

// ── command ──────────────────────────────────────────────────────────────────
function registerCommands(bot) {
  const cmd = (name, fn) => bot.command(name, async (ctx) => {
    const a = await guard(ctx);
    if (!a) return;
    try { await serial(ctx.from.id, () => fn(ctx, a)); } catch (e) {
      logger.error(`[UC] /${name} error: ${scrub(String(e.stack || e.message)).slice(0, 300)}`);
      await safe(ctx.reply('⚠️ Terjadi kesalahan internal. Coba lagi.'));
    }
  });
  cmd('ucmenu', (ctx, a) => showMenu(ctx, a.admin));
  cmd('installpanel', (ctx) => startFlow(ctx, 'panel'));
  cmd('installwings', (ctx) => startFlow(ctx, 'wings'));
  cmd('diagnostics', (ctx) => showDiagMenu(ctx));
  cmd('checkwings', (ctx) => requestAction(ctx, 'd:wings'));
  cmd('checkdocker', (ctx) => requestAction(ctx, 'd:docker'));
  cmd('checknginx', (ctx) => requestAction(ctx, 'd:nginx'));
  cmd('checkssl', (ctx) => requestAction(ctx, 'd:ssl'));
  cmd('checkfirewall', (ctx) => requestAction(ctx, 'fw'));
  cmd('serverstatus', (ctx) => requestAction(ctx, 'ss'));
  cmd('history', (ctx) => showHistory(ctx, 0));
  // /cancel selalu boleh (membatalkan sesi sendiri), tidak perlu whitelist.
  bot.command('cancel', async (ctx) => {
    const uid = ctx.from.id;
    const had = Boolean(sessions.get(uid)) || Boolean(sessions.getCreds(uid));
    const stopped = worker.cancelByUser(uid);
    sessions.clear(uid); sessions.clearCreds(uid); pendingTrust.delete(uid);
    try { await db.clearSession(uid); } catch (_) {}
    await safe(ctx.reply(had || stopped
      ? `✅ Dibatalkan. Sesi & kredensial dihapus dari memori.${stopped ? `\n🛑 ${stopped} proses berjalan diminta berhenti setelah langkah saat ini.` : ''}`
      : 'ℹ️ Tidak ada proses yang sedang berjalan.'));
  });
}

// Tombol di menu utama bot (hanya untuk yang punya akses).
async function menuButtonFor(userId) {
  try { return (await access.canUse(userId)).ok ? [b('🖥 UpCloud Installer', 'uc:menu')] : null; } catch (_) { return null; }
}

async function init() {
  try { const n = await history.markStaleRunning(); if (n) logger.warn(`[UC] ${n} job lama ditandai gagal (bot restart)`); } catch (e) { logger.warn(`[UC] init: ${e.message}`); }
}

module.exports = { handleCallback, handleText, registerCommands, menuButtonFor, init, _internals: { route, serial, preflightHtml, menuRows } };
