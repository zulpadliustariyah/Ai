'use strict';

const db = require('../services/database');
const panelCmd = require('../commands/panel');
const adminCmd = require('../commands/admin');
const storeCmd = require('../commands/store');
const windowsCmd = require('../commands/windows');
const ucCmd = require('../commands/ucinstaller');
const cloudCmd = require('../commands/cloud');
const settings = require('../settings');
const logger = require('../services/logger');
const { esc, formatRupiah } = require('../utils/format');
const { Markup } = require('telegraf');

async function handleText(ctx) {
  const from = ctx.from;
  const text = ctx.message?.text;
  if (await cloudCmd.text(ctx)) return;

  // Wizard UpCloud Installer: bila ada sesi aktif, teks (termasuk yang diawali "/") adalah input wizard.
  if (typeof text === 'string' && await ucCmd.handleText(ctx)) return;

  if (!text || text.startsWith('/')) return;

  const session = await db.getSession(from.id);
  if (!session) return;
  if ((session.step?.startsWith('win_') || session.staffProvision) && ctx.chat?.type !== 'private') return;

  try {
    switch (session.step) {
      case 'input_username':
        await panelCmd.submitUsername(ctx, text.trim());
        break;

      case 'input_password':
        await panelCmd.submitPassword(ctx, text.trim());
        break;

      case 'input_voucher':
        await panelCmd.redeemVoucher(ctx, text.trim());
        break;

      case 'input_transfer_target':
        await panelCmd.submitTransferTarget(ctx, text.trim());
        break;

      case 'broadcast':
        await adminCmd.executeBroadcast(ctx, session);
        break;

      case 'adm_waiting_add_group': {
        // Expecting group ID or username
        const groupId = parseInt(text.trim());
        if (isNaN(groupId)) {
          await ctx.reply('❌ Masukkan Group ID yang valid \\(angka\\)\\.', { parse_mode: 'MarkdownV2' });
        } else {
          try {
            const chat = await ctx.telegram.getChat(groupId);
            await db.addRequiredGroup({ groupId, name: chat.title || String(groupId), username: chat.username, inviteLink: chat.invite_link });
            await db.clearSession(from.id);
            await ctx.reply(`✅ Grup *${chat.title}* berhasil ditambahkan\\!`, { parse_mode: 'MarkdownV2' });
          } catch (_) {
            await ctx.reply('❌ Grup tidak ditemukan atau bot bukan anggota grup tersebut\\.', { parse_mode: 'MarkdownV2' });
          }
        }
        break;
      }

      case 'adm_waiting_add_blacklist': {
        const parts = text.trim().split(' ');
        const userId = parseInt(parts[0]);
        const reason = parts.slice(1).join(' ') || 'Dilaporkan oleh admin';
        if (isNaN(userId)) {
          await ctx.reply('❌ Format: `<telegram_id> <alasan>`', { parse_mode: 'MarkdownV2' });
        } else {
          await db.addToBlacklist(userId, reason, from.id);
          await db.clearSession(from.id);
          await db.logAudit({ type: 'add_blacklist', telegramId: from.id, username: from.username, detail: `Blacklisted ${userId}: ${reason}` });
          await ctx.reply(`✅ User \`${userId}\` diblacklist: ${reason}`, { parse_mode: 'MarkdownV2' });
        }
        break;
      }

      case 'adm_waiting_add_admin': {
        const userId = parseInt(text.trim());
        if (isNaN(userId)) {
          await ctx.reply('❌ Masukkan Telegram ID yang valid\\.', { parse_mode: 'MarkdownV2' });
        } else {
          const user = await db.getUser(userId);
          if (!user) {
            await ctx.reply('❌ User tidak ditemukan di database bot\\. Minta user untuk /start terlebih dahulu\\.', { parse_mode: 'MarkdownV2' });
          } else {
            await db.addAdmin({ telegramId: userId, username: user.username, addedBy: from.id });
            await db.clearSession(from.id);
            await db.logAudit({ type: 'add_admin', telegramId: from.id, username: from.username, detail: `Added admin: ${userId}` });
            await ctx.reply(`✅ User \`${userId}\` dijadikan Admin\\!`, { parse_mode: 'MarkdownV2' });
            try { await ctx.telegram.sendMessage(userId, `🛡️ *Kamu diangkat menjadi Admin\\!*`, { parse_mode: 'MarkdownV2' }); } catch (_) {}
          }
        }
        break;
      }

      case 'adm_waiting_create_voucher': {
        // Format: CODE TYPE MAXUSES [DAYS]
        // TYPE: panel | premium | points
        const parts = text.trim().split(' ');
        if (parts.length < 2) {
          await ctx.reply('❌ Format: `<KODE> <panel|premium|points> [maks_pakai] [value]`', { parse_mode: 'MarkdownV2' });
        } else {
          const [code, type, maxUses, value] = parts;
          const reward = {};
          if (type === 'premium') reward.days = parseInt(value) || 30;
          if (type === 'points') reward.points = parseInt(value) || 10;
          if (type === 'panel') reward.panel = true;

          await db.createVoucher({
            code,
            type,
            reward,
            maxUses: parseInt(maxUses) || 1,
            createdBy: from.id,
          });
          await db.clearSession(from.id);
          await ctx.reply(`✅ Voucher \`${code.toUpperCase()}\` berhasil dibuat\\!`, { parse_mode: 'MarkdownV2' });
        }
        break;
      }

      case 'adm_search_user': {
        const query = text.trim();
        const users = await db.getAllUsers();
        const found = users.filter(u =>
          String(u.telegramId).includes(query) ||
          (u.username || '').toLowerCase().includes(query.toLowerCase()) ||
          (u.firstName || '').toLowerCase().includes(query.toLowerCase())
        );

        if (found.length === 0) {
          await ctx.reply('❌ User tidak ditemukan\\.', { parse_mode: 'MarkdownV2' });
        } else {
          const { Markup } = require('telegraf');
          const rows = found.slice(0, 10).map(u => [Markup.button.callback(`👤 ${u.firstName || u.username || u.telegramId}`, `adm_user_${u.telegramId}`)]);
          await db.clearSession(from.id);
          await ctx.reply(
            `🔍 *Hasil Pencarian* \\(${found.length} user\\)`,
            { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup }
          );
        }
        break;
      }

      case 'adm_search_server': {
        const query = text.trim();
        const servers = await db.getAllServers();
        const found = servers.filter(s =>
          String(s.serverId).includes(query) ||
          (s.serverName || '').toLowerCase().includes(query.toLowerCase()) ||
          (s.panelUsername || '').toLowerCase().includes(query.toLowerCase()) ||
          String(s.telegramId).includes(query)
        );

        if (found.length === 0) {
          await ctx.reply('❌ Server tidak ditemukan\\.', { parse_mode: 'MarkdownV2' });
        } else {
          const { Markup } = require('telegraf');
          const rows = found.slice(0, 10).map(s => [Markup.button.callback(`🖥 ${s.serverName || s.panelUsername}`, `adm_srv_info_${s.serverId}`)]);
          await db.clearSession(from.id);
          await ctx.reply(
            `🔍 *Hasil Pencarian* \\(${found.length} server\\)`,
            { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard(rows).reply_markup }
          );
        }
        break;
      }

      // ── Wallet: deposit & withdraw ─────────────────────────────────────────
      case 'wal_dep_custom_amount':
        await storeCmd.submitCustomDepositAmount(ctx, text.trim());
        break;

      case 'wal_wd_amount':
        await storeCmd.submitWithdrawAmount(ctx, text.trim());
        break;

      case 'wal_wd_details':
        await storeCmd.submitWithdrawDetails(ctx, text.trim());
        break;

      // ── Admin: saldo manual ─────────────────────────────────────────────────
      case 'adm_waiting_addsaldo':
      case 'adm_waiting_subsaldo': {
        const isAdd = session.step === 'adm_waiting_addsaldo';
        const parts = text.trim().split(' ');
        const targetId = parseInt(parts[0], 10);
        const amount = parseInt(parts[1], 10);
        const note = parts.slice(2).join(' ') || (isAdd ? 'Tambah saldo manual admin' : 'Kurangi saldo manual admin');
        if (isNaN(targetId) || isNaN(amount) || amount <= 0) {
          await ctx.reply('❌ Format: `<telegram_id> <nominal> [catatan]`', { parse_mode: 'MarkdownV2' });
          break;
        }
        const targetUser = await db.getUser(targetId);
        if (!targetUser) {
          await ctx.reply('❌ User tidak ditemukan di database bot\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        if (isAdd) {
          await db.addBalance(targetId, amount, { type: 'admin_adjust', note, adjustedBy: from.id });
        } else {
          const res = await db.deductBalance(targetId, amount, { type: 'admin_adjust', note, adjustedBy: from.id });
          if (!res.ok) {
            await ctx.reply(`❌ ${esc(res.msg)}`, { parse_mode: 'MarkdownV2' });
            break;
          }
        }
        await db.clearSession(from.id);
        await db.logAudit({ type: 'admin_balance_adjust', telegramId: from.id, username: from.username, detail: `${isAdd ? '+' : '-'}${amount} untuk ${targetId}: ${note}` });
        await ctx.reply(`✅ Saldo user \`${targetId}\` ${isAdd ? 'ditambah' : 'dikurangi'} sebesar ${esc(formatRupiah(amount))}\\.`, { parse_mode: 'MarkdownV2' });
        try {
          await ctx.telegram.sendMessage(targetId,
            `💰 *Saldo Diperbarui Admin*\n\n${isAdd ? '➕' : '➖'} ${esc(formatRupiah(amount))}\n📝 ${esc(note)}`,
            { parse_mode: 'MarkdownV2' });
        } catch (_) {}
        break;
      }

      // ── Admin: node sales edit ───────────────────────────────────────────────
      case 'adm_waiting_nodesale_edit': {
        const lines = text.trim().split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length < 2) {
          await ctx.reply('❌ Minimal 1 baris nama \\+ 1 baris paket\\. Cek format lagi\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        const displayName = lines[0];
        const tiers = [];
        let hasError = false;
        lines.slice(1).forEach((line, i) => {
          const parts = line.split('|').map(p => p.trim());
          if (parts.length !== 5) { hasError = true; return; }
          const [name, ram, cpu, disk, price] = parts;
          tiers.push({ id: `T${i + 1}`, name, ram: parseInt(ram, 10) || 0, cpu: parseInt(cpu, 10) || 0, disk: parseInt(disk, 10) || 0, price: parseInt(price, 10) || 0 });
        });
        if (hasError || tiers.length === 0) {
          await ctx.reply('❌ Format paket salah\\. Gunakan: `Nama|RAM|CPU|Disk|Harga`', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setNodeSaleConfig(session.nodeId, { mode: 'sale', displayName, packages: tiers });
        await db.clearSession(from.id);
        await db.logAudit({ type: 'nodesale_edit', telegramId: from.id, username: from.username, detail: `Node ${session.nodeId} diset ${tiers.length} paket` });
        await ctx.reply(`✅ Node *${esc(displayName)}* berhasil diperbarui dengan *${tiers.length}* paket\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      // ── Admin: katalog produk ───────────────────────────────────────────────
      case 'adm_waiting_catalog_add': {
        const parts = text.split('|').map(p => p.trim());
        if (parts.length < 2) {
          await ctx.reply('❌ Format: `Nama|Harga|Deskripsi`', { parse_mode: 'MarkdownV2' });
          break;
        }
        const [name, priceStr, ...descParts] = parts;
        const price = parseInt(priceStr, 10);
        if (!name || isNaN(price) || price < 0) {
          await ctx.reply('❌ Format: `Nama|Harga|Deskripsi`', { parse_mode: 'MarkdownV2' });
          break;
        }
        const product = await db.saveCatalogProduct({ name, price, description: descParts.join('|') || '', active: true, stock: [] });
        await db.clearSession(from.id);
        await db.logAudit({ type: 'catalog_add', telegramId: from.id, username: from.username, detail: `Added product ${product.id} (${name})` });
        await ctx.reply(`✅ Produk *${esc(name)}* berhasil ditambahkan\\. Sekarang tambahkan stok lewat menu Katalog\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      case 'adm_waiting_catalog_stock': {
        const items = text.split('\n').map(l => l.trim()).filter(Boolean);
        if (items.length === 0) {
          await ctx.reply('❌ Kirim minimal 1 baris stok\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.addCatalogStock(session.productId, items);
        await db.clearSession(from.id);
        await db.logAudit({ type: 'catalog_stock', telegramId: from.id, username: from.username, detail: `Added ${items.length} stock to ${session.productId}` });
        await ctx.reply(`✅ *${items.length}* stok berhasil ditambahkan\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      // ── Admin: wizard tambah node Wings baru ─────────────────────────────────
      case 'adm_addnode_name': {
        const name = text.trim();
        if (!name || name.length < 2) {
          await ctx.reply('❌ Nama node minimal 2 karakter\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, step: 'adm_addnode_fqdn', nodeName: name });
        await ctx.reply(
          [
            `*➕ TAMBAH NODE — Langkah 2/5*`,
            ``,
            `Ketik *FQDN/domain* node ini \\(harus sudah di\\-pointing A record ke IP VPS kedua\\)\\.`,
            `Contoh: \`sg2\\.domainkamu\\.com\``,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_addnode_fqdn': {
        const fqdn = text.trim();
        if (!/^[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(fqdn)) {
          await ctx.reply('❌ FQDN tidak valid\\. Contoh: `sg2\\.domainkamu\\.com`', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, step: 'adm_addnode_location', fqdn });
        await ctx.reply(
          [
            `*➕ TAMBAH NODE — Langkah 3/5*`,
            ``,
            `Ketik *kode lokasi* singkat \\(dipakai/dibuat otomatis di panel\\)\\.`,
            `Contoh: \`SG\` atau \`ID\``,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_addnode_location': {
        const locationShort = text.trim().toUpperCase().slice(0, 60);
        if (!locationShort) {
          await ctx.reply('❌ Kode lokasi tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, step: 'adm_addnode_resources', locationShort });
        await ctx.reply(
          [
            `*➕ TAMBAH NODE — Langkah 4/5*`,
            ``,
            `Ketik *total RAM \\(MB\\) dan Disk \\(MB\\)* VPS kedua ini, format:`,
            `\`<ram_mb> <disk_mb>\``,
            ``,
            `Contoh: \`8192 102400\` \\(8GB RAM, 100GB disk\\)`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_addnode_resources': {
        const parts = text.trim().split(' ');
        const memory = parseInt(parts[0], 10);
        const disk = parseInt(parts[1], 10);
        if (isNaN(memory) || isNaN(disk) || memory <= 0 || disk <= 0) {
          await ctx.reply('❌ Format: `<ram_mb> <disk_mb>`', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, step: 'adm_addnode_ip', memory, disk });
        await ctx.reply(
          [
            `*➕ TAMBAH NODE — Langkah 5/5*`,
            ``,
            `Ketik *IP publik VPS kedua* dan *range port allocation*, format:`,
            `\`<ip> <port_awal>-<port_akhir>\``,
            ``,
            `Contoh: \`103\\.150\\.20\\.5 25565\\-25664\``,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_addnode_ip': {
        const parts = text.trim().split(' ');
        const ip = parts[0];
        const portRange = parts[1];
        if (!ip || !/^\d{1,3}(\.\d{1,3}){3}$/.test(ip) || !portRange || !/^\d+-\d+$/.test(portRange)) {
          await ctx.reply('❌ Format: `<ip> <port_awal>-<port_akhir>`', { parse_mode: 'MarkdownV2' });
          break;
        }
        const finalSession = { ...session, ip, portRange };
        await adminCmd.finalizeAddNode(ctx, finalSession);
        break;
      }

      // ── Admin: harga paket & premium ─────────────────────────────────────────
      case 'adm_waiting_pkgprice': {
        const parts = text.trim().split(' ');
        const price = parseInt(parts[0], 10);
        const forSale = (parts[1] || '').toLowerCase() === 'on';
        if (isNaN(price) || price < 0) {
          await ctx.reply('❌ Format: `<harga> <on|off>`', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.savePackage({ id: session.pkgId, price, forSale, active: true });
        await db.clearSession(from.id);
        await db.logAudit({ type: 'pkgprice_edit', telegramId: from.id, username: from.username, detail: `Package ${session.pkgId} -> ${price} (${forSale ? 'on' : 'off'})` });
        await ctx.reply(`✅ Harga paket diperbarui: ${forSale ? esc(`Rp${price.toLocaleString('id-ID')}`) : 'Gratis'}\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      case 'adm_waiting_premiumprice': {
        const parts = text.trim().split(' ');
        const price = parseInt(parts[0], 10);
        const days = parseInt(parts[1], 10);
        if (isNaN(price) || price < 0 || isNaN(days) || days <= 0) {
          await ctx.reply('❌ Format: `<harga> <durasi_hari>`', { parse_mode: 'MarkdownV2' });
          break;
        }
        settings.premiumPrice = price;
        settings.premiumDurationDays = days;
        const dbSettings = await db.read('settings');
        await db.write('settings', { ...dbSettings, premiumPrice: price, premiumDurationDays: days });
        await db.clearSession(from.id);
        await db.logAudit({ type: 'premiumprice_edit', telegramId: from.id, username: from.username, detail: `Premium -> Rp${price} / ${days}h` });
        await ctx.reply(`✅ Harga premium diperbarui: ${esc(`Rp${price.toLocaleString('id-ID')} / ${days} hari`)}\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      // ── Admin: tambah node baru — FULL OTOMATIS via SSH (domain, IP, password root) ─
      case 'adm_waiting_create_node': {
        const lines = text.trim().split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length !== 8) {
          await ctx.reply('❌ Harus persis 8 baris sesuai format\\. Cek lagi contohnya\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        const parsed = adminCmd.validateNodeFields(lines);
        if (!parsed) {
          await ctx.reply('❌ Ada baris yang tidak valid\\. Cek lagi format & contohnya\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { step: 'adm_waiting_node_sshpassword', nodeFields: parsed });
        await adminCmd.promptNodeSshPassword(ctx);
        break;
      }

      case 'adm_waiting_node_sshpassword': {
        const val = text.trim();
        if (val.toLowerCase() === 'key') {
          await adminCmd.promptNodeSshKeyContent(ctx);
          break;
        }
        if (!val) {
          await ctx.reply('❌ Password tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshAuth: 'password', sshSecret: val, step: 'adm_waiting_node_confirm' });
        // Hapus pesan berisi password dari chat demi keamanan.
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showInstallConfirm(ctx);
        break;
      }

      case 'adm_waiting_node_sshkey': {
        const key = text.trim();
        if (!key) {
          await ctx.reply('❌ Private key tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshSecret: key, step: 'adm_waiting_node_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showInstallConfirm(ctx);
        break;
      }

      // ── Admin: install Panel baru — FULL OTOMATIS via SSH ───────────────────
      case 'adm_waiting_panelinstall_fields': {
        const lines = text.trim().split('\n').map(l => l.trim()).filter(Boolean);
        if (lines.length !== 8) {
          await ctx.reply('❌ Harus persis 8 baris sesuai format\\. Cek lagi contohnya\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        const parsed = adminCmd.validatePanelFields(lines);
        if (!parsed) {
          await ctx.reply('❌ Ada baris yang tidak valid \\(cek email, password minimal 8 karakter dengan huruf besar\\+kecil\\+angka\\)\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { step: 'adm_waiting_panelinstall_sshinfo', panelFields: parsed });
        await adminCmd.promptPanelSshInfo(ctx);
        break;
      }

      case 'adm_waiting_panelinstall_sshinfo': {
        const parts = text.trim().split('|').map(p => p.trim());
        if (parts.length !== 4 || !['password', 'key'].includes(parts[3].toLowerCase())) {
          await ctx.reply('❌ Format: `host\\|port\\|username\\|password` atau `host\\|port\\|username\\|key`', { parse_mode: 'MarkdownV2' });
          break;
        }
        const [host, portStr, username, authType] = parts;
        const port = parseInt(portStr, 10) || 22;
        await db.setSession(from.id, { ...session, sshHost: host, sshPort: port, sshUser: username, sshAuth: authType.toLowerCase() });
        await adminCmd.promptPanelSshSecret(ctx, authType.toLowerCase());
        break;
      }

      case 'adm_waiting_panelinstall_sshsecret': {
        const secret = text.trim();
        if (!secret) {
          await ctx.reply('❌ Tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshSecret: secret, step: 'adm_waiting_panelinstall_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showPanelInstallConfirm(ctx);
        break;
      }

      // ── Admin: install MySQL saja di VPS Panel Utama ────────────────────────
      case 'adm_waiting_mysql_ip': {
        const ip = text.trim();
        if (!ip) {
          await ctx.reply('❌ IP tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { step: 'adm_waiting_mysql_password', mysqlIp: ip });
        await ctx.reply(
          [
            `*🔑 PASSWORD ROOT SSH*`,
            ``,
            `VPS: \`root@${ip}:22\``,
            ``,
            `Ketik password root SSH VPS ini\\.`,
            `Kalau mau pakai private key, ketik \`key\` dulu\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_mysql_password': {
        const val = text.trim();
        if (val.toLowerCase() === 'key') {
          await db.setSession(from.id, { ...session, step: 'adm_waiting_mysql_key', sshAuth: 'key' });
          await ctx.reply('*🔑 PRIVATE KEY*\n\nPaste isi private key lengkap\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        if (!val) {
          await ctx.reply('❌ Password tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshAuth: 'password', sshSecret: val, step: 'adm_waiting_mysql_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showMysqlInstallConfirm(ctx);
        break;
      }

      case 'adm_waiting_mysql_key': {
        const key = text.trim();
        if (!key) {
          await ctx.reply('❌ Private key tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshSecret: key, step: 'adm_waiting_mysql_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showMysqlInstallConfirm(ctx);
        break;
      }

      // ── Admin: install Tema Panel — CSS custom via SSH ───────────────────────
      case 'adm_waiting_theme_ip': {
        const ip = text.trim();
        if (!ip) {
          await ctx.reply('❌ IP tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { step: 'adm_waiting_theme_path', themeIp: ip });
        await ctx.reply(
          `*📁 FOLDER PANEL*\n\nKetik path folder instalasi panel di VPS itu\\.\nKetik \`default\` kalau gak yakin \\(pakai \`/var/www/pterodactyl\`\\)\\.`,
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_theme_path': {
        const raw = text.trim();
        const path = (!raw || raw.toLowerCase() === 'default') ? '/var/www/pterodactyl' : raw;
        await db.setSession(from.id, { ...session, themePath: path, step: 'adm_choose_theme_version' });
        await ctx.reply(
          [
            `*🎨 PILIH VERSI TEMA*`,
            ``,
            `*v1* — simpel, cuma background foto \\+ polesan dasar\\.`,
            `*v2* — cakupan penuh \\(login, dashboard, admin\\) \\+ watermark, TANPA animasi\\.`,
            `*v3* — semua isi v2 \\+ background bergerak \\(animasi halus\\), custom nama di halaman login, DAN halaman pengaturan tersendiri di panel \\(\`/theme\\-settings\\.php\`\\) buat ganti background/warna/nama langsung dari browser tanpa balik ke bot\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2', reply_markup: Markup.inlineKeyboard([
            [Markup.button.callback('v1 — Simpel', 'adm_theme_ver_v1')],
            [Markup.button.callback('v2 — Lengkap', 'adm_theme_ver_v2')],
            [Markup.button.callback('v3 — Lengkap + Animasi + Settings Page', 'adm_theme_ver_v3')],
          ]).reply_markup }
        );
        break;
      }

      case 'adm_waiting_theme_bg': {
        const raw = text.trim();
        let bgUrl = null;
        if (raw.toLowerCase() !== 'default' && raw.toLowerCase() !== 'skip') {
          if (!/^https?:\/\/\S+\.(jpe?g|png|webp|gif)(\?\S*)?$/i.test(raw)) {
            await ctx.reply('❌ Harus URL gambar valid \\(diakhiri \\.jpg/\\.png/\\.webp/\\.gif\\) atau ketik `default`\\.', { parse_mode: 'MarkdownV2' });
            break;
          }
          bgUrl = raw;
        }
        if (session.themeVersion === 'v1') {
          // v1 simpel: tidak ada watermark/accent/login-brand, langsung ke password.
          await db.setSession(from.id, { ...session, themeBgUrl: bgUrl, step: 'adm_waiting_theme_password' });
          await ctx.reply(
            [
              `*🔑 PASSWORD ROOT SSH*`,
              ``,
              `VPS: \`root@${esc(session.themeIp)}:22\``,
              ``,
              `Ketik password root SSH VPS ini\\.`,
              `Kalau mau pakai private key, ketik \`key\` dulu\\.`,
            ].join('\n'),
            { parse_mode: 'MarkdownV2' }
          );
          break;
        }
        await db.setSession(from.id, { ...session, themeBgUrl: bgUrl, step: 'adm_waiting_theme_brand' });
        await ctx.reply(
          [
            `*🏷 TEKS BRANDING*`,
            ``,
            `Kirim teks watermark kecil yang bakal tampil di pojok tiap halaman panel \\(login, dashboard, sampai admin area\\)\\.`,
            ``,
            `Atau ketik \`default\` untuk pakai \`⚡ Panel by ApexID\`\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_theme_brand': {
        const raw = text.trim();
        const brandText = (!raw || raw.toLowerCase() === 'default') ? '⚡ Panel by ApexID' : raw.slice(0, 60);
        if (session.themeVersion !== 'v3') {
          await db.setSession(from.id, { ...session, themeBrandText: brandText, step: 'adm_waiting_theme_password' });
          await ctx.reply(
            [
              `*🔑 PASSWORD ROOT SSH*`,
              ``,
              `VPS: \`root@${esc(session.themeIp)}:22\``,
              ``,
              `Ketik password root SSH VPS ini\\.`,
              `Kalau mau pakai private key, ketik \`key\` dulu\\.`,
            ].join('\n'),
            { parse_mode: 'MarkdownV2' }
          );
          break;
        }
        await db.setSession(from.id, { ...session, themeBrandText: brandText, step: 'adm_waiting_theme_accent' });
        await ctx.reply(
          [
            `*🎨 WARNA AKSEN*`,
            ``,
            `Kirim kode warna hex buat warna aksen tema \\(tombol, border, highlight\\)\\.`,
            `Contoh: \`\\#7c3aed\` \\(ungu\\), \`\\#06b6d4\` \\(cyan\\), \`\\#ef4444\` \\(merah\\)\\.`,
            ``,
            `Atau ketik \`default\` untuk pakai ungu bawaan \\(\`\\#7c3aed\`\\)\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_theme_accent': {
        const raw = text.trim();
        let accentColor = '#7c3aed';
        if (raw.toLowerCase() !== 'default') {
          if (!/^#[0-9a-f]{6}$/i.test(raw)) {
            await ctx.reply('❌ Format hex salah, contoh \\`\\#7c3aed\\`, atau ketik `default`\\.', { parse_mode: 'MarkdownV2' });
            break;
          }
          accentColor = raw;
        }
        await db.setSession(from.id, { ...session, themeAccentColor: accentColor, step: 'adm_waiting_theme_loginbrand' });
        await ctx.reply(
          [
            `*🏷 NAMA CUSTOM DI HALAMAN LOGIN*`,
            ``,
            `Kirim nama yang mau tampil di logo halaman login \\(menggantikan nama panel asli\\)\\.`,
            ``,
            `Atau ketik \`skip\` untuk pakai nama panel asli \\(dari Admin → Settings → App Name di Pterodactyl\\)\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_theme_loginbrand': {
        const raw = text.trim();
        const loginBrandName = (!raw || raw.toLowerCase() === 'skip') ? '' : raw.slice(0, 40);
        await db.setSession(from.id, { ...session, themeLoginBrandName: loginBrandName, step: 'adm_waiting_theme_audio' });
        await ctx.reply(
          [
            `*🔊 SOUND NOTIFIKASI DASHBOARD*`,
            ``,
            `Kirim link file audio \\(\\.mp3/\\.ogg/\\.wav/\\.m4a\\) yang mau diputar sekali tiap sesi browser saat user buka dashboard\\.`,
            ``,
            `Atau ketik \`skip\` untuk lewati \\(gak ada sound\\)\\.`,
            ``,
            `_Catatan: browser modern blokir autoplay sebelum ada klik pertama di tab itu — sound bakal otomatis coba lagi begitu user klik apa pun di panel, jadi tetap muter walau ke-block di awal\\._`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_theme_audio': {
        const raw = text.trim();
        let audioUrl = null;
        if (raw.toLowerCase() !== 'skip') {
          if (!/^https?:\/\/\S+\.(mp3|ogg|wav|m4a)(\?\S*)?$/i.test(raw)) {
            await ctx.reply('❌ Harus link audio valid \\(diakhiri \\.mp3/\\.ogg/\\.wav/\\.m4a\\) atau ketik `skip`\\.', { parse_mode: 'MarkdownV2' });
            break;
          }
          audioUrl = raw;
        }
        await db.setSession(from.id, { ...session, themeAudioUrl: audioUrl, step: 'adm_waiting_theme_wa' });
        await ctx.reply(
          [
            `*💬 NOMOR WA BUAT WIDGET PROMO PAKET*`,
            ``,
            `Widget kecil bakal muncul di sidebar dashboard client, nampilin daftar paket yang \`forSale\\: true\` di data paket bot \\(RAM/harga\\), sama tombol chat ke WA kamu buat order\\.`,
            ``,
            `Kirim nomor WA format internasional tanpa \`\\+\` \\(contoh \`6281234567890\`\\)\\.`,
            `Atau ketik \`skip\` untuk lewati widget-nya \\(tema tetap kepasang normal tanpa widget promo\\)\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_theme_wa': {
        const raw = text.trim();
        let waNumber = null;
        if (raw.toLowerCase() !== 'skip') {
          if (!/^\d{8,15}$/.test(raw)) {
            await ctx.reply('❌ Format nomor salah \\(cuma angka, 8\\-15 digit, tanpa \\+/spasi/strip\\) atau ketik `skip`\\.', { parse_mode: 'MarkdownV2' });
            break;
          }
          waNumber = raw;
        }
        await db.setSession(from.id, { ...session, themeWaNumber: waNumber, step: 'adm_waiting_theme_password' });
        await ctx.reply(
          [
            `*🔑 PASSWORD ROOT SSH*`,
            ``,
            `VPS: \`root@${esc(session.themeIp)}:22\``,
            ``,
            `Ketik password root SSH VPS ini\\.`,
            `Kalau mau pakai private key, ketik \`key\` dulu\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_theme_password': {
        const val = text.trim();
        if (val.toLowerCase() === 'key') {
          await db.setSession(from.id, { ...session, step: 'adm_waiting_theme_key', sshAuth: 'key' });
          await ctx.reply('*🔑 PRIVATE KEY*\n\nPaste isi private key lengkap\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        if (!val) {
          await ctx.reply('❌ Password tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshAuth: 'password', sshSecret: val, step: 'adm_waiting_theme_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showThemeInstallConfirm(ctx);
        break;
      }

      case 'adm_waiting_theme_key': {
        const key = text.trim();
        if (!key) {
          await ctx.reply('❌ Private key tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshSecret: key, step: 'adm_waiting_theme_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showThemeInstallConfirm(ctx);
        break;
      }

      // ── Admin: Edit Tema — jalur SSH langsung, gak lewat browser sama sekali ──
      case 'adm_waiting_edittheme_ip': {
        const ip = text.trim();
        if (!ip) { await ctx.reply('❌ IP tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' }); break; }
        await db.setSession(from.id, { step: 'adm_waiting_edittheme_path', themeIp: ip });
        await ctx.reply(`*📁 FOLDER PANEL*\n\nKetik path folder instalasi panel di VPS itu\\.\nKetik \`default\` kalau gak yakin \\(pakai \`/var/www/pterodactyl\`\\)\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      case 'adm_waiting_edittheme_path': {
        const raw = text.trim();
        const path = (!raw || raw.toLowerCase() === 'default') ? '/var/www/pterodactyl' : raw;
        await db.setSession(from.id, { ...session, themePath: path, step: 'adm_waiting_edittheme_bg' });
        await ctx.reply(`*🖼 BACKGROUND PANEL*\n\nKirim URL gambar \\(\\.jpg/\\.png/\\.webp/\\.gif\\) baru, atau ketik \`default\` buat pakai gradient bawaan \\(tanpa foto\\), atau \`skip\` buat gak diubah\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      case 'adm_waiting_edittheme_bg': {
        const raw = text.trim();
        let bgUrl = session.themeBgUrl || null;
        if (raw.toLowerCase() === 'default') bgUrl = null;
        else if (raw.toLowerCase() !== 'skip') {
          if (!/^https?:\/\/\S+\.(jpe?g|png|webp|gif)(\?\S*)?$/i.test(raw)) {
            await ctx.reply('❌ Harus URL gambar valid, atau ketik `default`/`skip`\\.', { parse_mode: 'MarkdownV2' });
            break;
          }
          bgUrl = raw;
        }
        await db.setSession(from.id, { ...session, themeBgUrl: bgUrl, step: 'adm_waiting_edittheme_brand' });
        await ctx.reply(`*🏷 TEKS BRANDING/WATERMARK*\n\nKirim teks baru, atau ketik \`skip\` buat gak diubah\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      case 'adm_waiting_edittheme_brand': {
        const raw = text.trim();
        const brandText = raw.toLowerCase() === 'skip' ? (session.themeBrandText || '⚡ Panel by ApexID') : raw.slice(0, 60);
        await db.setSession(from.id, { ...session, themeBrandText: brandText, step: 'adm_waiting_edittheme_accent' });
        await ctx.reply(`*🎨 WARNA AKSEN*\n\nKirim kode hex baru \\(contoh \`\\#7c3aed\`\\), atau ketik \`skip\` buat gak diubah\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      case 'adm_waiting_edittheme_accent': {
        const raw = text.trim();
        let accentColor = session.themeAccentColor || '#7c3aed';
        if (raw.toLowerCase() !== 'skip') {
          if (!/^#[0-9a-f]{6}$/i.test(raw)) { await ctx.reply('❌ Format hex salah, contoh \\`\\#7c3aed\\`, atau ketik `skip`\\.', { parse_mode: 'MarkdownV2' }); break; }
          accentColor = raw;
        }
        await db.setSession(from.id, { ...session, themeAccentColor: accentColor, step: 'adm_waiting_edittheme_loginbrand' });
        await ctx.reply(`*🏷 NAMA CUSTOM DI HALAMAN LOGIN*\n\nKirim nama baru, ketik \`kosong\` buat pakai nama panel asli, atau \`skip\` buat gak diubah\\.`, { parse_mode: 'MarkdownV2' });
        break;
      }

      case 'adm_waiting_edittheme_loginbrand': {
        const raw = text.trim();
        let loginBrandName = session.themeLoginBrandName || '';
        if (raw.toLowerCase() === 'kosong') loginBrandName = '';
        else if (raw.toLowerCase() !== 'skip') loginBrandName = raw.slice(0, 40);
        await db.setSession(from.id, { ...session, themeLoginBrandName: loginBrandName, step: 'adm_waiting_edittheme_password' });
        await ctx.reply(
          [`*🔑 PASSWORD ROOT SSH*`, ``, `VPS: \`root@${esc(session.themeIp)}:22\``, ``, `Ketik password root SSH VPS ini\\.`, `Kalau mau pakai private key, ketik \`key\` dulu\\.`].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_edittheme_password': {
        const val = text.trim();
        if (val.toLowerCase() === 'key') {
          await db.setSession(from.id, { ...session, step: 'adm_waiting_edittheme_key', sshAuth: 'key' });
          await ctx.reply('*🔑 PRIVATE KEY*\n\nPaste isi private key lengkap\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        if (!val) { await ctx.reply('❌ Password tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' }); break; }
        await db.setSession(from.id, { ...session, sshAuth: 'password', sshSecret: val });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.executeThemeEdit(ctx);
        break;
      }

      case 'adm_waiting_edittheme_key': {
        const key = text.trim();
        if (!key) { await ctx.reply('❌ Private key tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' }); break; }
        await db.setSession(from.id, { ...session, sshSecret: key });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.executeThemeEdit(ctx);
        break;
      }

      // ── Admin: uninstall/revert tema panel ──────────────────────────────────
      case 'adm_waiting_uninstall_ip': {
        const ip = text.trim();
        if (!ip) {
          await ctx.reply('❌ IP tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { step: 'adm_waiting_uninstall_path', uninstallIp: ip });
        await ctx.reply(
          `*📁 FOLDER PANEL*\n\nKetik path folder instalasi panel di VPS itu\\.\nKetik \`default\` kalau gak yakin \\(pakai \`/var/www/pterodactyl\`\\)\\.`,
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_uninstall_path': {
        const raw = text.trim();
        const path = (!raw || raw.toLowerCase() === 'default') ? '/var/www/pterodactyl' : raw;
        await db.setSession(from.id, { ...session, uninstallPath: path, step: 'adm_waiting_uninstall_password' });
        await ctx.reply(
          [
            `*🔑 PASSWORD ROOT SSH*`,
            ``,
            `VPS: \`root@${esc(session.uninstallIp)}:22\``,
            ``,
            `Ketik password root SSH VPS ini\\.`,
            `Kalau mau pakai private key, ketik \`key\` dulu\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_uninstall_password': {
        const val = text.trim();
        if (val.toLowerCase() === 'key') {
          await db.setSession(from.id, { ...session, step: 'adm_waiting_uninstall_key', sshAuth: 'key' });
          await ctx.reply('*🔑 PRIVATE KEY*\n\nPaste isi private key lengkap\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        if (!val) {
          await ctx.reply('❌ Password tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshAuth: 'password', sshSecret: val, step: 'adm_waiting_uninstall_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showThemeUninstallConfirm(ctx);
        break;
      }

      case 'adm_waiting_uninstall_key': {
        const key = text.trim();
        if (!key) {
          await ctx.reply('❌ Private key tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshSecret: key, step: 'adm_waiting_uninstall_confirm' });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showThemeUninstallConfirm(ctx);
        break;
      }

      // ── Admin: reorder menu sidebar admin ───────────────────────────────────
      case 'adm_waiting_reorder_ip': {
        const ip = text.trim();
        if (!ip) {
          await ctx.reply('❌ IP tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { step: 'adm_waiting_reorder_path', reorderIp: ip });
        await ctx.reply(
          `*📁 FOLDER PANEL*\n\nKetik path folder instalasi panel di VPS itu\\.\nKetik \`default\` kalau gak yakin \\(pakai \`/var/www/pterodactyl\`\\)\\.`,
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_reorder_path': {
        const raw = text.trim();
        const path = (!raw || raw.toLowerCase() === 'default') ? '/var/www/pterodactyl' : raw;
        await db.setSession(from.id, { ...session, reorderPath: path, step: 'adm_waiting_reorder_password' });
        await ctx.reply(
          [
            `*🔑 PASSWORD ROOT SSH*`,
            ``,
            `VPS: \`root@${esc(session.reorderIp)}:22\``,
            ``,
            `Ketik password root SSH VPS ini\\.`,
            `Kalau mau pakai private key, ketik \`key\` dulu\\.`,
          ].join('\n'),
          { parse_mode: 'MarkdownV2' }
        );
        break;
      }

      case 'adm_waiting_reorder_password': {
        const val = text.trim();
        if (val.toLowerCase() === 'key') {
          await db.setSession(from.id, { ...session, step: 'adm_waiting_reorder_key', sshAuth: 'key' });
          await ctx.reply('*🔑 PRIVATE KEY*\n\nPaste isi private key lengkap\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        if (!val) {
          await ctx.reply('❌ Password tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshAuth: 'password', sshSecret: val });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showReorderCurrentOrder(ctx);
        break;
      }

      case 'adm_waiting_reorder_key': {
        const key = text.trim();
        if (!key) {
          await ctx.reply('❌ Private key tidak boleh kosong\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        await db.setSession(from.id, { ...session, sshSecret: key });
        try { await ctx.deleteMessage(); } catch (_) {}
        await adminCmd.showReorderCurrentOrder(ctx);
        break;
      }

      case 'adm_waiting_reorder_neworder': {
        const raw = text.trim();
        const items = session.reorderItems || [];
        const nums = raw.split(',').map(s => parseInt(s.trim(), 10));
        if (nums.some(n => isNaN(n) || n < 1 || n > items.length)) {
          await ctx.reply(`❌ Format salah\\. Ketik nomor \\(1\\-${items.length}\\) dipisah koma, contoh \`3\\,1\\,2\`\\.`, { parse_mode: 'MarkdownV2' });
          break;
        }
        const seen = new Set();
        const routes = [];
        const labels = [];
        for (const n of nums) {
          if (seen.has(n)) continue;
          seen.add(n);
          const item = items[n - 1];
          routes.push(item.routeName);
          labels.push(item.label);
        }
        // Sisanya (tidak disebut) tetap ditambahkan di akhir sesuai urutan asli.
        for (const item of items) {
          if (!routes.includes(item.routeName)) {
            routes.push(item.routeName);
            labels.push(item.label);
          }
        }
        await db.setSession(from.id, { ...session, reorderNewOrderRoutes: routes, reorderNewOrderLabels: labels, step: 'adm_waiting_reorder_confirm' });
        await adminCmd.showReorderConfirm(ctx);
        break;
      }

      // ── Admin: harga jasa Install Windows (VPS) ─────────────────────────────
      case 'adm_waiting_winprice': {
        const price = parseInt(text.trim().replace(/[^\d]/g, ''), 10);
        if (isNaN(price) || price < 0) {
          await ctx.reply('❌ Format: `<harga>` \\(angka saja\\)\\.', { parse_mode: 'MarkdownV2' });
          break;
        }
        settings.windowsInstallPrice = price;
        const dbSettings2 = await db.read('settings');
        await db.write('settings', { ...dbSettings2, windowsInstallPrice: price });
        await db.clearSession(from.id);
        await ctx.reply(`✅ Harga jasa Install Windows diubah jadi *${esc(formatRupiah(price))}*\\!`, { parse_mode: 'MarkdownV2' });
        break;
      }

      // ── Install Windows (Docker VPS) — wizard user (toko) ───────────────────
      case 'win_waiting_specs':
        await windowsCmd.submitSpecs(ctx, text);
        break;

      case 'win_waiting_creds':
        await windowsCmd.submitCreds(ctx, text);
        break;

      case 'win_waiting_ports':
        await windowsCmd.submitPorts(ctx, text);
        break;

      case 'win_waiting_sshinfo':
        await windowsCmd.submitSshInfo(ctx, text);
        break;

      case 'win_waiting_sshsecret':
        await windowsCmd.submitSshSecret(ctx, text);
        break;

      default:
        break;
    }
  } catch (err) {
    logger.error(`Text handler error: ${err.message}`);
  }
}

module.exports = { handleText };
