'use strict';

// Pembatasan akses berdasarkan Telegram User ID + manajemen whitelist/blokir/pengaturan.
const db = require('../database');

let chain = Promise.resolve();
const locked = (fn) => { const run = chain.then(() => fn()); chain = run.catch(() => {}); return run; };

const DEFAULTS = { whitelist: [], blocked: [], openAccess: false, disabled: false };

async function getSettings() {
  const raw = await db.read('uc_settings');
  const s = raw && !Array.isArray(raw) && typeof raw === 'object' ? raw : {};
  return { ...DEFAULTS, ...s, whitelist: s.whitelist || [], blocked: s.blocked || [] };
}

const mutate = (fn) => locked(async () => { const s = await getSettings(); fn(s); await db.write('uc_settings', s); return s; });

async function canUse(userId) {
  if (await db.isAdmin(userId)) return { ok: true, admin: true };
  const s = await getSettings();
  if (s.disabled) return { ok: false, reason: 'Fitur UpCloud Installer sedang dinonaktifkan oleh admin.' };
  if (s.blocked.includes(userId)) return { ok: false, reason: 'Akses UpCloud Installer kamu diblokir.' };
  if (s.openAccess || s.whitelist.includes(userId)) return { ok: true, admin: false };
  return { ok: false, reason: 'Fitur ini hanya untuk admin/owner dan user yang di-whitelist. Hubungi admin untuk meminta akses.' };
}

const addWhitelist = (id) => mutate(s => { if (!s.whitelist.includes(id)) s.whitelist.push(id); s.blocked = s.blocked.filter(x => x !== id); });
const removeWhitelist = (id) => mutate(s => { s.whitelist = s.whitelist.filter(x => x !== id); });
const blockUser = (id) => mutate(s => { if (!s.blocked.includes(id)) s.blocked.push(id); s.whitelist = s.whitelist.filter(x => x !== id); });
const unblockUser = (id) => mutate(s => { s.blocked = s.blocked.filter(x => x !== id); });
const setOpenAccess = (on) => mutate(s => { s.openAccess = Boolean(on); });
const setDisabled = (on) => mutate(s => { s.disabled = Boolean(on); });

module.exports = { getSettings, canUse, addWhitelist, removeWhitelist, blockUser, unblockUser, setOpenAccess, setDisabled };
