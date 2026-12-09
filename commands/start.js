'use strict';

const db = require('../services/database');
const path = require('node:path');
const { esc } = require('../utils/format');
const { backKeyboard } = require('../utils/keyboard');
const { HOME_TITLE, hasHomePhoto, retireMessage } = require('../utils/menuPhoto');

const BANNER = path.join(__dirname, '..', 'assets', 'apxid.jpg');
const STYLES = [['primary', 'success'], ['success', 'danger'], ['danger', 'primary']];
const settings = require('../settings');
const { getMissingRequiredChannels, sendRequiredChannelsMessage } = require('../middlewares/auth');

async function handleStart(ctx) {
  const from = ctx.from;
  const text = ctx.message?.text || '';

  // Handle referral code in /start
  const args = text.split(' ');
  if (args[1] && args[1].startsWith('REF')) {
    const refCode = args[1];
    const referrer = (await db.getAllUsers()).find(u => u.referralCode === refCode);
    if (referrer && referrer.telegramId !== from.id) {
      const existing = await db.getUser(from.id);
      if (!existing || !existing.referredBy) {
        await db.updateUser(from.id, { referredBy: referrer.telegramId });
        await db.addReferralPoint(referrer.telegramId, from.id, settings.referralPointsPerInvite);
        await db.updateUser(referrer.telegramId, { referralPoints: (referrer.referralPoints || 0) + settings.referralPointsPerInvite });
        try {
          await ctx.telegram.sendMessage(referrer.telegramId, 
            `🎉 *Referral Baru\\!*\n\n[@${esc(from.username || from.first_name)}](tg://user?id=${from.id}) bergabung menggunakan kode referralmu\\!\n\n💎 *\\+${settings.referralPointsPerInvite} poin* ditambahkan ke akunmu\\.`,
            { parse_mode: 'MarkdownV2' }
          );
        } catch (_) {}
      }
    }
  }

  const missingChannels = await getMissingRequiredChannels(ctx);
  if (missingChannels.length > 0) {
    return sendRequiredChannelsMessage(ctx, missingChannels);
  }
  await sendMainMenu(ctx);
}

async function sendMainMenu(ctx, edit = false, theme = 0) {
  const from = ctx.from;
  const [isOwner, isAdmin, isReseller, isPremium] = await Promise.all([
    db.isOwner(from.id),
    db.isAdmin(from.id),
    db.isReseller(from.id),
    db.isPremium(from.id),
  ]);

  const role = isOwner ? '👑 Owner' : isAdmin ? '🛡️ Admin' : isReseller ? '💼 Reseller' : isPremium ? '⭐ Premium' : '👤 Member';
  const caption = [
    HOME_TITLE, '',
    `Halo, ${from.first_name}! · ${role}`,
    '🚀 Kelola panel Pterodactyl, akun, dan layanan cloud.',
    '🔥 Pilih menu di bawah untuk mulai.',
  ].join('\n');
  const [primary, accent] = STYLES[theme];
  const button = (text, callback_data, style) => ({ text, callback_data, ...(style && { style }) });
  const rows = [
    [button('☁️ Cloud Store', 'ec:home', primary), button('📦 Layanan Saya', 'ec:orders')],
    [button('🖥 VPS Cloud', 'ec:tiers'), button('🌐 Domain & DNS', 'ec:dns')],
    [button('🚀 Claim Panel', 'menu_claim', primary), button('🖥️ Panel Saya', 'menu_mypanel')],
    [button('🛍️ Toko', 'menu_store', accent), button('💰 Dompet', 'menu_wallet')],
    [button('👤 Profil', 'menu_profile'), button('🎟️ Voucher', 'menu_voucher')],
    [button('👥 Referral', 'menu_referral'), button('🏆 Leaderboard', 'menu_leaderboard')],
    [button('📢 Bagikan Bot', 'menu_share'), button('📜 Aturan', 'menu_rules')],
    [button('❓ Bantuan', 'menu_help'), button('💬 Kontak Admin', 'menu_contact')],
  ];

  if (isAdmin) {
    const staff = [button('🛡️ Panel Admin', 'adm_dashboard')];
    if (isOwner) staff.push(button('👑 Panel Owner', 'own_dashboard'));
    rows.push(staff);
    if (ctx.chat?.type === 'private') rows.push([button('🔐 API & Cloud Management', 'ec:admin')]);
    if (ctx.chat?.type === 'private') rows.push([button('🔥 Buat VPS Linode', 'lv:open', primary)]);
  } else if (isReseller) {
    rows.push([button('💼 Panel Reseller', 'res_dashboard')]);
  }

  try {
    const ucBtn = await require('./ucinstaller').menuButtonFor(from.id);
    if (ucBtn) rows.push(ucBtn);
  } catch (_) { /* fitur UpCloud opsional; jangan ganggu menu utama */ }

  rows.push([button('🎨 Ganti Warna', `menu_theme_${(theme + 1) % STYLES.length}`, accent), button('ℹ️ Tentang', 'menu_about')]);
  const options = { reply_markup: { inline_keyboard: rows } };

  if (edit && hasHomePhoto(ctx)) {
    try {
      return await ctx.editMessageCaption(caption, options);
    } catch (err) {
      if (err.response?.description?.includes('message is not modified')) return;
      throw err;
    }
  }
  try {
    const photo = await ctx.replyWithPhoto({ source: BANNER }, { caption, ...options });
    if (edit && ctx.callbackQuery) await retireMessage(ctx);
    return photo;
  } catch (_) {
    if (edit && ctx.callbackQuery?.message?.text) return ctx.editMessageText(caption, options);
    return ctx.reply(caption, options);
  }
}

async function handleAbout(ctx) {
  const text = [
    `*ℹ️ Tentang ${esc(settings.botName)}*`,
    ``,
    `🤖 *Versi* : ${esc(settings.botVersion)}`,
    `👑 *Owner* : @${esc(settings.ownerUsername)}`,
    `🛠 *Stack* : Node\\.js \\+ Telegraf`,
    `🖥 *Panel* : Pterodactyl`,
    ``,
    `📦 *Fitur Utama:*`,
    `• Auto create Pterodactyl panel`,
    `• Sistem role \\(Owner/Admin/Reseller/User\\)`,
    `• Sistem voucher & referral`,
    `• Anti\\-spam & blacklist`,
    `• Backup otomatis`,
    `• Multi\\-node support`,
  ].join('\n');

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: backKeyboard('menu_home').reply_markup,
  });
}

async function handleRules(ctx) {
  const text = [
    `*📜 RULES & KETENTUAN*`,
    ``,
    `Dengan menggunakan bot ini, kamu menyetujui:`,
    ``,
    `1️⃣ *Dilarang spam* command atau button`,
    `2️⃣ *Dilarang menjual* panel tanpa izin admin`,
    `3️⃣ *Dilarang menyalahgunakan* panel untuk aktivitas ilegal`,
    `4️⃣ *Dilarang menggunakan* panel untuk mining, DDoS, atau aktivitas berbahaya`,
    `5️⃣ *Dilarang membuat* akun ganda untuk bypass sistem`,
    `6️⃣ *Wajib menjaga* panel dalam kondisi baik`,
    ``,
    `⚠️ *Pelanggaran* akan mengakibatkan:`,
    `• Suspend panel`,
    `• Blacklist permanen`,
    `• Laporan ke Telegram`,
    ``,
    `Admin berhak mengambil tindakan kapan saja tanpa pemberitahuan sebelumnya\\.`,
  ].join('\n');

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: backKeyboard('menu_home').reply_markup,
  });
}

async function handleHelp(ctx) {
  const text = [
    `*❓ BANTUAN*`,
    ``,
    `*Cara Claim Panel:*`,
    `1\\. Join ${settings.requiredGroupCount} channel wajib`,
    `2\\. Tambahkan bot ke ${settings.requiredShareCount} grup \\(tidak perlu Admin\\)`,
    `3\\. Tekan 📦 Claim Panel`,
    `4\\. Pilih paket & egg`,
    `5\\. Masukkan username & password`,
    `6\\. Konfirmasi & selesai\\!`,
    ``,
    `*Cara Gunakan Voucher:*`,
    `1\\. Tekan 🎟 Voucher`,
    `2\\. Masukkan kode voucher`,
    `3\\. Tekan konfirmasi`,
    ``,
    `*Cara Referral:*`,
    `1\\. Tekan 👥 Referral`,
    `2\\. Salin link referralmu`,
    `3\\. Share ke teman`,
    `4\\. Kumpulkan poin & tukar hadiah`,
    ``,
    `*FAQ:*`,
    `❓ Panel tidak bisa dibuat?`,
    `→ Pastikan sudah join dua channel wajib & bot sudah ditambahkan ke ${settings.requiredShareCount} grup`,
    ``,
    `❓ Lupa password?`,
    `→ Hubungi admin untuk reset password`,
    ``,
    `❓ Panel suspend?`,
    `→ Hubungi admin untuk unsuspend`,
  ].join('\n');

  await ctx.editMessageText(text, {
    parse_mode: 'MarkdownV2',
    reply_markup: backKeyboard('menu_home').reply_markup,
  });
}

async function handleContact(ctx) {
  const { Markup } = require('telegraf');
  const text = [
    `*📞 HUBUNGI ADMIN*`,
    ``,
    `Jika ada masalah atau pertanyaan, kamu dapat menghubungi admin:`,
    ``,
    `👤 *Admin* : @${esc(settings.ownerUsername)}`,
    ``,
    `⚠️ _Harap sertakan:_`,
    `• Telegram ID kamu`,
    `• Screenshot masalah`,
    `• Deskripsi masalah`,
  ].join('\n');

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.url(`💬 Chat Admin`, `https://t.me/${settings.ownerUsername}`)],
    [Markup.button.callback('⬅️ Kembali', 'menu_home')],
  ]);

  await ctx.editMessageText(text, { parse_mode: 'MarkdownV2', reply_markup: keyboard.reply_markup });
}

module.exports = { handleStart, sendMainMenu, handleAbout, handleRules, handleHelp, handleContact };
