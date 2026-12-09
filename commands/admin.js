'use strict';

const db = require('../services/database');
const ptero = require('../services/pterodactyl');
const logger = require('../services/logger');
const settings = require('../settings');
const { esc, loadingMessage, errorMessage, successMessage, formatDate, formatMB, adminDashboardMessage, formatUptime, usageBar, toCsv, DIVIDER } = require('../utils/format');
const { adminDashboard, userActionsKeyboard, serverActionsKeyboard, backKeyboard, paginationKeyboard, broadcastKeyboard, maintenanceKeyboard, nodeListKeyboard, nodeDetailKeyboard } = require('../utils/keyboard');
const { Markup } = require('telegraf');

async function showDashboard(ctx) {
  await ctx.editMessageText(loadingMessage('Memuat dashboard\\.\\.\\.'), { parse_mode: 'MarkdownV2' });

  const [stats, ping, apiStatus] = await Promise.all([
    db.getStats(),
    ptero.pingPanel(),
    ptero.getApiStatus(),
  ]);

  const text = adminDashboardMessage(stats, ping, apiStatus, process.uptime() * 1000);

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: adminDashboard({ privateChat: ctx.chat?.type === 'private' }).reply_markup });
}

// ── User Management ───────────────────────────────────────────────────────────
async function showUsers(ctx, page = 1) {
  const users = await db.getAllUsers();
  const perPage = 10;
  const total = Math.ceil(users.length / perPage);
  const start = (page - 1) * perPage;
  const pageUsers = users.slice(start, start + perPage);

  const rows = pageUsers.map(u => [Markup.button.callback(`👤 ${u.firstName || u.username || u.telegramId}`, `adm_user_${u.telegramId}`)]);

  const navBtns = [];
  if (page > 1) navBtns.push(Markup.button.callback('⬅️ Prev', `adm_users_page_${page - 1}`));
  if (total > 1) navBtns.push(Markup.button.callback(`📄 ${page}/${total}`, 'noop'));
  if (page < total) navBtns.push(Markup.button.callback('Next ➡️', `adm_users_page_${page + 1}`));
  if (navBtns.length > 0) rows.push(navBtns);

  rows.push([Markup.button.callback('🔍 Cari User', 'adm_search_user'), Markup.button.callback('📤 Export CSV', 'adm_export_users')]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

  const text = [
    `*👤 DAFTAR USER*`,
    ``,
    `Total: *${users.length}* user`,
    ``,
    ...pageUsers.map((u, i) => `${start + i + 1}\\. *${esc(u.firstName || u.username || String(u.telegramId))}* \\(@${esc(u.username || 'N/A')}\\) \\- ${esc(String(u.telegramId))}`),
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

async function showUserInfo(ctx, telegramId) {
  const userId = parseInt(telegramId);
  const [user, servers, isAdmin, isOwner, isReseller, isPremium, bl] = await Promise.all([
    db.getUser(userId),
    db.getUserServers(userId),
    db.isAdmin(userId),
    db.isOwner(userId),
    db.isReseller(userId),
    db.isPremium(userId),
    db.isBlacklisted(userId),
  ]);

  if (!user) return ctx.editMessageText(errorMessage('User tidak ditemukan\\.'), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_users').reply_markup });

  const roleLabel = isOwner ? '👑 Owner' : isAdmin ? '🛡️ Admin' : isReseller ? '💼 Reseller' : isPremium ? '⭐ Premium' : '👤 User';

  const text = [
    `*👤 INFO USER*`,
    ``,
    `📛 *Nama* : ${esc(user.firstName || '')} ${esc(user.lastName || '')}`,
    `🔖 *Username* : @${esc(user.username || 'N/A')}`,
    `🆔 *ID* : \`${esc(String(user.telegramId))}\``,
    `🏷 *Role* : ${esc(roleLabel)}`,
    `📅 *Joined* : ${esc(formatDate(user.joinedAt))}`,
    ``,
    `📦 *Total Panel* : ${esc(String(servers.length))}`,
    `📊 *Total Claim* : ${esc(String(user.claimCount || 0))}`,
    `💎 *Ref Points* : ${esc(String(user.referralPoints || 0))}`,
    `⭐ *Premium* : ${isPremium ? '✅' : '❌'}`,
    `💼 *Reseller* : ${isReseller ? '✅' : '❌'}`,
    `⛔ *Blacklist* : ${bl ? `⛔ ${esc(bl.reason)}` : '✅ Tidak'}`,
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: userActionsKeyboard(telegramId).reply_markup });
}

// ── Server Management ─────────────────────────────────────────────────────────
async function showServers(ctx, page = 1) {
  const servers = await db.getAllServers();
  const perPage = 10;
  const total = Math.ceil(servers.length / perPage);
  const start = (page - 1) * perPage;
  const pageServers = servers.slice(start, start + perPage);

  const rows = pageServers.map(s => [Markup.button.callback(`🖥 ${s.serverName || s.panelUsername}`, `adm_srv_info_${s.serverId}`)]);

  const navBtns = [];
  if (page > 1) navBtns.push(Markup.button.callback('⬅️ Prev', `adm_servers_page_${page - 1}`));
  if (total > 1) navBtns.push(Markup.button.callback(`📄 ${page}/${total}`, 'noop'));
  if (page < total) navBtns.push(Markup.button.callback('Next ➡️', `adm_servers_page_${page + 1}`));
  if (navBtns.length > 0) rows.push(navBtns);

  rows.push([Markup.button.callback('🔍 Cari Server', 'adm_search_server'), Markup.button.callback('🧮 Filter', 'adm_search_filter_menu')]);
  rows.push([Markup.button.callback('➕ Create Server', 'adm_create_server'), Markup.button.callback('📤 Export CSV', 'adm_export_servers')]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

  const text = [
    `*🖥 DAFTAR SERVER*`,
    ``,
    `Total: *${servers.length}* server`,
    ``,
    ...pageServers.map((s, i) => `${start + i + 1}\\. *${esc(s.serverName || s.panelUsername)}* \\- ${esc(s.eggName)} \\| ${esc(s.packageName)}`),
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

async function showServerInfo(ctx, serverId) {
  await ctx.editMessageText(loadingMessage('Memuat info server\\.\\.\\.'), { parse_mode: 'MarkdownV2' });

  const server = await db.getServerById(parseInt(serverId));
  if (!server) return ctx.editMessageText(errorMessage('Server tidak ditemukan\\.'), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_servers').reply_markup });

  let status = null;
  try { status = await ptero.getServerStatus(server.identifier); } catch (_) {}

  const state = status?.current_state || 'unknown';
  const stateEmoji = { running: '🟢', stopped: '🔴', starting: '🟡', stopping: '🟠' }[state] || '⚪';

  const text = [
    `*🖥 INFO SERVER \\(ADMIN\\)*`,
    ``,
    `📛 *Nama* : ${esc(server.serverName)}`,
    `🆔 *Server ID* : \`${esc(String(server.serverId))}\``,
    `🔑 *Identifier* : \`${esc(server.identifier)}\``,
    ``,
    `${stateEmoji} *Status* : ${esc(state.toUpperCase())}`,
    `🥚 *Egg* : ${esc(server.eggName)}`,
    `📦 *Paket* : ${esc(server.packageName)}`,
    `💾 *RAM* : ${esc(formatMB(server.ram))}`,
    `💻 *CPU* : ${server.cpu || 'Unlimited'}%`,
    `💿 *Disk* : ${esc(formatMB(server.disk))}`,
    ``,
    `👤 *Owner TG* : \`${esc(String(server.telegramId))}\``,
    `📅 *Dibuat* : ${esc(formatDate(server.createdAt))}`,
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: serverActionsKeyboard(serverId).reply_markup });
}

// ── Server Power Actions ──────────────────────────────────────────────────────
async function serverAction(ctx, serverId, action) {
  const server = await db.getServerById(parseInt(serverId));
  if (!server) return ctx.answerCbQuery('Server tidak ditemukan', { show_alert: true });

  try {
    if (action === 'start') await ptero.sendPowerSignal(server.identifier, 'start');
    else if (action === 'stop') await ptero.sendPowerSignal(server.identifier, 'stop');
    else if (action === 'restart') await ptero.sendPowerSignal(server.identifier, 'restart');
    else if (action === 'suspend') await ptero.suspendServer(serverId);
    else if (action === 'unsuspend') await ptero.unsuspendServer(serverId);
    else if (action === 'reinstall') await ptero.reinstallServer(serverId);
    else if (action === 'delete') {
      await ctx.answerCbQuery(`Menghapus server...`);
      await ptero.deleteServer(serverId);
      if (server.pteroUserId) { try { await ptero.deleteUser(server.pteroUserId); } catch (_) {} }
      await db.deleteServer(parseInt(serverId));
      await db.logAudit({ type: 'delete_server', telegramId: ctx.from.id, username: ctx.from.username, detail: `Deleted server ${serverId}` });
      return ctx.editMessageText(successMessage(`Server \`${esc(String(serverId))}\` berhasil dihapus\\.`), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_servers').reply_markup });
    }

    await db.logAudit({ type: `server_${action}`, telegramId: ctx.from.id, username: ctx.from.username, detail: `Action ${action} on server ${serverId}` });
    await ctx.answerCbQuery(`✅ ${action} berhasil!`, { show_alert: true });

  } catch (err) {
    logger.error(`Server action ${action} failed: ${err.message}`);
    await ctx.answerCbQuery(`❌ Gagal: ${err.message}`, { show_alert: true });
  }
}

// ── Voucher Management ────────────────────────────────────────────────────────
async function showVouchers(ctx) {
  const vouchers = await db.read('voucher');
  const active = vouchers.filter(v => v.active);

  if (vouchers.length === 0) {
    return ctx.editMessageText('*🎟 KELOLA VOUCHER*\n\nBelum ada voucher\\.', {
      parse_mode: 'MarkdownV2',
      reply_markup: Markup.inlineKeyboard([
        [Markup.button.callback('➕ Buat Voucher', 'adm_create_voucher')],
        [Markup.button.callback('⬅️ Back', 'adm_dashboard')],
      ]).reply_markup,
    });
  }

  const text = [
    `*🎟 KELOLA VOUCHER*`,
    ``,
    `Total: *${vouchers.length}* voucher \\(${active.length} aktif\\)`,
    ``,
    ...vouchers.slice(0, 10).map(v => `• \`${esc(v.code)}\` \\- ${esc(v.type)} \\- ${v.usedCount}/${v.maxUses} \\- ${v.active ? '✅' : '❌'}`),
  ].join('\n');

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('➕ Buat Voucher', 'adm_create_voucher')],
      [Markup.button.callback('⬅️ Back', 'adm_dashboard')],
    ]).reply_markup,
  });
}

// ── Required Groups ───────────────────────────────────────────────────────────
async function showRequiredGroups(ctx) {
  const groups = settings.requiredChannels;

  const rows = groups.map(g => [Markup.button.url(`➡️ ${g.name}`, g.inviteLink)]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

  const text = [
    `*📢 CHANNEL WAJIB*`,
    ``,
    `Total: *${groups.length}* channel`,
    ``,
    ...groups.map(g => `• ✅ *${esc(g.name)}* \\- ${esc(g.inviteLink)}`),
    ``,
    `_User harus join semua channel untuk claim panel\\._`,
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

// ── Packages Management ───────────────────────────────────────────────────────
async function showPackages(ctx) {
  const packages = await db.read('packages');
  const text = [
    `*📦 KELOLA PAKET*`,
    ``,
    ...packages.map(p => `• *${esc(p.name)}* \\- RAM: ${esc(formatMB(p.ram))}, CPU: ${p.cpu || 'Ulm'}%, Disk: ${esc(formatMB(p.disk))} \\- ${p.active ? '✅' : '❌'}`),
  ].join('\n');

  const rows = packages.map(p => [Markup.button.callback(`${p.active ? '✅' : '❌'} ${p.name}`, `adm_pkg_toggle_${p.id}`)]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

// ── Eggs Management ───────────────────────────────────────────────────────────
async function showEggs(ctx) {
  let eggs = [];
  let loadError = null;
  try {
    eggs = await ptero.syncEggsFromPanel();
  } catch (err) {
    loadError = err;
  }
  const text = [
    `*🥚 KELOLA EGG*`,
    ``,
    loadError
      ? `❌ ${esc(loadError.message)}`
      : eggs.length > 0
        ? eggs.map(e => `• *${esc(e.name)}* \\- ${esc(e.nestName)} \\- Egg ID: ${esc(String(e.eggId))}`).join('\n')
        : '_Belum ada egg di panel\\._',
    ``,
    `💡 _Daftar ini selalu dibaca langsung dari panel\\. Tidak ada egg lokal yang disimpan\\._`,
  ].join('\n');

  const rows = [[Markup.button.callback('🔄 Baca Ulang dari Panel', 'adm_sync_eggs')]];
  rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

async function syncEggs(ctx) {
  await ctx.editMessageText(loadingMessage('Mengambil egg dari panel Pterodactyl\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  try {
    const panelEggs = await ptero.syncEggsFromPanel();
    await db.logAudit({ type: 'sync_eggs', telegramId: ctx.from.id, username: ctx.from.username, detail: `Read ${panelEggs.length} eggs directly from panel` });
    await ctx.editMessageText(
      successMessage(`Panel mengembalikan *${esc(String(panelEggs.length))}* egg\\. Daftar sudah diperbarui dari sumber panel langsung\\.`),
      { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard([[Markup.button.callback('🥚 Lihat Egg', 'adm_eggs'), Markup.button.callback('⬅️ Back', 'adm_dashboard')]]).reply_markup }
    );
  } catch (err) {
    logger.error(`Sync eggs failed: ${err.message}`);
    await ctx.editMessageText(
      errorMessage(`Gagal sync egg: \`${esc(err.message)}\``),
      { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_eggs').reply_markup }
    );
  }
}

// ── Nodes List (+ mini RAM/disk usage stats per node) ─────────────────────────
async function showNodes(ctx) {
  await ctx.editMessageText(loadingMessage('Memuat daftar node\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  try {
    const nodes = await ptero.listNodes();
    if (nodes.length === 0) {
      return ctx.editMessageText(errorMessage('Belum ada node di panel\\.'), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup });
    }

    const text = [
      `*🖧 DAFTAR NODE*`,
      ``,
      `Total: *${nodes.length}* node`,
      ``,
      `Tap salah satu node untuk lihat detail dan kelola maintenance mode:`,
      ``,
      ...nodes.map(n => {
        const mem = usageBar(n.allocated_resources?.memory, n.memory);
        const disk = usageBar(n.allocated_resources?.disk, n.disk);
        return [
          `• *${esc(n.name)}* \\- ${n.maintenance_mode ? '🔧 Maintenance' : '🟢 Online'}`,
          `  RAM  \`${esc(mem)}\``,
          `  Disk \`${esc(disk)}\``,
        ].join('\n');
      }),
    ].join('\n');

    await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: nodeListKeyboard(nodes).reply_markup });
  } catch (err) {
    await ctx.editMessageText(errorMessage(`Gagal memuat node: ${esc(err.message)}`), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup });
  }
}

// ── Node Detail ───────────────────────────────────────────────────────────────
async function showNodeDetail(ctx, nodeId) {
  await ctx.editMessageText(loadingMessage('Memuat detail node\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  try {
    const node = await ptero.getNodeById(nodeId);
    if (!node) {
      return ctx.editMessageText(errorMessage('Node tidak ditemukan\\.'), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_nodes').reply_markup });
    }

    let allocSummary = 'N/A';
    try {
      const allocations = await ptero.listNodeAllocations(node.id);
      const total = allocations.length;
      const used = allocations.filter(a => a.assigned).length;
      allocSummary = `${used}/${total} terpakai`;
    } catch (_) {}

    const allocatedMem = node.allocated_resources?.memory || 0;
    const allocatedDisk = node.allocated_resources?.disk || 0;

    const text = [
      `*🖧 DETAIL NODE*`,
      ``,
      `📛 *Nama* : ${esc(node.name)}`,
      `🌐 *FQDN* : \`${esc(node.fqdn)}\``,
      `🔌 *Scheme* : ${esc(node.scheme)}`,
      `${node.maintenance_mode ? '🔧' : '🟢'} *Status* : ${node.maintenance_mode ? 'Maintenance' : 'Online'}`,
      ``,
      `💾 *Memory* : ${esc(formatMB(allocatedMem))} \/ ${esc(formatMB(node.memory))}`,
      `💿 *Disk* : ${esc(formatMB(allocatedDisk))} \/ ${esc(formatMB(node.disk))}`,
      `🔢 *Allocation* : ${esc(allocSummary)}`,
      ``,
      `📅 *Dibuat* : ${esc(formatDate(node.created_at))}`,
    ].join('\n');

    await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: nodeDetailKeyboard(node.id, node.maintenance_mode).reply_markup });
  } catch (err) {
    await ctx.editMessageText(errorMessage(`Gagal memuat detail node: ${esc(err.message)}`), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_nodes').reply_markup });
  }
}

// ── Toggle Node Maintenance ─────────────────────────────────────────────────────
// Pterodactyl's API has no way to auto-migrate a server to another node, so the
// best we can do is warn admins early: list every bot-tracked server that lives
// on the node right when maintenance mode gets turned on, so they can react
// (manually move/backup) before anything actually breaks.
async function toggleNodeMaintenance(ctx, nodeId) {
  try {
    const node = await ptero.getNodeById(nodeId);
    if (!node) return ctx.answerCbQuery('Node tidak ditemukan', { show_alert: true });

    const enabling = !node.maintenance_mode;
    const updated = await ptero.toggleNodeMaintenance(nodeId, enabling);
    await db.logAudit({
      type: 'toggle_node_maintenance',
      telegramId: ctx.from.id,
      username: ctx.from.username,
      detail: `Node ${updated.name} maintenance -> ${updated.maintenance_mode}`,
    });
    await ctx.answerCbQuery(updated.maintenance_mode ? '🔧 Maintenance mode diaktifkan' : '🟢 Node kembali online', { show_alert: true });

    if (enabling) {
      notifyAffectedServers(ctx, node).catch(err => logger.error(`notifyAffectedServers failed: ${err.message}`));
    }

    return showNodeDetail(ctx, nodeId);
  } catch (err) {
    logger.error(`Toggle node maintenance failed: ${err.message}`);
    return ctx.answerCbQuery(`❌ Gagal: ${err.message}`, { show_alert: true });
  }
}

async function notifyAffectedServers(ctx, node) {
  const allServers = await db.getAllServers();
  const affected = await ptero.getServersOnNode(node.id, allServers);
  if (affected.length === 0) return;

  const list = affected
    .slice(0, 30)
    .map(s => `• ${esc(s.serverName || s.panelUsername)} \\(owner: \`${esc(String(s.telegramId))}\`\\)`)
    .join('\n');

  const text = [
    `⚠️ *EARLY WARNING: Node Maintenance*`,
    ``,
    `Node *${esc(node.name)}* baru saja diset ke mode maintenance dan punya *${affected.length}* server aktif di dalamnya\\.`,
    ``,
    `Pterodactyl belum punya API untuk auto\\-migrate server antar node, jadi tolong pindahkan/backup manual jika perlu:`,
    ``,
    list,
    affected.length > 30 ? `\n_\\.\\.\\. dan ${affected.length - 30} server lainnya_` : '',
  ].join('\n');

  const adminIds = await db.getAdminIds();
  for (const id of adminIds) {
    try { await ctx.telegram.sendMessage(id, text, { parse_mode: 'MarkdownV2' }); } catch (_) {}
  }
  if (settings.logGroupId) {
    try { await ctx.telegram.sendMessage(settings.logGroupId, text, { parse_mode: 'MarkdownV2' }); } catch (_) {}
  }
}

// ── Blacklist Management ──────────────────────────────────────────────────────
async function showBlacklist(ctx) {
  const blacklist = await db.read('blacklist');
  const text = [
    `*⛔ KELOLA BLACKLIST*`,
    ``,
    `Total: *${blacklist.length}* user`,
    ``,
    ...blacklist.slice(0, 10).map(b => `• \`${esc(String(b.telegramId))}\` \\- ${esc(b.reason)}`),
  ].join('\n');

  const rows = blacklist.slice(0, 5).map(b => [Markup.button.callback(`✅ Unbl ${b.telegramId}`, `adm_rembl_${b.telegramId}`)]);
  rows.push([Markup.button.callback('➕ Tambah', 'adm_add_blacklist'), Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

// ── Settings ──────────────────────────────────────────────────────────────────
async function showSettings(ctx) {
  const text = [
    `*⚙️ SETTINGS BOT*`,
    ``,
    `🔧 *Maintenance* : ${settings.maintenanceMode ? '✅ Aktif' : '❌ Mati'}`,
    `⏰ *Cooldown Claim* : ${Math.floor(settings.claimCooldown / 3600)}h`,
    `📦 *Max Panel/User* : ${settings.maxPanelPerUser || 'Unlimited'}`,
    `👥 *Grup Wajib* : ${settings.requiredGroupCount}`,
    `📢 *Share Wajib* : ${settings.requiredShareCount}`,
    `💾 *Auto Backup* : ${settings.autoBackup ? '✅' : '❌'}`,
    `🛡️ *Auto Security* : ${settings.autoSecurity ? '✅' : '❌'}`,
    `⛔ *Auto Blacklist* : ${settings.autoBlacklist ? '✅' : '❌'}`,
    ``,
    `⭐ *Harga Premium* : ${esc(`Rp${settings.premiumPrice.toLocaleString('id-ID')} / ${settings.premiumDurationDays}h`)}`,
    `🪟 *Harga Install Windows* : ${esc(`Rp${settings.windowsInstallPrice.toLocaleString('id-ID')}`)}`,
  ].join('\n');

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      ...(ctx.chat?.type === 'private' ? [[Markup.button.callback('🔐 API, Token & Cloud', 'ec:admin')]] : []),
      [Markup.button.callback(settings.maintenanceMode ? '✅ Matikan Maintenance' : '⚠️ Aktifkan Maintenance', 'adm_toggle_maintenance')],
      [Markup.button.callback('💰 Wallet & WD', 'adm_wallet'), Markup.button.callback('🖧 Node Sales', 'adm_nodesales')],
      [Markup.button.callback('🛍️ Katalog Produk', 'adm_catalog'), Markup.button.callback('💲 Harga Paket', 'adm_pkgprices')],
      [Markup.button.callback('⭐ Harga Premium', 'adm_premiumprice'), Markup.button.callback('🪟 Harga Install Windows', 'adm_winprice')],
      [Markup.button.callback('🛠️ Install Panel Baru (SSH)', 'adm_panelinstall_start')],
      [Markup.button.callback('💾 Install MySQL (Panel Utama)', 'adm_mysqlinstall_start')],
      [Markup.button.callback('🎨 Install Tema Panel (SSH)', 'adm_themeinstall_start')],
      [Markup.button.callback('✏️ Edit Tema (ganti bg/warna/nama)', 'adm_themeedit_start')],
      [Markup.button.callback('🧹 Uninstall Tema Panel', 'adm_themeuninstall_start')],
      [Markup.button.callback('↕️ Reorder Menu Admin', 'adm_reorder_start')],
      [Markup.button.callback('⬅️ Back', 'adm_dashboard')],
    ]).reply_markup,
  });
}

async function toggleMaintenance(ctx) {
  settings.maintenanceMode = !settings.maintenanceMode;
  await db.logAudit({ type: 'toggle_maintenance', telegramId: ctx.from.id, username: ctx.from.username, detail: `Maintenance: ${settings.maintenanceMode}` });
  await ctx.answerCbQuery(`Maintenance: ${settings.maintenanceMode ? 'AKTIF' : 'MATI'}`, { show_alert: true });
  await showSettings(ctx);
}

// ── Stats ─────────────────────────────────────────────────────────────────────
async function showStats(ctx) {
  const stats = await db.getStats();
  const text = [
    `*📊 STATISTIK BOT*`,
    ``,
    `👤 User: *${stats.totalUsers}*`,
    `🖥 Server: *${stats.totalServers}*`,
    `⭐ Premium: *${stats.totalPremium}*`,
    `💼 Reseller: *${stats.totalResellers}*`,
    `🛡️ Admin: *${stats.totalAdmins}*`,
    `🎟 Voucher: *${stats.totalVouchers}*`,
    `⛔ Blacklist: *${stats.totalBlacklist}*`,
    ``,
    `📊 Claim Hari Ini: *${stats.todayClaims}*`,
    `📊 Claim Minggu Ini: *${stats.weekClaims}*`,
    `📊 Claim Bulan Ini: *${stats.monthClaims}*`,
    ``,
    `💾 DB Size: *${esc(stats.dbSize)}*`,
    `🕒 Uptime: *${esc(formatUptime(process.uptime() * 1000))}*`,
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup });
}

// ── Activity & Security Logs ──────────────────────────────────────────────────
async function showActivityLog(ctx) {
  const logs = await db.read('activity_logs');
  const recent = logs.slice(-10).reverse();
  const text = [
    `*📋 ACTIVITY LOG \\(10 Terbaru\\)*`,
    ``,
    ...recent.map(l => `• \\[${esc(l.timestamp?.slice(11, 19) || 'N/A')}\\] *${esc(l.type)}* \\- ${esc(l.username || l.telegramId || '')} \\- ${esc(l.detail || '')}`),
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup });
}

async function showSecurityLog(ctx) {
  const logs = await db.read('security_logs');
  const recent = logs.slice(-10).reverse();
  const text = [
    `*🔒 SECURITY LOG \\(10 Terbaru\\)*`,
    ``,
    ...recent.map(l => `• \\[${esc(l.timestamp?.slice(11, 19) || 'N/A')}\\] *${esc(l.type)}* \\- ${esc(String(l.telegramId || ''))} \\- ${esc(l.detail || '')}`),
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup });
}

// ── Broadcast ─────────────────────────────────────────────────────────────────
async function showBroadcast(ctx) {
  await ctx.editMessageText(
    `*📢 BROADCAST*\n\nPilih target broadcast:`,
    { parse_mode: 'MarkdownV2', reply_markup: broadcastKeyboard().reply_markup }
  );
}

async function doBroadcast(ctx, target) {
  await db.setSession(ctx.from.id, { step: 'broadcast', target });
  await ctx.editMessageText(
    `*📢 BROADCAST ke ${esc(target.toUpperCase())}*\n\nKirim pesan yang ingin di\\-broadcast \\(teks, foto, video, dll\\):`,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_broadcast').reply_markup }
  );
}

async function executeBroadcast(ctx, session) {
  const from = ctx.from;
  let targets = [];
  const users = await db.getAllUsers();

  if (session.target === 'all') targets = users;
  else if (session.target === 'premium') {
    const premiums = await db.read('premium');
    targets = users.filter(u => premiums.some(p => p.telegramId === u.telegramId));
  } else if (session.target === 'reseller') {
    const resellers = await db.read('reseller');
    targets = users.filter(u => resellers.some(r => r.telegramId === u.telegramId));
  } else if (session.target === 'admin') {
    const admins = await db.read('admins');
    targets = users.filter(u => admins.some(a => a.telegramId === u.telegramId));
  }

  let sent = 0, failed = 0;
  await db.clearSession(from.id);

  const loadMsg = await ctx.reply(loadingMessage(`Mengirim ke ${targets.length} user\\.\\.\\.`), { parse_mode: 'MarkdownV2' });

  for (const target of targets) {
    try {
      await ctx.telegram.copyMessage(target.telegramId, from.id, ctx.message.message_id);
      sent++;
    } catch (_) { failed++; }
    await new Promise(r => setTimeout(r, 50)); // rate limit
  }

  await ctx.telegram.editMessageText(from.id, loadMsg.message_id, null,
    `✅ *Broadcast Selesai\\!*\n\n✅ Terkirim: *${sent}*\n❌ Gagal: *${failed}*`,
    { parse_mode: 'MarkdownV2' }
  );

  await db.logAudit({ type: 'broadcast', telegramId: from.id, username: from.username, detail: `Target: ${session.target}, Sent: ${sent}, Failed: ${failed}` });
}

// ── Role Actions ──────────────────────────────────────────────────────────────
async function addPremium(ctx, telegramId) {
  const userId = parseInt(telegramId);
  const user = await db.getUser(userId);
  if (!user) return ctx.answerCbQuery('User tidak ditemukan', { show_alert: true });
  await db.addPremium({ telegramId: userId, grantedBy: ctx.from.id, expiredAt: null });
  await db.logAudit({ type: 'add_premium', telegramId: ctx.from.id, username: ctx.from.username, detail: `Added premium to ${userId}` });
  try { await ctx.telegram.sendMessage(userId, `⭐ *Kamu mendapatkan akses Premium\\!* Selamat\\!`, { parse_mode: 'MarkdownV2' }); } catch (_) {}
  await ctx.answerCbQuery('✅ Premium ditambahkan!', { show_alert: true });
}

async function removePremium(ctx, telegramId) {
  await db.removePremium(parseInt(telegramId));
  await ctx.answerCbQuery('✅ Premium dihapus!', { show_alert: true });
}

async function addBlacklist(ctx, telegramId, reason = 'Dilaporkan oleh admin') {
  const userId = parseInt(telegramId);
  await db.addToBlacklist(userId, reason, ctx.from.id);
  await db.logAudit({ type: 'add_blacklist', telegramId: ctx.from.id, username: ctx.from.username, detail: `Blacklisted ${userId}: ${reason}` });
  await ctx.answerCbQuery('✅ User diblacklist!', { show_alert: true });
}

async function removeBlacklist(ctx, telegramId) {
  await db.removeFromBlacklist(parseInt(telegramId));
  await db.logAudit({ type: 'remove_blacklist', telegramId: ctx.from.id, username: ctx.from.username, detail: `Unblacklisted ${telegramId}` });
  await ctx.answerCbQuery('✅ User di-unblacklist!', { show_alert: true });
}

async function addReseller(ctx, telegramId) {
  const userId = parseInt(telegramId);
  const user = await db.getUser(userId);
  if (!user) return ctx.answerCbQuery('User tidak ditemukan', { show_alert: true });
  await db.addReseller({ telegramId: userId, username: user.username, quota: 10, addedBy: ctx.from.id });
  await db.logAudit({ type: 'add_reseller', telegramId: ctx.from.id, username: ctx.from.username, detail: `Added reseller ${userId}` });
  try { await ctx.telegram.sendMessage(userId, `💼 *Kamu mendapatkan akses Reseller\\!* Selamat\\!`, { parse_mode: 'MarkdownV2' }); } catch (_) {}
  await ctx.answerCbQuery('✅ Reseller ditambahkan!', { show_alert: true });
}

async function removeReseller(ctx, telegramId) {
  await db.removeReseller(parseInt(telegramId));
  await ctx.answerCbQuery('✅ Reseller dihapus!', { show_alert: true });
}

// ── Backup ────────────────────────────────────────────────────────────────────
async function showBackup(ctx) {
  const backup = require('../services/backup');
  const text = [
    `*💾 BACKUP DATABASE*`,
    ``,
    `Pilih aksi backup:`,
  ].join('\n');

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('💾 Backup Sekarang', 'adm_do_backup')],
      [Markup.button.callback('📋 List Backup', 'adm_list_backup')],
      [Markup.button.callback('⬅️ Back', 'adm_dashboard')],
    ]).reply_markup,
  });
}

async function doBackup(ctx) {
  await ctx.answerCbQuery('Membuat backup...');
  try {
    const backup = require('../services/backup');
    const result = await backup.createBackup();
    await ctx.editMessageText(successMessage(`Backup berhasil dibuat\\!\n\n📁 File: \`${esc(result.filename)}\``), {
      parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_backup').reply_markup,
    });
    await db.logAudit({ type: 'manual_backup', telegramId: ctx.from.id, username: ctx.from.username, detail: result.filename });
  } catch (err) {
    await ctx.editMessageText(errorMessage(`Backup gagal: ${esc(err.message)}`), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_backup').reply_markup });
  }
}

// ── Panel Server List (from Pterodactyl API) ──────────────────────────────────
async function showPanelServers(ctx, page = 1) {
  await ctx.answerCbQuery();
  await ctx.editMessageText(loadingMessage(`Memuat daftar server panel \\(halaman ${page}\\)\\.\\.\\.`), { parse_mode: 'MarkdownV2' });

  try {
    const data = await ptero.listServers(page);
    if (!data || !data.data || data.data.length === 0) {
      return ctx.editMessageText(
        `*🖥️ SERVER PANEL*\n\nTidak ada server ditemukan di halaman ${page}\\.`,
        { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup }
      );
    }

    const servers = data.data;
    const pagination = data.meta?.pagination;
    const totalPages = pagination?.total_pages || 1;
    const totalCount = pagination?.total || servers.length;
    const currentPage = pagination?.current_page || page;

    const lines = servers.map((s, i) => {
      const a = s.attributes;
      const status = a.suspended ? '⛔' : '✅';
      return `${status} *${esc(a.name)}*\n   ID: \`${a.id}\` \\| UUID: \`${esc(a.uuid.slice(0, 8))}\\.\\.\\.\`\n   RAM: ${esc(formatMB(a.limits?.memory))} \\| CPU: ${a.limits?.cpu || 0}% \\| Disk: ${esc(formatMB(a.limits?.disk))}`;
    });

    const text = [
      `*🖥️ SERVER PANEL PTERODACTYL*`,
      ``,
      `📊 Total: *${esc(String(totalCount))}* server \\| Halaman *${esc(String(currentPage))}/${esc(String(totalPages))}*`,
      ``,
      ...lines,
    ].join('\n');

    const navBtns = [];
    if (currentPage > 1) navBtns.push(Markup.button.callback('⬅️ Prev', `adm_panelsrv_page_${currentPage - 1}`));
    if (totalPages > 1) navBtns.push(Markup.button.callback(`📄 ${currentPage}/${totalPages}`, 'noop'));
    if (currentPage < totalPages) navBtns.push(Markup.button.callback('Next ➡️', `adm_panelsrv_page_${currentPage + 1}`));

    const rows = [];
    if (navBtns.length > 0) rows.push(navBtns);
    rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

    await ctx.editMessageText(text, {
      parse_mode: 'MarkdownV2',
      reply_markup: Markup.inlineKeyboard(rows).reply_markup,
    });
  } catch (err) {
    logger.error(`showPanelServers failed: ${err.message}`);
    await ctx.editMessageText(
      errorMessage(`Gagal memuat server panel:\n\`${esc(err.message)}\``),
      { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup }
    );
  }
}

// ── Panel User List (from Pterodactyl API) ────────────────────────────────────
async function showPanelUsers(ctx, page = 1) {
  await ctx.answerCbQuery();
  await ctx.editMessageText(loadingMessage(`Memuat daftar user panel \\(halaman ${page}\\)\\.\\.\\.`), { parse_mode: 'MarkdownV2' });

  try {
    const data = await ptero.listUsers(page);
    if (!data || !data.data || data.data.length === 0) {
      return ctx.editMessageText(
        `*👥 USER PANEL*\n\nTidak ada user ditemukan di halaman ${page}\\.`,
        { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup }
      );
    }

    const users = data.data;
    const pagination = data.meta?.pagination;
    const totalPages = pagination?.total_pages || 1;
    const totalCount = pagination?.total || users.length;
    const currentPage = pagination?.current_page || page;

    const lines = users.map((u) => {
      const a = u.attributes;
      const role = a.root_admin ? '👑 Admin' : '👤 User';
      return `${role} *${esc(a.username)}*\n   ID: \`${a.id}\` \\| Email: \`${esc(a.email)}\``;
    });

    const text = [
      `*👥 USER PANEL PTERODACTYL*`,
      ``,
      `📊 Total: *${esc(String(totalCount))}* user \\| Halaman *${esc(String(currentPage))}/${esc(String(totalPages))}*`,
      ``,
      ...lines,
    ].join('\n');

    const navBtns = [];
    if (currentPage > 1) navBtns.push(Markup.button.callback('⬅️ Prev', `adm_panelusr_page_${currentPage - 1}`));
    if (totalPages > 1) navBtns.push(Markup.button.callback(`📄 ${currentPage}/${totalPages}`, 'noop'));
    if (currentPage < totalPages) navBtns.push(Markup.button.callback('Next ➡️', `adm_panelusr_page_${currentPage + 1}`));

    const rows = [];
    if (navBtns.length > 0) rows.push(navBtns);
    rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);

    await ctx.editMessageText(text, {
      parse_mode: 'MarkdownV2',
      reply_markup: Markup.inlineKeyboard(rows).reply_markup,
    });
  } catch (err) {
    logger.error(`showPanelUsers failed: ${err.message}`);
    await ctx.editMessageText(
      errorMessage(`Gagal memuat user panel:\n\`${esc(err.message)}\``),
      { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_dashboard').reply_markup }
    );
  }
}

// ── Export CSV ────────────────────────────────────────────────────────────────
async function exportUsersCsv(ctx) {
  await ctx.answerCbQuery('⏳ Menyiapkan file...');
  try {
    const [users, premiums, resellers, admins] = await Promise.all([
      db.getAllUsers(), db.read('premium'), db.read('reseller'), db.read('admins'),
    ]);
    const csv = toCsv(users, [
      { label: 'telegram_id', value: 'telegramId' },
      { label: 'username', value: 'username' },
      { label: 'first_name', value: 'firstName' },
      { label: 'last_name', value: 'lastName' },
      { label: 'joined_at', value: 'joinedAt' },
      { label: 'claim_count', value: u => u.claimCount || 0 },
      { label: 'referral_points', value: u => u.referralPoints || 0 },
      { label: 'is_premium', value: u => premiums.some(p => p.telegramId === u.telegramId) ? 'yes' : 'no' },
      { label: 'is_reseller', value: u => resellers.some(r => r.telegramId === u.telegramId) ? 'yes' : 'no' },
      { label: 'is_admin', value: u => admins.some(a => a.telegramId === u.telegramId) ? 'yes' : 'no' },
    ]);
    await ctx.replyWithDocument(
      { source: Buffer.from(csv, 'utf8'), filename: `users_${Date.now()}.csv` },
      { caption: `📤 Export *${users.length}* user`, parse_mode: 'MarkdownV2' }
    );
    await db.logAudit({ type: 'export_users_csv', telegramId: ctx.from.id, username: ctx.from.username, detail: `Exported ${users.length} users` });
  } catch (err) {
    logger.error(`exportUsersCsv failed: ${err.message}`);
    await ctx.reply(`❌ Gagal export: ${err.message}`);
  }
}

async function exportServersCsv(ctx) {
  await ctx.answerCbQuery('⏳ Menyiapkan file...');
  try {
    const servers = await db.getAllServers();
    const csv = toCsv(servers, [
      { label: 'server_id', value: 'serverId' },
      { label: 'server_name', value: 'serverName' },
      { label: 'panel_username', value: 'panelUsername' },
      { label: 'telegram_id', value: 'telegramId' },
      { label: 'egg', value: 'eggName' },
      { label: 'package', value: 'packageName' },
      { label: 'ram_mb', value: 'ram' },
      { label: 'disk_mb', value: 'disk' },
      { label: 'node', value: 'node' },
      { label: 'status', value: s => s.status || 'active' },
      { label: 'created_at', value: 'createdAt' },
      { label: 'last_active_at', value: s => s.lastActiveAt || '' },
    ]);
    await ctx.replyWithDocument(
      { source: Buffer.from(csv, 'utf8'), filename: `servers_${Date.now()}.csv` },
      { caption: `📤 Export *${servers.length}* server`, parse_mode: 'MarkdownV2' }
    );
    await db.logAudit({ type: 'export_servers_csv', telegramId: ctx.from.id, username: ctx.from.username, detail: `Exported ${servers.length} servers` });
  } catch (err) {
    logger.error(`exportServersCsv failed: ${err.message}`);
    await ctx.reply(`❌ Gagal export: ${err.message}`);
  }
}

// ── Filter servers by node/status (admin) ─────────────────────────────────────
async function showServerFilterMenu(ctx) {
  let nodes = [];
  try { nodes = await ptero.listNodes(); } catch (_) {}

  const rows = [
    [Markup.button.callback('🟢 Aktif', 'adm_filter_status_active'), Markup.button.callback('⛔ Suspended', 'adm_filter_status_suspended')],
    ...nodes.map(n => [Markup.button.callback(`🖧 ${n.name}`, `adm_filter_node_${n.id}`)]),
    [Markup.button.callback('📤 Export CSV', 'adm_export_servers')],
    [Markup.button.callback('⬅️ Back', 'adm_servers')],
  ];

  await ctx.editMessageText(
    `*🔍 FILTER SERVER*\n\nPilih status atau node untuk memfilter daftar server:`,
    { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup }
  );
}

async function showServersFiltered(ctx, type, value, page = 1) {
  const allServers = await db.getAllServers();
  let filtered = allServers;
  let label = '';

  if (type === 'status') {
    if (value === 'suspended') { filtered = allServers.filter(s => s.status === 'suspended'); label = 'Status: Suspended'; }
    else { filtered = allServers.filter(s => s.status !== 'suspended'); label = 'Status: Aktif'; }
  } else if (type === 'node') {
    filtered = allServers.filter(s => String(s.node) === String(value));
    label = `Node: ${value}`;
  }

  const perPage = 10;
  const total = Math.ceil(filtered.length / perPage) || 1;
  const start = (page - 1) * perPage;
  const pageServers = filtered.slice(start, start + perPage);

  const rows = pageServers.map(s => [Markup.button.callback(`🖥 ${s.serverName || s.panelUsername}`, `adm_srv_info_${s.serverId}`)]);
  const navBtns = [];
  if (page > 1) navBtns.push(Markup.button.callback('⬅️ Prev', `adm_filtered_${type}_${value}_${page - 1}`));
  if (total > 1) navBtns.push(Markup.button.callback(`📄 ${page}/${total}`, 'noop'));
  if (page < total) navBtns.push(Markup.button.callback('Next ➡️', `adm_filtered_${type}_${value}_${page + 1}`));
  if (navBtns.length > 0) rows.push(navBtns);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_search_filter_menu')]);

  const text = [
    `*🔍 HASIL FILTER \\— ${esc(label)}*`,
    ``,
    `Total: *${filtered.length}* server`,
    ``,
    ...pageServers.map((s, i) => `${start + i + 1}\\. *${esc(s.serverName || s.panelUsername)}* \\- ${esc(s.eggName)} \\| ${esc(s.packageName)}`),
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

// ── Wallet / Withdrawal management ───────────────────────────────────────────
async function showWalletAdmin(ctx) {
  const pending = await db.getPendingWithdrawals();
  const text = [
    `*💰 WALLET & WD*`,
    ``,
    `📥 *WD Pending* : ${pending.length}`,
    ``,
    `Admin bisa menambah/mengurangi saldo user secara manual \\(mis\\. hasil transfer di luar bot\\), dan menyetujui/menolak permintaan WD user\\.`,
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: require('../utils/keyboard').adminWalletKeyboard().reply_markup });
}

async function showWithdrawalsList(ctx, page = 1) {
  const pending = await db.getPendingWithdrawals();
  if (pending.length === 0) {
    return ctx.editMessageText('*📥 WD PENDING*\n\n_Tidak ada permintaan WD yang menunggu\\._', {
      parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_wallet').reply_markup,
    });
  }
  const perPage = 8;
  const total = Math.ceil(pending.length / perPage);
  const start = (page - 1) * perPage;
  const pageItems = pending.slice(start, start + perPage);
  const rows = pageItems.map(w => [Markup.button.callback(`💵 Rp${w.amount.toLocaleString('id-ID')} — ${w.telegramId}`, `adm_wd_view_${w.id}`)]);
  const nav = [];
  if (page > 1) nav.push(Markup.button.callback('⬅️ Prev', `adm_wd_page_${page - 1}`));
  if (total > 1) nav.push(Markup.button.callback(`📄 ${page}/${total}`, 'noop'));
  if (page < total) nav.push(Markup.button.callback('Next ➡️', `adm_wd_page_${page + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_wallet')]);

  const text = [`*📥 WD PENDING*`, ``, `Total: *${pending.length}*`].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup });
}

async function showWithdrawalDetail(ctx, id) {
  const wd = await db.getWithdrawal(id);
  if (!wd) return ctx.answerCbQuery('WD tidak ditemukan', { show_alert: true });
  const text = [
    `*📥 DETAIL WD*`,
    ``,
    `🆔 : \`${esc(wd.id)}\``,
    `👤 User : \`${esc(String(wd.telegramId))}\``,
    `💵 Nominal : *${esc(`Rp${wd.amount.toLocaleString('id-ID')}`)}*`,
    `🏦 Tujuan : ${esc(wd.accountInfo)}`,
    `🏷 Status : ${esc(wd.status)}`,
    `📅 Diajukan : ${esc(formatDate(wd.createdAt))}`,
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: require('../utils/keyboard').withdrawApprovalKeyboard(wd.id).reply_markup });
}

async function approveWithdrawal(ctx, id) {
  const wd = await db.getWithdrawal(id);
  if (!wd || wd.status !== 'pending') return ctx.answerCbQuery('WD tidak valid / sudah diproses', { show_alert: true });
  await db.updateWithdrawal(id, { status: 'approved', processedBy: ctx.from.id, processedAt: new Date().toISOString() });
  await db.logAudit({ type: 'wd_approve', telegramId: ctx.from.id, username: ctx.from.username, detail: `Approved WD ${id} (${wd.amount})` });
  await ctx.answerCbQuery('✅ WD disetujui', { show_alert: true });
  try {
    await ctx.telegram.sendMessage(wd.telegramId,
      `✅ *Permintaan WD Disetujui\\!*\n\n💵 Nominal: *${esc(`Rp${wd.amount.toLocaleString('id-ID')}`)}*\n🏦 Tujuan: ${esc(wd.accountInfo)}\n\nDana akan segera dikirim oleh admin ke tujuan yang kamu berikan\\.`,
      { parse_mode: 'MarkdownV2' });
  } catch (_) {}
  return showWithdrawalsList(ctx, 1);
}

async function rejectWithdrawal(ctx, id) {
  const wd = await db.getWithdrawal(id);
  if (!wd || wd.status !== 'pending') return ctx.answerCbQuery('WD tidak valid / sudah diproses', { show_alert: true });
  await db.updateWithdrawal(id, { status: 'rejected', processedBy: ctx.from.id, processedAt: new Date().toISOString() });
  // Saldo yang sempat ditahan dikembalikan.
  await db.addBalance(wd.telegramId, wd.amount, { type: 'refund', note: `Refund WD ditolak ${id}` });
  await db.logAudit({ type: 'wd_reject', telegramId: ctx.from.id, username: ctx.from.username, detail: `Rejected WD ${id} (${wd.amount})` });
  await ctx.answerCbQuery('❌ WD ditolak, saldo dikembalikan', { show_alert: true });
  try {
    await ctx.telegram.sendMessage(wd.telegramId,
      `❌ *Permintaan WD Ditolak*\n\n💵 Saldo *${esc(`Rp${wd.amount.toLocaleString('id-ID')}`)}* sudah dikembalikan ke dompet kamu\\. Hubungi admin untuk info lebih lanjut\\.`,
      { parse_mode: 'MarkdownV2' });
  } catch (_) {}
  return showWithdrawalsList(ctx, 1);
}

async function promptAddSaldo(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_addsaldo' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `*➕ TAMBAH SALDO USER*\n\nFormat:\n\`<telegram_id> <nominal> [catatan]\`\n\nContoh:\n\`123456789 50000 TF manual\``,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_wallet').reply_markup }
  );
}

async function promptSubSaldo(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_subsaldo' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `*➖ KURANGI SALDO USER*\n\nFormat:\n\`<telegram_id> <nominal> [catatan]\`\n\nContoh:\n\`123456789 20000 Koreksi saldo\``,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_wallet').reply_markup }
  );
}

// ── Node Sales (node mana yang dijual vs free-claim) ─────────────────────────
async function showNodeSalesAdmin(ctx) {
  await ctx.editMessageText(loadingMessage('Memuat daftar node\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  let nodes;
  try {
    nodes = await ptero.listNodes();
  } catch (err) {
    return ctx.editMessageText(errorMessage(`Gagal memuat node: ${esc(err.message)}`), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup });
  }
  const configs = await db.getAllNodeSaleConfigs();
  const map = new Map(configs.map(c => [String(c.nodeId), c]));
  const merged = nodes.map(n => ({ id: n.id, name: n.name, mode: map.get(String(n.id))?.mode || 'free' }));

  const text = [
    `*🖧 NODE SALES*`,
    ``,
    `Atur node mana yang bisa di\\-claim gratis, dan mana yang dijual berbayar\\.`,
    ``,
    ...merged.map(n => `• *${esc(n.name)}* \\— ${n.mode === 'sale' ? '💰 Dijual' : '🆓 Gratis'}`),
  ].join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: require('../utils/keyboard').adminNodeSalesKeyboard(merged).reply_markup });
}

async function showNodeSaleDetail(ctx, nodeId) {
  const config = await db.getNodeSaleConfig(nodeId);
  const mode = config?.mode || 'free';
  const tiers = config?.packages || [];
  const text = [
    `*🖧 NODE \\#${esc(String(nodeId))}*`,
    ``,
    `🏷 *Status* : ${mode === 'sale' ? '💰 Dijual' : '🆓 Gratis \\(claim biasa\\)'}`,
    config?.displayName ? `📛 *Nama Tampilan* : ${esc(config.displayName)}` : '',
    ``,
    mode === 'sale'
      ? (tiers.length > 0
        ? [`*Paket:*`, ...tiers.map(t => `• ${esc(t.name)} \\— RAM ${t.ram}MB, CPU ${t.cpu}%, Disk ${t.disk}MB \\— ${esc(`Rp${(t.price || 0).toLocaleString('id-ID')}`)}`)].join('\n')
        : '_Belum ada paket dikonfigurasi\\. Tekan "Set Nama & Paket/Harga"\\._')
      : '_Node ini bisa di\\-claim gratis oleh user seperti biasa\\._',
  ].filter(Boolean).join('\n');

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: require('../utils/keyboard').adminNodeSaleDetailKeyboard(nodeId, mode).reply_markup });
}

async function toggleNodeSaleMode(ctx, nodeId) {
  const config = await db.getNodeSaleConfig(nodeId);
  const newMode = config?.mode === 'sale' ? 'free' : 'sale';
  await db.setNodeSaleConfig(nodeId, { mode: newMode });
  await db.logAudit({ type: 'nodesale_toggle', telegramId: ctx.from.id, username: ctx.from.username, detail: `Node ${nodeId} -> ${newMode}` });
  await ctx.answerCbQuery(`Node sekarang: ${newMode === 'sale' ? 'DIJUAL' : 'GRATIS'}`, { show_alert: true });
  return showNodeSaleDetail(ctx, nodeId);
}

async function promptNodeSaleEdit(ctx, nodeId) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_nodesale_edit', nodeId });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*✏️ SET NAMA & PAKET NODE*`,
      ``,
      `Baris pertama \\= nama tampilan node\\. Baris berikutnya \\= paket, format:`,
      `\`Nama|RAM\\(MB\\)|CPU\\(%\\)|Disk\\(MB\\)|Harga\``,
      ``,
      `Contoh:`,
      `\`SG OPTIMAL\``,
      `\`1GB|1024|50|10240|10000\``,
      `\`2GB|2048|75|20480|18000\``,
      `\`3GB|3072|100|30720|25000\``,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard(`adm_nodesale_${nodeId}`).reply_markup }
  );
}

// ── Tambah Node Baru — FULL OTOMATIS via SSH langsung dari bot ──────────────
// Bot menyiapkan sisi Panel (Location, Node, Allocation, token auto-deploy)
// lewat API resmi, LALU SSH langsung ke VPS target dan menjalankan seluruh
// instalasi Wings (Docker, binary, config, systemd, opsional SSL) tanpa
// campur tangan manual. Kredensial SSH hanya dipakai sekali untuk proses ini
// dan dihapus dari session begitu proses selesai/gagal/dibatalkan.
//
// PERHATIAN: karena ini menjalankan perintah root di server lain secara
// otomatis, hasilnya tetap bergantung kondisi VPS masing-masing (OS, koneksi,
// firewall, DNS untuk SSL). Bot akan melaporkan APA ADANYA setiap langkah —
// kalau ada yang gagal di tengah jalan, itu akan langsung terlihat di log
// yang dikirim, bukan disembunyikan.
async function promptCreateNodeWizard(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_create_node' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*➕ TAMBAH NODE BARU \\(FULL OTOMATIS VIA SSH\\)*`,
      ``,
      `Kirim detail node dalam *8 baris*:`,
      ``,
      `\`Nama Node\``,
      `\`FQDN \\(mis\\. node2\\.domainkamu\\.com\\)\``,
      `\`Kode Lokasi \\(mis\\. SG2 — dibuat otomatis kalau belum ada\\)\``,
      `\`RAM total node dalam MB\``,
      `\`Disk total node dalam MB\``,
      `\`SSL: yes atau no\``,
      `\`IP VPS node ini\``,
      `\`Port range alokasi \\(mis\\. 25565\\-25665\\)\``,
      ``,
      `Contoh:`,
      `\`SG OPTIMAL\``,
      `\`node2\\.contohdomain\\.com\``,
      `\`SG2\``,
      `\`4096\``,
      `\`40960\``,
      `\`yes\``,
      `\`203\\.0\\.113\\.10\``,
      `\`25565\\-25665\``,
      ``,
      `⚠️ Kalau pilih SSL\\=yes, pastikan DNS FQDN sudah mengarah ke IP VPS tsb dan port 80 terbuka *sebelum* lanjut\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_nodesales').reply_markup }
  );
}

function validateNodeFields(fields) {
  const [name, fqdn, locShort, ramStr, diskStr, sslStr, ip, portRange] = fields;
  const ram = parseInt(ramStr, 10);
  const disk = parseInt(diskStr, 10);
  if (!name || !fqdn || !locShort || isNaN(ram) || isNaN(disk) || !ip || !portRange || !/^\d+-\d+$/.test(portRange)) {
    return null;
  }
  return { name, fqdn, locShort, ram, disk, ssl: sslStr.toLowerCase().startsWith('y'), ip, portRange };
}

async function promptNodeSshPassword(ctx) {
  const session = await db.getSession(ctx.from.id);
  const f = session.nodeFields;
  await db.setSession(ctx.from.id, { ...session, step: 'adm_waiting_node_sshpassword', sshHost: f.ip, sshPort: 22, sshUser: 'root' });
  await ctx.reply(
    [
      `*🔑 PASSWORD ROOT SSH*`,
      ``,
      `VPS target: \`root@${esc(f.ip)}:22\``,
      ``,
      `Ketik *password root* SSH VPS ini\\.`,
      `Kalau mau pakai private key sebagai gantinya, ketik \`key\` dulu \\(nanti diminta paste key\\-nya\\)\\.`,
      ``,
      `⚠️ Kredensial ini hanya dipakai sekali untuk proses instalasi dan langsung dihapus setelah dipakai\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2' }
  );
}

async function promptNodeSshKeyContent(ctx) {
  const session = await db.getSession(ctx.from.id);
  await db.setSession(ctx.from.id, { ...session, step: 'adm_waiting_node_sshkey', sshAuth: 'key' });
  await ctx.reply(`*🔑 PRIVATE KEY*\n\nPaste isi private key lengkap \\(mulai dari \`\\-\\-\\-\\-\\-BEGIN\` sampai \`END\\-\\-\\-\\-\\-\`\\)\\.`, { parse_mode: 'MarkdownV2' });
}

async function showInstallConfirm(ctx) {
  const session = await db.getSession(ctx.from.id);
  const f = session.nodeFields;
  const text = [
    `*📋 KONFIRMASI INSTALASI NODE*`,
    ``,
    `📛 Nama : ${esc(f.name)}`,
    `🌐 Domain \\(FQDN\\) : ${esc(f.fqdn)}`,
    `📍 Lokasi : ${esc(f.locShort)}`,
    `💾 RAM/Disk : ${f.ram}MB / ${f.disk}MB`,
    `🔒 SSL : ${f.ssl ? 'Ya' : 'Tidak'}`,
    `🔌 IP \\+ Allocation : ${esc(f.ip)}:${esc(f.portRange)}`,
    ``,
    `🖥 SSH : \`root@${esc(f.ip)}:22\` \\(${session.sshAuth === 'key' ? 'private key' : 'password'}\\)`,
    ``,
    `Bot akan langsung SSH ke VPS ini, install Docker \\+ Wings, lalu menyambungkannya ke *panel utama* sebagai node baru — *tanpa konfirmasi lain lagi* setelah kamu tekan tombol di bawah\\.`,
  ].join('\n');
  await ctx.reply(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('▶️ Jalankan Sekarang', 'adm_node_exec_confirm')],
      [Markup.button.callback('❌ Batal', 'adm_node_exec_cancel')],
    ]).reply_markup,
  });
}

async function cancelNodeInstall(ctx) {
  await db.clearSession(ctx.from.id);
  await ctx.answerCbQuery('Dibatalkan', { show_alert: true });
  try { await ctx.editMessageText('❌ Instalasi node dibatalkan\\.', { parse_mode: 'MarkdownV2' }); } catch (_) {}
}

async function executeNodeInstallAuto(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (!session || !session.nodeFields || !session.sshHost) {
    return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });
  }
  const f = session.nodeFields;
  const sshConfig = {
    host: session.sshHost, port: session.sshPort || 22, username: session.sshUser,
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };

  await ctx.answerCbQuery();
  // Hapus kredensial dari session SEGERA setelah dibaca ke variabel lokal,
  // supaya tidak tersisa di penyimpanan sesi lebih lama dari perlu.
  await db.clearSession(ctx.from.id);

  const progressMsg = await ctx.reply(loadingMessage('Menyiapkan node di panel\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const editProgress = async (text) => {
    try {
      await ctx.telegram.editMessageText(progressMsg.chat.id, progressMsg.message_id, undefined, text.slice(0, 4000), { parse_mode: 'MarkdownV2' });
    } catch (_) {
      try { await ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };

  let node, location, deployToken, ports, startPort, endPort;
  try {
    // 1) Panel-side: Location
    const locations = await ptero.listLocations();
    location = locations.find(l => l.short?.toLowerCase() === f.locShort.toLowerCase());
    if (!location) location = await ptero.createLocation({ short: f.locShort, long: f.locShort });

    // 2) Panel-side: Node
    node = await ptero.createNode({
      name: f.name, locationId: location.id, fqdn: f.fqdn, scheme: f.ssl ? 'https' : 'http',
      memory: f.ram, memoryOverallocate: 0, disk: f.disk, diskOverallocate: 0,
    });

    // 3) Panel-side: Allocation
    [startPort, endPort] = f.portRange.split('-').map(p => parseInt(p, 10));
    ports = [];
    for (let p = startPort; p <= endPort; p++) ports.push(String(p));
    await ptero.createNodeAllocation(node.id, f.ip, ports);

    // 4) Auto-deploy token
    try { deployToken = await ptero.createNodeConfigToken(node.id); } catch (_) {}

    await db.logAudit({ type: 'node_create', telegramId: ctx.from.id, username: ctx.from.username, detail: `Created node ${node.id} (${f.name}) @ ${f.fqdn}, auto-install SSH ${session.sshHost}` });
  } catch (err) {
    logger.error(`Node panel-side setup error: ${err.message}`);
    return editProgress(errorMessage(`Gagal menyiapkan node di panel: ${esc(err.message)}`));
  }

  const panelUrl = settings.panelUrl || process.env.PANEL_URL || 'https://panel-kamu.com';
  const deployCommand = deployToken
    ? `wings configure --panel-url ${panelUrl} --token ${deployToken.token} --node ${node.id}`
    : null;
  let configRaw = null;
  if (!deployCommand) {
    try {
      const cfg = await ptero.getNodeConfig(node.id);
      configRaw = JSON.stringify(cfg, null, 2); // JSON valid sebagai YAML
    } catch (_) {}
  }

  const nodeInstaller = require('../services/nodeInstaller');
  const progressLines = [`*🚀 INSTALASI NODE "${esc(f.name)}"*`, ``, `Node dibuat di panel dengan ID \`${node.id}\`\\. Memulai instalasi via SSH\\.\\.\\.`];
  await editProgress(progressLines.join('\n'));

  const result = await nodeInstaller.runFullInstall(
    {
      sshConfig, deployCommand, configRaw,
      sslConfig: f.ssl ? { enabled: true, fqdn: f.fqdn } : null,
    },
    async (msg) => {
      progressLines.push(esc(msg));
      await editProgress(progressLines.join('\n'));
    }
  );

  if (result.ok) {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `✅ *SELESAI\\!* Node "${esc(f.name)}" sudah online dan siap dipakai\\.`,
      `Atur mode jual/gratis \\+ paket lewat menu *Node Sales*\\.`,
    ].join('\n'));
  } else {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `❌ *GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`,
      ``,
      `Node sudah terlanjur dibuat di panel \\(ID \`${node.id}\`\\)\\. Kamu bisa perbaiki manual di VPS lalu jalankan \`wings configure \\.\\.\\.\` sendiri, atau hapus node ini dari panel kalau mau mengulang dari awal\\.`,
    ].join('\n'));
  }
}

// ── Install Panel Baru — FULL OTOMATIS via SSH ──────────────────────────────
// Beda dengan "Tambah Node": ini menginstall Panel (aplikasi web + database)
// itu sendiri di VPS baru/bersih. Setelah selesai, admin TETAP perlu login ke
// Panel via browser sekali untuk generate Application API Key (Pterodactyl
// tidak punya perintah artisan untuk membuat API key ini otomatis) — key itu
// yang nanti dimasukkan ke .env bot ini (PTERO_APP_KEY, PANEL_URL) supaya
// fitur-fitur lain bot (buat node, buat user, dst) bisa dipakai.
async function promptPanelInstallWizard(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_panelinstall_fields' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*🛠️ INSTALL PANEL BARU \\(FULL OTOMATIS VIA SSH\\)*`,
      ``,
      `⚠️ Wajib VPS baru/bersih \\(Ubuntu 22\\.04/24\\.04 atau Debian 11\\-13\\)\\. Proses ini install MySQL, Nginx, PHP, dan Panel dari nol\\.`,
      ``,
      `Kirim *8 baris*:`,
      ``,
      `\`FQDN Panel \\(mis\\. panel\\.domainkamu\\.com\\)\``,
      `\`Email admin \\(dipakai utk SSL & akun admin\\)\``,
      `\`SSL: yes atau no\``,
      `\`Username admin panel\``,
      `\`Nama depan admin\``,
      `\`Nama belakang admin\``,
      `\`Password admin \\(min 8 karakter, huruf besar\\+kecil\\+angka\\)\``,
      `\`Timezone \\(mis\\. Asia/Jakarta\\)\``,
      ``,
      `Contoh:`,
      `\`panel\\.contohdomain\\.com\``,
      `\`admin@contohdomain\\.com\``,
      `\`yes\``,
      `\`admin\``,
      `\`Admin\``,
      `\`Utama\``,
      `\`Passw0rd123\``,
      `\`Asia/Jakarta\``,
      ``,
      `⚠️ Kalau SSL\\=yes, pastikan DNS FQDN sudah mengarah ke IP VPS ini dan port 80/443 terbuka *sebelum* lanjut\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

function validatePanelFields(fields) {
  const [fqdn, email, sslStr, username, firstName, lastName, password, timezone] = fields;
  if (!fqdn || !email || !username || !firstName || !lastName || !password || !timezone) return null;
  if (password.length < 8 || !/[a-z]/.test(password) || !/[A-Z]/.test(password) || !/[0-9]/.test(password)) return null;
  if (!/^\S+@\S+\.\S+$/.test(email)) return null;
  return { fqdn, email, ssl: sslStr.toLowerCase().startsWith('y'), username, firstName, lastName, password, timezone };
}

async function promptPanelSshInfo(ctx) {
  const session = await db.getSession(ctx.from.id);
  await db.setSession(ctx.from.id, { ...session, step: 'adm_waiting_panelinstall_sshinfo' });
  await ctx.reply(
    [
      `*🔐 KONEKSI SSH VPS TARGET*`,
      ``,
      `Kirim 1 baris:`,
      `\`host\\|port\\|username\\|auth\``,
      ``,
      `\`auth\` \\= \`password\` atau \`key\`\\.`,
      ``,
      `Contoh:`,
      `\`203\\.0\\.113\\.20\\|22\\|root\\|password\``,
    ].join('\n'),
    { parse_mode: 'MarkdownV2' }
  );
}

async function promptPanelSshSecret(ctx, authType) {
  const session = await db.getSession(ctx.from.id);
  await db.setSession(ctx.from.id, { ...session, step: 'adm_waiting_panelinstall_sshsecret' });
  const msg = authType === 'key'
    ? `*🔑 PRIVATE KEY*\n\nPaste isi private key lengkap\\.`
    : `*🔑 PASSWORD SSH*\n\nKetik password SSH untuk user tsb\\.`;
  await ctx.reply(msg, { parse_mode: 'MarkdownV2' });
}

async function showPanelInstallConfirm(ctx) {
  const session = await db.getSession(ctx.from.id);
  const f = session.panelFields;
  const text = [
    `*📋 KONFIRMASI INSTALL PANEL*`,
    ``,
    `🌐 FQDN : ${esc(f.fqdn)}`,
    `📧 Email : ${esc(f.email)}`,
    `🔒 SSL : ${f.ssl ? 'Ya' : 'Tidak'}`,
    `👤 Admin : ${esc(f.username)} \\(${esc(f.firstName)} ${esc(f.lastName)}\\)`,
    `🕐 Timezone : ${esc(f.timezone)}`,
    ``,
    `🖥 SSH : \`${esc(session.sshUser)}@${esc(session.sshHost)}:${session.sshPort}\` \\(${session.sshAuth === 'key' ? 'private key' : 'password'}\\)`,
    ``,
    `⚠️ *VPS ini akan diinstall total \\(MySQL, Nginx, PHP, Panel\\) — pastikan ini VPS baru/bersih\\.* Bot akan langsung eksekusi tanpa konfirmasi lain setelah kamu tekan tombol\\.`,
  ].join('\n');
  await ctx.reply(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('▶️ Jalankan Sekarang', 'adm_panelinstall_exec_confirm')],
      [Markup.button.callback('❌ Batal', 'adm_panelinstall_exec_cancel')],
    ]).reply_markup,
  });
}

async function cancelPanelInstall(ctx) {
  await db.clearSession(ctx.from.id);
  await ctx.answerCbQuery('Dibatalkan', { show_alert: true });
  try { await ctx.editMessageText('❌ Instalasi panel dibatalkan\\.', { parse_mode: 'MarkdownV2' }); } catch (_) {}
}

async function executePanelInstallAuto(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (!session || !session.panelFields || !session.sshHost) {
    return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });
  }
  const f = session.panelFields;
  const sshConfig = {
    host: session.sshHost, port: session.sshPort || 22, username: session.sshUser,
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };

  await ctx.answerCbQuery();
  await db.clearSession(ctx.from.id);

  const progressMsg = await ctx.reply(loadingMessage('Memulai instalasi Panel\\.\\.\\. proses ini bisa 5\\-10 menit\\.'), { parse_mode: 'MarkdownV2' });
  const progressLines = [`*🛠️ INSTALASI PANEL "${esc(f.fqdn)}"*`, ``];
  const editProgress = async (text) => {
    try {
      await ctx.telegram.editMessageText(progressMsg.chat.id, progressMsg.message_id, undefined, text.slice(0, 4000), { parse_mode: 'MarkdownV2' });
    } catch (_) {
      try { await ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };

  await db.logAudit({ type: 'panel_install_start', telegramId: ctx.from.id, username: ctx.from.username, detail: `Install panel @ ${f.fqdn} on ${session.sshHost}` });

  const panelInstaller = require('../services/panelInstaller');
  const result = await panelInstaller.runPanelInstall(
    { sshConfig, fqdn: f.fqdn, adminEmail: f.email, timezone: f.timezone, ssl: f.ssl, admin: { email: f.email, username: f.username, firstName: f.firstName, lastName: f.lastName, password: f.password } },
    async (msg) => {
      progressLines.push(esc(msg));
      await editProgress(progressLines.join('\n'));
    }
  );

  if (result.ok) {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `✅ *PANEL BERHASIL TERPASANG\\!*`,
      ``,
      `🌐 URL : ${esc(result.panelUrl)}`,
      `👤 Login : \`${esc(f.username)}\` / \`${esc(f.password)}\``,
      `🗄️ DB password \\(user \`pterodactyl\`\\) : \`${esc(result.dbPassword)}\``,
      ``,
      `⚠️ *Langkah terakhir \\(wajib manual, sekali saja\\):*`,
      `1\\. Login ke ${esc(result.panelUrl)} pakai akun di atas`,
      `2\\. Buka *Admin → API Credentials → Application API*, buat key baru`,
      `3\\. Masukkan key itu \\+ URL panel ke \`\\.env\` bot ini sebagai \`PTERO_APP_KEY\` dan \`PANEL_URL\``,
      `4\\. Restart bot`,
      ``,
      `Pterodactyl tidak menyediakan cara otomatis untuk generate Application API Key selain lewat halaman web ini, jadi satu langkah ini tidak bisa di\\-skip\\.`,
      ``,
      `Setelah itu, semua fitur bot \\(tambah node, kelola user, dst\\) langsung bisa dipakai ke panel baru ini\\.`,
    ].join('\n'));
  } else {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `❌ *GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`,
      result.dbPassword ? `\n🗄️ DB password yang sempat dibuat \\(kalau perlu lanjut manual\\) : \`${esc(result.dbPassword)}\`` : '',
      ``,
      `VPS ini sudah terlanjur sebagian terkonfigurasi\\. Kamu bisa cek manual via SSH untuk melanjutkan dari step yang gagal, atau install ulang OS VPS dan coba lagi dari awal\\.`,
    ].filter(Boolean).join('\n'));
  }
}

// ── Install MySQL SAJA di VPS Panel Utama (yang sudah jalan) ────────────────
// Hanya menyiapkan server database + database + user. TIDAK mengubah .env
// Panel yang sedang berjalan dan TIDAK menjalankan migrate — supaya data
// produksi yang sudah ada (user, server, node) tidak berisiko hilang.
// Perpindahan .env + migrate tetap manual, dengan instruksi jelas di akhir.
async function promptMysqlInstallWizard(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_mysql_ip' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*💾 INSTALL MYSQL DI PANEL UTAMA*`,
      ``,
      `Ini HANYA install server MySQL/MariaDB \\+ bikin database & user\\. TIDAK mengubah konfigurasi Panel yang sedang jalan dan TIDAK menjalankan migrate — supaya data produksi \\(user, server, node\\) kamu yang sudah ada aman\\.`,
      ``,
      `Ketik *IP VPS panel utama* kamu:`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

async function showMysqlInstallConfirm(ctx) {
  const session = await db.getSession(ctx.from.id);
  const text = [
    `*📋 KONFIRMASI INSTALL MYSQL*`,
    ``,
    `🖥 VPS : \`root@${esc(session.mysqlIp)}:22\` \\(${session.sshAuth === 'key' ? 'private key' : 'password'}\\)`,
    `🗄️ Database : \`panel\``,
    `👤 User DB : \`pterodactyl\``,
    ``,
    `Bot akan SSH, install MariaDB, dan bikin database \\+ user di atas\\. *Tidak menyentuh Panel yang sedang jalan\\.*`,
  ].join('\n');
  await ctx.reply(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('▶️ Jalankan Sekarang', 'adm_mysql_exec_confirm')],
      [Markup.button.callback('❌ Batal', 'adm_mysql_exec_cancel')],
    ]).reply_markup,
  });
}

async function cancelMysqlInstall(ctx) {
  await db.clearSession(ctx.from.id);
  await ctx.answerCbQuery('Dibatalkan', { show_alert: true });
  try { await ctx.editMessageText('❌ Instalasi MySQL dibatalkan\\.', { parse_mode: 'MarkdownV2' }); } catch (_) {}
}

async function executeMysqlInstallAuto(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (!session || !session.mysqlIp) return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });

  const sshConfig = {
    host: session.mysqlIp, port: 22, username: 'root',
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };

  await ctx.answerCbQuery();
  await db.clearSession(ctx.from.id);

  const progressMsg = await ctx.reply(loadingMessage('Menginstall MySQL\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const progressLines = [`*💾 INSTALL MYSQL DI ${esc(session.mysqlIp)}*`, ``];
  const editProgress = async (text) => {
    try {
      await ctx.telegram.editMessageText(progressMsg.chat.id, progressMsg.message_id, undefined, text.slice(0, 4000), { parse_mode: 'MarkdownV2' });
    } catch (_) {
      try { await ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };

  await db.logAudit({ type: 'mysql_install', telegramId: ctx.from.id, username: ctx.from.username, detail: `Install MySQL on ${session.mysqlIp}` });

  const panelInstaller = require('../services/panelInstaller');
  const result = await panelInstaller.installMysqlOnly(
    { sshConfig, dbName: 'panel', dbUser: 'pterodactyl' },
    async (msg) => { progressLines.push(esc(msg)); await editProgress(progressLines.join('\n')); }
  );

  if (result.ok) {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `✅ *MYSQL SIAP\\!*`,
      ``,
      `🗄️ Database : \`${esc(result.database)}\``,
      `👤 User : \`${esc(result.username)}\``,
      `🔑 Password : \`${esc(result.dbPassword)}\``,
      `🌐 Host : \`127\\.0\\.0\\.1\` Port : \`3306\``,
      ``,
      `⚠️ *Langkah selanjutnya \\(wajib manual, supaya data lama aman\\):*`,
      `1\\. *Backup dulu* database Panel yang sekarang \\(kalau masih SQLite: copy file \`database/database\\.sqlite\`\\)`,
      `2\\. Edit \`/var/www/pterodactyl/\\.env\`, ganti:`,
      '```',
      'DB_CONNECTION=mysql',
      'DB_HOST=127.0.0.1',
      'DB_PORT=3306',
      `DB_DATABASE=${result.database}`,
      `DB_USERNAME=${result.username}`,
      `DB_PASSWORD=${result.dbPassword}`,
      '```',
      `3\\. Jalankan: \`php artisan migrate \\-\\-force\` \\(ini bikin skema baru di MySQL — data lama TIDAK otomatis pindah, cuma skemanya\\)`,
      `4\\. Kalau perlu data lama ikut pindah, itu proses migrasi data terpisah \\(export/import manual\\) — bilang aja kalau mau saya bantu skrip migrasinya juga\\.`,
    ].join('\n'));
  } else {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `❌ *GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`,
    ].join('\n'));
  }
}

// ── Install Tema CSS Custom di Panel Utama (aman, tanpa rebuild frontend) ───
// Bot inject file CSS + 1 baris <link> ke template panel, dengan backup
// otomatis. Kalau ada yang tidak match versi panel kamu, paling banter
// tampilan gak berubah — panel TIDAK akan error karena ini.
async function promptThemeInstallWizard(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_theme_ip' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*🎨 INSTALL TEMA PANEL \\(FULL OTOMATIS\\)*`,
      ``,
      `Bot akan pasang tema modern \\(dark, gradient ungu\\-biru, tombol bercahaya, scrollbar custom\\) langsung ke Panel yang sedang jalan — aman, cuma nambah 1 file CSS \\+ 1 baris link, ada backup otomatis, TIDAK rebuild frontend jadi TIDAK berisiko bikin panel error\\.`,
      ``,
      `Ketik *IP VPS panel utama*:`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

async function promptThemeEditWizard(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_edittheme_ip' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*✏️ EDIT PENGATURAN TEMA*`,
      ``,
      `Ganti background, warna aksen, teks watermark, atau nama login LANGSUNG lewat bot \\(lewat SSH, sama seperti install\\) — jalur ini SELALU jalan, gak tergantung apakah halaman \`/theme\\-settings\\.php\` di panel kamu bisa dibuka lewat browser atau nggak\\.`,
      ``,
      `⚠️ Cuma untuk panel yang sudah dipasangi tema *v3* lewat bot ini\\.`,
      ``,
      `Ketik *IP VPS panel* yang mau diedit:`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

async function executeThemeEdit(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (!session || !session.themeIp) return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });

  const sshConfig = {
    host: session.themeIp, port: 22, username: 'root',
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };

  await db.clearSession(ctx.from.id);
  const progressMsg = await ctx.reply(loadingMessage('Memperbarui tema\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const progressLines = [`*✏️ EDIT TEMA DI ${esc(session.themeIp)}*`, ``];
  const editProgress = async (text) => {
    try {
      await ctx.telegram.editMessageText(progressMsg.chat.id, progressMsg.message_id, undefined, text.slice(0, 4000), { parse_mode: 'MarkdownV2' });
    } catch (_) {
      try { await ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };

  await db.logAudit({ type: 'theme_edit', telegramId: ctx.from.id, username: ctx.from.username, detail: `Edit theme on ${session.themeIp}:${session.themePath}` });

  const themeInstaller = require('../services/themeInstaller');
  const result = await themeInstaller.updateThemeSettings(
    {
      sshConfig, panelPath: session.themePath, backgroundImageUrl: session.themeBgUrl,
      brandText: session.themeBrandText, accentColor: session.themeAccentColor, loginBrandName: session.themeLoginBrandName,
    },
    async (msg) => { progressLines.push(esc(msg)); await editProgress(progressLines.join('\n')); }
  );

  if (result.ok) {
    await editProgress([...progressLines, ``, `${esc(DIVIDER)}`, `✅ *PENGATURAN TEMA DIPERBARUI\\!*`, ``, `Hard refresh panel \\(Ctrl\\+Shift\\+R\\) buat lihat hasilnya\\.`].join('\n'));
  } else {
    await editProgress([...progressLines, ``, `${esc(DIVIDER)}`, `❌ *GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`].join('\n'));
  }
}

async function selectThemeVersion(ctx, version) {
  if (!['v1', 'v2', 'v3'].includes(version)) return ctx.answerCbQuery('Versi tidak valid', { show_alert: true });
  const session = await db.getSession(ctx.from.id);
  await ctx.answerCbQuery();
  await db.setSession(ctx.from.id, { ...session, themeVersion: version, step: 'adm_waiting_theme_bg' });
  try { await ctx.editMessageText(`✅ Versi dipilih: *${version.toUpperCase()}*`, { parse_mode: 'MarkdownV2' }); } catch (_) {}
  await ctx.reply(
    [
      `*🖼 BACKGROUND PANEL*`,
      ``,
      `Kirim URL gambar \\(https\\://\\.\\.\\.\\.jpg/png\\) buat dipakai sebagai background panel \\(dipasang di semua halaman, ada overlay gelap otomatis biar teks tetap kebaca\\)\\.`,
      ``,
      `Atau ketik \`default\` untuk pakai gradient ungu\\-biru bawaan \\(tanpa foto\\)\\.`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2' }
  );
}

async function showThemeInstallConfirm(ctx) {
  const session = await db.getSession(ctx.from.id);
  const version = session.themeVersion || 'v2';
  const text = [
    `*📋 KONFIRMASI INSTALL TEMA ${esc(version.toUpperCase())}*`,
    ``,
    `🖥 VPS : \`root@${esc(session.themeIp)}:22\` \\(${session.sshAuth === 'key' ? 'private key' : 'password'}\\)`,
    `📁 Folder panel : \`${esc(session.themePath)}\``,
    `🖼 Background : ${session.themeBgUrl ? `\`${esc(session.themeBgUrl)}\`` : 'gradient bawaan \\(tanpa foto\\)'}`,
    version !== 'v1' ? `🏷 Branding : \`${esc(session.themeBrandText || '⚡ Panel by ApexID')}\`` : '',
    version === 'v3' ? `🎨 Warna aksen : \`${esc(session.themeAccentColor || '#7c3aed')}\`` : '',
    version === 'v3' ? `🏷 Nama login custom : ${session.themeLoginBrandName ? `\`${esc(session.themeLoginBrandName)}\`` : 'pakai nama panel asli'}` : '',
    version === 'v3' ? `🔊 Sound dashboard : ${session.themeAudioUrl ? `\`${esc(session.themeAudioUrl)}\`` : 'tidak dipasang'}` : '',
    version === 'v3' ? `💬 Widget promo paket : ${session.themeWaNumber ? `aktif, WA \`${esc(session.themeWaNumber)}\`` : 'tidak dipasang'}` : '',
    ``,
    `Tema akan dipasang di *SEMUA* halaman panel \\(login, dashboard, file manager, console, sampai admin area\\) — bukan cuma halaman depan\\.`,
    version === 'v3' ? `Halaman pengaturan \`/theme\\-settings\\.php\` juga akan ikut dipasang, password login\\-nya di\\-generate otomatis dan dikasih tau setelah selesai\\.` : '',
    `Bot akan backup dulu, lalu pasang tema\\. Bisa di\\-rollback kapan saja dari backup yang dibuat \\(atau pakai tombol "Uninstall Tema Panel"\\)\\.`,
  ].filter(Boolean).join('\n');
  await ctx.reply(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('▶️ Jalankan Sekarang', 'adm_theme_exec_confirm')],
      [Markup.button.callback('❌ Batal', 'adm_theme_exec_cancel')],
    ]).reply_markup,
  });
}

async function cancelThemeInstall(ctx) {
  await db.clearSession(ctx.from.id);
  await ctx.answerCbQuery('Dibatalkan', { show_alert: true });
  try { await ctx.editMessageText('❌ Instalasi tema dibatalkan\\.', { parse_mode: 'MarkdownV2' }); } catch (_) {}
}

async function executeThemeInstallAuto(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (!session || !session.themeIp) return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });

  const sshConfig = {
    host: session.themeIp, port: 22, username: 'root',
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };

  await ctx.answerCbQuery();
  await db.clearSession(ctx.from.id);

  const progressMsg = await ctx.reply(loadingMessage('Memasang tema\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const progressLines = [`*🎨 INSTALL TEMA DI ${esc(session.themeIp)}*`, ``];
  const editProgress = async (text) => {
    try {
      await ctx.telegram.editMessageText(progressMsg.chat.id, progressMsg.message_id, undefined, text.slice(0, 4000), { parse_mode: 'MarkdownV2' });
    } catch (_) {
      try { await ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };

  await db.logAudit({ type: 'theme_install', telegramId: ctx.from.id, username: ctx.from.username, detail: `Install theme on ${session.themeIp}:${session.themePath}` });

  const themeInstaller = require('../services/themeInstaller');
  const forSalePackages = session.themeVersion === 'v3' && session.themeWaNumber
    ? (await db.getPackages()).filter(p => p.forSale)
    : [];
  const result = await themeInstaller.installTheme(
    {
      sshConfig, panelPath: session.themePath, backgroundImageUrl: session.themeBgUrl, brandText: session.themeBrandText,
      version: session.themeVersion || 'v2', accentColor: session.themeAccentColor, loginBrandName: session.themeLoginBrandName,
      audioUrl: session.themeAudioUrl, packages: forSalePackages, waNumber: session.themeWaNumber,
    },
    async (msg) => { progressLines.push(esc(msg)); await editProgress(progressLines.join('\n')); }
  );

  if (result.ok) {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `✅ *TEMA ${esc((result.version || 'v2').toUpperCase())} TERPASANG\\!*`,
      ``,
      `Refresh halaman panel kamu di browser \\(Ctrl\\+Shift\\+R untuk hard refresh\\) buat lihat hasilnya\\. Cek halaman login, dashboard, DAN admin area — semuanya sudah ketiban tema\\.`,
      ``,
      `💾 Backup : \`${esc(result.backupPath)}\``,
      `🔗 Link CSS disisipkan otomatis ke ${result.injectedFiles.length} file template : ${result.injectedFiles.map(f => `\`${esc(f)}\``).join(', ')}`,
      result.notInjectedCount > 0 ? `⚠️ ${result.notInjectedCount} file template lain tidak ke-deteksi otomatis — kalau ada halaman yang belum ketiban tema, kirim tau saya\\.` : '',
      result.settingsUrl ? `` : '',
      result.settingsUrl ? `${esc(DIVIDER)}` : '',
      result.settingsUrl ? `🛠 *Halaman Pengaturan Tema \\(langsung dari panel\\)*` : '',
      result.settingsUrl ? `🔗 URL : \`http://${esc(session.themeIp)}${esc(result.settingsUrl)}\`` : '',
      result.settingsUrl ? `🔑 Password : \`${esc(result.settingsPassword)}\`` : '',
      result.settingsUrl ? `\\(Sudah dites otomatis dan terkonfirmasi bisa dibuka\\. Simpan baik\\-baik\\.\\)` : '',
      (!result.settingsUrl && session.themeVersion === 'v3') ? `` : '',
      (!result.settingsUrl && session.themeVersion === 'v3') ? `${esc(DIVIDER)}` : '',
      (!result.settingsUrl && session.themeVersion === 'v3')
        ? (result.settingsPageIssue === 'server_blocks_direct_php'
          ? `⚠️ Halaman pengaturan via browser TIDAK bisa dibuka — server VPS kamu dikonfigurasi cuma eksekusi \`index\\.php\` lewat PHP \\(pengaturan keamanan server, bukan tema-nya yang rusak\\)\\. CSS tema tetap terpasang normal\\.`
          : `⚠️ Halaman pengaturan via browser gak bisa dites/dibuka \\(${esc(result.settingsPageIssue || 'unknown')}\\)\\. CSS tema tetap terpasang normal\\.`)
        : '',
      (!result.settingsUrl && session.themeVersion === 'v3') ? `👉 Pakai menu *"✏️ Edit Tema"* di menu admin buat ganti background/warna/nama login — jalur itu lewat bot langsung \\(SSH\\), SELALU jalan apapun konfigurasi server kamu\\.` : '',
      (session.themeVersion === 'v3' && (session.themeAudioUrl || session.themeWaNumber)) ? `` : '',
      (session.themeVersion === 'v3' && (session.themeAudioUrl || session.themeWaNumber))
        ? (result.extrasInstalled
          ? `🎁 Widget promo paket & sound notifikasi aktif di dashboard client\\.`
          : `⚠️ Widget promo/sound gagal disisipkan otomatis \\(kemungkinan struktur file wrapper client beda\\) — CSS tema tetap terpasang normal\\. Kirim tau saya kalau mau saya cek manual\\.`)
        : '',
      ``,
      `Mau ganti warna aksen, background, atau teks branding? Bilang aja, tinggal saya update file CSS\\-nya dan jalanin lagi\\.`,
    ].filter(Boolean).join('\n'));
  } else {
    await editProgress([
      ...progressLines,
      ``,
      `${esc(DIVIDER)}`,
      `❌ *GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`,
    ].join('\n'));
  }
}

// ── Uninstall / Revert Tema Panel ────────────────────────────────────────────
async function promptThemeUninstallWizard(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_uninstall_ip' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*🧹 UNINSTALL TEMA PANEL*`,
      ``,
      `Bot akan mengembalikan panel ke kondisi SEBELUM tema apapun pernah dipasang \\(restore dari backup paling lama yang dibuat otomatis waktu install tema pertama kali\\)\\. Kalau tidak ada backup, bot akan hapus link/CSS tema secara manual\\.`,
      ``,
      `Ketik *IP VPS panel*:`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

async function showThemeUninstallConfirm(ctx) {
  const session = await db.getSession(ctx.from.id);
  const text = [
    `*📋 KONFIRMASI UNINSTALL TEMA*`,
    ``,
    `🖥 VPS : \`root@${esc(session.uninstallIp)}:22\` \\(${session.sshAuth === 'key' ? 'private key' : 'password'}\\)`,
    `📁 Folder panel : \`${esc(session.uninstallPath)}\``,
    ``,
    `Panel akan dikembalikan ke tampilan bawaan \\(pre\\-tema\\)\\.`,
  ].join('\n');
  await ctx.reply(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('▶️ Jalankan Sekarang', 'adm_uninstall_exec_confirm')],
      [Markup.button.callback('❌ Batal', 'adm_theme_exec_cancel')],
    ]).reply_markup,
  });
}

async function executeThemeUninstall(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (!session || !session.uninstallIp) return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });

  const sshConfig = {
    host: session.uninstallIp, port: 22, username: 'root',
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };

  await ctx.answerCbQuery();
  await db.clearSession(ctx.from.id);

  const progressMsg = await ctx.reply(loadingMessage('Uninstall tema\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const progressLines = [`*🧹 UNINSTALL TEMA DI ${esc(session.uninstallIp)}*`, ``];
  const editProgress = async (text) => {
    try {
      await ctx.telegram.editMessageText(progressMsg.chat.id, progressMsg.message_id, undefined, text.slice(0, 4000), { parse_mode: 'MarkdownV2' });
    } catch (_) {
      try { await ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };

  await db.logAudit({ type: 'theme_uninstall', telegramId: ctx.from.id, username: ctx.from.username, detail: `Uninstall theme on ${session.uninstallIp}:${session.uninstallPath}` });

  const themeInstaller = require('../services/themeInstaller');
  const result = await themeInstaller.uninstallTheme(
    { sshConfig, panelPath: session.uninstallPath },
    async (msg) => { progressLines.push(esc(msg)); await editProgress(progressLines.join('\n')); }
  );

  if (result.ok) {
    await editProgress([
      ...progressLines, ``, `${esc(DIVIDER)}`,
      `✅ *TEMA DIHAPUS\\!*`,
      ``,
      result.restoredFrom ? `Dipulihkan dari backup: \`${esc(result.restoredFrom)}\`` : `File tema dibersihkan manual \\(tidak ada backup tersimpan\\)\\.`,
      ``,
      `Refresh browser \\(Ctrl\\+Shift\\+R\\) buat lihat hasilnya\\.`,
    ].join('\n'));
  } else {
    await editProgress([
      ...progressLines, ``, `${esc(DIVIDER)}`,
      `❌ *GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`,
    ].join('\n'));
  }
}

// ── Reorder Menu Sidebar Admin (/admin) — aman, HTML statis, tanpa build ────
async function promptReorderWizard(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_reorder_ip' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*↕️ REORDER MENU SIDEBAR ADMIN*`,
      ``,
      `Ini mengubah urutan menu di sidebar kiri area */admin* \\(Dashboard, Users, Servers, Nodes, ..., Settings\\)\\. Caranya aman — HTML statis, TIDAK perlu compile/build apapun, ada backup \\+ verifikasi otomatis \\(kalau ada yang aneh, langsung di\\-rollback sendiri\\)\\.`,
      ``,
      `⚠️ Ini BEDA dengan area dashboard/server \\(React\\) — reorder di area itu butuh compile ulang source, jauh lebih berisiko, dan BELUM tersedia otomatis lewat bot \\(lihat catatan di bawah kalau mau lanjut ke sana\\)\\.`,
      ``,
      `Ketik *IP VPS panel*:`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

async function showReorderCurrentOrder(ctx) {
  const session = await db.getSession(ctx.from.id);
  const sshConfig = {
    host: session.reorderIp, port: 22, username: 'root',
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };
  const loading = await ctx.reply(loadingMessage('Membaca struktur sidebar admin saat ini\\.\\.\\.'), { parse_mode: 'MarkdownV2' });

  const panelReorder = require('../services/panelReorder');
  const result = await panelReorder.inspectAdminSidebar({ sshConfig, panelPath: session.reorderPath });

  if (!result.ok) {
    await db.clearSession(ctx.from.id);
    try {
      await ctx.telegram.editMessageText(loading.chat.id, loading.message_id, undefined, errorMessage(esc(result.message)), { parse_mode: 'MarkdownV2' });
    } catch (_) {}
    return;
  }

  await db.setSession(ctx.from.id, { ...session, step: 'adm_waiting_reorder_neworder', reorderItems: result.items, reorderFile: result.file });
  const list = result.items.map((it, i) => `${i + 1}\\. ${esc(it.label)} \\(\`${esc(it.routeName)}\`\\)`).join('\n');
  const text = [
    `*📋 URUTAN MENU SAAT INI*`,
    ``,
    list,
    ``,
    `Ketik urutan baru pakai NOMOR, dipisah koma\\. Contoh mau Settings paling atas dari daftar di atas: \`${result.items.length}\\,1\\,2\\,3\\,4\``,
    ``,
    `Nomor yang tidak kamu sebutkan otomatis ditaruh di akhir sesuai urutan asli \\(tidak ada menu yang hilang\\)\\.`,
  ].join('\n');
  try {
    await ctx.telegram.editMessageText(loading.chat.id, loading.message_id, undefined, text, { parse_mode: 'MarkdownV2' });
  } catch (_) {
    await ctx.reply(text, { parse_mode: 'MarkdownV2' });
  }
}

async function showReorderConfirm(ctx) {
  const session = await db.getSession(ctx.from.id);
  const orderLabels = session.reorderNewOrderLabels || [];
  const text = [
    `*📋 KONFIRMASI URUTAN BARU*`,
    ``,
    orderLabels.map((l, i) => `${i + 1}\\. ${esc(l)}`).join('\n'),
    ``,
    `🖥 VPS : \`root@${esc(session.reorderIp)}:22\``,
    ``,
    `Ada backup otomatis \\+ verifikasi \\(kalau ada yang ganjil, langsung di\\-rollback sendiri, tidak akan merusak panel\\)\\.`,
  ].join('\n');
  await ctx.reply(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: Markup.inlineKeyboard([
      [Markup.button.callback('▶️ Jalankan Sekarang', 'adm_reorder_exec_confirm')],
      [Markup.button.callback('❌ Batal', 'adm_theme_exec_cancel')],
    ]).reply_markup,
  });
}

async function executeReorder(ctx) {
  const session = await db.getSession(ctx.from.id);
  if (!session || !session.reorderNewOrderRoutes) return ctx.answerCbQuery('Sesi habis, mulai ulang.', { show_alert: true });

  const sshConfig = {
    host: session.reorderIp, port: 22, username: 'root',
    password: session.sshAuth === 'password' ? session.sshSecret : undefined,
    privateKey: session.sshAuth === 'key' ? session.sshSecret : undefined,
  };

  await ctx.answerCbQuery();
  await db.clearSession(ctx.from.id);

  const progressMsg = await ctx.reply(loadingMessage('Mengubah urutan menu\\.\\.\\.'), { parse_mode: 'MarkdownV2' });
  const progressLines = [`*↕️ REORDER MENU ADMIN DI ${esc(session.reorderIp)}*`, ``];
  const editProgress = async (text) => {
    try {
      await ctx.telegram.editMessageText(progressMsg.chat.id, progressMsg.message_id, undefined, text.slice(0, 4000), { parse_mode: 'MarkdownV2' });
    } catch (_) {
      try { await ctx.reply(text.slice(0, 4000), { parse_mode: 'MarkdownV2' }); } catch (_) {}
    }
  };

  await db.logAudit({ type: 'admin_sidebar_reorder', telegramId: ctx.from.id, username: ctx.from.username, detail: `Reorder admin sidebar on ${session.reorderIp}` });

  const panelReorder = require('../services/panelReorder');
  const result = await panelReorder.reorderAdminSidebar(
    { sshConfig, panelPath: session.reorderPath, order: session.reorderNewOrderRoutes },
    async (msg) => { progressLines.push(esc(msg)); await editProgress(progressLines.join('\n')); }
  );

  if (result.ok) {
    await editProgress([
      ...progressLines, ``, `${esc(DIVIDER)}`,
      `✅ *URUTAN MENU BERHASIL DIUBAH\\!*`,
      ``,
      `Urutan baru : ${result.newOrder.map(esc).join(' → ')}`,
      `💾 Backup : \`${esc(result.backupPath)}\``,
      ``,
      `Refresh browser \\(Ctrl\\+Shift\\+R\\) di halaman /admin buat lihat hasilnya\\.`,
    ].join('\n'));
  } else {
    await editProgress([
      ...progressLines, ``, `${esc(DIVIDER)}`,
      `❌ *GAGAL* : ${esc(result.message || 'Terjadi kesalahan tidak diketahui')}`,
      `\\(Kalau ada perubahan sempat ditulis, sudah di\\-rollback otomatis — panel tetap aman\\.\\)`,
    ].join('\n'));
  }
}

async function showCatalogAdmin(ctx) {
  const products = await db.getCatalogProducts(false);
  const withCount = products.map(p => ({ ...p, stockCount: p.unlimitedStock ? '∞' : db.catalogStockCount(p) }));
  const text = [
    `*🛍️ KATALOG PRODUK*`,
    ``,
    withCount.length === 0 ? '_Belum ada produk\\._' : withCount.map(p => `• ${p.active ? '✅' : '❌'} *${esc(p.name)}* \\— ${esc(`Rp${(p.price || 0).toLocaleString('id-ID')}`)} \\— stok: ${p.stockCount}`).join('\n'),
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: require('../utils/keyboard').adminCatalogKeyboard(withCount).reply_markup });
}

async function showCatalogItemAdmin(ctx, id) {
  const product = await db.getCatalogProduct(id);
  if (!product) return ctx.answerCbQuery('Produk tidak ditemukan', { show_alert: true });
  const stockCount = product.unlimitedStock ? '∞' : db.catalogStockCount(product);
  const text = [
    `*🛒 ${esc(product.name)}*`,
    ``,
    product.description ? esc(product.description) : '',
    ``,
    `💵 Harga : ${esc(`Rp${(product.price || 0).toLocaleString('id-ID')}`)}`,
    `📦 Stok : ${stockCount}`,
    `🏷 Status : ${product.active ? '✅ Aktif' : '❌ Nonaktif'}`,
  ].filter(Boolean).join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: require('../utils/keyboard').adminCatalogDetailKeyboard(id, product.active).reply_markup });
}

async function promptCatalogAdd(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_catalog_add' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `*➕ TAMBAH PRODUK KATALOG*\n\nFormat:\n\`Nama\\|Harga\\|Deskripsi\`\n\nContoh:\n\`VPS 1GB SSD\\|35000\\|VPS KVM 1GB RAM, 20GB SSD, full root access\``,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_catalog').reply_markup }
  );
}

async function promptCatalogStock(ctx, id) {
  const product = await db.getCatalogProduct(id);
  if (!product) return ctx.answerCbQuery('Produk tidak ditemukan', { show_alert: true });
  await db.setSession(ctx.from.id, { step: 'adm_waiting_catalog_stock', productId: id });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `*📦 TAMBAH STOK — ${esc(product.name)}*\n\nKirim 1 baris \\= 1 stok \\(mis\\. detail akun/kredensial yang akan otomatis dikirim ke pembeli\\)\\.\n\nContoh:\n\`IP: 1\\.2\\.3\\.4 user: root pass: abc123\`\n\`IP: 1\\.2\\.3\\.5 user: root pass: def456\``,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard(`adm_catitem_${id}`).reply_markup }
  );
}

async function toggleCatalogActive(ctx, id) {
  const product = await db.getCatalogProduct(id);
  if (!product) return ctx.answerCbQuery('Produk tidak ditemukan', { show_alert: true });
  await db.saveCatalogProduct({ id, active: !product.active });
  await ctx.answerCbQuery(`Produk ${!product.active ? 'diaktifkan' : 'dinonaktifkan'}`, { show_alert: true });
  return showCatalogItemAdmin(ctx, id);
}

async function deleteCatalogProductAction(ctx, id) {
  await db.deleteCatalogProduct(id);
  await db.logAudit({ type: 'catalog_delete', telegramId: ctx.from.id, username: ctx.from.username, detail: `Deleted product ${id}` });
  await ctx.answerCbQuery('🗑️ Produk dihapus', { show_alert: true });
  return showCatalogAdmin(ctx);
}

// ── Harga Paket (mis. Unlimited dijual 8k) ────────────────────────────────────
async function showPackagePricing(ctx) {
  const packages = await db.read('packages');
  const text = [
    `*💲 HARGA PAKET*`,
    ``,
    `Paket yang ditandai 💰 akan meminta pembayaran \\(saldo/QRIS\\) sebelum panel dibuat, walaupun node yang dipilih gratis\\.`,
    ``,
    ...packages.map(p => `• *${esc(p.name)}* \\— ${p.forSale ? esc(`💰 Rp${(p.price || 0).toLocaleString('id-ID')}`) : '🆓 Gratis'}`),
  ].join('\n');
  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: require('../utils/keyboard').adminPackagePriceKeyboard(packages).reply_markup });
}

async function promptPackagePrice(ctx, id) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_pkgprice', pkgId: id });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `*✏️ SET HARGA PAKET*\n\nFormat:\n\`<harga> <on|off>\`\n\n\`on\` \\= paket dijual berbayar, \`off\` \\= gratis seperti biasa\\.\n\nContoh:\n\`8000 on\`\n\`0 off\``,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_pkgprices').reply_markup }
  );
}

// ── Harga & durasi Premium ─────────────────────────────────────────────────────
async function promptPremiumPrice(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_premiumprice' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `*⭐ SET HARGA PREMIUM*\n\nHarga sekarang: ${esc(`Rp${settings.premiumPrice.toLocaleString('id-ID')} / ${settings.premiumDurationDays} hari`)}\n\nFormat:\n\`<harga> <durasi_hari>\`\n\nContoh:\n\`25000 30\``,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

// ── Harga jasa Install Windows (VPS) ────────────────────────────────────────
async function promptWindowsInstallPrice(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_waiting_winprice' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `*🪟 SET HARGA INSTALL WINDOWS*\n\nHarga sekarang: ${esc(`Rp${settings.windowsInstallPrice.toLocaleString('id-ID')}`)}\n\nFormat:\n\`<harga>\`\n\nContoh:\n\`1000\``,
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_settings').reply_markup }
  );
}

// ── Tambah Node Wings baru (wizard) ───────────────────────────────────────────
// PENTING: bot HANYA mengurus sisi panel (bikin node record + allocation lewat
// Application API, lalu ambil config.yml resminya). Instalasi Docker/Wings/SSL
// di VPS kedua TETAP dilakukan admin sendiri lewat SSH — bot tidak pernah
// menyimpan kredensial SSH atau mengeksekusi perintah root di server lain,
// supaya tidak ada risiko VPS ke-brick / celah keamanan kalau ada yang salah.
async function promptAddNode(ctx) {
  await db.setSession(ctx.from.id, { step: 'adm_addnode_name' });
  await ctx.answerCbQuery();
  await ctx.editMessageText(
    [
      `*➕ TAMBAH NODE WINGS BARU*`,
      ``,
      `Langkah 1/5 — Ketik *nama node* \\(contoh: \`SG OPTIMAL\`\\)\\:`,
    ].join('\n'),
    { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_nodesales').reply_markup }
  );
}

async function finalizeAddNode(ctx, session) {
  await ctx.reply(loadingMessage('Membuat node di panel\\.\\.\\.'), { parse_mode: 'MarkdownV2' });

  try {
    let location = (await ptero.listLocations()).find(l => l.short === session.locationShort);
    if (!location) {
      location = await ptero.createLocation({ short: session.locationShort, long: session.locationShort });
    }

    const node = await ptero.createNode({
      name: session.nodeName,
      locationId: location.id,
      fqdn: session.fqdn,
      scheme: 'https',
      memory: session.memory,
      disk: session.disk,
    });

    await ptero.createNodeAllocation(node.id, session.ip, [session.portRange]);

    let configText = '';
    try {
      const cfg = await ptero.getNodeConfig(node.id);
      configText = typeof cfg === 'string' ? cfg : JSON.stringify(cfg, null, 2);
    } catch (_) {
      configText = '# Gagal mengambil otomatis — buka Panel > Nodes > (node ini) > tab Configuration, salin isinya manual.';
    }

    await db.clearSession(ctx.from.id);
    await db.logAudit({ type: 'node_created', telegramId: ctx.from.id, username: ctx.from.username, detail: `Node ${node.id} (${node.name}) dibuat` });

    const script = [
      `# ═══════════════════════════════════════════════════════════`,
      `# NODE "${session.nodeName}" BERHASIL DIBUAT DI PANEL (ID: ${node.id})`,
      `# Jalankan langkah di bawah ini LEWAT SSH di VPS KEDUA (${session.fqdn}).`,
      `# ═══════════════════════════════════════════════════════════`,
      ``,
      `# ── 1) Pastikan DNS FQDN "${session.fqdn}" sudah mengarah (A record) ke IP VPS ini`,
      `#      sebelum lanjut ke langkah SSL, atau certbot akan gagal.`,
      ``,
      `# ── 2) Install Docker ──────────────────────────────────────────`,
      `curl -sSL https://get.docker.com/ | CHANNEL=stable bash`,
      `sudo systemctl enable --now docker`,
      ``,
      `# ── 3) Install SSL certificate (certbot, HTTP challenge) ───────`,
      `#     Pastikan port 80 kosong / tidak dipakai layanan lain saat menjalankan ini.`,
      `sudo apt update && sudo apt install -y certbot`,
      `sudo certbot certonly --standalone -d ${session.fqdn}`,
      ``,
      `# ── 4) Install Wings ────────────────────────────────────────────`,
      `sudo mkdir -p /etc/pterodactyl`,
      `curl -L -o /usr/local/bin/wings "https://github.com/pterodactyl/wings/releases/latest/download/wings_linux_$([[ "$(uname -m)" == "x86_64" ]] && echo "amd64" || echo "arm64")"`,
      `sudo chmod u+x /usr/local/bin/wings`,
      ``,
      `# ── 5) Simpan config.yml di bawah ini ke /etc/pterodactyl/config.yml ──`,
      `#     (isi ini diambil otomatis dari panel untuk node "${session.nodeName}")`,
      `sudo nano /etc/pterodactyl/config.yml`,
      `# ── isi file config.yml: ──`,
      configText,
      ``,
      `# ── 6) Jalankan Wings sekali secara manual untuk memastikan tidak ada error ──`,
      `sudo wings --debug`,
      `# Kalau tidak ada error, tekan CTRL+C, lalu daemonize dengan systemd:`,
      ``,
      `sudo tee /etc/systemd/system/wings.service > /dev/null << 'EOF'`,
      `[Unit]`,
      `Description=Pterodactyl Wings Daemon`,
      `After=docker.service`,
      `Requires=docker.service`,
      `PartOf=docker.service`,
      ``,
      `[Service]`,
      `User=root`,
      `WorkingDirectory=/etc/pterodactyl`,
      `LimitNOFILE=4096`,
      `PIDFile=/var/run/wings/daemon.pid`,
      `ExecStart=/usr/local/bin/wings`,
      `Restart=on-failure`,
      `StartLimitInterval=180`,
      `StartLimitBurst=30`,
      `RestartSec=5s`,
      ``,
      `[Install]`,
      `WantedBy=multi-user.target`,
      `EOF`,
      ``,
      `sudo systemctl enable --now wings`,
      ``,
      `# ── 7) Cek status ───────────────────────────────────────────────`,
      `sudo systemctl status wings`,
      ``,
      `# Referensi resmi:`,
      `# - Wings install : https://pterodactyl.io/wings/1.0/installing.html`,
      `# - SSL certbot   : https://pterodactyl.io/tutorials/creating_ssl_certificates.html`,
      `# - MySQL (opsional, hanya kalau butuh fitur database di server game): https://pterodactyl.io/tutorials/mysql_setup.html`,
    ].join('\n');

    await ctx.reply(
      `✅ *Node "${esc(session.nodeName)}" berhasil dibuat di panel\\!*\n\nSekarang buka menu *🖧 Node Sales* untuk atur node ini dijual/gratis\\.\n\nScript instalasi lengkap ada di pesan berikutnya \\(kirim per bagian karena panjang\\)\\.`,
      { parse_mode: 'MarkdownV2' }
    );

    // Kirim script sebagai plain text (bukan MarkdownV2) supaya karakter shell
    // tidak perlu di-escape dan gampang di-copy-paste.
    const chunks = script.match(/[\s\S]{1,3800}/g) || [script];
    for (const chunk of chunks) {
      await ctx.reply('```\n' + chunk + '\n```', { parse_mode: 'Markdown' });
    }
  } catch (err) {
    await db.clearSession(ctx.from.id);
    await ctx.reply(errorMessage(`Gagal membuat node: ${esc(err.message)}`), { parse_mode: 'MarkdownV2', reply_markup: backKeyboard('adm_nodesales').reply_markup });
  }
}

module.exports = {
  showDashboard, showUsers, showUserInfo, showServers, showServerInfo, serverAction,
  showVouchers, showRequiredGroups, showPackages, showEggs, syncEggs, showNodes, showNodeDetail, toggleNodeMaintenance, showBlacklist,
  showSettings, toggleMaintenance, showStats, showActivityLog, showSecurityLog,
  showBroadcast, doBroadcast, executeBroadcast,
  addPremium, removePremium, addBlacklist, removeBlacklist, addReseller, removeReseller,
  showBackup, doBackup,
  showPanelServers, showPanelUsers,
  exportUsersCsv, exportServersCsv, showServerFilterMenu, showServersFiltered,
  // Wallet / WD
  showWalletAdmin, showWithdrawalsList, showWithdrawalDetail, approveWithdrawal, rejectWithdrawal,
  promptAddSaldo, promptSubSaldo,
  // Node sales
  showNodeSalesAdmin, showNodeSaleDetail, toggleNodeSaleMode, promptNodeSaleEdit,
  promptCreateNodeWizard, validateNodeFields, promptNodeSshPassword, promptNodeSshKeyContent,
  showInstallConfirm, cancelNodeInstall, executeNodeInstallAuto,
  promptPanelInstallWizard, validatePanelFields, promptPanelSshInfo, promptPanelSshSecret,
  showPanelInstallConfirm, cancelPanelInstall, executePanelInstallAuto,
  promptMysqlInstallWizard, showMysqlInstallConfirm, cancelMysqlInstall, executeMysqlInstallAuto,
  promptThemeInstallWizard, selectThemeVersion, showThemeInstallConfirm, cancelThemeInstall, executeThemeInstallAuto,
  promptThemeEditWizard, executeThemeEdit,
  promptThemeUninstallWizard, showThemeUninstallConfirm, executeThemeUninstall,
  promptReorderWizard, showReorderCurrentOrder, showReorderConfirm, executeReorder,
  promptAddNode, finalizeAddNode,
  // Catalog
  showCatalogAdmin, showCatalogItemAdmin, promptCatalogAdd, promptCatalogStock,
  toggleCatalogActive, deleteCatalogProductAction,
  // Pricing
  showPackagePricing, promptPackagePrice, promptPremiumPrice, promptWindowsInstallPrice,
};
