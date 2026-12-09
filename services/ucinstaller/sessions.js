'use strict';

// user_sessions: sesi wizard per-user, SEPENUHNYA di memori. Rahasia (SSH password/key, token,
// password admin) dienkripsi AES-256-GCM dengan kunci acak per-proses → tidak pernah ke disk.
const crypto = require('crypto');
const cfg = require('./config');

const KEY = crypto.randomBytes(32);
const sessions = new Map();   // userId -> wizard session
const credCache = new Map();  // userId -> kredensial SSH sementara (untuk tombol lanjutan)

function enc(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return { iv, tag: c.getAuthTag(), ct };
}

function dec(box) {
  const d = crypto.createDecipheriv('aes-256-gcm', KEY, box.iv);
  d.setAuthTag(box.tag);
  return Buffer.concat([d.update(box.ct), d.final()]).toString('utf8');
}

function create(userId, flow, { chatId, prefill = {}, action = null } = {}) {
  const s = {
    userId, flow, chatId, action,
    data: { ...prefill }, secrets: {},
    promptMsgId: null, lastActive: Date.now(), createdAt: Date.now(),
    preflight: null, awaiting: null,
  };
  sessions.set(userId, s);
  return s;
}

const get = (userId) => {
  const s = sessions.get(userId);
  if (!s) return null;
  if (Date.now() - s.lastActive > cfg.WIZARD_TTL_MS) { clear(userId); return null; }
  return s;
};

const touch = (s) => { s.lastActive = Date.now(); };
const setSecret = (s, name, plain) => { s.secrets[name] = enc(plain); touch(s); };
const hasSecret = (s, name) => Boolean(s.secrets[name]);
const getSecret = (s, name) => (s.secrets[name] ? dec(s.secrets[name]) : null);
const dropSecret = (s, name) => { delete s.secrets[name]; };

function revealAll(s) {
  const out = {};
  for (const k of Object.keys(s.secrets)) out[k] = dec(s.secrets[k]);
  return out;
}

function clear(userId) {
  const s = sessions.get(userId);
  if (s) { for (const k of Object.keys(s.secrets)) s.secrets[k] = null; s.secrets = {}; s.data = {}; }
  sessions.delete(userId);
}

// ── cache kredensial (TTL pendek) ─────────────────────────────────────────────
function saveCreds(userId, target, sshSecret, sshPassphrase = null) {
  credCache.set(userId, {
    target: { ...target }, box: enc(sshSecret), pbox: sshPassphrase ? enc(sshPassphrase) : null, expiresAt: Date.now() + cfg.CRED_TTL_MS,
  });
}

function getCreds(userId) {
  const c = credCache.get(userId);
  if (!c) return null;
  if (Date.now() > c.expiresAt) { credCache.delete(userId); return null; }
  return { target: c.target, sshSecret: dec(c.box), sshPassphrase: c.pbox ? dec(c.pbox) : null, expiresAt: c.expiresAt };
}

function extendCreds(userId) {
  const c = credCache.get(userId);
  if (c) c.expiresAt = Date.now() + cfg.CRED_TTL_MS;
}

const clearCreds = (userId) => credCache.delete(userId);

function sweep() {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastActive > cfg.WIZARD_TTL_MS) clear(id);
  for (const [id, c] of credCache) if (now > c.expiresAt) credCache.delete(id);
}
const timer = setInterval(sweep, 60 * 1000);
if (timer.unref) timer.unref();

module.exports = {
  create, get, touch, clear, setSecret, hasSecret, getSecret, dropSecret, revealAll,
  saveCreds, getCreds, extendCreds, clearCreds, sweep, _size: () => sessions.size,
};
