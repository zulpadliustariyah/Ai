'use strict';

require('dotenv').config();

const { Telegraf, session } = require('telegraf');
const db = require('./services/database');
const logger = require('./services/logger');
const settings = require('./settings');
const { handleCallback } = require('./handlers/callback');
const { handleText } = require('./handlers/text');
const { handleMyChatMember } = require('./handlers/group');
const startCmd = require('./commands/start');
const linodeCmd = require('./commands/linode');
const ucCmd = require('./commands/ucinstaller');
const adminCmd = require('./commands/admin');
const cloudCmd = require('./commands/cloud');
const panelCmd = require('./commands/panel');
const { rateLimit } = require('./middlewares/rateLimit');
const { checkMaintenance, checkBlacklist } = require('./middlewares/auth');
const { startScheduler } = require('./scheduler/cron');

if (!settings.botToken) {
  logger.error('BOT_TOKEN tidak diset. Tambahkan BOT_TOKEN ke .env atau environment variable.');
  process.exit(1);
}

const bot = new Telegraf(settings.botToken);

// ── Middleware ────────────────────────────────────────────────────────────────
bot.use(cloudCmd.scrubToken);
bot.use(rateLimit);
bot.use(checkMaintenance);
bot.use(checkBlacklist);

// ── Ensure user registered ────────────────────────────────────────────────────
const { registerUser } = require('./middlewares/auth');
bot.use(registerUser);
bot.use((ctx, next) => ctx.state.cloudSecretInput ? cloudCmd.text(ctx) : next());

// Load required channels into settings from DB at startup
(async () => {
  try {
    const groups = await db.read('required_groups');
    settings.requiredChannels = Array.isArray(groups)
      ? groups.filter(g => g.active !== false)
      : [];
    settings.requiredGroupCount = settings.requiredChannels.length;
  } catch (_) {
    settings.requiredChannels = [];
    settings.requiredGroupCount = 0;
  }
})();

// Load persisted settings overrides (harga premium, dsb — bisa diubah admin
// lewat menu Settings, dan harus tetap tersimpan setelah bot restart).
(async () => {
  try {
    const saved = await db.read('settings');
    if (saved && typeof saved === 'object') {
      if (typeof saved.premiumPrice === 'number') settings.premiumPrice = saved.premiumPrice;
      if (typeof saved.premiumDurationDays === 'number') settings.premiumDurationDays = saved.premiumDurationDays;
      if (typeof saved.windowsInstallPrice === 'number') settings.windowsInstallPrice = saved.windowsInstallPrice;
    }
  } catch (_) {}
})();

// ── Commands ──────────────────────────────────────────────────────────────────
bot.command('start', ctx => startCmd.handleStart(ctx));
bot.command('help', ctx => startCmd.handleStart(ctx));
bot.command('menu', ctx => startCmd.handleStart(ctx));
bot.command('createvps', linodeCmd.handle);
bot.command('devportal', require('./services/developer/telegram').createPortalCommand());

// UpCloud Pterodactyl Installer: /installpanel /installwings /diagnostics /check* /serverstatus /history /cancel /ucmenu
ucCmd.registerCommands(bot);

// Admin panel server/user list commands (shortcut via text command)
bot.command('listserverpanel', async (ctx) => {
  const isAdmin = await db.isAdmin(ctx.from.id);
  const isOwner = settings.ownerIds.includes(ctx.from.id);
  if (!isAdmin && !isOwner) return ctx.reply('❌ Akses ditolak. Khusus Admin.');
  // Simulate inline context for shared function
  const fakeCtx = {
    ...ctx,
    answerCbQuery: () => Promise.resolve(),
    editMessageText: (text, opts) => ctx.reply(text, opts),
    from: ctx.from,
  };
  return adminCmd.showPanelServers(fakeCtx, 1);
});

bot.command('listuserpanel', async (ctx) => {
  const isAdmin = await db.isAdmin(ctx.from.id);
  const isOwner = settings.ownerIds.includes(ctx.from.id);
  if (!isAdmin && !isOwner) return ctx.reply('❌ Akses ditolak. Khusus Admin.');
  const fakeCtx = {
    ...ctx,
    answerCbQuery: () => Promise.resolve(),
    editMessageText: (text, opts) => ctx.reply(text, opts),
    from: ctx.from,
  };
  return adminCmd.showPanelUsers(fakeCtx, 1);
});

// ── Handlers ──────────────────────────────────────────────────────────────────
bot.on('callback_query', ctx => handleCallback(ctx));
bot.on('text', ctx => handleText(ctx));
bot.on('photo', cloudCmd.photo);
bot.on('my_chat_member', ctx => handleMyChatMember(ctx));

// ── Error handler ─────────────────────────────────────────────────────────────
bot.catch((err, ctx) => {
  logger.error(`Bot error [${ctx?.updateType}]: ${err?.message || err}`);
  if (ctx?.reply) {
    ctx.reply('❌ Terjadi kesalahan internal. Silakan coba lagi.').catch(() => {});
  }
});

// ── Start polling ─────────────────────────────────────────────────────────────
let stopScheduler, stopDeveloper, stopping = false;
async function start() {
  try {
    await bot.telegram.getMe().then(me => {
      logger.info(`Bot @${me.username} (${me.id}) started.`);
    });

    // Start cron jobs
    if (stopping) return;
    stopScheduler = startScheduler(bot);
    stopDeveloper = require('./services/developer/telegram').startDeveloperBot();
    await ucCmd.init();

    // Start bot
    if (stopping) return;
    await bot.launch();
  } catch (err) {
    logger.error(`Failed to start bot: ${err.message}`);
    process.exit(1);
  }
}

start();

// ── Graceful shutdown ─────────────────────────────────────────────────────────
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  logger.info(`Received ${signal}, shutting down...`);
  stopScheduler?.();
  stopDeveloper?.();
  try { bot.stop(signal); } catch { /* request may arrive before polling starts */ }
  // In-flight provider work has persistent order state. Bound shutdown time for supervisors.
  setTimeout(() => process.exit(0), 8000).unref();
}
process.once('SIGINT',()=>shutdown('SIGINT'));
process.once('SIGTERM',()=>shutdown('SIGTERM'));
