'use strict';

// Semua konfigurasi fitur UpCloud Installer. Bisa diubah lewat .env (prefix UC_).
const num = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : d;
};

module.exports = {
  // Versi di-PIN supaya instalasi baru tidak tiba-tiba berubah ke 2.0 (beta) saat rilis.
  PANEL_VERSION: /^v\d+\.\d+\.\d+$/.test(process.env.UC_PANEL_VERSION || '') ? process.env.UC_PANEL_VERSION : 'v1.15.2',
  // 'latest' = mengikuti rilis stabil Wings terbaru (sesuai dokumentasi resmi).
  WINGS_VERSION: /^v\d+\.\d+\.\d+$/.test(process.env.UC_WINGS_VERSION || '') ? process.env.UC_WINGS_VERSION : 'latest',

  WIZARD_TTL_MS: num(process.env.UC_WIZARD_TTL_MIN, 20) * 60 * 1000,
  CRED_TTL_MS: num(process.env.UC_CRED_TTL_MIN, 10) * 60 * 1000,
  MAX_HEAVY_JOBS: num(process.env.UC_MAX_JOBS, 3),
  MAX_LIGHT_JOBS: num(process.env.UC_MAX_LIGHT_JOBS, 6),

  SSH_READY_TIMEOUT_MS: 20000,
  CMD_TIMEOUT_MS: 10 * 60 * 1000,
  LONG_CMD_TIMEOUT_MS: 25 * 60 * 1000,
  PROGRESS_MIN_INTERVAL_MS: 2500,

  // api.host Wings pada mode reverse proxy (spesifikasi: 0.0.0.0). Isi 127.0.0.1 untuk bind lokal saja.
  WINGS_API_HOST: process.env.UC_WINGS_API_HOST === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0',
  // Default DITOLAK: IP loopback/private/reserved (mencegah bot dipakai memindai jaringan internal).
  ALLOW_PRIVATE_TARGETS: process.env.UC_ALLOW_PRIVATE_TARGETS === 'true',
  DEFAULT_TIMEZONE: process.env.UC_DEFAULT_TIMEZONE || 'Asia/Jakarta',

  UPCLOUD_API_USER: process.env.UPCLOUD_API_USER || '',
  UPCLOUD_API_PASSWORD: process.env.UPCLOUD_API_PASSWORD || '',

  ACME_WEBROOT: '/var/www/letsencrypt',
  WINGS_CONFIG: '/etc/pterodactyl/config.yml',
  WINGS_BIN: '/usr/local/bin/wings',
  PANEL_DIR: '/var/www/pterodactyl',
};
