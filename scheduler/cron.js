'use strict';

const cron = require('node-cron');
const backup = require('../services/backup');
const db = require('../services/database');
const ptero = require('../services/pterodactyl');
const logger = require('../services/logger');
const settings = require('../settings');
const { esc, formatDate } = require('../utils/format');

function startScheduler(bot) {
  const tasks = [];
  const schedule = (...args) => tasks.push(cron.schedule(...args));
  // Auto backup
  if (settings.autoBackup) {
    schedule(settings.autoBackupInterval, async () => {
      try {
        const result = await backup.createBackup();
        logger.info(`Auto backup completed: ${result.filename}`);

        if (settings.logGroupId) {
          try {
            await bot.telegram.sendMessage(settings.logGroupId,
              `💾 *Auto Backup Selesai*\n\n📁 File: \`${result.filename}\`\n🕒 Waktu: ${new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' })}`,
              { parse_mode: 'MarkdownV2' }
            );
          } catch (_) {}
        }
      } catch (err) {
        logger.error(`Auto backup failed: ${err.message}`);
      }
    });
    logger.info(`Auto backup scheduled: ${settings.autoBackupInterval}`);
  }

  // Cleanup expired cooldowns every hour
  schedule('0 * * * *', async () => {
    try {
      const cooldowns = await db.read('cooldown');
      const now = Date.now();
      let changed = false;
      for (const key of Object.keys(cooldowns)) {
        if (cooldowns[key] < now) {
          delete cooldowns[key];
          changed = true;
        }
      }
      if (changed) await db.write('cooldown', cooldowns);
    } catch (err) {
      logger.error(`Cooldown cleanup error: ${err.message}`);
    }
  });

  // Cleanup expired sessions every 30 min
  schedule('*/30 * * * *', async () => {
    try {
      const sessions = await db.read('sessions');
      const cutoff = Date.now() - 30 * 60 * 1000;
      let changed = false;
      for (const [id, session] of Object.entries(sessions)) {
        if (new Date(session.updatedAt).getTime() < cutoff) {
          delete sessions[id];
          changed = true;
        }
      }
      if (changed) await db.write('sessions', sessions);
    } catch (err) {
      logger.error(`Session cleanup error: ${err.message}`);
    }
  });

  // Cleanup expired temp blacklists daily
  schedule('0 0 * * *', async () => {
    try {
      const blacklist = await db.read('blacklist');
      const now = new Date();
      const filtered = blacklist.filter(b => !b.expiredAt || new Date(b.expiredAt) > now);
      if (filtered.length !== blacklist.length) {
        await db.write('blacklist', filtered);
        logger.info(`Removed ${blacklist.length - filtered.length} expired blacklist entries`);
      }
    } catch (err) {
      logger.error(`Blacklist cleanup error: ${err.message}`);
    }
  });

  // ── Premium expiry auto-check + downgrade ────────────────────────────────────
  // Sebelumnya premium cuma dicek pas dipakai (isPremium lazy-check). Cron ini
  // aktif jalan tiap jam, hapus premium yang sudah lewat expiredAt, dan kasih
  // tau usernya kalau statusnya sudah turun jadi user biasa.
  schedule(settings.premiumExpiryCheckCron, async () => {
    try {
      const premiums = await db.read('premium');
      const now = new Date();
      const expired = premiums.filter(p => p.expiredAt && new Date(p.expiredAt) < now);
      if (expired.length === 0) return;

      const remaining = premiums.filter(p => !(p.expiredAt && new Date(p.expiredAt) < now));
      await db.write('premium', remaining);

      for (const p of expired) {
        await db.logActivity({ type: 'premium_expired', telegramId: p.telegramId, detail: 'Auto-downgraded, premium expired' });
        try {
          await bot.telegram.sendMessage(p.telegramId,
            `⭐ *Premium Kamu Sudah Habis*\n\nStatus premium kamu sudah berakhir dan akun kamu kembali jadi user biasa\\.\n\nMau perpanjang? Hubungi admin atau kumpulkan poin referral\\.`,
            { parse_mode: 'MarkdownV2' }
          );
        } catch (_) {}
      }
      logger.info(`Premium expiry check: ${expired.length} user di-downgrade`);
    } catch (err) {
      logger.error(`Premium expiry check error: ${err.message}`);
    }
  });
  logger.info(`Premium expiry check scheduled: ${settings.premiumExpiryCheckCron}`);

  // ── Reminder H-1 sebelum premium habis ────────────────────────────────────────
  schedule(settings.premiumReminderCron, async () => {
    try {
      const premiums = await db.read('premium');
      const now = Date.now();
      const windowMs = 36 * 60 * 60 * 1000; // besok (toleransi jadwal cron harian)
      let changed = false;

      for (const p of premiums) {
        if (!p.expiredAt || p.remindedExpiry) continue;
        const remaining = new Date(p.expiredAt).getTime() - now;
        if (remaining > 0 && remaining <= windowMs) {
          try {
            await bot.telegram.sendMessage(p.telegramId,
              `⏰ *Premium Kamu Akan Habis Besok\\!*\n\nMasa aktif premium kamu berakhir pada *${esc(formatDate(p.expiredAt))}*\\.\n\nMau perpanjang supaya slot panel & benefit premium kamu gak hilang?`,
              { parse_mode: 'MarkdownV2' }
            );
          } catch (_) {}
          p.remindedExpiry = true;
          changed = true;
        }
      }
      if (changed) await db.write('premium', premiums);
    } catch (err) {
      logger.error(`Premium reminder error: ${err.message}`);
    }
  });
  logger.info(`Premium H-1 reminder scheduled: ${settings.premiumReminderCron}`);

  // ── Panel gratis auto-suspend kalau idle terlalu lama ─────────────────────────
  // Aktivitas ditandai tiap kali user buka info servernya atau kirim sinyal power
  // dari bot (lihat db.touchServerActivity). Kalau gak pernah disentuh lagi
  // selama X hari, panel gratis (non-premium) di-suspend otomatis biar resource
  // node gak numpuk sama akun zombie. Default mati (freePanelMaxIdleDays = 0).
  if (settings.freePanelMaxIdleDays > 0) {
    schedule(settings.freePanelIdleCheckCron, async () => {
      try {
        const servers = await db.getAllServers();
        const cutoff = Date.now() - settings.freePanelMaxIdleDays * 24 * 60 * 60 * 1000;
        let suspendedCount = 0;

        for (const s of servers) {
          if (s.status === 'suspended' || s.autoSuspended) continue;
          const isPremiumOwner = await db.isPremium(s.telegramId);
          if (isPremiumOwner) continue;

          const lastActive = new Date(s.lastActiveAt || s.createdAt).getTime();
          if (lastActive > cutoff) continue;

          try {
            await ptero.suspendServer(s.serverId);
            await db.updateServer(s.serverId, { status: 'suspended', autoSuspended: true, autoSuspendedAt: new Date().toISOString() });
            suspendedCount++;
            try {
              await bot.telegram.sendMessage(s.telegramId,
                `⛔ *Panel Gratis Kamu Di\\-suspend*\n\nPanel *${esc(s.serverName || s.panelUsername)}* sudah tidak aktif selama lebih dari *${settings.freePanelMaxIdleDays} hari*, jadi otomatis di\\-suspend untuk menghemat resource server\\.\n\nBuka menu *Panel Saya* dan gunakan panelnya untuk unsuspend, atau hubungi admin\\.`,
                { parse_mode: 'MarkdownV2' }
              );
            } catch (_) {}
            await db.logActivity({ type: 'auto_suspend_idle', telegramId: s.telegramId, detail: `Server ${s.serverId} idle > ${settings.freePanelMaxIdleDays}d` });
          } catch (err) {
            logger.error(`Auto-suspend idle server ${s.serverId} failed: ${err.message}`);
          }
        }
        if (suspendedCount > 0) logger.info(`Idle free-panel check: ${suspendedCount} server di-suspend`);
      } catch (err) {
        logger.error(`Idle free-panel check error: ${err.message}`);
      }
    });
    logger.info(`Free-panel idle auto-suspend scheduled: ${settings.freePanelIdleCheckCron} (>${settings.freePanelMaxIdleDays}d)`);
  }

  // ── Server down/crash monitor ─────────────────────────────────────────────────
  // Polling status tiap X menit, DM ke owner kalau server-nya kedeteksi offline
  // beberapa kali berturut-turut (anti false-positive), dan DM lagi pas recovery.
  if (settings.serverMonitorEnabled) {
    schedule(settings.serverMonitorCron, async () => {
      try {
        const servers = await db.getAllServers();
        for (const s of servers) {
          if (s.status === 'suspended') continue;
          let state = null;
          try {
            const status = await ptero.getServerStatus(s.identifier);
            state = status?.current_state || null;
          } catch (_) {
            state = null; // gagal fetch dianggap kemungkinan down
          }

          const isDown = state === 'offline' || state === null;
          const offlineCount = (s.offlineCount || 0);

          if (isDown) {
            const newCount = offlineCount + 1;
            const updates = { offlineCount: newCount };
            if (newCount === settings.serverMonitorOfflineThreshold && !s.downNotified) {
              updates.downNotified = true;
              try {
                await bot.telegram.sendMessage(s.telegramId,
                  `🚨 *Server Kamu Terdeteksi Down\\!*\n\nPanel *${esc(s.serverName || s.panelUsername)}* tidak merespon dalam beberapa kali pengecekan terakhir\\.\n\nCek panel kamu atau hubungi admin kalau butuh bantuan\\.`,
                  { parse_mode: 'MarkdownV2' }
                );
              } catch (_) {}
            }
            await db.updateServer(s.serverId, updates);
          } else if (offlineCount > 0 || s.downNotified) {
            // Recovered
            await db.updateServer(s.serverId, { offlineCount: 0, downNotified: false });
            if (s.downNotified) {
              try {
                await bot.telegram.sendMessage(s.telegramId,
                  `✅ *Server Kamu Sudah Online Lagi*\n\nPanel *${esc(s.serverName || s.panelUsername)}* sudah terdeteksi normal kembali\\.`,
                  { parse_mode: 'MarkdownV2' }
                );
              } catch (_) {}
            }
          }
        }
      } catch (err) {
        logger.error(`Server monitor error: ${err.message}`);
      }
    });
    logger.info(`Server down monitor scheduled: ${settings.serverMonitorCron}`);
  }

  // ── QRIS payment poller (deposit & pembelian: node premium/premium/katalog) ──
  // Pakai setInterval biasa (bukan node-cron) supaya intervalnya bisa detik-an
  // tanpa perlu format cron 6-field.
  const payments = require('../services/payments');
  const pollMs = Math.max(5, settings.payment.statusPollIntervalSec) * 1000;
  const paymentTimer = setInterval(() => {
    payments.pollPendingPayments(bot.telegram).catch(err => logger.error(`QRIS poller error: ${err.message}`));
    require('../services/cloud').poll(bot.telegram).catch(() => logger.error('Enterprise Cloud QRIS poller unavailable'));
  }, pollMs);
  logger.info(`QRIS payment poller scheduled every ${settings.payment.statusPollIntervalSec}s`);

  logger.info('Scheduler started');
  return () => {
    clearInterval(paymentTimer);
    for (const task of tasks) task.stop();
  };
}

module.exports = { startScheduler };
