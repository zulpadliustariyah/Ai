'use strict';

// installation_history: riwayat & status proses. TIDAK PERNAH menyimpan credential/token.
const db = require('../database');
const { scrub } = require('./shell');

let chain = Promise.resolve();
const locked = (fn) => { const run = chain.then(() => fn()); chain = run.catch(() => {}); return run; };
const MAX = 2000;

const clean = (v) => (typeof v === 'string' ? scrub(v).slice(0, 500) : v);
const newId = () => `UC-${Date.now().toString(36).toUpperCase()}${Math.floor(Math.random() * 1296).toString(36).toUpperCase()}`;

function create({ userId, username, type, target }) {
  return locked(async () => {
    const list = await db.read('uc_installations');
    const rec = {
      id: newId(), userId, username: username || '', type,
      host: target.ip, sshPort: target.sshPort, sshUser: target.sshUser,
      domain: target.domain || null, mode: target.mode || null, panelUrl: target.panelUrl || null,
      nodeId: target.nodeId || null, internalPort: target.internalPort || null, sftpPort: target.sftpPort || null,
      status: 'queued', steps: [], error: null, createdAt: new Date().toISOString(), startedAt: null, finishedAt: null,
    };
    list.push(rec);
    if (list.length > MAX) list.splice(0, list.length - MAX);
    await db.write('uc_installations', list);
    return rec;
  });
}

function update(id, patch) {
  return locked(async () => {
    const list = await db.read('uc_installations');
    const rec = list.find(r => r.id === id);
    if (!rec) return null;
    for (const [k, val] of Object.entries(patch)) rec[k] = Array.isArray(val) ? val.map(x => (typeof x === 'object' ? x : clean(x))) : clean(val);
    await db.write('uc_installations', list);
    return rec;
  });
}

const all = async () => db.read('uc_installations');
const get = async (id) => (await all()).find(r => r.id === id) || null;
const listByUser = async (userId, limit = 10, offset = 0) => (await all()).filter(r => r.userId === userId).reverse().slice(offset, offset + limit);
const countByUser = async (userId) => (await all()).filter(r => r.userId === userId).length;

// Target VPS unik milik user (untuk memilih ulang di Diagnostics tanpa mengetik lagi).
async function targetsByUser(userId, limit = 5) {
  const seen = new Set();
  const out = [];
  for (const r of (await all()).filter(x => x.userId === userId).reverse()) {
    const key = `${r.host}:${r.sshPort}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ip: r.host, sshPort: r.sshPort, sshUser: r.sshUser, domain: r.domain, mode: r.mode, panelUrl: r.panelUrl, internalPort: r.internalPort, sftpPort: r.sftpPort });
    if (out.length >= limit) break;
  }
  return out;
}

async function stats() {
  const list = await all();
  const users = new Set(list.map(r => r.userId));
  const by = (s) => list.filter(r => r.status === s).length;
  return { total: list.length, success: by('success'), failed: by('failed'), running: by('running') + by('queued'), cancelled: by('cancelled'), partial: by('partial'), users: users.size };
}

const recent = async (n = 10) => (await all()).slice(-n).reverse();

async function markStaleRunning() {
  // Setelah bot restart, job yang tadinya running tidak mungkin lanjut → tandai gagal.
  return locked(async () => {
    const list = await db.read('uc_installations');
    let n = 0;
    for (const r of list) {
      if (r.status === 'running' || r.status === 'queued') {
        r.status = 'failed'; r.error = 'Terputus karena bot restart'; r.finishedAt = new Date().toISOString(); n++;
      }
    }
    if (n) await db.write('uc_installations', list);
    return n;
  });
}

module.exports = { create, update, get, listByUser, countByUser, targetsByUser, stats, recent, all, markStaleRunning };
