'use strict';

require('dotenv').config();

const telegramIds = value => [...new Set(value.split(',').map(id => id.trim())
  .filter(id => /^\d+$/.test(id)).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];

const settings = {
  // ── Bot Configuration ──────────────────────────────────────────────────────
  botToken: process.env.BOT_TOKEN || '',
  botName: process.env.BOT_NAME || 'APXID',
  botVersion: process.env.BOT_VERSION || '1.0.0',
  ownerUsername: process.env.OWNER_USERNAME || 'apexidd',
  ownerIds: telegramIds(process.env.OWNER_IDS || '7362655043'),
  adminIds: telegramIds(process.env.ADMIN_IDS || ''),

  // ── Linode VPS ─────────────────────────────────────────────────────────────
  // Isi string kosong dengan token hanya di server bot. Jangan commit token ke Git.
  linodeToken: process.env.LINODE_TOKEN || '',
  linodeMaxMonthlyUsd: process.env.LINODE_MAX_MONTHLY_USD || '',

  // ── Pterodactyl Panel ──────────────────────────────────────────────────────
  panelUrl: (process.env.PANEL_URL || '').replace(/\/+$/, ''),
  appApiKey: process.env.PTERO_APP_KEY || '',    // Application API key (ptla_...)
  clientApiKey: process.env.PTERO_CLIENT_KEY || '', // Client API key (ptlc_...)
  defaultLocationId: parseInt(process.env.DEFAULT_LOCATION_ID || '1'),
  defaultNodeId: parseInt(process.env.DEFAULT_NODE_ID || '4'),
  // Domain used to build the panel account email (kept short: username@domain)
  panelEmailDomain: process.env.PANEL_EMAIL_DOMAIN || 'zeetasi.qzz.io',

  // ── Panel Limits ───────────────────────────────────────────────────────────
  maxPanelPerUser: parseInt(process.env.MAX_PANEL_PER_USER || '1'),
  maxPanelPremium: parseInt(process.env.MAX_PANEL_PREMIUM || '3'),
  claimCooldown: parseInt(process.env.CLAIM_COOLDOWN || '86400000'), // seconds (default 24h)
  redeemCooldown: parseInt(process.env.REDEEM_COOLDOWN || '3600'), // seconds

  // ── Channel & Share Requirements ───────────────────────────────────────────
  requiredChannels: [], // Will be loaded dynamically from DB
  requiredGroupCount: parseInt(process.env.REQUIRED_GROUP_COUNT || '2'),
  requiredShareCount: parseInt(process.env.REQUIRED_SHARE_COUNT || '3'),

  // ── Referral System ────────────────────────────────────────────────────────
  referralPointsPerInvite: parseInt(process.env.REFERRAL_POINTS || '10'),
  referralPremiumThreshold: parseInt(process.env.REFERRAL_PREMIUM_THRESHOLD || '50'),
  referralVoucherThreshold: parseInt(process.env.REFERRAL_VOUCHER_THRESHOLD || '30'),

  // ── Logging ────────────────────────────────────────────────────────────────
  logGroupId: process.env.LOG_GROUP_ID ? parseInt(process.env.LOG_GROUP_ID) : null,

  // ── Rate Limiting ─────────────────────────────────────────────────────────
  rateLimitWindow: parseInt(process.env.RATE_LIMIT_WINDOW || '60'),   // seconds
  rateLimitMax: parseInt(process.env.RATE_LIMIT_MAX || '20'),          // requests per window
  rateLimitWarnings: parseInt(process.env.RATE_LIMIT_WARNINGS || '3'),

  // ── Feature Flags ──────────────────────────────────────────────────────────
  maintenanceMode: false,
  autoBackup: process.env.AUTO_BACKUP === 'true',
  autoBackupInterval: process.env.AUTO_BACKUP_CRON || '0 3 * * *',
  autoSecurity: process.env.AUTO_SECURITY === 'true',
  autoBlacklist: process.env.AUTO_BLACKLIST === 'true',

  // ── Premium Expiry ─────────────────────────────────────────────────────────
  // Cron yang mengecek premium expired berjalan tiap jam & auto-downgrade.
  premiumExpiryCheckCron: process.env.PREMIUM_EXPIRY_CRON || '0 * * * *',
  // Reminder H-1 dikirim sekali per user, jam berapa dicek tiap hari.
  premiumReminderCron: process.env.PREMIUM_REMINDER_CRON || '0 9 * * *',

  // ── Panel Gratis (non-premium) Idle Auto-Suspend ───────────────────────────
  // 0 = fitur mati. Jika > 0, panel gratis yang gak ada aktivitas (dibuka/di-refresh
  // dari bot) selama X hari akan otomatis di-suspend supaya resource gak numpuk.
  freePanelMaxIdleDays: parseInt(process.env.FREE_PANEL_MAX_IDLE_DAYS || '0'),
  freePanelIdleCheckCron: process.env.FREE_PANEL_IDLE_CRON || '30 3 * * *',

  // ── Server Down Monitor ─────────────────────────────────────────────────────
  serverMonitorEnabled: process.env.SERVER_MONITOR_ENABLED !== 'false',
  serverMonitorCron: process.env.SERVER_MONITOR_CRON || '*/5 * * * *',
  // Jumlah polling offline berturut-turut sebelum owner di-notif (anti false-positive)
  serverMonitorOfflineThreshold: parseInt(process.env.SERVER_MONITOR_OFFLINE_THRESHOLD || '2'),

  // ── Self-service Cooldowns ──────────────────────────────────────────────────
  resetPasswordCooldown: parseInt(process.env.RESET_PASSWORD_COOLDOWN || '3600'), // detik
  transferPanelCooldown: parseInt(process.env.TRANSFER_PANEL_COOLDOWN || '86400'), // detik

  // ── Payment Gateway (QRIS) — ApexID ─────────────────────────────────────────
  // Gateway QRIS milik sendiri. Semua teks di bot cukup menyebut "QRIS Otomatis".
  payment: {
    enabled: process.env.APEXID_ENABLED !== 'false',
    apiKey: process.env.APEXID_API_KEY || '90fcfad319d0df00721c0c0055ff763ff8d7fa76242ac72776ed93e107266bab',
    baseUrl: (process.env.APEXID_BASE_URL || 'https://shopee-api-tan.vercel.app').replace(/\/+$/, ''),
    depositMin: parseInt(process.env.DEPOSIT_MIN || '10000'),
    depositMax: parseInt(process.env.DEPOSIT_MAX || '10000000'),
    depositExpiryMinutes: parseInt(process.env.DEPOSIT_EXPIRY_MINUTES || '15'),
    statusPollIntervalSec: parseInt(process.env.QRIS_POLL_INTERVAL_SEC || '20'),
    withdrawMin: parseInt(process.env.WITHDRAW_MIN || '20000'),
    // Batas nominal yang diterima gateway (samakan dengan MIN_AMOUNT / MAX_AMOUNT di Vercel).
    qrisMin: parseInt(process.env.QRIS_MIN_AMOUNT || '1000'),
    qrisMax: parseInt(process.env.QRIS_MAX_AMOUNT || '10000000'),
    // Masa tenggang setelah expiresAt (samakan dengan INVOICE_GRACE_MINUTES di gateway).
    // Mutasi ShopeePay bisa telat masuk beberapa menit, jadi jangan tutup invoice terlalu cepat.
    expiryGraceMinutes: parseInt(process.env.QRIS_EXPIRY_GRACE_MINUTES || '10'),
  },

  // ── Harga Produk Default (semua bisa diubah admin lewat menu Settings) ──────
  premiumPrice: parseInt(process.env.PREMIUM_PRICE || '25000'),
  premiumDurationDays: parseInt(process.env.PREMIUM_DURATION_DAYS || '30'),
  unlimitedPanelPrice: parseInt(process.env.UNLIMITED_PANEL_PRICE || '8000'),
  // Jasa install Windows-in-Docker (dockur/windows) di VPS milik user sendiri.
  windowsInstallPrice: parseInt(process.env.WINDOWS_INSTALL_PRICE || '1000'),
};

module.exports = settings;
