'use strict';

// installation_worker: antrean job latar belakang (bot tetap responsif), lock per-VPS,
// satu job instalasi per user, pembatalan, dan reporter progress (editMessageText dengan throttle).
const cfg = require('./config');
const logger = require('../logger');

const jobs = new Map();          // id -> job
const queues = { heavy: [], light: [] };
const running = { heavy: 0, light: 0 };
const vpsLocks = new Map();      // "ip:port" -> { heavy: jobId|null, light: n }
let seq = 0;

class Job {
  constructor({ userId, chatId, kind = 'light', type, vpsKey, label }) {
    this.id = `J${Date.now().toString(36)}${(++seq).toString(36)}`;
    this.userId = userId; this.chatId = chatId; this.kind = kind; this.type = type;
    this.vpsKey = vpsKey; this.label = label || type;
    this.status = 'queued'; this.cancelled = false;
    this.createdAt = Date.now(); this.startedAt = null; this.finishedAt = null;
    this.progress = { done: 0, total: 0, current: '' };
    this.onCancel = null;
  }

  cancel() {
    if (this.cancellable === false) return;
    this.cancelled = true;
    if (this.onCancel) { try { this.onCancel(); } catch (_) {} }
  }
}

function lockOf(key) {
  if (!vpsLocks.has(key)) vpsLocks.set(key, { heavy: null, light: 0 });
  return vpsLocks.get(key);
}

// Mengembalikan null bila boleh, atau alasan penolakan.
function canStart({ userId, kind, vpsKey }) {
  if (kind === 'heavy') {
    for (const j of jobs.values()) if (j.userId === userId && j.kind === 'heavy' && j.status !== 'done') return 'Kamu masih punya instalasi yang sedang berjalan. Tunggu selesai atau batalkan dulu.';
  }
  const l = vpsLocks.get(vpsKey);
  if (l) {
    if (l.heavy) return 'Sudah ada instalasi aktif pada VPS ini. Satu instalasi per VPS agar tidak konflik.';
    if (kind === 'heavy' && l.light > 0) return 'Masih ada pemeriksaan yang berjalan di VPS ini. Coba lagi beberapa detik lagi.';
  }
  return null;
}

function submit(job, runner) {
  const l = lockOf(job.vpsKey);
  if (job.kind === 'heavy') l.heavy = job.id; else l.light++;
  jobs.set(job.id, job);
  queues[job.kind].push({ job, runner });
  pump(job.kind);
  return job;
}

function release(job) {
  const l = vpsLocks.get(job.vpsKey);
  if (!l) return;
  if (job.kind === 'heavy' && l.heavy === job.id) l.heavy = null;
  if (job.kind === 'light') l.light = Math.max(0, l.light - 1);
  if (!l.heavy && l.light === 0) vpsLocks.delete(job.vpsKey);
}

function pump(kind) {
  const max = kind === 'heavy' ? cfg.MAX_HEAVY_JOBS : cfg.MAX_LIGHT_JOBS;
  while (running[kind] < max && queues[kind].length) {
    const { job, runner } = queues[kind].shift();
    if (job.cancelled) { finish(job); continue; }
    running[kind]++;
    job.status = 'running';
    job.startedAt = Date.now();
    setImmediate(async () => {
      try { await runner(job); } catch (e) { logger.error(`[UC] job ${job.id} runner error: ${e.message}`); }
      finally { running[kind]--; finish(job); pump(kind); }
    });
  }
}

function finish(job) {
  job.status = 'done';
  job.finishedAt = Date.now();
  release(job);
  setTimeout(() => jobs.delete(job.id), 10 * 60 * 1000).unref?.();
}

const get = (id) => jobs.get(id) || null;
function cancelByUser(userId) {
  let n = 0;
  for (const j of jobs.values()) if (j.userId === userId && j.status !== 'done' && j.cancellable !== false) { j.cancel(); n++; }
  return n;
}

function status() {
  const list = [...jobs.values()].filter(j => j.status !== 'done');
  return {
    heavy: { running: running.heavy, queued: queues.heavy.length, max: cfg.MAX_HEAVY_JOBS },
    light: { running: running.light, queued: queues.light.length, max: cfg.MAX_LIGHT_JOBS },
    jobs: list.map(j => ({ id: j.id, userId: j.userId, type: j.type, kind: j.kind, status: j.status, label: j.label, secs: Math.round((Date.now() - (j.startedAt || j.createdAt)) / 1000), progress: j.progress })),
  };
}

// ── Reporter progress: satu pesan, diperbarui berkala (bukan spam pesan baru) ────
class ProgressReporter {
  constructor(telegram, chatId, messageId, render, { minInterval = cfg.PROGRESS_MIN_INTERVAL_MS } = {}) {
    this.tg = telegram; this.chatId = chatId; this.messageId = messageId; this.render = render;
    this.minInterval = minInterval; this.lastSent = 0; this.lastText = ''; this.timer = null;
    this.blockedUntil = 0; this.stopped = false; this.inflight = Promise.resolve();
  }

  update() {
    if (this.stopped) return;
    const wait = Math.max(this.minInterval - (Date.now() - this.lastSent), this.blockedUntil - Date.now(), 0);
    if (this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; this.inflight = this.flush(); }, wait);
  }

  async flush(final = false) {
    const { text, reply_markup } = this.render(final);
    if (text === this.lastText && !final) return;
    this.lastSent = Date.now();
    try {
      await this.tg.editMessageText(this.chatId, this.messageId, undefined, text, { parse_mode: 'HTML', reply_markup, disable_web_page_preview: true });
      this.lastText = text;
    } catch (e) {
      const desc = String(e.description || e.message || '');
      if (/message is not modified/i.test(desc)) { this.lastText = text; return; }
      const retry = e.parameters && e.parameters.retry_after;
      if (retry) this.blockedUntil = Date.now() + retry * 1000;
      else logger.warn(`[UC] progress edit gagal: ${desc.slice(0, 120)}`);
    }
  }

  async finish() {
    this.stopped = true;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.inflight;
    if (Date.now() < this.blockedUntil) await new Promise(r => setTimeout(r, this.blockedUntil - Date.now()));
    this.stopped = false;
    await this.flush(true);
    this.stopped = true;
  }
}

// ── Pipeline langkah-demi-langkah ─────────────────────────────────────────────
// steps: [{ id, title, skip?(ctx), run(ctx) → {note?, warn?}|void }]
async function runPipeline({ job, steps, ctx, onUpdate }) {
  const state = steps.map(s => ({ id: s.id, title: s.title, status: 'pending', note: '' }));
  job.progress.total = steps.length;
  const tick = () => { job.progress.done = state.filter(s => ['ok', 'warn', 'skip'].includes(s.status)).length; onUpdate && onUpdate(state); };
  for (let i = 0; i < steps.length; i++) {
    if (job.cancelled) {
      for (let j = i; j < steps.length; j++) state[j].status = 'skip';
      tick();
      return { status: 'cancelled', state };
    }
    const s = steps[i];
    if (s.skip && s.skip(ctx)) { state[i].status = 'skip'; tick(); continue; }
    state[i].status = 'run';
    job.progress.current = s.title;
    tick();
    try {
      const r = await s.run(ctx);
      state[i].status = r && r.warn ? 'warn' : 'ok';
      state[i].note = (r && (r.warn || r.note)) || '';
      if (r && r.warn) ctx.warnings.push(`${s.title}: ${r.warn}`);
    } catch (e) {
      state[i].status = 'fail';
      tick();
      return { status: 'failed', state, failedIndex: i, error: e };
    }
    tick();
  }
  return { status: 'success', state };
}

const MARK = { pending: '[ ]', run: '[…]', ok: '[✓]', warn: '[!]', fail: '[✗]', skip: '[-]' };
function renderChecklist(title, state, statusText) {
  const done = state.filter(s => ['ok', 'warn', 'skip'].includes(s.status)).length;
  const pct = state.length ? Math.round((done / state.length) * 100) : 0;
  const lines = state.map(s => `${MARK[s.status]} ${s.title}`);
  return `${title}\n\n${lines.join('\n')}\n\nProgress: ${pct}%\n\nStatus: ${statusText}`;
}

module.exports = { Job, submit, canStart, get, cancelByUser, status, ProgressReporter, runPipeline, renderChecklist, _jobs: jobs };
