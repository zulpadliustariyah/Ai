'use strict';

const { Markup } = require('telegraf');

// ── Generic back button ───────────────────────────────────────────────────────
function backKeyboard(action) {
  return Markup.inlineKeyboard([[Markup.button.callback('⬅️ Back', action)]]);
}

// ── Navigation row helper ─────────────────────────────────────────────────────
function navRow(page, total, prevAction, nextAction) {
  const row = [];
  if (page > 1) row.push(Markup.button.callback('⬅️ Prev', prevAction));
  row.push(Markup.button.callback(`📄 ${page}/${total}`, 'noop'));
  if (page < total) row.push(Markup.button.callback('Next ➡️', nextAction));
  return row;
}

// ── Main menu ─────────────────────────────────────────────────────────────────
function mainMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🖥️ Claim Panel', 'menu_claim')],
    [Markup.button.callback('📋 Panel Saya', 'menu_mypanel')],
    [Markup.button.callback('🎟 Voucher', 'menu_voucher'), Markup.button.callback('👥 Referral', 'menu_referral')],
    [Markup.button.callback('🏆 Leaderboard', 'menu_leaderboard'), Markup.button.callback('📢 Share Bot', 'menu_share')],
    [Markup.button.callback('ℹ️ Info', 'menu_info')],
  ]);
}

// ── Package selection keyboard ────────────────────────────────────────────────
function packageKeyboard(packages) {
  const rows = packages.map(pkg => [
    Markup.button.callback(
      pkg.forSale ? `📦 ${pkg.name} — 💰Rp${(pkg.price || 0).toLocaleString('id-ID')}` : `📦 ${pkg.name}`,
      `pkg_select_${pkg.id}`
    ),
  ]);
  rows.push([Markup.button.callback('❌ Batal', 'panel_cancel')]);
  return Markup.inlineKeyboard(rows);
}

// ── Egg selection keyboard ────────────────────────────────────────────────────
function eggKeyboard(eggs) {
  const rows = [];
  for (let i = 0; i < eggs.length; i += 2) {
    rows.push(
      eggs.slice(i, i + 2).map(egg =>
        Markup.button.callback(`🥚 ${egg.name}`, `egg_select_${egg.nestId}_${egg.eggId}`)
      )
    );
  }
  rows.push([Markup.button.callback('❌ Batal', 'panel_cancel')]);
  return Markup.inlineKeyboard(rows);
}

// ── Node selection keyboard (claim/create panel flow) ─────────────────────────
// saleMap: optional Map<nodeId, nodeSaleConfig> — node dengan mode 'sale' ditandai 💰
function nodeSelectKeyboard(nodes, saleMap = null) {
  const hasSaleNode = saleMap && nodes.some(n => saleMap.get(String(n.id))?.mode === 'sale');
  const rows = [
    ...(hasSaleNode ? [] : [[Markup.button.callback('🎲 Auto (recommended)', 'panel_node_auto')]]),
    ...nodes.map(n => {
      const sale = saleMap ? saleMap.get(String(n.id)) : null;
      const label = sale && sale.mode === 'sale'
        ? `💰 ${sale.displayName || n.name} (Premium)`
        : `🖧 ${n.name}`;
      return [Markup.button.callback(label, `panel_node_${n.id}`)];
    }),
  ];
  rows.push([Markup.button.callback('❌ Batal', 'panel_cancel')]);
  return Markup.inlineKeyboard(rows);
}

// ── Confirm keyboard ──────────────────────────────────────────────────────────
function confirmKeyboard(confirmAction, cancelAction) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('✅ Ya, Buat!', confirmAction),
      Markup.button.callback('❌ Batal', cancelAction),
    ],
  ]);
}

// ── Server control keyboard ───────────────────────────────────────────────────
function serverControlKeyboard(serverId, identifier, suspended = false) {
  const rows = [
    [
      Markup.button.callback('▶️ Start', `srv_start_${identifier}`),
      Markup.button.callback('⏹ Stop', `srv_stop_${identifier}`),
      Markup.button.callback('🔄 Restart', `srv_restart_${identifier}`),
    ],
    [
      suspended
        ? Markup.button.callback('✅ Unsuspend', `srv_unsuspend_${serverId}`)
        : Markup.button.callback('⛔ Suspend', `srv_suspend_${serverId}`),
      Markup.button.callback('🔧 Reinstall', `srv_reinstall_${serverId}`),
    ],
    [
      Markup.button.callback('💾 Backup', `srv_backup_${serverId}`),
      Markup.button.callback('🔑 Reset Password', `srv_resetpw_${serverId}`),
    ],
    [Markup.button.callback('🔁 Transfer Panel', `srv_transfer_${serverId}`)],
    [Markup.button.callback('⬅️ Back', 'menu_mypanel')],
  ];
  return Markup.inlineKeyboard(rows);
}

// ── Server backup list keyboard ────────────────────────────────────────────────
function serverBackupKeyboard(serverId, backups) {
  const rows = backups.slice(0, 8).map(b => [
    Markup.button.callback(`⬇️ ${b.name || b.uuid.slice(0, 8)}${b.is_successful === false ? ' (proses)' : ''}`, `srv_bkdl_${serverId}_${b.uuid}`),
    Markup.button.callback('🗑️', `srv_bkdel_${serverId}_${b.uuid}`),
  ]);
  rows.push([Markup.button.callback('➕ Buat Backup Baru', `srv_bkcreate_${serverId}`)]);
  rows.push([Markup.button.callback('⬅️ Back', `srv_info_${serverId}`)]);
  return Markup.inlineKeyboard(rows);
}

// ── Pagination keyboard ───────────────────────────────────────────────────────
function paginationKeyboard(page, total, baseAction, backAction) {
  const rows = [];
  const nav = [];
  if (page > 1) nav.push(Markup.button.callback('⬅️ Prev', `${baseAction}_${page - 1}`));
  if (total > 1) nav.push(Markup.button.callback(`📄 ${page}/${total}`, 'noop'));
  if (page < total) nav.push(Markup.button.callback('Next ➡️', `${baseAction}_${page + 1}`));
  if (nav.length > 0) rows.push(nav);
  if (backAction) rows.push([Markup.button.callback('⬅️ Back', backAction)]);
  return Markup.inlineKeyboard(rows);
}

// ── Admin dashboard keyboard ──────────────────────────────────────────────────
function adminDashboard({ privateChat = false } = {}) {
  return Markup.inlineKeyboard([
    ...(privateChat ? [[{ text: '🔥 Buat VPS Linode', callback_data: 'lv:open', style: 'primary' }]] : []),
    [Markup.button.callback('👤 Users', 'adm_users'), Markup.button.callback('🖥️ Servers (Bot DB)', 'adm_servers')],
    [Markup.button.callback('🗄️ Server Panel', 'adm_panel_servers'), Markup.button.callback('👥 User Panel', 'adm_panel_users')],
    [Markup.button.callback('🎟 Voucher', 'adm_vouchers'), Markup.button.callback('📦 Paket', 'adm_packages')],
    [Markup.button.callback('🥚 Eggs', 'adm_eggs'), Markup.button.callback('🌍 Nodes', 'adm_nodes')],
    [Markup.button.callback('📢 Broadcast', 'adm_broadcast'), Markup.button.callback('📊 Statistik', 'adm_stats')],
    [Markup.button.callback('👥 Grup Wajib', 'adm_groups'), Markup.button.callback('⛔ Blacklist', 'adm_blacklist')],
    [Markup.button.callback('⭐ Premium', 'adm_premium'), Markup.button.callback('💼 Reseller', 'adm_resellers')],
    [Markup.button.callback('⚙️ Settings', 'adm_settings'), Markup.button.callback('💾 Backup', 'adm_backup')],
    [Markup.button.callback('📋 Activity Log', 'adm_actlog'), Markup.button.callback('🔒 Security Log', 'adm_seclog')],
    [Markup.button.callback('❌ Tutup', 'menu_close')],
  ]);
}

// ── User action keyboard ──────────────────────────────────────────────────────
function userActionsKeyboard(telegramId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('⭐ Add Premium', `adm_addpremium_${telegramId}`),
      Markup.button.callback('🚫 Del Premium', `adm_rempremium_${telegramId}`),
    ],
    [
      Markup.button.callback('💼 Add Reseller', `adm_addres_${telegramId}`),
      Markup.button.callback('🚫 Del Reseller', `adm_remres_${telegramId}`),
    ],
    [
      Markup.button.callback('⛔ Blacklist', `adm_addbl_${telegramId}`),
      Markup.button.callback('✅ Unblacklist', `adm_rembl_${telegramId}`),
    ],
    [Markup.button.callback('⬅️ Back', 'adm_users')],
  ]);
}

// ── Server action keyboard ────────────────────────────────────────────────────
function serverActionsKeyboard(serverId) {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('▶️ Start', `adm_srv_start_${serverId}`),
      Markup.button.callback('⏹ Stop', `adm_srv_stop_${serverId}`),
      Markup.button.callback('🔄 Restart', `adm_srv_restart_${serverId}`),
    ],
    [
      Markup.button.callback('⛔ Suspend', `adm_srv_suspend_${serverId}`),
      Markup.button.callback('✅ Unsuspend', `adm_srv_unsuspend_${serverId}`),
    ],
    [
      Markup.button.callback('🔧 Reinstall', `adm_srv_reinstall_${serverId}`),
      Markup.button.callback('🗑️ Delete', `adm_srv_delete_${serverId}`),
    ],
    [Markup.button.callback('⬅️ Back', 'adm_servers')],
  ]);
}

// ── Broadcast keyboard ────────────────────────────────────────────────────────
function broadcastKeyboard() {
  return Markup.inlineKeyboard([
    [
      Markup.button.callback('📢 Semua User', 'adm_bc_all'),
      Markup.button.callback('⭐ Premium', 'adm_bc_premium'),
    ],
    [
      Markup.button.callback('💼 Reseller', 'adm_bc_reseller'),
      Markup.button.callback('🛡️ Admin', 'adm_bc_admin'),
    ],
    [Markup.button.callback('⬅️ Back', 'adm_dashboard')],
  ]);
}

// ── Maintenance keyboard ──────────────────────────────────────────────────────
function maintenanceKeyboard(isActive) {
  return Markup.inlineKeyboard([
    [
      isActive
        ? Markup.button.callback('✅ Matikan Maintenance', 'adm_toggle_maintenance')
        : Markup.button.callback('⚠️ Aktifkan Maintenance', 'adm_toggle_maintenance'),
    ],
    [Markup.button.callback('⬅️ Back', 'adm_settings')],
  ]);
}

// ── Node list keyboard (admin) ─────────────────────────────────────────────────
function nodeListKeyboard(nodes) {
  const rows = nodes.map(n => [
    Markup.button.callback(`${n.maintenance_mode ? '🔧' : '🟢'} ${n.name}`, `adm_nodeview_${n.id}`),
  ]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_dashboard')]);
  return Markup.inlineKeyboard(rows);
}

// ── Node detail keyboard (admin) ────────────────────────────────────────────────
function nodeDetailKeyboard(nodeId, maintenanceMode) {
  return Markup.inlineKeyboard([
    [Markup.button.callback(
      maintenanceMode ? '🟢 Matikan Maintenance' : '🔧 Aktifkan Maintenance',
      `adm_nodemt_${nodeId}`
    )],
    [Markup.button.callback('⬅️ Back', 'adm_nodes')],
  ]);
}

// ── Owner dashboard keyboard ──────────────────────────────────────────────────
function ownerDashboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🛡️ Kelola Admin', 'own_admins'), Markup.button.callback('🔧 API Settings', 'own_api')],
    [Markup.button.callback('🛠 Owner Tools', 'own_tools'), Markup.button.callback('📋 Audit Log', 'own_auditlog')],
    [Markup.button.callback('📊 Statistik', 'adm_stats'), Markup.button.callback('⬅️ Back', 'menu_home')],
  ]);
}

// ── Reseller dashboard keyboard ───────────────────────────────────────────────
function resellerDashboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('➕ Buat Panel', 'res_create'), Markup.button.callback('📋 Daftar Panel', 'res_list')],
    [Markup.button.callback('📊 Info Kuota', 'res_quota'), Markup.button.callback('⬅️ Back', 'menu_home')],
  ]);
}

// ── Store / Wallet menu ────────────────────────────────────────────────────────
function storeMenu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('☁️ Cloud Store', 'ec:home'), Markup.button.callback('🖥 VPS Cloud', 'ec:tiers')],
    [Markup.button.callback('🖥 Desktop & RDP', 'ec:desktop')],
    [Markup.button.callback('🖧 Node Premium', 'store_nodes')],
    [Markup.button.callback('⭐ Premium Akun', 'store_premium')],
    [Markup.button.callback('🪟 Install Windows (VPS)', 'store_windows')],
    [Markup.button.callback('🛍️ Katalog Produk', 'store_catalog')],
    [Markup.button.callback('💰 Dompet Saya', 'menu_wallet')],
    [Markup.button.callback('⬅️ Kembali', 'menu_home')],
  ]);
}

function walletMenu(balance) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('➕ Deposit / Top Up', 'wal_deposit')],
    [Markup.button.callback('➖ Tarik Saldo (WD)', 'wal_wd')],
    [Markup.button.callback('🧾 Riwayat', 'wal_history')],
    [Markup.button.callback('🛍️ Toko', 'menu_store'), Markup.button.callback('⬅️ Kembali', 'menu_home')],
  ]);
}

function depositAmountKeyboard() {
  const amounts = [10000, 20000, 50000, 100000, 250000, 500000];
  const rows = [];
  for (let i = 0; i < amounts.length; i += 2) {
    rows.push(amounts.slice(i, i + 2).map(a => Markup.button.callback(`Rp${a.toLocaleString('id-ID')}`, `wal_dep_amt_${a}`)));
  }
  rows.push([Markup.button.callback('✏️ Nominal Lain', 'wal_dep_custom')]);
  rows.push([Markup.button.callback('❌ Batal', 'menu_wallet')]);
  return Markup.inlineKeyboard(rows);
}

// ── Payment method chooser (dipakai untuk node premium, premium akun, katalog) ─
function paymentMethodKeyboard(balancePrefix, qrisPrefix, cancelAction) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('💰 Bayar pakai Saldo', balancePrefix)],
    [Markup.button.callback('📱 Bayar via QRIS', qrisPrefix)],
    [Markup.button.callback('❌ Batal', cancelAction)],
  ]);
}

function qrisInvoiceKeyboard(orderId, cancelAction) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🔄 Cek Status Pembayaran', `ord_check_${orderId}`)],
    [Markup.button.callback('❌ Batalkan', `ord_cancel_${orderId}_${cancelAction || 'menu_home'}`)],
  ]);
}

// ── Node-sale (node premium) keyboards ─────────────────────────────────────────
function nodeSaleListKeyboard(nodes) {
  const rows = nodes.map(n => [Markup.button.callback(`🖧 ${n.displayName || n.name} — mulai ${n.startPrice}`, `store_node_${n.nodeId}`)]);
  rows.push([Markup.button.callback('⬅️ Kembali', 'menu_store')]);
  return Markup.inlineKeyboard(rows);
}

function nodeSalePackageKeyboard(nodeId, tiers) {
  const rows = tiers.map(t => [Markup.button.callback(`📦 ${t.name} — ${t.priceLabel}`, `panel_salepkg_${nodeId}_${t.id}`)]);
  rows.push([Markup.button.callback('❌ Batal', 'panel_cancel')]);
  return Markup.inlineKeyboard(rows);
}

// ── Catalog keyboards ────────────────────────────────────────────────────────
function catalogListKeyboard(products, page, total) {
  const rows = products.map(p => [Markup.button.callback(`🛒 ${p.name} — ${p.priceLabel}`, `store_catitem_${p.id}`)]);
  const nav = [];
  if (page > 1) nav.push(Markup.button.callback('⬅️ Prev', `store_catalog_page_${page - 1}`));
  if (total > 1) nav.push(Markup.button.callback(`📄 ${page}/${total}`, 'noop'));
  if (page < total) nav.push(Markup.button.callback('Next ➡️', `store_catalog_page_${page + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([Markup.button.callback('⬅️ Kembali', 'menu_store')]);
  return Markup.inlineKeyboard(rows);
}

// ── Install Windows (dockur/windows) di VPS user ─────────────────────────────
function windowsOfferKeyboard(privateConsole = false) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('▶️ Pilih versi Windows', privateConsole ? 'win_start_private' : 'win_start')],
    [Markup.button.callback('❌ Batal', 'menu_store')],
  ]);
}

// Bagi edisi Windows ke beberapa halaman supaya keyboard tetap ringkas.
function windowsVersionKeyboard(page = 0) {
  const { versionLabel } = require('../services/windowsInstaller');
  const groups = [
    ['11','11l','11e','10','10l','10e'],
    ['2025','2022','2019','2016','2012','2008','2003'],
    ['8e','7u','vu','xp','2k'],
  ];
  const editions = groups[page] || groups[0];
  const rows = [];
  for (let i = 0; i < editions.length; i += 2) rows.push(editions.slice(i, i + 2).map(code =>
    Markup.button.callback(versionLabel(code), 'win_ver_' + code)));
  rows.push(['Windows 10/11','Server','Edisi lama'].map((label, i) =>
    Markup.button.callback((i === page ? '• ' : '') + label, 'win_page_' + i)));
  rows.push([Markup.button.callback('⬅ Desktop & RDP', 'ec:desktop')]);
  return Markup.inlineKeyboard(rows);
}

function windowsConfirmKeyboard(staff = false) {
  return Markup.inlineKeyboard([
    ...(staff ? [[Markup.button.callback('✅ Instal sebagai admin · Rp0', 'win_staff')]] : [
      [Markup.button.callback('💰 Bayar pakai Saldo', 'win_pay_balance')],
      [Markup.button.callback('📱 Bayar via QRIS', 'win_pay_qris')],
    ]),
    [Markup.button.callback('❌ Batal', 'menu_store')],
  ]);
}

function windowsPrecheckFailedKeyboard(privateConsole = false) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('🔁 Coba VPS Lain', privateConsole ? 'store_windows_private' : 'store_windows')],
    [Markup.button.callback('⬅️ Kembali ke Toko', 'menu_store')],
  ]);
}

// ── Admin: wallet & withdrawal ──────────────────────────────────────────────
function adminWalletKeyboard() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📥 WD Pending', 'adm_wd_list')],
    [Markup.button.callback('➕ Tambah Saldo User', 'adm_addsaldo'), Markup.button.callback('➖ Kurangi Saldo User', 'adm_subsaldo')],
    [Markup.button.callback('⬅️ Back', 'adm_settings')],
  ]);
}

function withdrawApprovalKeyboard(wdId) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('✅ Approve', `adm_wd_ok_${wdId}`), Markup.button.callback('❌ Tolak', `adm_wd_no_${wdId}`)],
    [Markup.button.callback('⬅️ Back', 'adm_wd_list')],
  ]);
}

// ── Admin: node sales config ─────────────────────────────────────────────────
function adminNodeSalesKeyboard(nodes) {
  const rows = nodes.map(n => [Markup.button.callback(`${n.mode === 'sale' ? '💰 Dijual' : '🆓 Gratis'} — ${n.name}`, `adm_nodesale_${n.id}`)]);
  rows.push([Markup.button.callback('➕ Tambah Node Wings Baru', 'adm_addnode_start')]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_settings')]);
  return Markup.inlineKeyboard(rows);
}

function adminNodeSaleDetailKeyboard(nodeId, mode) {
  const rows = [
    [Markup.button.callback(mode === 'sale' ? '🆓 Jadikan Gratis (Claim)' : '💰 Jadikan Dijual', `adm_nodesale_toggle_${nodeId}`)],
  ];
  if (mode === 'sale') {
    rows.push([Markup.button.callback('✏️ Set Nama & Paket/Harga', `adm_nodesale_edit_${nodeId}`)]);
  }
  rows.push([Markup.button.callback('⬅️ Back', 'adm_nodesales')]);
  return Markup.inlineKeyboard(rows);
}

// ── Admin: catalog management ─────────────────────────────────────────────────
function adminCatalogKeyboard(products) {
  const rows = products.map(p => [Markup.button.callback(`${p.active ? '✅' : '❌'} ${p.name} (${p.stockCount} stok)`, `adm_catitem_${p.id}`)]);
  rows.push([Markup.button.callback('➕ Tambah Produk', 'adm_catalog_add')]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_settings')]);
  return Markup.inlineKeyboard(rows);
}

function adminCatalogDetailKeyboard(id, active) {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📦 Tambah Stok', `adm_catstock_${id}`)],
    [Markup.button.callback(active ? '❌ Nonaktifkan' : '✅ Aktifkan', `adm_cattoggle_${id}`)],
    [Markup.button.callback('🗑️ Hapus Produk', `adm_catdel_${id}`)],
    [Markup.button.callback('⬅️ Back', 'adm_catalog')],
  ]);
}

// ── Admin: package pricing (mis. Unlimited 8k) ────────────────────────────────
function adminPackagePriceKeyboard(packages) {
  const rows = packages.map(p => [
    Markup.button.callback(`${p.forSale ? '💰' : '🆓'} ${p.name} — ${p.forSale ? `Rp${(p.price || 0).toLocaleString('id-ID')}` : 'Gratis'}`, `adm_pkgprice_${p.id}`),
  ]);
  rows.push([Markup.button.callback('⬅️ Back', 'adm_settings')]);
  return Markup.inlineKeyboard(rows);
}

module.exports = {
  backKeyboard, navRow, mainMenu,
  packageKeyboard, eggKeyboard, confirmKeyboard,
  serverControlKeyboard, serverBackupKeyboard, paginationKeyboard,
  nodeSelectKeyboard, nodeListKeyboard, nodeDetailKeyboard,
  adminDashboard, ownerDashboard, resellerDashboard,
  userActionsKeyboard, serverActionsKeyboard,
  broadcastKeyboard, maintenanceKeyboard,
  storeMenu, walletMenu, depositAmountKeyboard, paymentMethodKeyboard, qrisInvoiceKeyboard,
  nodeSaleListKeyboard, nodeSalePackageKeyboard, catalogListKeyboard,
  windowsOfferKeyboard, windowsVersionKeyboard, windowsConfirmKeyboard, windowsPrecheckFailedKeyboard,
  adminWalletKeyboard, withdrawApprovalKeyboard,
  adminNodeSalesKeyboard, adminNodeSaleDetailKeyboard,
  adminCatalogKeyboard, adminCatalogDetailKeyboard, adminPackagePriceKeyboard,
};
