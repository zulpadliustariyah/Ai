'use strict';

const fs = require('fs/promises');
const path = require('path');
const { randomUUID } = require('crypto');
const logger = require('./logger');

const DB_DIR = process.env.DB_DIR || path.join(__dirname, '..', 'database');

const DB_FILES = {
  users: 'users.json',
  admins: 'admins.json',
  owner: 'owner.json',
  reseller: 'reseller.json',
  premium: 'premium.json',
  blacklist: 'blacklist.json',
  claims: 'claims.json',
  servers: 'servers.json',
  groups: 'groups.json',
  required_groups: 'required_groups.json',
  share_logs: 'share_logs.json',
  voucher: 'voucher.json',
  referral: 'referral.json',
  leaderboard: 'leaderboard.json',
  cooldown: 'cooldown.json',
  sessions: 'sessions.json',
  activity_logs: 'activity_logs.json',
  audit_logs: 'audit_logs.json',
  security_logs: 'security_logs.json',
  packages: 'packages.json',
  settings: 'settings.json',
  wallet_tx: 'wallet_tx.json',
  deposits: 'deposits.json',
  withdrawals: 'withdrawals.json',
  node_sales: 'node_sales.json',
  catalog: 'catalog.json',
  orders: 'orders.json',
  windows_installs: 'windows_installs.json',
  uc_installations: 'uc_installations.json',
  uc_hosts: 'uc_hosts.json',
  uc_settings: 'uc_settings.json',
};

const DEFAULT_DATA = {
  users: [],
  admins: [],
  owner: [],
  reseller: [],
  premium: [],
  blacklist: [],
  claims: [],
  servers: [],
  groups: [],
  required_groups: [],
  share_logs: [],
  voucher: [],
  referral: [],
  leaderboard: [],
  cooldown: {},
  sessions: {},
  activity_logs: [],
  audit_logs: [],
  security_logs: [],
  packages: [
    { id: 1, name: '1 GB', ram: 1024, cpu: 50, disk: 1024, swap: 0, io: 500, oomKiller: true, active: true, forSale: false, price: 0 },
    { id: 2, name: '2 GB', ram: 2048, cpu: 75, disk: 2048, swap: 0, io: 500, oomKiller: true, active: true, forSale: false, price: 0 },
    { id: 3, name: '3 GB', ram: 3072, cpu: 100, disk: 3072, swap: 0, io: 500, oomKiller: true, active: true, forSale: false, price: 0 },
    { id: 4, name: '4 GB', ram: 4096, cpu: 150, disk: 4096, swap: 0, io: 500, oomKiller: true, active: true, forSale: false, price: 0 },
    { id: 5, name: '5 GB', ram: 5120, cpu: 200, disk: 5120, swap: 0, io: 500, oomKiller: true, active: true, forSale: false, price: 0 },
    { id: 6, name: 'Unlimited', ram: 0, cpu: 0, disk: 0, swap: 0, io: 500, oomKiller: true, active: true, ownerOnly: false, forSale: true, price: 8000 },
  ],
  settings: {},
  wallet_tx: [],
  deposits: [],
  withdrawals: [],
  node_sales: [],
  catalog: [],
  orders: [],
  windows_installs: [],
  uc_installations: [],
  uc_hosts: {},
  uc_settings: { whitelist: [], blocked: [], openAccess: false, disabled: false },
};

async function ensureDir() {
  try {
    await fs.mkdir(DB_DIR, { recursive: true });
  } catch (e) {}
}

// Every writer of users.json shares this queue. The balance and its Cloud
// operation marker are committed in one replacement, never in separate files.
let userWrites = Promise.resolve();
function serializeUsers(fn) {
  const op = userWrites.then(fn);
  userWrites = op.catch(() => {});
  return op;
}

async function writeAtomic(collection, rows) {
  await ensureDir();
  const target = path.join(DB_DIR, DB_FILES[collection]);
  const temp = target + '.' + randomUUID() + '.tmp';
  try {
    const file = await fs.open(temp, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify(rows, null, 2), 'utf8');
      if (collection === 'users') await file.sync();
    } finally { await file.close(); }
    await fs.rename(temp, target);
    if (collection === 'users' && process.platform === 'linux') {
      const dir = await fs.open(DB_DIR, 'r');
      try { await dir.sync(); } finally { await dir.close(); }
    }
  } finally { await fs.unlink(temp).catch(() => {}); }
}

async function read(collection) {
  await ensureDir();
  const filePath = path.join(DB_DIR, DB_FILES[collection]);
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    // Never reset a corrupt/unreadable balance ledger to an empty file.
    if (collection === 'users') {
      if (err.code === 'ENOENT') return [];
      throw err;
    }
    if (err.code === 'ENOENT') {
      const defaultData = DEFAULT_DATA[collection] ?? [];
      await write(collection, defaultData);
      return defaultData;
    }
    logger.error(`DB read error [${collection}]: ${err.message}`);
    try {
      const backupPath = filePath + '.bak.' + Date.now();
      await fs.copyFile(filePath, backupPath);
    } catch (_) {}
    const defaultData = DEFAULT_DATA[collection] ?? [];
    await write(collection, defaultData);
    return defaultData;
  }
}

async function write(collection, data) {
  if (collection === 'users') return serializeUsers(() => writeAtomic('users', data));
  await writeAtomic(collection, data);
}

// Initialize all DB files
async function init() {
  await ensureDir();
  await serializeUsers(async () => {
    try { await fs.access(path.join(DB_DIR, DB_FILES.users)); }
    catch (err) { if (err.code !== 'ENOENT') throw err; await writeAtomic('users', []); }
  });
  for (const [key] of Object.entries(DB_FILES)) {
    await read(key); // triggers auto-create if missing
  }
  logger.info('Database initialized successfully');
}

// User operations
async function getUser(telegramId) {
  const users = await read('users');
  return users.find(u => u.telegramId === telegramId) || null;
}

async function createUser(data) {
  return serializeUsers(async () => {
    const users = await read('users');
    const existing = users.find(u => u.telegramId === data.telegramId);
    if (existing) return existing;
    const user = {
      telegramId: data.telegramId,
      username: data.username || '',
      firstName: data.firstName || '',
      lastName: data.lastName || '',
      role: 'user',
      joinedAt: new Date().toISOString(),
      claimCount: 0,
      referralCode: `REF${data.telegramId}`,
      referredBy: data.referredBy || null,
      referralPoints: 0,
      shareCount: 0,
      balance: 0,
      lastActive: new Date().toISOString(),
    };
    users.push(user);
    await writeAtomic('users', users);
    return user;
  });
}

async function updateUser(telegramId, updates) {
  return serializeUsers(async () => {
    const users = await read('users');
    const idx = users.findIndex(u => u.telegramId === telegramId);
    if (idx === -1) return null;
    users[idx] = { ...users[idx], ...updates, lastActive: new Date().toISOString() };
    await writeAtomic('users', users);
    return users[idx];
  });
}

async function getAllUsers() {
  return await read('users');
}

// Role checks
async function isOwner(telegramId) {
  const settings = require('../settings');
  if (settings.ownerIds.includes(telegramId)) return true;
  const owners = await read('owner');
  return owners.some(o => o.telegramId === telegramId);
}

async function isAdmin(telegramId) {
  if (await isOwner(telegramId)) return true;
  const settings = require('../settings');
  if (settings.adminIds.includes(telegramId)) return true;
  const admins = await read('admins');
  return admins.some(a => a.telegramId === telegramId);
}

async function isReseller(telegramId) {
  const resellers = await read('reseller');
  return resellers.some(r => r.telegramId === telegramId);
}

async function isPremium(telegramId) {
  const premiums = await read('premium');
  const p = premiums.find(p => p.telegramId === telegramId);
  if (!p) return false;
  if (p.expiredAt && new Date(p.expiredAt) < new Date()) return false;
  return true;
}

async function isBlacklisted(telegramId, { cleanup = true } = {}) {
  const stateFile = path.join(DB_DIR, 'developer.sqlite');
  let portalEnabled;
  try { await fs.access(stateFile); portalEnabled = true; }
  catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (portalEnabled) {
    const row = require('./developer/store').developer().get('SELECT * FROM dev_controls WHERE owner=?', telegramId);
    if (row) return { reason: 'Akun ditangguhkan oleh Owner.', addedBy: row.actor, addedAt: new Date(row.suspended_at).toISOString() };
  }
  const blacklist = await read('blacklist');
  const b = blacklist.find(b => b.telegramId === telegramId);
  if (!b) return false;
  if (b.expiredAt && new Date(b.expiredAt) < new Date()) {
    if (cleanup) await removeFromBlacklist(telegramId);
    return false;
  }
  return { reason: b.reason, addedBy: b.addedBy, addedAt: b.addedAt };
}

async function addToBlacklist(telegramId, reason, addedBy, expiredAt = null) {
  const blacklist = await read('blacklist');
  const existing = blacklist.findIndex(b => b.telegramId === telegramId);
  const entry = { telegramId, reason, addedBy, addedAt: new Date().toISOString(), expiredAt };
  if (existing !== -1) blacklist[existing] = entry;
  else blacklist.push(entry);
  await write('blacklist', blacklist);
}

async function removeFromBlacklist(telegramId) {
  const blacklist = await read('blacklist');
  await write('blacklist', blacklist.filter(b => b.telegramId !== telegramId));
}

// Role management
async function addAdmin(data) {
  const admins = await read('admins');
  if (!admins.find(a => a.telegramId === data.telegramId)) admins.push({ ...data, addedAt: new Date().toISOString() });
  await write('admins', admins);
}

async function removeAdmin(telegramId) {
  const admins = await read('admins');
  await write('admins', admins.filter(a => a.telegramId !== telegramId));
}

async function addReseller(data) {
  const resellers = await read('reseller');
  const idx = resellers.findIndex(r => r.telegramId === data.telegramId);
  if (idx !== -1) resellers[idx] = { ...resellers[idx], ...data };
  else resellers.push({ ...data, quota: data.quota || 10, used: 0, addedAt: new Date().toISOString() });
  await write('reseller', resellers);
}

async function removeReseller(telegramId) {
  const resellers = await read('reseller');
  await write('reseller', resellers.filter(r => r.telegramId !== telegramId));
}

async function getReseller(telegramId) {
  const resellers = await read('reseller');
  return resellers.find(r => r.telegramId === telegramId) || null;
}

async function addPremium(data) {
  const premiums = await read('premium');
  const idx = premiums.findIndex(p => p.telegramId === data.telegramId);
  if (idx !== -1) premiums[idx] = { ...premiums[idx], ...data };
  else premiums.push({ ...data, addedAt: new Date().toISOString() });
  await write('premium', premiums);
}

async function removePremium(telegramId) {
  const premiums = await read('premium');
  await write('premium', premiums.filter(p => p.telegramId !== telegramId));
}

// Server operations
async function saveServer(data) {
  const servers = await read('servers');
  servers.push({ ...data, createdAt: new Date().toISOString(), status: 'active' });
  await write('servers', servers);
}

async function getUserServers(telegramId) {
  const servers = await read('servers');
  return servers.filter(s => s.telegramId === telegramId);
}

async function getAllServers() {
  return await read('servers');
}

async function getServerById(serverId) {
  const servers = await read('servers');
  return servers.find(s => s.serverId === serverId || s.identifier === serverId) || null;
}

async function updateServer(serverId, updates) {
  const servers = await read('servers');
  const idx = servers.findIndex(s => s.serverId === serverId);
  if (idx === -1) return null;
  servers[idx] = { ...servers[idx], ...updates };
  await write('servers', servers);
  return servers[idx];
}

async function deleteServer(serverId) {
  const servers = await read('servers');
  await write('servers', servers.filter(s => s.serverId !== serverId));
}

// Cooldown
async function getCooldown(telegramId, type) {
  const cooldowns = await read('cooldown');
  const key = `${telegramId}_${type}`;
  if (!cooldowns[key]) return 0;
  const remaining = cooldowns[key] - Date.now();
  return remaining > 0 ? Math.ceil(remaining / 1000) : 0;
}

async function setCooldown(telegramId, type, seconds) {
  const cooldowns = await read('cooldown');
  const key = `${telegramId}_${type}`;
  cooldowns[key] = Date.now() + seconds * 1000;
  await write('cooldown', cooldowns);
}

async function clearCooldown(telegramId, type) {
  const cooldowns = await read('cooldown');
  const key = `${telegramId}_${type}`;
  delete cooldowns[key];
  await write('cooldown', cooldowns);
}

// Session
async function getSession(telegramId) {
  const sessions = await read('sessions');
  return sessions[telegramId] || null;
}

async function setSession(telegramId, data) {
  const sessions = await read('sessions');
  sessions[telegramId] = { ...data, updatedAt: new Date().toISOString() };
  await write('sessions', sessions);
}

async function clearSession(telegramId) {
  const sessions = await read('sessions');
  delete sessions[telegramId];
  await write('sessions', sessions);
}

// Share logs
async function getShareLogs(telegramId) {
  const logs = await read('share_logs');
  const validStatuses = ['member', 'administrator', 'creator'];
  return logs.filter(l =>
    l.telegramId === telegramId &&
    l.isMember !== false &&
    validStatuses.includes(l.status)
  );
}

async function addShareLog(data) {
  const logs = await read('share_logs');
  const existing = logs.findIndex(l => l.telegramId === data.telegramId && l.groupId === data.groupId);
  if (existing !== -1) {
    logs[existing] = { ...logs[existing], ...data, updatedAt: new Date().toISOString() };
  } else {
    logs.push({ ...data, addedAt: new Date().toISOString() });
  }
  await write('share_logs', logs);
}

async function updateShareLog(telegramId, groupId, updates) {
  const logs = await read('share_logs');
  const idx = logs.findIndex(l => l.telegramId === telegramId && l.groupId === groupId);
  if (idx !== -1) logs[idx] = { ...logs[idx], ...updates, updatedAt: new Date().toISOString() };
  await write('share_logs', logs);
}

// Required groups
async function getRequiredGroups() {
  return await read('required_groups');
}

async function addRequiredGroup(data) {
  const groups = await read('required_groups');
  if (!groups.find(g => g.groupId === data.groupId)) groups.push({ ...data, addedAt: new Date().toISOString(), active: true });
  await write('required_groups', groups);
}

async function removeRequiredGroup(groupId) {
  const groups = await read('required_groups');
  await write('required_groups', groups.filter(g => g.groupId !== groupId));
}

// Activity log
async function logActivity(data) {
  const logs = await read('activity_logs');
  logs.push({ ...data, timestamp: new Date().toISOString() });
  if (logs.length > 10000) logs.splice(0, logs.length - 10000);
  await write('activity_logs', logs);
}

async function logAudit(data) {
  const logs = await read('audit_logs');
  logs.push({ ...data, timestamp: new Date().toISOString() });
  if (logs.length > 5000) logs.splice(0, logs.length - 5000);
  await write('audit_logs', logs);
}

async function logSecurity(data) {
  const logs = await read('security_logs');
  logs.push({ ...data, timestamp: new Date().toISOString() });
  if (logs.length > 5000) logs.splice(0, logs.length - 5000);
  await write('security_logs', logs);
}

// Voucher
async function getVoucher(code) {
  const vouchers = await read('voucher');
  return vouchers.find(v => v.code === code.toUpperCase()) || null;
}

async function createVoucher(data) {
  const vouchers = await read('voucher');
  const v = {
    code: data.code.toUpperCase(),
    type: data.type || 'panel',
    reward: data.reward || {},
    maxUses: data.maxUses || 1,
    usedCount: 0,
    usedBy: [],
    expiredAt: data.expiredAt || null,
    createdBy: data.createdBy,
    createdAt: new Date().toISOString(),
    active: true,
  };
  vouchers.push(v);
  await write('voucher', vouchers);
  return v;
}

async function useVoucher(code, telegramId) {
  const vouchers = await read('voucher');
  const idx = vouchers.findIndex(v => v.code === code.toUpperCase());
  if (idx === -1) return { ok: false, msg: 'Voucher tidak ditemukan.' };
  const v = vouchers[idx];
  if (!v.active) return { ok: false, msg: 'Voucher tidak aktif.' };
  if (v.expiredAt && new Date(v.expiredAt) < new Date()) return { ok: false, msg: 'Voucher sudah expired.' };
  if (v.usedBy.includes(telegramId)) return { ok: false, msg: 'Kamu sudah menggunakan voucher ini.' };
  if (v.usedCount >= v.maxUses) return { ok: false, msg: 'Voucher sudah habis.' };
  vouchers[idx].usedCount++;
  vouchers[idx].usedBy.push(telegramId);
  if (vouchers[idx].usedCount >= vouchers[idx].maxUses) vouchers[idx].active = false;
  await write('voucher', vouchers);
  return { ok: true, reward: v.reward, type: v.type };
}

async function deleteVoucher(code) {
  const vouchers = await read('voucher');
  await write('voucher', vouchers.filter(v => v.code !== code.toUpperCase()));
}

// Referral
async function getReferral(telegramId) {
  const referrals = await read('referral');
  return referrals.find(r => r.telegramId === telegramId) || null;
}

async function addReferralPoint(referrerId, invitedId, points) {
  const referrals = await read('referral');
  const idx = referrals.findIndex(r => r.telegramId === referrerId);
  if (idx !== -1) {
    referrals[idx].points += points;
    referrals[idx].invitedUsers.push(invitedId);
  } else {
    referrals.push({ telegramId: referrerId, points, invitedUsers: [invitedId], createdAt: new Date().toISOString() });
  }
  await write('referral', referrals);
}

// Packages
async function getPackages() {
  return (await read('packages')).filter(p => p.active);
}

async function getPackage(id) {
  const pkgs = await read('packages');
  return pkgs.find(p => p.id === parseInt(id)) || null;
}

async function savePackage(data) {
  const pkgs = await read('packages');
  const idx = pkgs.findIndex(p => p.id === data.id);
  if (idx !== -1) pkgs[idx] = { ...pkgs[idx], ...data };
  else pkgs.push({ ...data, id: Date.now() });
  await write('packages', pkgs);
}

async function deletePackage(id) {
  const pkgs = await read('packages');
  await write('packages', pkgs.filter(p => p.id !== parseInt(id)));
}

// Stats
async function getStats() {
  const [users, servers, premiums, resellers, admins, vouchers, blacklist, claims, shares] = await Promise.all([
    read('users'), read('servers'), read('premium'), read('reseller'),
    read('admins'), read('voucher'), read('blacklist'), read('claims'), read('share_logs'),
  ]);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekStart = new Date(todayStart - 6 * 24 * 60 * 60 * 1000);
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

  const todayClaims = servers.filter(s => new Date(s.createdAt) >= todayStart).length;
  const weekClaims = servers.filter(s => new Date(s.createdAt) >= weekStart).length;
  const monthClaims = servers.filter(s => new Date(s.createdAt) >= monthStart).length;

  return {
    totalUsers: users.length,
    totalServers: servers.length,
    totalPremium: premiums.length,
    totalResellers: resellers.length,
    totalAdmins: admins.length,
    totalVouchers: vouchers.length,
    totalBlacklist: blacklist.length,
    totalShares: shares.length,
    todayClaims,
    weekClaims,
    monthClaims,
    dbSize: await getDatabaseSize(),
  };
}

async function getDatabaseSize() {
  try {
    const files = await fs.readdir(DB_DIR);
    let total = 0;
    for (const file of files) {
      try {
        const stat = await fs.stat(path.join(DB_DIR, file));
        total += stat.size;
      } catch (_) {}
    }
    return (total / 1024).toFixed(2) + ' KB';
  } catch (_) {
    return 'N/A';
  }
}

// Username uniqueness check
async function isUsernameUsed(username) {
  const servers = await read('servers');
  return servers.some(s => s.panelUsername && s.panelUsername.toLowerCase() === username.toLowerCase());
}

// ── Admin/Owner id helper (dipakai buat broadcast notifikasi internal) ────────
async function getAdminIds() {
  const settings = require('../settings');
  const [admins, owners] = await Promise.all([read('admins'), read('owner')]);
  const ids = new Set([
    ...settings.ownerIds,
    ...settings.adminIds,
    ...owners.map(o => o.telegramId),
    ...admins.map(a => a.telegramId),
  ]);
  return [...ids];
}

// ── Server activity tracking (dipakai untuk deteksi panel gratis idle) ────────
async function touchServerActivity(serverId) {
  const servers = await read('servers');
  const idx = servers.findIndex(s => s.serverId === serverId);
  if (idx === -1) return;
  servers[idx].lastActiveAt = new Date().toISOString();
  await write('servers', servers);
}

// ── Wallet / Saldo ──────────────────────────────────────────────────────────
async function getBalance(telegramId) {
  const user = await getUser(telegramId);
  return user?.balance || 0;
}

let walletHistoryWrites = Promise.resolve();
function logWalletTx(data) {
  const op = walletHistoryWrites.then(async () => {
    const txs = await read('wallet_tx');
    const entry = { id: `WTX${Date.now()}${Math.floor(Math.random() * 1000)}`, createdAt: new Date().toISOString(), ...data };
    txs.push(entry);
    if (txs.length > 20000) txs.splice(0, txs.length - 20000);
    await write('wallet_tx', txs);
    return entry;
  });
  walletHistoryWrites = op.catch(() => {});
  return op;
}

async function changeBalance(telegramId, delta, meta = {}, operationId) {
  const result = await serializeUsers(async () => {
    const users = await read('users');
    const user = users.find(u => u.telegramId === telegramId);
    if (!user) return { ok: false, msg: 'User tidak ditemukan.' };
    const ops = user.cloudWalletOps || {};
    const existing = operationId && ops[operationId];
    if (existing) {
      if (existing.amount !== delta) throw new Error('Wallet operation conflict');
      return existing.declined ? { ok: false, msg: 'Saldo tidak cukup.' } : { ok: true, balance: user.balance };
    }
    if (operationId && meta.type === 'deposit') {
      // A deposit credited by the previous version may have been left pending after a crash.
      const prior = (await read('wallet_tx')).find(v => v.type === 'deposit' &&
        v.telegramId === telegramId && v.reference === meta.reference);
      if (prior) {
        if (prior.amount !== delta) throw new Error('Deposit amount conflict');
        return { ok: true, balance: user.balance };
      }
    }
    const before = user.balance || 0;
    if (!Number.isSafeInteger(before) || !Number.isSafeInteger(delta) || !Number.isSafeInteger(before + delta)) {
      throw new Error('Invalid wallet amount');
    }
    if (delta < 0 && before + delta < 0) {
      if (operationId) {
        // Freeze the failed decision: a retry after top-up must not debit an expired checkout.
        user.cloudWalletOps = { ...ops, [operationId]: { amount: delta, declined: true } };
        await writeAtomic('users', users);
      }
      return { ok: false, msg: 'Saldo tidak cukup.' };
    }
    const after = before + delta;
    const entry = { ...meta, telegramId, type: meta.type || (delta >= 0 ? 'credit' : 'debit'),
      amount: delta, balanceBefore: before, balanceAfter: after };
    user.balance = after;
    user.lastActive = new Date().toISOString();
    if (operationId) {
      user.cloudWalletOps = { ...ops, [operationId]: { ...entry, id: operationId, createdAt: user.lastActive } };
    }
    await writeAtomic('users', users);
    return { ok: true, balance: after, entry };
  });
  if (result.entry && !operationId) await logWalletTx(result.entry);
  return { ok: result.ok, ...(result.ok ? { balance: result.balance } : { msg: result.msg }) };
}

async function addBalance(telegramId, amount, meta = {}) {
  const result = await changeBalance(telegramId, Math.abs(amount), meta);
  return result.ok ? result.balance : null;
}

async function deductBalance(telegramId, amount, meta = {}) {
  return changeBalance(telegramId, -Math.abs(amount), meta);
}

function creditDepositOnce(telegramId, reference, amount) {
  if (!/^[a-z0-9._-]{3,64}$/i.test(reference) || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Invalid deposit reference or amount');
  }
  return changeBalance(telegramId, amount, { reference, type: 'deposit', note: 'Top up via QRIS' }, 'deposit:' + reference);
}

function cloudWalletPayment(telegramId, orderId, amount, refund = false) {
  if (!/^[a-z0-9-]{1,64}$/i.test(orderId) || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Invalid Cloud wallet operation');
  }
  const type = refund ? 'cloud_refund' : 'cloud_purchase';
  return changeBalance(telegramId, refund ? amount : -amount, { reference: orderId, type,
    note: refund ? 'Pengembalian pesanan Cloud' : 'Pembayaran VPS/RDP' }, `${type}:${orderId}`);
}

async function getWalletHistory(telegramId, limit = 20) {
  const [txs, user] = await Promise.all([read('wallet_tx'), getUser(telegramId)]);
  return [...txs.filter(t => t.telegramId === telegramId), ...Object.values(user?.cloudWalletOps || {}).filter(v => !v.declined)]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, limit);
}

// ── Deposits (top-up saldo via QRIS) ───────────────────────────────────────
async function createDeposit(data) {
  const deposits = await read('deposits');
  const entry = { id: `DP${Date.now()}${Math.floor(Math.random() * 1000)}`, status: 'pending', createdAt: new Date().toISOString(), ...data };
  deposits.push(entry);
  await write('deposits', deposits);
  return entry;
}

async function getDeposit(id) {
  const deposits = await read('deposits');
  return deposits.find(d => d.id === id) || null;
}

async function updateDeposit(id, updates) {
  const deposits = await read('deposits');
  const idx = deposits.findIndex(d => d.id === id);
  if (idx === -1) return null;
  deposits[idx] = { ...deposits[idx], ...updates };
  await write('deposits', deposits);
  return deposits[idx];
}

async function getPendingDeposits() {
  const deposits = await read('deposits');
  return deposits.filter(d => d.status === 'pending');
}

async function getUserDeposits(telegramId, limit = 10) {
  const deposits = await read('deposits');
  return deposits.filter(d => d.telegramId === telegramId).slice(-limit).reverse();
}

// ── Withdrawals (WD saldo, wajib approval admin) ───────────────────────────
async function createWithdrawal(data) {
  const list = await read('withdrawals');
  const entry = { id: `WD${Date.now()}${Math.floor(Math.random() * 1000)}`, status: 'pending', createdAt: new Date().toISOString(), ...data };
  list.push(entry);
  await write('withdrawals', list);
  return entry;
}

async function getWithdrawal(id) {
  const list = await read('withdrawals');
  return list.find(w => w.id === id) || null;
}

async function updateWithdrawal(id, updates) {
  const list = await read('withdrawals');
  const idx = list.findIndex(w => w.id === id);
  if (idx === -1) return null;
  list[idx] = { ...list[idx], ...updates };
  await write('withdrawals', list);
  return list[idx];
}

async function getPendingWithdrawals() {
  const list = await read('withdrawals');
  return list.filter(w => w.status === 'pending');
}

async function getUserWithdrawals(telegramId, limit = 10) {
  const list = await read('withdrawals');
  return list.filter(w => w.telegramId === telegramId).slice(-limit).reverse();
}

// ── Node Sales config (node mana yang dijual vs free-claim) ────────────────
async function getNodeSaleConfig(nodeId) {
  const list = await read('node_sales');
  return list.find(n => String(n.nodeId) === String(nodeId)) || null;
}

async function getAllNodeSaleConfigs() {
  return await read('node_sales');
}

async function setNodeSaleConfig(nodeId, data) {
  const list = await read('node_sales');
  const idx = list.findIndex(n => String(n.nodeId) === String(nodeId));
  const base = idx !== -1 ? list[idx] : { nodeId, mode: 'free', displayName: '', packages: [] };
  const entry = { ...base, ...data, nodeId };
  if (idx !== -1) list[idx] = entry; else list.push(entry);
  await write('node_sales', list);
  return entry;
}

async function deleteNodeSaleConfig(nodeId) {
  const list = await read('node_sales');
  await write('node_sales', list.filter(n => String(n.nodeId) !== String(nodeId)));
}

// ── Catalog (produk umum: VPS, akun cloud, dll — stok manual oleh admin) ───
async function getCatalogProducts(activeOnly = true) {
  const list = await read('catalog');
  if (!activeOnly) return list;
  return list.filter(p => p.active !== false);
}

async function getCatalogProduct(id) {
  const list = await read('catalog');
  return list.find(p => String(p.id) === String(id)) || null;
}

async function saveCatalogProduct(data) {
  const list = await read('catalog');
  const idx = list.findIndex(p => String(p.id) === String(data.id));
  let entry;
  if (idx !== -1) {
    entry = { ...list[idx], ...data };
    list[idx] = entry;
  } else {
    entry = { id: data.id || `PRD${Date.now()}`, active: true, stock: [], createdAt: new Date().toISOString(), ...data };
    list.push(entry);
  }
  await write('catalog', list);
  return entry;
}

async function deleteCatalogProduct(id) {
  const list = await read('catalog');
  await write('catalog', list.filter(p => String(p.id) !== String(id)));
}

async function addCatalogStock(id, items) {
  const list = await read('catalog');
  const idx = list.findIndex(p => String(p.id) === String(id));
  if (idx === -1) return null;
  const newItems = items.map((content, i) => ({ id: `STK${Date.now()}${i}`, content, used: false }));
  list[idx].stock = [...(list[idx].stock || []), ...newItems];
  await write('catalog', list);
  return list[idx];
}

async function consumeCatalogStock(id) {
  const list = await read('catalog');
  const idx = list.findIndex(p => String(p.id) === String(id));
  if (idx === -1) return null;
  const stock = list[idx].stock || [];
  const stkIdx = stock.findIndex(s => !s.used);
  if (stkIdx === -1) return null;
  stock[stkIdx].used = true;
  stock[stkIdx].usedAt = new Date().toISOString();
  list[idx].stock = stock;
  await write('catalog', list);
  return stock[stkIdx];
}

function catalogStockCount(product) {
  return (product.stock || []).filter(s => !s.used).length;
}

// ── Orders (log semua pembelian: node premium, akun premium, katalog) ──────
async function createOrder(data) {
  const list = await read('orders');
  const entry = { id: `ORD${Date.now()}${Math.floor(Math.random() * 1000)}`, status: 'pending', createdAt: new Date().toISOString(), ...data };
  list.push(entry);
  await write('orders', list);
  return entry;
}

async function getOrder(id) {
  const list = await read('orders');
  return list.find(o => o.id === id) || null;
}

async function updateOrder(id, updates) {
  const list = await read('orders');
  const idx = list.findIndex(o => o.id === id);
  if (idx === -1) return null;
  list[idx] = { ...list[idx], ...updates };
  await write('orders', list);
  return list[idx];
}

async function getUserOrders(telegramId, limit = 10) {
  const list = await read('orders');
  return list.filter(o => o.telegramId === telegramId).slice(-limit).reverse();
}

async function getPendingOrders() {
  const list = await read('orders');
  return list.filter(o => o.status === 'pending' && o.method === 'qris');
}

// ── Windows-in-Docker installs (jasa install dockur/windows di VPS user) ────
// CATATAN: kredensial SSH/Windows TIDAK disimpan di sini — hanya metadata
// non-sensitif untuk riwayat/audit (host disamarkan, containerName, status).
async function createWindowsInstall(data) {
  const list = await read('windows_installs');
  const entry = { id: `WIN${Date.now()}${Math.floor(Math.random() * 1000)}`, createdAt: new Date().toISOString(), ...data };
  list.push(entry);
  await write('windows_installs', list);
  return entry;
}

async function updateWindowsInstall(id, updates) {
  const list = await read('windows_installs');
  const idx = list.findIndex(w => w.id === id);
  if (idx === -1) return null;
  list[idx] = { ...list[idx], ...updates };
  await write('windows_installs', list);
  return list[idx];
}

async function getUserWindowsInstalls(telegramId, limit = 10) {
  const list = await read('windows_installs');
  return list.filter(w => w.telegramId === telegramId).slice(-limit).reverse();
}

async function getAllWindowsInstalls() {
  return read('windows_installs');
}

module.exports = {
  init, read, write,
  getUser, createUser, updateUser, getAllUsers,
  isOwner, isAdmin, isReseller, isPremium, isBlacklisted,
  addToBlacklist, removeFromBlacklist,
  addAdmin, removeAdmin,
  addReseller, removeReseller, getReseller,
  addPremium, removePremium,
  saveServer, getUserServers, getAllServers, getServerById, updateServer, deleteServer,
  getCooldown, setCooldown, clearCooldown,
  getSession, setSession, clearSession,
  getShareLogs, addShareLog, updateShareLog,
  getRequiredGroups, addRequiredGroup, removeRequiredGroup,
  logActivity, logAudit, logSecurity,
  getVoucher, createVoucher, useVoucher, deleteVoucher,
  getReferral, addReferralPoint,
  getPackages, getPackage,
  savePackage, deletePackage,
  getStats, getDatabaseSize, isUsernameUsed,
  getAdminIds, touchServerActivity,
  // Wallet
  getBalance, addBalance, deductBalance, getWalletHistory, logWalletTx, cloudWalletPayment, creditDepositOnce,
  // Deposits
  createDeposit, getDeposit, updateDeposit, getPendingDeposits, getUserDeposits,
  // Withdrawals
  createWithdrawal, getWithdrawal, updateWithdrawal, getPendingWithdrawals, getUserWithdrawals,
  // Node sales
  getNodeSaleConfig, getAllNodeSaleConfigs, setNodeSaleConfig, deleteNodeSaleConfig,
  // Catalog
  getCatalogProducts, getCatalogProduct, saveCatalogProduct, deleteCatalogProduct,
  addCatalogStock, consumeCatalogStock, catalogStockCount,
  // Orders
  createOrder, getOrder, updateOrder, getUserOrders, getPendingOrders,
  // Windows-in-Docker installs
  createWindowsInstall, updateWindowsInstall, getUserWindowsInstalls, getAllWindowsInstalls,
};
